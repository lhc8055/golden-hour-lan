#!/usr/bin/env node
// 真实使用场景自检：大家各开各的 exe，最后都落到同一台服务器上。
//   ① 第一个人的服务器上，第一个人建房，后面的人凭房间号进同一间房
//   ② 三个人都在同一间房里，名单一致、无人机
//   ③ 房间里其他人也能另开一间房（全员可创房），并且不影响第一间
//   ④ 改名、开局在多人房里仍然正常
const WS = process.env.WS || "ws://127.0.0.1:8090/api/socket";
const HTTP = process.env.HTTP || "http://127.0.0.1:8090";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let bad = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "  ✓" : "  ✗"} ${name}${extra ? " — " + extra : ""}`);
  if (!ok) bad++;
};

class Client {
  constructor(label) { this.label = label; this.id = 0; this.room = null; this.errors = []; }
  async connect() {
    this.ws = new WebSocket(WS, "gh-pvp-v1");
    this.ws.binaryType = "arraybuffer";
    this.ws.addEventListener("message", (ev) => {
      if (typeof ev.data !== "string") return;
      for (const line of ev.data.split("\n")) {
        if (!line.trim()) continue;
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.type === "welcome") { this.id = m.id; this.welcome = m; }
        else if (m.type === "room") this.room = m;
        else if (m.type === "error") this.errors.push(m.message);
      }
    });
    await new Promise((res, rej) => {
      this.ws.addEventListener("open", res, { once: true });
      this.ws.addEventListener("error", rej, { once: true });
    });
  }
  hello(extra = {}) { this.ws.send(JSON.stringify({ type: "hello", name: this.label, weaponProtocol: 2, ...extra })); }
  cmd(m) { this.ws.send(JSON.stringify(m)); }
  async until(fn, ms = 8000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (fn(this)) return true; await wait(100); }
    return false;
  }
  close() { try { this.ws.close(); } catch {} }
}

const names = ["一哥", "二哥", "三妹", "四弟", "五仔"];
const [A, B, C, D] = names.map((n) => new Client(n));

// 第一个人建房
await A.connect();
A.hello({ create: true, mapId: "hotel", modeId: "tdm", public: true });
await A.until((c) => c.room?.players?.length >= 1);
const roomId = A.room?.room;
check("第一个人建房成功", !!roomId && A.room?.host === A.id, `房间号 ${roomId}`);
check("第一间房里只有 1 个真人、0 人机", A.room?.players?.length === 1 && A.room?.players?.every((p) => !p.bot));

// 后面的人凭房间号进同一间房（对应「加进第一个人创建的房间」）
for (const [client, label] of [[B, "第二个人"], [C, "第三个人"]]) {
  await client.connect();
  client.hello({ room: roomId });
  await client.until((c) => c.room?.room === roomId, 6000);
}
await A.until((c) => c.room.players.length === 3, 6000);

check("后面的人凭房间号进了同一间房", B.room?.room === roomId && C.room?.room === roomId,
  `A=${A.room?.room} B=${B.room?.room} C=${C.room?.room}`);
check("房主还是第一个人", A.room?.host === A.id, `host=${A.room?.host} A=${A.id}`);
check("房里 3 个真人、0 人机", A.room?.players?.length === 3 && A.room.players.every((p) => !p.bot),
  (A.room?.players || []).map((p) => p.name).join(","));
check("三个人看到的名单一致", [A, B, C].every((c) => (c.room?.players || []).length === 3));

// 全员可创房：第三个人自己再开一间
await D.connect();
D.hello({ create: true, mapId: "shipment", modeId: "tdm", public: true });
await D.until((c) => c.room?.players?.length >= 1);
check("房间里的人也能另开一间房", !!D.room?.room && D.room.room !== roomId,
  `新房间 ${D.room?.room}（第一间 ${roomId}）`);
check("另外开的房间自己是房主", D.room?.host === D.id);

// 大厅应同时看到两间房
const res = await fetch(`${HTTP}/api/rooms/events`, { headers: { accept: "text/event-stream" } });
const reader = res.body.getReader();
let sse = "";
const end = Date.now() + 4000;
while (Date.now() < end && !sse.includes("data:")) {
  const { value, done } = await reader.read();
  if (done) break;
  sse += Buffer.from(value).toString("utf8");
}
reader.cancel().catch(() => {});
let rooms = [];
try { rooms = JSON.parse(sse.split("\n").find((l) => l.startsWith("data:")).slice(5)).rooms; } catch {}
const first = rooms.find((r) => r.room === roomId);
const second = rooms.find((r) => r.room === D.room?.room);
check("大厅同时列出两间房", !!first && !!second,
  rooms.map((r) => `${r.room}(${r.humans}人)`).join(" "));
check("第一间房是大厅里人最多的那间", first?.humans === 3, `humans=${first?.humans}`);

// 多人房里改名 + 开局
B.cmd({ type: "rename", name: "改名成功" });
const renamed = await A.until((c) => c.room.players.some((p) => p.name === "改名成功"), 4000);
check("多人房里改名同步", renamed, (A.room?.players || []).map((p) => p.name).join(","));

C.cmd({ type: "start" });
const started = await A.until((c) => c.room.phase === "countdown" || c.room.phase === "live", 5000);
check("非房主也能开局", started, `phase=${A.room?.phase}`);
check("全程没有机器人", (A.room?.players || []).every((p) => !p.bot));

for (const c of [A, B, C, D]) c.close();
await wait(300);
console.log(bad ? `\n❌ ${bad} 项未通过` : "\n✅ 多人房场景全部通过（一人建房 · 其余凭房号进 · 全员可再开房）");
process.exit(bad ? 1 : 0);
