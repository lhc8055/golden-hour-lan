// 局域网自动发现：谁先开谁当服务器，后面的人再开同一个 exe 会自动「加入」而不是又起一个。
// 这样做的好处：一屋子人都解压同一个压缩包、各双击各的，最后也会进同一个服务器。
//
// 协议极简：UDP 广播到 255.255.255.255:48090，内容
//   GHLAN/1<TAB>实例id<TAB>端口<TAB>主机名<TAB>地址
// 监听 1.6 秒，收到别人发来的第一条就用它的地址。
import dgram from "node:dgram";
import { networkInterfaces, hostname } from "node:os";

export const DISCOVERY_PORT = 48090;
const MAGIC = "GHLAN/1";
const MY_ID = Math.random().toString(36).slice(2, 10);

function lanIP() {
  for (const list of Object.values(networkInterfaces())) {
    for (const info of list || []) {
      if (info.family === "IPv4" && !info.internal && !info.address.startsWith("169.254.")) return info.address;
    }
  }
  return "127.0.0.1";
}

/** 广播地址列表：有限广播 + 每个网卡的定向广播（有些路由器/Windows 只放行后者） */
function broadcastTargets() {
  const targets = new Set(["255.255.255.255"]);
  for (const list of Object.values(networkInterfaces())) {
    for (const info of list || []) {
      if (info.family !== "IPv4" || info.internal) continue;
      const ip = info.address.split(".").map(Number);
      const mask = String(info.netmask || "").split(".").map(Number);
      if (ip.length !== 4 || mask.length !== 4 || mask.some((n) => !Number.isFinite(n))) continue;
      const bc = ip.map((octet, i) => (octet & mask[i]) | (~mask[i] & 255));
      targets.add(bc.join("."));
    }
  }
  return [...targets];
}

/** 开始广播自己的服务（每 2 秒一次，进程退出就停） */
export function startBeacon(port) {
  const socket = dgram.createSocket({ type: "udp4" });
  const payload = Buffer.from([MAGIC, MY_ID, port, hostname().slice(0, 24), lanIP()].join("\t"), "utf8");
  socket.on("error", () => {});
  try {
    socket.bind(() => {
      try { socket.setBroadcast(true); } catch {}
      const targets = broadcastTargets();
      const send = () => {
        for (const target of targets) {
          try { socket.send(payload, 0, payload.length, DISCOVERY_PORT, target, () => {}); } catch {}
        }
      };
      send();
      setInterval(send, 2000).unref?.();
    });
  } catch {}
  return socket;
}

/** 听 1.6 秒，找一个别人的服务器 */
export function discover(ms = 2500) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      try { socket.close(); } catch {}
      resolve(value);
    };
    socket.on("error", () => finish(null));
    socket.on("message", (msg) => {
      const parts = msg.toString("utf8").split("\t");
      if (parts.length < 5 || parts[0] !== MAGIC) return;
      const [, id, port] = parts;
      if (id === MY_ID) return;            // 自己发的，忽略
      const p = Number(port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return;
      // 用发广播那台机器的来源地址，比它自报的地址更可靠
      const ip = parts[4] || "127.0.0.1";
      finish({ port: p, ip, url: `http://${ip}:${p}/`, host: parts[3] || "" });
    });
    try {
      socket.bind(DISCOVERY_PORT, () => {});
    } catch { return finish(null); }
    setTimeout(() => finish(null), ms).unref?.();
  });
}
