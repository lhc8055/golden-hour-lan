// 权威对局服务器：房间、人机、射击命中、重生、团队死斗。
// 移动物理直接复用客户端 site/client/simulation.js（由 patch.mjs 复制为
// game/simulation.mjs），保证服务端与客户端预测逐位一致、不橡皮筋。
import {
  World, motion, STEP, clamp, JUMP, SPRINT, CROUCH, ADS, SLIDE, rayBoxContact,
} from "./game/simulation.mjs";
import { WEAPON_TABLE, WEAPON_SPECS, damageAt, MELEE } from "./weapons.mjs";
import { SnapshotWriter, encodeCosmetic, FLAG, WEAPONS } from "./protocol.mjs";

const TICK = STEP;                    // 1/60
const SNAPSHOT_EVERY = 2;             // 30 Hz
const CAPACITY = 10;
const TEAMS = 2;
const TEAM_SIZE = CAPACITY / TEAMS;
const SCORE_LIMIT = 40;
const COUNTDOWN_MS = 3000;
const RESPAWN_MS = 3000;
const PROTECT_MS = 1200;
const MATCH_MS = 8 * 60 * 1000;
const OVER_MS = 12000;
const MELEE_COOLDOWN = 900;

// 局域网版默认不补人机：房间里只有真人，进来一个就多一个。
// 想要人机就设环境变量 GH_BOTS=1。
const FILL_BOTS = process.env.GH_BOTS === "1";

const DIFFICULTY = {
  recruit: { reaction: 0.72, spread: 0.055, aimSpeed: 1.6, fireGate: 0.55, moveBias: 0.85 },
  regular: { reaction: 0.42, spread: 0.032, aimSpeed: 3.2, fireGate: 0.8, moveBias: 1 },
  veteran: { reaction: 0.22, spread: 0.016, aimSpeed: 6, fireGate: 0.95, moveBias: 1.1 },
};

let nextId = 1;
const randomRoom = () =>
  Array.from({ length: 8 }, () => "0123456789ABCDEF"[Math.floor(Math.random() * 16)]).join("");

const now = () => performance.now();

/* ─────────────────────────── 视线与命中 ─────────────────────────── */

function lineOfSight(world, from, to) {
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
  const len = Math.hypot(dx, dy, dz);
  if (len < 0.05) return true;
  const hit = world.raycast(from, { x: dx / len, y: dy / len, z: dz / len }, len);
  return !hit || hit.distance >= len - 0.05;
}

function actorBoxes(actor) {
  const h = actor.m?.crouch ? 1.2 : 1.8;
  const headH = 0.3;
  const r = 0.34;
  return {
    body: {
      min: [actor.x - r, actor.y + 0.05, actor.z - r],
      max: [actor.x + r, actor.y + h - headH, actor.z + r],
    },
    head: {
      min: [actor.x - 0.2, actor.y + h - headH, actor.z - 0.2],
      max: [actor.x + 0.2, actor.y + h, actor.z + 0.2],
    },
  };
}

/** 沿射线找最近的敌方角色，返回 {actor, distance, head, point} */
function raycastActors(origin, dir, limit, candidates) {
  let best = null;
  for (const actor of candidates) {
    if (!actor.alive) continue;
    const boxes = actorBoxes(actor);
    const head = rayBoxContact(origin, dir, boxes.head.min, boxes.head.max, limit);
    const body = rayBoxContact(origin, dir, boxes.body.min, boxes.body.max, limit);
    const pick = (head && body) ? (head.distance <= body.distance ? { c: head, isHead: true } : { c: body, isHead: false })
      : head ? { c: head, isHead: true } : body ? { c: body, isHead: false } : null;
    if (!pick) continue;
    if (pick.c.distance > limit) continue;
    if (!best || pick.c.distance < best.distance)
      best = { actor, distance: pick.c.distance, head: pick.isHead };
  }
  return best;
}

/* ─────────────────────────── 角色 ─────────────────────────── */

