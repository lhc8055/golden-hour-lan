#!/usr/bin/env node
// 富江 · 落日时刻（Golden Hour）局域网复刻服务端
// 零依赖：静态站 + /api/*（config/catalog/maps/rooms/health）+ WebSocket 对局。
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import { join, normalize, extname, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { networkInterfaces } from "node:os";

import { WebSocketServer } from "./ws.mjs";
import { MapStore } from "./maps.mjs";
import { Room, randomRoom, ROOM_CONFIG } from "./game.mjs";
import { decodeInput } from "./protocol.mjs";
import { WEAPON_TABLE, WEAPON_SPECS } from "./weapons.mjs";

// 打包成单文件（esbuild CJS / SEA）后 import.meta.url 会不存在，这里兜住
const HERE = (() => {
  try { return dirname(fileURLToPath(import.meta.url)); } catch { return process.cwd(); }
})();
// 打包成单文件 exe 时，前端目录由启动器通过 GH_SITE 指过来
const SITE = process.env.GH_SITE || join(HERE, "..", "site");
const PORT = Number(process.env.PORT || 8090);
const MAX_PORT_TRIES = 12;
const HOST = process.env.HOST || "0.0.0.0";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".bin": "application/octet-stream",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
};

const maps = new MapStore(SITE);
const rooms = new Map();
const directoryClients = new Set();
const started = Date.now();
let catalogCache = null;

// Room 只需要这三个能力，别把 http.Server 塞进去
const gameServer = {
  rooms,
  maps,
  broadcastDirectory: () => broadcastDirectory(),
};

const json = (res, status, body) => {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": data.length,
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
  });
  res.end(data);
};

function broadcastDirectory() {
  if (!directoryClients.size) return;
  const list = [...rooms.values()].filter((r) => r.humanCount() > 0).map((r) => r.summary());
  const payload = `event: rooms\ndata: ${JSON.stringify({ type: "rooms", rooms: list })}\n\n`;
  for (const res of [...directoryClients]) {
    try { res.write(payload); } catch { directoryClients.delete(res); }
  }
}
setInterval(broadcastDirectory, 1500).unref();

async function catalog() {
  if (!catalogCache) catalogCache = await maps.catalog();
  return catalogCache;
}

async function createRoom({ mapId, modeId, difficulty, startPolicy }) {
  const cat = await catalog();
  const map = cat.maps.find((m) => m.id === mapId) || cat.maps.find((m) => m.id === cat.defaultMap) || cat.maps[0];
  if (!map) throw Error("服务器没有可用地图。");
  const mode = cat.modes.find((m) => m.id === modeId) || cat.modes[0];
  const data = await maps.mapData(map.id, map.version);
  let id;
  do { id = randomRoom(); } while (rooms.has(id));
  const room = new Room(gameServer, {
    id, mapId: map.id, mapData: data, modeId: mode.id,
    difficulty, startPolicy,
  });
  rooms.set(id, room);
  room.start();
  broadcastDirectory();
  return room;
}

async function pickRoom(preferredMapId, preferredModeId, difficulty, startPolicy) {
  const joinable = [...rooms.values()].filter((r) => r.joinable() && r.humanCount() > 0);
  if (joinable.length) {
    joinable.sort((a, b) => b.humanCount() - a.humanCount());
    const sameMap = joinable.find((r) => r.mapId === preferredMapId);
    return sameMap || joinable[0];
  }
  return createRoom({ mapId: preferredMapId, modeId: preferredModeId, difficulty, startPolicy });
}

/* ─────────────────────────── HTTP ─────────────────────────── */

async function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === "/" || rel === "") rel = "/index.html";
  const safe = normalize(rel).replace(/^(\.\.[/\\])+/, "");
  const file = join(SITE, safe);
  if (!file.startsWith(SITE + sep) && file !== join(SITE, "index.html")) return json(res, 403, { error: "forbidden" });
  let info;
  try { info = await stat(file); } catch { return json(res, 404, { error: "not found" }); }
  if (!info.isFile()) return json(res, 404, { error: "not found" });
  const ext = extname(file).toLowerCase();
  const big = info.size > 1024 * 1024;
  res.writeHead(200, {
    "content-type": MIME[ext] || "application/octet-stream",
    "content-length": info.size,
    "cache-control": big ? "public, max-age=31536000, immutable" : "no-cache",
    "accept-ranges": "bytes",
  });
  if (req.method === "HEAD") return res.end();
  createReadStream(file).pipe(res);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const path = url.pathname;
  try {
    if (path === "/api/config") {
      return json(res, 200, { websocket: true, preferredTransport: "websocket", protocol: 1, tickRate: 60, development: true });
    }
    if (path === "/api/health") {
      let players = 0;
      for (const r of rooms.values()) players += r.humanCount();
      return json(res, 200, {
        status: "ok", rooms: rooms.size, players,
        tick: [...rooms.values()].reduce((s, r) => s + r.tick, 0),
        tickRate: 60, transports: ["websocket"],
        uptime: Math.round((Date.now() - started) / 1000),
      });
    }
    if (path === "/api/catalog") return json(res, 200, await catalog());
    if (path.startsWith("/api/maps/")) {
      const id = path.slice("/api/maps/".length);
      const version = url.searchParams.get("v");
      const data = await maps.mapData(id, version);
      return json(res, 200, data.payload);
    }
    if (path === "/api/rooms/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
        "access-control-allow-origin": "*",
        "x-accel-buffering": "no",
      });
      res.write(": connected\n\n");
      directoryClients.add(res);
      broadcastDirectory();
      const keep = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 15000);
      keep.unref?.();
      req.on("close", () => { clearInterval(keep); directoryClients.delete(res); });
      return;
    }
    if (path.startsWith("/api/")) return json(res, 404, { error: "unknown api" });
    if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "method" });
    return await serveStatic(req, res, path);
  } catch (error) {
    json(res, 500, { error: String(error?.message || error) });
  }
});

