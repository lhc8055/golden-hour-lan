#!/usr/bin/env node
// 房态字段契约检查：客户端 prepareRoomAdapters 之类的代码，会用 room 里的字段
// 去和 /api/catalog 匹配；少一个字段就是「当前客户端不支持该房间的地图或模式」。
// 这个脚本直接从 pvp.js 源码里把用到的字段名抠出来，再和服务端真发出来的 room 对比。
//
// 这条用例就是为了盯住 clientScene 这种「服务端忘了发、客户端直接拒绝进房」的坑。
import { readFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WS = process.env.WS || "ws://127.0.0.1:8090/api/socket";
const HTTP = process.env.HTTP || "http://127.0.0.1:8090";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let bad = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "  ✓" : "  ✗"} ${name}${extra ? " — " + extra : ""}`);
  if (!ok) bad++;
};

/** 从 pvp.js 里抠出 prepareRoomAdapters 用到的 value.* 字段 */
async function requiredFields() {
  const src = await readFile(join(ROOT, "site", "client", "pvp.js"), "utf8");
  const start = src.indexOf("async function prepareRoomAdapters");
  const end = src.indexOf("function setupRoomWorld", start);
  const body = src.slice(start, end > start ? end : start + 4000);
  const fields = new Set();
  for (const m of body.matchAll(/\bvalue\.([a-zA-Z_$][\w$]*)/g)) fields.add(m[1]);
  // 另外几处渲染/入场逻辑也用 room 字段，一并列进来
  for (const extra of ["mapId", "mapVersion", "modeId", "modeAdapter", "phase", "players", "scores"])
    fields.add(extra);
  return [...fields].sort();
}

class Client {
  constructor(name) { this.name = name; this.id = 0; this.room = null; this.errors = []; }
  async connect() {
    this.ws = new WebSocket(WS, "gh-pvp-v1");
    this.ws.binaryType = "arraybuffer";
    this.ws.addEventListener("message", (ev) => {
      if (typeof ev.data !== "string") return;
      for (const line of ev.data.split("\n")) {
        if (!line.trim()) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.type === "welcome") this.id = m.id;
        else if (m.type === "room") this.room = m;
        else if (m.type === "error") this.errors.push(m.message);
      }
    });
    await new Promise((res, rej) => {
      this.ws.addEventListener("open", res, { once: true });
      this.ws.addEventListener("error", rej, { once: true });
    });
  }
  send(m) { this.ws.send(JSON.stringify(m)); }
  async until(fn, ms = 8000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (fn(this)) return true; await wait(100); }
    return false;
  }
  close() { try { this.ws.close(); } catch {} }
}

const fields = await requiredFields();
console.log(`客户端需要的房态字段（从 pvp.js 抠出来的）：${fields.join(", ")}\n`);

const catalog = await (await fetch(`${HTTP}/api/catalog`)).json();
const rooms = [];

for (const map of catalog.maps) {
  const c = new Client("检查员");
  await c.connect();
  c.send({ type: "hello", name: "检查员", create: true, mapId: map.id, modeId: "tdm", weaponProtocol: 2 });
  await c.until((x) => x.room && x.room.mapId);
  rooms.push({ map, room: c.room, client: c });
}

for (const { map, room, client } of rooms) {
  const missing = fields.filter((f) => room?.[f] === undefined);
  check(`${map.id}: 房态字段齐全`, missing.length === 0, missing.length ? "缺 " + missing.join(",") : `map=${room?.mapId}@${room?.mapVersion} scene=${room?.clientScene}`);
  check(`${map.id}: clientScene 与 catalog 一致`, room?.clientScene === map.clientScene, `${room?.clientScene} vs ${map.clientScene}`);
  check(`${map.id}: mapId/version 与 catalog 一致`, room?.mapId === map.id && room?.mapVersion === map.version);
  const mode = catalog.modes.find((m) => m.id === room?.modeId);
  check(`${map.id}: modeAdapter 能在 catalog 里找到`, !!mode && mode.clientAdapter === room?.modeAdapter,
    `${room?.modeAdapter} vs ${mode?.clientAdapter}`);
}

// 地图接口也要带客户端做适配器比对用的字段
for (const map of catalog.maps) {
  const data = await (await fetch(`${HTTP}/api/maps/${map.id}?v=${map.version}`)).json();
  const ok = data.clientScene === map.clientScene &&
    (map.sceneAsset ? data.sceneAsset === map.sceneAsset && data.sceneSHA256 === map.sceneSHA256 : true);
  check(`${map.id}: /api/maps 的 clientScene/scene 与 catalog 对齐`, ok,
    `${data.clientScene} scene=${data.sceneAsset ? "有" : "无"}`);
}

// 客户端还要满足：地图支持该模式 + 场景/模式适配器都注册过 + 过滤后的目录仍含默认图
{
  const adapters = await readFile(join(ROOT, "site", "client", "content-adapters.js"), "utf8");
  const scenes = new Set([...adapters.matchAll(/registerMapScene\(\s*["']([\w-]+)["']/g)].map((m) => m[1]));
  const modes = new Set([...adapters.matchAll(/registerModeAdapter\(\s*["']([\w-]+)["']/g)].map((m) => m[1]));
  console.log(`\n已注册的场景适配器: ${[...scenes].join(",")} | 模式适配器: ${[...modes].join(",")}`);
  for (const map of catalog.maps) {
    check(`${map.id}: 场景适配器已注册`, scenes.has(map.clientScene), map.clientScene);
    check(`${map.id}: 支持 tdm`, (map.modes || []).includes("tdm"));
  }
  for (const mode of catalog.modes) check(`模式 ${mode.id}: 适配器已注册`, modes.has(mode.clientAdapter), mode.clientAdapter);
  const fallback = catalog.maps.find((m) => m.id === catalog.defaultMap && m.modes.includes(catalog.defaultMode));
  check("默认地图/模式在过滤后仍然可用", !!fallback && scenes.has(fallback.clientScene),
    `${catalog.defaultMap}/${catalog.defaultMode}`);
}

for (const { client } of rooms) client.close();
await wait(300);
console.log(bad ? `\n❌ ${bad} 项未通过` : "\n✅ 房态字段契约全部通过（客户端能认这个房间）");
process.exit(bad ? 1 : 0);
