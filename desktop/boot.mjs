// 启动流程总控：
//   1) 先听 1.6 秒局域网广播 —— 如果同网络已经有人在开服，直接加入他，不再起第二个服务器
//   2) 没人开服 → 起自己的服务器 → 开始广播 → 打开浏览器
import { waitForServer, launched } from "./open.mjs";
import { discover, startBeacon } from "./beacon.mjs";

export async function boot() {
  const forceHost = process.env.GH_HOST === "1";

  if (!forceHost) {
    const found = await discover();
    if (process.env.GH_DEBUG) console.log(`  · 局域网发现结果: ${found ? found.url : "没有别人（自己开服）"}`);
    if (found) {
      // 广播可能是别人残留的，先确认它真的能连上，连不上就自己开服
      const ok = await fetch(`${found.url}api/health`, { signal: AbortSignal.timeout(2000) })
        .then((r) => r.ok).catch(() => false);
      if (ok) {
        launched(found.url, "(发现同网络已有服务器，直接加入；想自己当房主请设 GH_HOST=1)");
        return;
      }
      console.log("  · 广播里的服务器连不上，改为自己开服。");
    }
  }

  // 侧效应引入：server/index.mjs 在被 require 时就开始监听
  const server = await import("../server/index.mjs");
  // 直接拿服务端自己报的端口（它可能因为占用挪到了 8091）
  const port = await Promise.race([
    server.whenListening,
    new Promise((resolve) => setTimeout(() => resolve(0), 20000)),
  ]) || await waitForServer();
  if (!port) {
    console.log("\n  ✘ 服务器没有在 30 秒内就绪，请把上面的报错发我。");
    return;
  }
  startBeacon(port);
  launched(`http://127.0.0.1:${port}/`);
}