class Actor {
  constructor(room, { id, name, team, bot = false }) {
    this.id = id;
    this.room = room;
    this.name = name.slice(0, 24) || "干员";
    this.team = team;
    this.bot = bot;
    this.connected = !bot;
    this.conn = null;
    this.m = motion({ x: 0, y: 0, z: 0 });
    this.x = 0; this.y = 0; this.z = 0;
    this.yaw = 0; this.pitch = 0;
    this.alive = false;
    this.hp = 100;
    this.weapon = "ar";
    this.ammo = WEAPON_TABLE.ar.mag;
    this.reserve = WEAPON_TABLE.ar.reserve;
    this.kills = 0; this.deaths = 0; this.score = 0;
    this.respawnAt = 0;
    this.reloadEnd = 0;
    this.cooldownUntil = 0;
    this.meleeReady = 0;
    this.spawnProtectedUntil = 0;
    this.ack = 0;
    this.input = { seq: 0, forward: 0, right: 0, yaw: 0, pitch: 0, buttons: 0 };
    this.hasInput = false;
    this.m200Build = null;
    this.rpkBuild = null;
    this.uid = "";
    this.history = [];
    // 人机状态
    this.botState = {
      path: [], pathAt: 0, targetId: 0, nextShot: 0, strafe: 0, strafeAt: 0,
      waypoint: null, stuck: 0, lastX: 0, lastZ: 0, lastMoveAt: 0,
    };
  }
  get eyeY() { return this.y + (this.m.crouch ? 1.1 : 1.62); }
  movement() { return ["m200", "rpk"].includes(this.weapon) ? WEAPON_TABLE[this.weapon] : undefined; }
  dir(pitch = this.pitch, yaw = this.yaw) {
    const cp = Math.cos(pitch);
    return { x: -Math.sin(yaw) * cp, y: Math.sin(pitch), z: -Math.cos(yaw) * cp };
  }
  /** 记录最近 1.5 秒的位置，供射击滞后补偿回滚 */
  remember(tick) {
    const h = this.history;
    h.push({ tick, x: this.m.x, y: this.m.y, z: this.m.z, crouch: !!this.m.crouch });
    if (h.length > 96) h.shift();
  }

  writeSnapshot() {
    const m = this.m;
    return {
      id: this.id, ack: this.ack,
      x: m.x, y: m.y, z: m.z, vx: m.vx, vy: m.vy, vz: m.vz,
      yaw: this.yaw, pitch: this.pitch,
      hp: Math.max(0, Math.round(this.hp)),
      ammo: this.ammo, reserve: this.reserve,
      kills: this.kills, deaths: this.deaths, score: this.score,
      respawn: this.alive ? 0 : Math.max(0, Math.round(this.respawnAt - now())),
      reload: this.reloadEnd > now() ? Math.round(this.reloadEnd - now()) : 0,
      team: this.team,
      alive: this.alive,
      crouch: m.crouch,
      ground: m.ground,
      connected: this.connected,
      protected: this.alive && now() < this.spawnProtectedUntil,
      jumpHeld: m.jumpHeld,
      bot: this.bot,
      sliding: m.sliding,
      weapon: this.weapon,
      slideCooldown: m.slideCooldown || 0,
      cooldown: Math.max(0, Math.round(this.cooldownUntil - now())),
      slideTime: m.slideTime || 0,
    };
  }
}

/* ─────────────────────────── 房间 ─────────────────────────── */

export class Room {
  constructor(server, { id, mapId, mapData, modeId = "tdm", difficulty = "regular", startPolicy = "automatic" }) {
    this.server = server;
    this.id = id;
    this.mapId = mapId;
    this.mapVersion = mapData.version;
    this.mapName = mapData.payload.name;
    this.clientScene = mapData.payload.clientScene || "gltf";
    this.modeId = modeId;
    this.modeName = "团队死斗";
    this.difficulty = DIFFICULTY[difficulty] ? difficulty : "regular";
    this.startPolicy = startPolicy;
    this.mapData = mapData;
    this.world = new World(
      [...mapData.colliders, ...mapData.glass.map((g) => Room.glassCollider(g))],
      mapData.bounds,
    );
    this.nav = mapData.nodes;
    this.spawns = mapData.spawns;
    this.spawnCursor = [0, 0];
    this.actors = new Map();
    this.phase = "lobby";
    this.scores = [0, 0];
    this.winner = -1;
    this.tick = 0;
    this.matchStart = 0;
    this.phaseEnd = 0;
    this.hostId = 0;
    this.snapshot = new SnapshotWriter(CAPACITY);
    this.roomDirty = true;
    this.lastRoomSend = 0;
    this.timer = null;
    this.started = false;
  }

  // 与 site/client/glass.js 的 glassCollider 逐字一致：
  // axis 0 是沿 X 排布的窗格，axis 2 是沿 Z 排布的窗格；厚 7cm，挡人不挡子弹。
  static glassCollider(p) {
    return {
      min: p.axis === 0 ? [p.pos - 0.035, p.y0, p.a0] : [p.a0, p.y0, p.pos - 0.035],
      max: p.axis === 0 ? [p.pos + 0.035, p.y1, p.a1] : [p.a1, p.y1, p.pos + 0.035],
      noMove: false, noRay: true, surf: "glass", paneId: p.id,
    };
  }

