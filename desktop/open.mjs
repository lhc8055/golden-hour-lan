// 桌面版启动器 · 等服务器起来后自动开浏览器
// 服务端端口被占会自动往后挪（8090→8099），所以这里按范围探测实际端口。
import { spawn, spawnSync } from "node:child_process";
import { FIRST_PORT } from "./env.mjs";

const RANGE = 12;
const isWindows = process.platform === "win32";

async function alive(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(700),
    });
    if (!res.ok) return false;
    const body = await res.json();
    return body && body.status === "ok" && typeof body.rooms === "number";
  } catch {
    return false;
  }
}

function openBrowser(url) {
  const attempt = (cmd, argv) => {
    try {
      const child = spawn(cmd, argv, { detached: true, stdio: "ignore" });
      child.on("error", () => {}); // 没有浏览器/没有 xdg-open 就算了，地址已经打印出来了
      child.unref();
    } catch {}
  };
  if (isWindows) attempt("cmd", ["/c", "start", "", url]);
  else if (process.platform === "darwin") attempt("open", [url]);
  else attempt("xdg-open", [url]);
}

function copyToClipboard(text) {
  try {
    if (isWindows) spawnSync("cmd", ["/c", "clip"], { input: text });
  } catch {}
}

/** 等本机服务器就绪（端口可能被挪过），返回实际端口 */
export async function waitForServer(attempts = 100) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    for (let i = 0; i < RANGE; i++) {
      const port = FIRST_PORT + i;
      if (await alive(port)) return port;
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  return 0;
}

/** 打开浏览器并把地址塞进剪贴板 */
export function launched(url, note = "") {
  copyToClipboard(url);
  openBrowser(url);
  console.log(`\n  ✔ 已在浏览器打开 ${url}   （地址已复制到剪贴板）${note ? " " + note : ""}`);
  return url;
}

export { copyToClipboard, openBrowser };