/* ─────────────────────────── WebSocket 对局 ─────────────────────────── */

const wss = new WebSocketServer(server, { path: "/api/socket", protocol: "gh-pvp-v1" });

wss.on("connection", (conn) => {
  conn.actor = null;
  conn.room = null;
  conn.alive = true;
  let buffer = "";

  const fail = (message) => {
    try { conn.sendJSON({ type: "error", message }); } catch {}
    conn.close(1000, "error");
  };

  conn.on("close", () => {
    conn.alive = false;
    const actor = conn.actor;
    if (!actor) return;
    conn.actor = null;
    const room = actor.room;
    actor.conn = null;
    try { room.removePlayer(actor); } catch (error) { console.error("removePlayer:", error.message); }
    broadcastDirectory();
  });

  conn.on("message", async (text) => {
    buffer += text;
    if (buffer.length > 131072) return conn.close(1009, "flood");
    const dispatch = async (line) => {
      const clean = line.trim();
      if (!clean) return;
      let message;
      try { message = JSON.parse(clean); } catch { return; }
      if (!message || typeof message !== "object") return;
      try {
        await handle(message);
      } catch (error) {
        try { conn.sendJSON({ type: "error", message: String(error?.message || error) }); } catch {}
      }
    };
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      await dispatch(line);
    }
    // 浏览器 net.js 每帧自带换行；这里同时容忍不带换行的整帧 JSON。
    if (buffer.trim()) {
      const clean = buffer.trim();
      if (clean.startsWith("{") && clean.endsWith("}")) {
        buffer = "";
        await dispatch(clean);
      }
    }
  });

  conn.on("binary", (buf) => {
    const actor = conn.actor;
    if (!actor) return;
    const input = decodeInput(buf);
    if (!input) return;
    if (input.seq < actor.input.seq && actor.input.seq - input.seq < 0x7fffffff) return;
    actor.input = input;
    actor.hasInput = true;
  });

  async function handle(message) {
    switch (message.type) {
      case "hello": {
        if (conn.actor) throw Error("已经加入房间。");
        const name = typeof message.name === "string" && message.name.trim() ? message.name.trim() : "干员";
        const mapId = typeof message.mapId === "string" ? message.mapId : undefined;
        const modeId = typeof message.modeId === "string" ? message.modeId : undefined;
        const difficulty = ["recruit", "regular", "veteran"].includes(message.difficulty) ? message.difficulty : "regular";
        let room;
        if (message.room) {
          room = rooms.get(String(message.room).toUpperCase());
          if (!room) throw Error("房间不存在或已解散。");
          if (!room.joinable()) throw Error("房间已满。");
        } else if (message.create) {
          room = await createRoom({ mapId, modeId, difficulty, startPolicy: "host" });
        } else {
          room = await pickRoom(mapId, modeId, difficulty, "automatic");
        }
        const actor = room.addPlayer(conn, { ...message, name });
        conn.room = room;
        conn.sendJSON({
          type: "welcome",
          id: actor.id,
          room: room.id,
          resume: null,
          inputSeq: 0,
          weapons: WEAPON_SPECS,
          m200Build: actor.m200Build,
          rpkBuild: actor.rpkBuild,
          tickRate: 60,
        });
        room.sendRoom(true);
        broadcastDirectory();
        return;
      }
      case "ping":
        return conn.sendJSON({ type: "pong", nonce: message.nonce });
      case "leave":
        if (conn.actor) { conn.actor.room.removePlayer(conn.actor); conn.actor = null; }
        return conn.sendJSON({ type: "left" });
      default:
        break;
    }
    const actor = conn.actor;
    if (!actor) throw Error("尚未加入房间。");
    const room = actor.room;
    const t = performance.now();
    switch (message.type) {
      case "start": {
        // 房主随时能开；其他人只要房里已经有两个真人也能开（局域网不用等房主）
        if (actor.id === room.hostId || room.humanCount() >= 2) room.beginCountdown();
        return;
      }
      case "rename": {
        const applied = room.rename(actor, message.name);
        return conn.sendJSON({ type: "renamed", name: applied });
      }
      case "team": {
        const team = message.team | 0;
        if (room.phase === "live" || room.phase === "countdown") throw Error("对局进行中无法换边。");
        if (team !== 0 && team !== 1) return;
        actor.team = team;
        room.roomDirty = true;
        room.sendRoom(true);
        return;
      }
      case "loadout":
        actor.m200Build = message.m200Build ?? actor.m200Build;
        actor.rpkBuild = message.rpkBuild ?? actor.rpkBuild;
        return conn.sendJSON({
          type: "loadout", inputSeq: actor.input.seq, weapons: WEAPON_SPECS,
          m200Build: actor.m200Build, rpkBuild: actor.rpkBuild,
        });
      case "equip": {
        const id = String(message.weapon || "");
        if (!WEAPON_TABLE[id]) return;
        if (actor.weapon === id && actor.alive) return;
        actor.weapon = id;
        const def = WEAPON_TABLE[id];
        actor.ammo = def.mag;
        actor.reserve = def.reserve;
        actor.reloadEnd = 0;
        actor.cooldownUntil = 0;
        return;
      }
      case "reload":
        room.startReload(actor, t);
        return;
      case "melee":
        room.melee(actor, Number(message.yaw) || actor.yaw, Number(message.pitch) || actor.pitch, t, Number(message.tick) || 0);
        return;
      case "shot": {
        if (room.phase !== "live" || !actor.alive) return;
        const weapon = String(message.weapon || "");
        if (weapon !== actor.weapon) return;
        if (!WEAPON_TABLE[weapon]) return;
        if (t < actor.cooldownUntil) return;
        room.fire(actor, Number(message.yaw) || 0, Number(message.pitch) || 0, t, Number(message.tick) || 0);
        return;
      }
      default:
        return;
    }
  }
});