  /** 全部完好的窗格遮罩（base64，每格 1 bit） */
  glassState() {
    const panes = this.mapData.glass.map((p) => {
      const bytes = new Uint8Array(Math.ceil((p.nx * p.ny) / 8));
      return { id: p.id, broken: false, mask: Buffer.from(bytes).toString("base64") };
    });
    return { revision: 1, panes };
  }

  /* ───── 生命周期 ───── */

  start() {
    if (this.started) return;
    this.started = true;
    this.ensureBots();
    let last = now();
    this.timer = setInterval(() => {
      const t = now();
      let dt = (t - last) / 1000;
      last = t;
      if (dt > 0.25) dt = 0.25;
      this.acc = (this.acc || 0) + dt;
      let steps = 0;
      while (this.acc >= TICK && steps < 8) { this.step(); this.acc -= TICK; steps++; }
      if (steps === 8) this.acc = 0;
      const phase = this.phase;
      if ((phase === "lobby" || phase === "over") && this.autoStart()) { /* 自动开战 */ }
    }, 1000 / 60);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.started = false;
  }

  autoStart() {
    if (this.phase !== "lobby" && this.phase !== "over") return false;
    if (!FILL_BOTS && this.humanCount() < 2) return false;
    if (this.phase === "over" && now() < this.phaseEnd) return false;
    if (this.startPolicy !== "automatic") {
      // host 模式下，也只有房主在场才自动开
      const host = this.actors.get(this.hostId);
      if (!host) return false;
    }
    if (!this.humanCount()) return false;
    this.beginCountdown();
    return true;
  }

  beginCountdown() {
    if (this.phase === "countdown" || this.phase === "live") return;
    this.phase = "countdown";
    this.phaseEnd = now() + COUNTDOWN_MS;
    this.scores = [0, 0];
    this.winner = -1;
    this.roomDirty = true;
    for (const actor of this.actors.values()) {
      actor.kills = 0; actor.deaths = 0; actor.score = 0;
      actor.alive = false;
      actor.respawnAt = 0;
    }
    this.broadcastEvent({ type: "round-start" });
    this.sendRoom(true);
  }

  beginLive() {
    this.phase = "live";
    this.matchStart = now();
    this.phaseEnd = this.matchStart + MATCH_MS;
    this.roomDirty = true;
    for (const actor of this.actors.values()) this.spawn(actor);
    this.broadcastEvent({ type: "round-start" });
    this.sendRoom(true);
  }

  endMatch(winner) {
    if (this.phase === "over") return;
    this.phase = "over";
    this.winner = winner;
    this.phaseEnd = now() + OVER_MS;
    this.roomDirty = true;
    this.broadcastEvent({ type: "round-end", winner, scores: [...this.scores] });
    this.sendRoom(true);
  }

  humanCount() {
    let n = 0;
    for (const a of this.actors.values()) if (!a.bot) n++;
    return n;
  }

  joinable() {
    return this.humanCount() < CAPACITY && this.server.rooms.has(this.id);
  }

  summary() {
    const humans = this.humanCount();
    let bots = 0;
    for (const a of this.actors.values()) if (a.bot) bots++;
    const host = this.actors.get(this.hostId);
    return {
      room: this.id,
      hostName: host?.name || "房主",
      mapId: this.mapId,
      mapName: this.mapName,
      modeId: this.modeId,
      modeName: this.modeName,
      phase: this.phase,
      startPolicy: this.startPolicy,
      humans,
      bots,
      capacity: CAPACITY,
      joinable: this.joinable(),
      difficulty: this.difficulty,
      fillBots: FILL_BOTS,
    };
  }

  roomState() {
    return {
      type: "room",
      room: this.id,
      host: this.hostId,
      hostName: this.actors.get(this.hostId)?.name || "房主",
      phase: this.phase,
      mapId: this.mapId,
      mapVersion: this.mapVersion,
      mapName: this.mapName,
      clientScene: this.clientScene,
      modeId: this.modeId,
      modeName: this.modeName,
      modeAdapter: "teams",
      scoreLimit: SCORE_LIMIT,
      scores: [...this.scores],
      winner: this.winner,
      capacity: CAPACITY,
      teamCount: TEAMS,
      teamSize: TEAM_SIZE,
      difficulty: this.difficulty,
      round: 0,
      glass: this._glass || (this._glass = this.glassState()),
      players: [...this.actors.values()]
        .sort((a, b) => a.team - b.team || a.id - b.id)
        .map((a) => ({
          id: a.id, name: a.name, team: a.team, bot: a.bot,
          connected: a.connected, alive: a.alive,
          kills: a.kills, deaths: a.deaths, score: a.score,
        })),
    };
  }

