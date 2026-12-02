// 桌面版入口（会被 esbuild 打成单文件 exe，再由 SEA 塞进 node.exe）
//   env.mjs   —— 定位应用目录、设 GH_SITE/PORT、默无人机
//   boot.mjs  —— 局域网发现 → 起服务（或加入别人）→ 开浏览器
import "./env.mjs";
import { boot } from "./boot.mjs";

boot().catch((error) => {
  console.error("\n启动失败：", error?.stack || error);
  process.exitCode = 1;
});