/* ─────────────────────────── 启动 ─────────────────────────── */

function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    for (const info of list || []) {
      if (info.family === "IPv4" && !info.internal) out.push({ name, address: info.address });
    }
  }
  return out;
}

function announce(port) {
  const ips = lanAddresses();
  const line = "─".repeat(58);
  const bots = process.env.GH_BOTS === "1" ? "自动补人机" : "无人机（纯真人）";
  console.log(`\n${line}`);
  console.log(`  富江 · 落日时刻 GOLDEN HOUR  局域网服`);
  console.log(line);
  console.log(`  本机   http://127.0.0.1:${port}/`);
  for (const { name, address } of ips) {
    console.log(`  局域网 http://${address}:${port}/      (${name})`);
  }
  console.log(`  WebSocket  ws://<地址>:${port}/api/socket  [gh-pvp-v1]`);
  console.log(`  容量 ${ROOM_CONFIG.CAPACITY} 人 / 房 · 先到 ${ROOM_CONFIG.SCORE_LIMIT} 分 · 60Hz · ${bots}`);
  console.log(line);
  console.log(`  同一个 WiFi / 同一台交换机下，其他电脑手机浏览器直接打开上面的局域网地址。`);
  console.log(`  房间随便开：谁都能点「创建房间」，房间不会有人机，进一个人就多一个人。`);
  console.log(`  改名：联机页「干员呼号」那一行直接点开改，随时生效。`);
  console.log(`${line}\n`);
}

// 暴露「真正监听在哪个端口」，桌面启动器直接 await 它，不用扫端口
let resolveListening;
export const whenListening = new Promise((resolve) => { resolveListening = resolve; });

function listenOn(port, attempt = 0) {
  server.once("error", (error) => {
    if (error && error.code === "EADDRINUSE" && attempt < MAX_PORT_TRIES) {
      listenOn(port + 1, attempt + 1);
      return;
    }
    console.error("服务启动失败：", error?.message || error);
    process.exitCode = 1;
  });
  server.listen(port, HOST, async () => {
    const actual = server.address()?.port || port;
    try { await catalog(); } catch (error) { console.error("地图目录加载失败：", error.message); }
    announce(actual);
    resolveListening?.(actual);
  });
}
listenOn(PORT);

process.on("uncaughtException", (error) => {
  console.error("[未捕获异常]", error?.stack || error);
});
process.on("unhandledRejection", (error) => {
  console.error("[未处理拒绝]", error?.stack || error);
});

process.on("SIGINT", () => {
  console.log("\n正在关闭…");
  for (const room of rooms.values()) room.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 800).unref();
});