  /* ───── 玩家进出 ───── */

  addPlayer(conn, hello) {
    const team = this.balanceTeam();
    const actor = new Actor(this, { id: nextId++, name: hello.name || "干员", team });
    actor.conn = conn;
    actor.uid = typeof hello.uid === "string" ? hello.uid : "";
    actor.m200Build = hello.m200Build ?? null;
    actor.rpkBuild = hello.rpkBuild ?? null;
    conn.actor = actor;
    this.actors.set(actor.id, actor);
    if (!this.hostId) this.hostId = actor.id;
    this.rebalanceBots();
    this.spawn(actor);
    if (this.phase === "live") {
      actor.alive = true;
      actor.spawnProtectedUntil = now() + PROTECT_MS;
    }
    this.roomDirty = true;
    this.sendRoom(true);
    this.server.broadcastDirectory();
    return actor;
  }

  removePlayer(actor) {
    if (this.phase === "live" && this.humanCount() > 1) {
      // 对局中掉线：位置留给「人机代打」，跟官方一致
      actor.connected = false;
      actor.bot = true;
      actor.conn = null;
      actor.name = actor.name + "·BOT";
      this.roomDirty = true;
      this.sendRoom(true);
      return;
    }
    this.actors.delete(actor.id);
    if (this.hostId === actor.id) {
      this.hostId = 0;
      for (const a of this.actors.values()) if (!a.bot) { this.hostId = a.id; break; }
    }
    this.rebalanceBots();
    this.roomDirty = true;
    this.sendRoom(true);
    this.server.broadcastDirectory();
    if (this.humanCount() === 0) {
      // 没人了：房间连同人机一起解散
      this.stop();
      for (const a of this.actors.values()) a.conn = null;
      this.actors.clear();
      this.server.rooms.delete(this.id);
      this.server.broadcastDirectory();
    }
  }

  /** 随时改名：清掉控制字符，限 1~16 字，重名加序号 */
  rename(actor, raw) {
    const clean = String(raw ?? "").replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim().slice(0, 16);
    if (!clean) throw Error("名字不能为空。");
    actor.name = this.uniqueName(clean, actor.id);
    this.roomDirty = true;
    this.sendRoom(true);
    return actor.name;
  }

  uniqueName(base, selfId) {
    const taken = new Set();
    for (const a of this.actors.values()) if (a.id !== selfId) taken.add(a.name);
    if (!taken.has(base)) return base;
    for (let i = 2; i < 100; i++) {
      const candidate = base.length > 12 ? base.slice(0, 12) + i : base + i;
      if (!taken.has(candidate)) return candidate;
    }
    return base;
  }

  balanceTeam() {
    const counts = [0, 0];
    for (const a of this.actors.values()) if (!a.bot) counts[a.team]++;
    return counts[0] <= counts[1] ? 0 : 1;
  }

  /** 保持 5v5：人不够用人机补（局域网模式整段跳过） */
  rebalanceBots() {
    if (!FILL_BOTS) return;
    const humans = [...this.actors.values()].filter((a) => !a.bot);
    const need = CAPACITY - humans.length;
    const bots = [...this.actors.values()].filter((a) => a.bot && a.connected === false && !a.conn);
    let extra = need - bots.length;
    while (extra > 0) {
      const team = this.balanceBotTeam();
      const bot = new Actor(this, { id: nextId++, name: this.botName(), team, bot: true });
      this.actors.set(bot.id, bot);
      if (this.phase === "live") this.spawn(bot);
      extra--;
    }
    while (extra < 0) {
      // 多余的人机：踢掉没在代打的那个
      const victim = bots.pop();
      if (!victim) break;
      this.actors.delete(victim.id);
      extra++;
    }
  }

  balanceBotTeam() {
    const counts = [0, 0];
    for (const a of this.actors.values()) counts[a.team]++;
    return counts[0] <= counts[1] ? 0 : 1;
  }

  ensureBots() { this.rebalanceBots(); }

  botName() {
    const names = ["游隼", "白鸦", "夜莺", "灰烬", "铁砧", "长明", "霜刃", "赤砂", "静默", "渡鸦"];
    const used = new Set([...this.actors.values()].map((a) => a.name));
    for (const n of names) if (!used.has(n)) return n;
    return "干员" + Math.floor(Math.random() * 900 + 100);
  }

