// 桌面版入口（会被 esbuild 打成单文件 exe，再由 SEA 塞进 node.exe）
//   env.mjs   —— 定位应用目录、设 GH_SITE/PORT、默无人机
//   boot.mjs  —— 局域网发现 → 起服务（或加入别人）→ 开浏览器
//
// 出问题时绝对不能「窗口一闪就没」：所有异常都会打出来并停住等回车。
import "./env.mjs";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { boot } from "./boot.mjs";

function holdOpen(reason) {
  console.error("\n" + "=".repeat(60));
  console.error("  " + reason);
  console.error("=".repeat(60));
  console.error(`
  排查提示：
   1. 确认「启动游戏.exe」和 site 文件夹在同一个目录里（别只拷 exe）。
   2. Windows 防火墙弹窗要选「允许访问」。
   3. 右键 exe → 属性 → 勾「解除锁定」→ 确定，再运行一次。
   4. 把上面这些文字截图发给我。

  按回车键关闭窗口…`);
  try {
    process.stdin.resume();
    process.stdin.once("data", () => process.exit(0));
  } catch {}
  setTimeout(() => process.exit(0), 5 * 60 * 1000).unref?.();
}

async function diagnose() {
  const app = process.env.GH_APP || process.cwd();
  const site = join(app, "site", "index.html");
  console.log("落日时刻 · 运行环境自检");
  console.log("  运行时     : Node " + process.version + " (" + process.arch + ")");
  console.log("  可执行文件 : " + process.execPath);
  console.log("  应用目录   : " + app);
  console.log("  site/index : " + (existsSync(site) ? "存在 ✓" : "缺失 ✗  ← 说明解压不完整或只拷了 exe"));
  console.log("  系统       : " + process.platform + " " + (process.getSystemVersion?.() || ""));
  console.log("  CPU        : " + (process.env.PROCESSOR_ARCHITECTURE || process.arch));
  console.log("  PORT 环境  : " + (process.env.PORT || "(未设置，默认 8090)"));
}

const wantsDiag = process.argv.includes("--diag") || process.argv.includes("-d");

boot_desktop();
async function boot_desktop() {
  try {
    if (wantsDiag) {
      await diagnose();
      console.log("\n按回车键关闭…");
      process.stdin.resume();
      process.stdin.once("data", () => process.exit(0));
      setTimeout(() => process.exit(0), 5 * 60 * 1000).unref?.();
      return;
    }
    await boot();
  } catch (error) {
    console.error("\n启动失败：");
    console.error(error?.stack || String(error));
    holdOpen("启动失败");
  }
}

process.on("uncaughtException", (error) => {
  console.error("\n未捕获异常：");
  console.error(error?.stack || String(error));
  holdOpen("未捕获异常");
});