  spawn(actor) {
    const teamSpawns = this.spawns.filter((s) => s.team === actor.team);
    const pool = teamSpawns.length ? teamSpawns : this.spawns;
    if (!pool.length) {
      actor.alive = true; actor.hp = 100;
      return;
    }
    // 挑离敌人最远的出生点
    let best = pool[0], bestScore = -Infinity;
    for (const s of pool) {
      let nearest = Infinity;
      for (const other of this.actors.values()) {
        if (!other.alive || other.team === actor.team) continue;
        nearest = Math.min(nearest, Math.hypot(other.x - s.x, other.z - s.z));
      }
      const score = nearest - Math.random() * 3;
      if (score > bestScore) { bestScore = score; best = s; }
    }
    const m = actor.m;
    m.x = best.x; m.y = best.y; m.z = best.z;
    m.vx = 0; m.vy = 0; m.vz = 0;
    m.ground = true; m.crouch = false; m.sliding = false;
    m.slideTime = 0; m.slideCooldown = 0; m.jumpHeld = false;
    m.slideHeld = false; m.crouchHeld = false;
    actor.x = m.x; actor.y = m.y; actor.z = m.z;
    actor.yaw = Number.isFinite(best.yaw) ? best.yaw : 0;
    actor.pitch = 0;
    actor.alive = true;
    actor.hp = 100;
    const def = WEAPON_TABLE[actor.weapon] || WEAPON_TABLE.ar;
    actor.ammo = def.mag;
    actor.reserve = def.reserve;
    actor.reloadEnd = 0;
    actor.cooldownUntil = 0;
    actor.respawnAt = 0;
    actor.spawnProtectedUntil = now() + PROTECT_MS;
    actor.ack = actor.input.seq;
    if (actor.conn) actor.conn.sendJSON({ type: "spawn", id: actor.id, x: m.x, y: m.y, z: m.z, yaw: actor.yaw });
  }

  /* ───── 模拟 ───── */

  step() {
    this.tick++;
    const t = now();
    if (this.phase === "countdown" && t >= this.phaseEnd) this.beginLive();
    else if (this.phase === "live" && t >= this.phaseEnd) this.endMatch(this.scores[0] === this.scores[1] ? -1 : this.scores[0] > this.scores[1] ? 0 : 1);
    else if (this.phase === "over" && t >= this.phaseEnd) {
      this.phase = "lobby";
      this.roomDirty = true;
      this.sendRoom(true);
    }

    if (this.phase === "live") {
      for (const actor of this.actors.values()) {
        if (!actor.alive) {
          if (actor.respawnAt && t >= actor.respawnAt) this.spawn(actor);
          continue;
        }
        if (actor.reloadEnd && t >= actor.reloadEnd) this.finishReload(actor);
        if (actor.bot) this.stepBot(actor, t);
        else this.stepHuman(actor);
      }
    }
    for (const actor of this.actors.values()) actor.remember(this.tick);
    if (this.tick % SNAPSHOT_EVERY === 0) this.sendSnapshot();
    if (this.roomDirty && t - this.lastRoomSend > 250) this.sendRoom(false);
  }

  stepHuman(actor) {
    const input = actor.hasInput ? actor.input : { seq: actor.input.seq, forward: 0, right: 0, yaw: actor.yaw, pitch: actor.pitch, buttons: 0 };
    actor.ack = input.seq >>> 0;
    actor.yaw = input.yaw;
    actor.pitch = input.pitch;
    this.world.move(actor.m, input, actor.movement());
    actor.x = actor.m.x; actor.y = actor.m.y; actor.z = actor.m.z;
    if (actor.m.y < -20) this.spawn(actor);
  }

  stepBot(actor, t) {
    const st = actor.botState;
    const skill = DIFFICULTY[this.difficulty] || DIFFICULTY.regular;
    const enemies = [...this.actors.values()].filter((a) => a.alive && a.team !== actor.team);
    if (!enemies.length) return;

    // 选目标：优先视线内最近
    let target = null, bestDist = Infinity, visible = false;
    for (const e of enemies) {
      const d = Math.hypot(e.x - actor.x, e.y - actor.y, e.z - actor.z);
      if (d > 90) continue;
      const seen = lineOfSight(this.world, { x: actor.x, y: actor.eyeY, z: actor.z }, { x: e.x, y: e.y + 1.3, z: e.z });
      const score = d - (seen ? 40 : 0);
      if (score < bestDist) { bestDist = score; target = e; visible = seen; }
    }
    if (!target) target = enemies[0];

    const dx = target.x - actor.x, dy = (target.y + 1.3) - actor.eyeY, dz = target.z - actor.z;
    const dist = Math.hypot(dx, dy, dz) || 1;
    const wantYaw = Math.atan2(-dx, -dz);
    const wantPitch = Math.asin(clamp(dy / dist, -1, 1));

    // 转身速度受限
    const turn = skill.aimSpeed * STEP;
    let dYaw = ((wantYaw - actor.yaw + Math.PI * 3) % (Math.PI * 2)) - Math.PI;
    actor.yaw += clamp(dYaw, -turn, turn);
    actor.pitch += clamp(wantPitch - actor.pitch, -turn, turn);

    // 移动：看不见就沿导航图推进，看得见就保持距离+侧移
    let forward = 0, right = 0, buttons = 0;
    if (visible && dist < 32) {
      if (t > st.strafeAt) { st.strafe = Math.random() < 0.5 ? -1 : 1; st.strafeAt = t + 600 + Math.random() * 900; }
      right = st.strafe * skill.moveBias;
      forward = dist > 16 ? 0.7 : dist < 6 ? -0.5 : 0;
      if (actor.m.ground && Math.random() < 0.002) buttons |= JUMP;
      buttons |= (Math.random() < 0.02 ? CROUCH : 0);
    } else {
      const path = this.botPath(actor, target, t);
      if (path) {
        const pdx = path.x - actor.x, pdz = path.z - actor.z;
        const pdist = Math.hypot(pdx, pdz);
        if (pdist < 1.1) { st.waypoint = null; }
        actor.yaw = Math.atan2(-pdx, -pdz);
        forward = 1;
        buttons |= SPRINT;
        if (actor.m.ground && pdist > 2 && Math.random() < 0.004) buttons |= JUMP;
      } else {
        actor.yaw = wantYaw;
        forward = 1;
        buttons |= SPRINT;
      }
    }

    // 卡住处理
    if (t - st.lastMoveAt > 700) {
      if (Math.hypot(actor.x - st.lastX, actor.z - st.lastZ) < 0.25) {
        st.path = [];
        st.waypoint = null;
        buttons |= JUMP;
        right = (Math.random() < 0.5 ? -1 : 1);
      }
      st.lastX = actor.x; st.lastZ = actor.z; st.lastMoveAt = t;
    }

    const input = { seq: (st.seq = (st.seq || 0) + 1), forward, right, yaw: actor.yaw, pitch: actor.pitch, buttons };
    this.world.move(actor.m, input, actor.movement());
    actor.x = actor.m.x; actor.y = actor.m.y; actor.z = actor.m.z;
    if (actor.m.y < -20) this.spawn(actor);

    // 开火
    if (visible && dist < 60 && t > st.nextShot) {
      const def = WEAPON_TABLE[actor.weapon];
      const aimError = skill.spread * (dist / 10 + 1);
      const okAngle = Math.abs(dYaw) < 0.18 + aimError;
      if (okAngle && actor.ammo > 0 && t > actor.cooldownUntil) {
        const jitter = () => (Math.random() - 0.5) * aimError;
        const shotYaw = actor.yaw + jitter();
        const shotPitch = actor.pitch + jitter();
        this.fire(actor, shotYaw, shotPitch, t);
        st.nextShot = t + (60000 / def.rpm) * (1 / skill.fireGate) * (0.9 + Math.random() * 0.35);
      } else if (actor.ammo === 0 && !actor.reloadEnd) {
        this.startReload(actor, t);
      }
    }
    if (actor.ammo === 0 && !actor.reloadEnd) this.startReload(actor, t);
  }

  botPath(actor, target, t) {
    const st = actor.botState;
    if (t - st.pathAt > 900 || !st.path.length) {
      st.pathAt = t;
      st.path = this.navPath(actor, { x: target.x, y: target.y, z: target.z });
      st.waypoint = 0;
    }
    if (!st.path || !st.path.length) return null;
    while (st.waypoint < st.path.length) {
      const node = st.path[st.waypoint];
      if (Math.hypot(node.x - actor.x, node.z - actor.z) < 1.2) { st.waypoint++; continue; }
      return node;
    }
    return null;
  }

  nearestNode(p) {
    let best = null, bestD = Infinity;
    for (const n of this.nav) {
      const d = (n.pos[0] - p.x) ** 2 + (n.pos[2] - p.z) ** 2;
      if (d < bestD) { bestD = d; best = n; }
    }
    return best;
  }

  navPath(from, to) {
    const nodes = this.nav;
    if (!nodes.length) return [];
    const a = this.nearestNode(from), b = this.nearestNode(to);
    if (!a || !b) return [];
    const start = nodes.indexOf(a), goal = nodes.indexOf(b);
    if (start < 0 || goal < 0) return [];
    const prev = new Int32Array(nodes.length).fill(-1);
    const seen = new Uint8Array(nodes.length);
    const queue = [start];
    seen[start] = 1;
    let head = 0, found = false, guard = 0;
    while (head < queue.length && guard++ < 20000) {
      const cur = queue[head++];
      if (cur === goal) { found = true; break; }
      for (const link of nodes[cur].links || []) {
        if (link < 0 || link >= nodes.length || seen[link]) continue;
        seen[link] = 1;
        prev[link] = cur;
        queue.push(link);
      }
    }
    if (!found) return [];
    const out = [];
    let cur = goal;
    while (cur !== start && cur >= 0) {
      const p = nodes[cur].pos;
      out.push({ x: p[0], y: p[1], z: p[2] });
      cur = prev[cur];
    }
    out.reverse();
    return out;
  }

  /* ───── 战斗 ───── */

  startReload(actor, t = now()) {
    const def = WEAPON_TABLE[actor.weapon] || WEAPON_TABLE.ar;
    if (actor.ammo >= def.mag || actor.reserve <= 0) return;
    actor.reloadEnd = t + def.reload;
  }

  finishReload(actor) {
    const def = WEAPON_TABLE[actor.weapon] || WEAPON_TABLE.ar;
    const need = def.mag - actor.ammo;
    const take = Math.min(need, actor.reserve);
    actor.ammo += take;
    actor.reserve -= take;
    actor.reloadEnd = 0;
  }

  /**
   * 滞后补偿：客户端 shot 命令带的是「它当时看到的服务端 tick」，
   * 把敌人位置回滚到那个 tick 再判定命中，才不会出现「明明打中了却没伤害」。
   */
  rewindTo(viewTick) {
    const limit = 30; // 最多回滚 30 tick ≈ 0.5 s
    if (!viewTick) return null;
    const vt = Math.max(this.tick - limit, Math.min(this.tick, Math.round(viewTick)));
    const saved = [];
    for (const a of this.actors.values()) {
      const h = a.history;
      if (!h.length) continue;
      let pick = h[0];
      for (let i = h.length - 1; i >= 0; i--) if (h[i].tick <= vt) { pick = h[i]; break; }
      saved.push({ a, x: a.x, y: a.y, z: a.z, crouch: !!a.m.crouch });
      a.x = pick.x; a.y = pick.y; a.z = pick.z; a.m.crouch = pick.crouch;
    }
    return () => {
      for (const s of saved) { s.a.x = s.x; s.a.y = s.y; s.a.z = s.z; s.a.m.crouch = s.crouch; }
    };
  }

  fire(actor, yaw, pitch, t, viewTick = 0) {
    const def = WEAPON_TABLE[actor.weapon];
    if (!def) return;
    if (actor.ammo <= 0) { this.startReload(actor, t); return; }
    actor.ammo--;
    actor.cooldownUntil = Math.max(actor.cooldownUntil, t + 60000 / def.rpm);
    const origin = { x: actor.x, y: actor.eyeY, z: actor.z };
    const enemies = [...this.actors.values()].filter((a) => a.id !== actor.id && a.team !== actor.team);
    const allies = [...this.actors.values()].filter((a) => a.id !== actor.id);
    const pellets = def.pellets || 1;
    const restore = this.rewindTo(viewTick);
    for (let i = 0; i < pellets; i++) {
      const spread = pellets > 1 ? 0.055 : 0.006;
      const sy = yaw + (Math.random() - 0.5) * spread;
      const sp = pitch + (Math.random() - 0.5) * spread;
      const cp = Math.cos(sp);
      const dir = { x: -Math.sin(sy) * cp, y: Math.sin(sp), z: -Math.cos(sy) * cp };
      const wall = this.world.raycast(origin, dir, def.range[1] + 10);
      const limit = Math.min(def.range[1] + 10, wall ? wall.distance : Infinity);
      const hit = raycastActors(origin, dir, limit, enemies);
      if (!hit) continue;
      if (hit.actor.spawnProtectedUntil > t) continue;
      const base = damageAt(def, hit.distance) * (hit.head ? def.head : 1);
      this.applyDamage(actor, hit.actor, base, hit.head, def, t);
    }
    if (restore) restore();
    this.broadcastEvent({
      type: "shot", id: actor.id, weapon: actor.weapon,
      x: origin.x, y: origin.y, z: origin.z,
      dx: -Math.sin(yaw) * Math.cos(pitch), dy: Math.sin(pitch), dz: -Math.cos(yaw) * Math.cos(pitch),
    }, actor.id);
    void allies;
  }

  melee(actor, yaw, pitch, t, viewTick = 0) {
    if (t < actor.meleeReady) return;
    actor.meleeReady = t + MELEE_COOLDOWN;
    const restore = this.rewindTo(viewTick);
    const origin = { x: actor.x, y: actor.eyeY, z: actor.z };
    const cp = Math.cos(pitch);
    const dir = { x: -Math.sin(yaw) * cp, y: Math.sin(pitch), z: -Math.cos(yaw) * cp };
    const enemies = [...this.actors.values()].filter((a) => a.id !== actor.id && a.team !== actor.team);
    const hit = raycastActors(origin, dir, MELEE.range, enemies);
    if (restore) restore();
    if (hit && hit.actor.spawnProtectedUntil < t)
      this.applyDamage(actor, hit.actor, MELEE.damage, false, { id: "melee" }, t);
  }

  applyDamage(attacker, victim, amount, head, def, t) {
    if (!victim.alive || this.phase !== "live") return;
    victim.hp -= amount;
    this.sendEvent(victim, {
      type: "damage", id: victim.id, attacker: attacker.id, amount: Math.round(amount),
      hp: Math.max(0, Math.round(victim.hp)), head, weapon: def.id,
    });
    this.sendEvent(attacker, {
      type: "damage", id: victim.id, attacker: attacker.id, amount: Math.round(amount),
      hp: Math.max(0, Math.round(victim.hp)), head, weapon: def.id,
    });
    for (const other of this.actors.values()) {
      if (other === victim || other === attacker || !other.conn) continue;
      this.sendEvent(other, {
        type: "damage", id: victim.id, attacker: attacker.id, amount: Math.round(amount),
        hp: Math.max(0, Math.round(victim.hp)), head, weapon: def.id,
      });
    }
    if (victim.hp <= 0) this.kill(attacker, victim, def.id, head, t);
  }

  kill(killer, victim, weapon, head, t) {
    victim.alive = false;
    victim.hp = 0;
    victim.deaths++;
    victim.respawnAt = t + RESPAWN_MS;
    if (killer && killer.id !== victim.id && killer.team !== victim.team) {
      killer.kills++;
      killer.score += 100;
      this.scores[killer.team]++;
    }
    this.broadcastEvent({ type: "kill", killer: killer.id, victim: victim.id, weapon, head });
    this.roomDirty = true;
    const limit = SCORE_LIMIT;
    if (this.scores[0] >= limit || this.scores[1] >= limit)
      this.endMatch(this.scores[0] > this.scores[1] ? 0 : 1);
  }

  /* ───── 输出 ───── */

  sendSnapshot() {
    const t = now();
    const players = [];
    for (const actor of this.actors.values()) players.push(actor.writeSnapshot());
    players.sort((a, b) => a.id - b.id);
    const data = this.snapshot.write({
      tick: this.tick,
      time: this.matchStart ? Math.round(t - this.matchStart) : 0,
      phase: this.phase,
      scores: this.scores,
      remaining:
        this.phase === "countdown" ? Math.max(0, Math.round(this.phaseEnd - t))
          : this.phase === "live" ? Math.max(0, Math.round(this.phaseEnd - t))
            : this.phase === "over" ? 0 : 0,
      winner: this.winner,
      players,
    });
    if (!data) return;
    for (const actor of this.actors.values()) {
      if (!actor.conn) continue;
      actor.conn.sendBinary(data);
    }
    void t;
  }

  sendRoom(force) {
    if (!force && now() - this.lastRoomSend < 250) return;
    this.lastRoomSend = now();
    this.roomDirty = false;
    const state = this.roomState();
    for (const actor of this.actors.values()) if (actor.conn) actor.conn.sendJSON(state);
  }

  sendEvent(actor, event) {
    if (actor.conn) actor.conn.sendJSON(event);
  }

  broadcastEvent(event, exceptId = 0) {
    for (const actor of this.actors.values()) {
      if (actor.id === exceptId || !actor.conn) continue;
      actor.conn.sendJSON(event);
    }
  }
}

export const ROOM_CONFIG = {
  CAPACITY, TEAMS, TEAM_SIZE, SCORE_LIMIT, COUNTDOWN_MS, RESPAWN_MS, MATCH_MS, TICK,
};
export { Actor, randomRoom, DIFFICULTY };
