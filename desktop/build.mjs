#!/usr/bin/env node
// 构建 Windows 桌面包：把服务端 + 启动器打成单文件 exe，再和 site/ 一起压成 zip。
//
//   node desktop/build.mjs           完整构建（bundle → SEA → exe → zip）
//   node desktop/build.mjs --bundle  只打 bundle，用来在本机快速验证逻辑
//   node desktop/build.mjs --no-zip  出 exe 但不压缩
//
// 依赖：esbuild、postject（devDependencies），以及预先下好的 node-win.exe
import {
  writeFileSync, existsSync, mkdirSync, copyFileSync, statSync, rmSync,
  openSync, closeSync, readSync, writeSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const BUILD = join(ROOT, "desktop", "build");
const DIST = join(ROOT, "dist");
const APP_NAME = "黄金时刻";
const EXE_NAME = "启动游戏.exe";
const SEA_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";
const args = new Set(process.argv.slice(2));

mkdirSync(BUILD, { recursive: true });

function run(cmd, argv, opts = {}) {
  const res = spawnSync(cmd, argv, { cwd: ROOT, stdio: "inherit", ...opts });
  if (res.status !== 0) throw Error(`${cmd} ${argv.join(" ")} 失败（exit ${res.status}）`);
  return res;
}

/* ───────── 1. bundle ───────── */
const bundlePath = join(BUILD, "main.cjs");
console.log("① esbuild 打包启动器 + 服务端 …");
run(join(ROOT, "node_modules", ".bin", "esbuild"), [
  join(ROOT, "desktop", "entry.mjs"),
  "--bundle",
  "--platform=node",
  "--format=cjs",
  "--target=node22",
  "--minify-syntax",
  "--define:process.env.GH_DESKTOP='1'",
  `--outfile=${bundlePath}`,
  "--log-level=warning",
]);
const bundleBytes = statSync(bundlePath).size;
console.log(`   → ${bundlePath}  ${(bundleBytes / 1024).toFixed(0)} KB`);

if (args.has("--bundle")) {
  console.log("\n只做 bundle。本机验证：");
  console.log(`  GH_APP=${ROOT} PORT=8123 node ${bundlePath}`);
  process.exit(0);
}

/* ───────── 2. SEA blob ───────── */
console.log("② 生成 SEA blob …");
const seaConfig = join(BUILD, "sea-config.json");
writeFileSync(seaConfig, JSON.stringify({
  main: bundlePath,
  output: join(BUILD, "sea-prep.blob"),
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: false,
}, null, 2));
run(process.execPath, ["--experimental-sea-config", seaConfig]);

/* ───────── 3. 注入 exe ───────── */
console.log("③ 注入到 node.exe → " + EXE_NAME);
const nodeWin = join(BUILD, "node-win.exe");
if (!existsSync(nodeWin)) {
  throw Error(`缺少 ${nodeWin}\n先下载： curl -L -o desktop/build/node-win.exe https://nodejs.org/dist/v22.14.0/win-x64/node.exe`);
}
const exePath = join(BUILD, EXE_NAME);
copyFileSync(nodeWin, exePath);

// Windows 上 node.exe 带 Authenticode 签名，注入后签名失效且部分系统会认为文件损坏，
// 所以先把 PE 头里的 Certificate Table 目录项清零（等价 signtool remove /s）。
function stripCertificateTable(file) {
  const fd = openSync(file, "r+");
  try {
    const head = Buffer.alloc(0x40);
    readSync(fd, head, 0, 0x40, 0);
    const peOff = head.readUInt32LE(0x3c);
    const sig = Buffer.alloc(4 + 20 + 2);
    readSync(fd, sig, 0, sig.length, peOff);
    if (sig.toString("latin1", 0, 4) !== "PE\u0000\u0000") throw Error("不是有效 PE");
    const magic = sig.readUInt16LE(4 + 20);
    const optStart = peOff + 4 + 20;
    const dataDirStart = optStart + (magic === 0x20b ? 112 : 96);
    const entryOff = dataDirStart + 4 * 8; // IMAGE_DIRECTORY_ENTRY_SECURITY
    writeSync(fd, Buffer.alloc(8), 0, 8, entryOff);
    return true;
  } finally {
    closeSync(fd);
  }
}

try {
  stripCertificateTable(exePath);
  console.log("   → 已清掉 Authenticode 签名目录项");
} catch (error) {
  console.log("   ! 签名清理失败（不影响运行）：" + error.message);
}
run(join(ROOT, "node_modules", ".bin", "postject"), [
  exePath,
  "NODE_SEA_BLOB",
  join(BUILD, "sea-prep.blob"),
  "--sentinel-fuse", SEA_FUSE,
  "--macho-segment-name", "NODE_SEA",
]);
console.log(`   → ${exePath}  ${(statSync(exePath).size / 1048576).toFixed(1)} MB`);

/* ───────── 4. 组装 + 压缩 ───────── */
if (args.has("--no-zip")) process.exit(0);

console.log("④ 组装发布目录 …");
rmSync(DIST, { recursive: true, force: true });
const stage = join(DIST, APP_NAME);
mkdirSync(stage, { recursive: true });
copyFileSync(exePath, join(stage, EXE_NAME));

// 说明文件（Windows 记事本认 CRLF，加上 BOM 保证中文不乱码）
const readme = [
  "落日时刻 GOLDEN HOUR · 局域网对战版（Windows 64 位）",
  "==================================================",
  "",
  "【怎么玩】",
  "1. 双击「启动游戏.exe」。",
  "2. 会弹出一个黑色窗口，里面写着本机地址和局域网地址，浏览器会自动打开本机地址。",
  "3. 想联机，两种都行：",
  "   a) 朋友也用浏览器打开窗口里那行「局域网 http://…」（最省事，什么都不用装）",
  "   b) 朋友也解压这个包、双击同一个 exe —— 程序会自己发现同一网络里已经开着的服务器，",
  "      直接把浏览器指过去，不会再起第二个服务器。",
  "   谁都可以点「联机 → 创建房间」，房间不会有人机，进来一个人就多一个人。",
  "4. 改名：联机页面「干员呼号」那一行直接点开就能改，改完立刻生效。",
  "",
  "【注意】",
  "· 只有「开游戏的那台电脑」需要这个压缩包，其他人用浏览器打开局域网地址就行，不用装东西。",
  "· 黑窗口别关，关了服务器就停了。想退出游戏，直接关掉黑窗口。",
  "· 8090 端口被占也没关系，程序会自己往后找，窗口里显示哪个就开哪个。",
  "· 最稳的玩法：一个人开服，其他人只用浏览器。开服那台电脑别关窗口。",
  "· 想强制自己当房主（即使别人已经在开）：先设环境变量 GH_HOST=1 再双击。",
  "· Windows 防火墙第一次会弹窗问，选「允许访问」；不放心可以在弹窗里只勾「专用网络」。",
  "· 游戏需要支持 WebGL2 的浏览器（Edge / Chrome 都行），远程桌面或虚拟机里可能没有显卡加速。",
  "",
  "【目录】",
  "  启动游戏.exe   服务端 + 启动器（单文件，内置 Node 22 运行时）",
  "  site/          游戏前端（74 MB，三张地图都在里面，别删）",
  "  说明.txt       就是本文件",
  "",
  "【可选：开人机】",
  "  想自己一个人练枪，可以在黑窗口里按 Ctrl+C 退出，然后开命令行执行：",
  "    set GH_BOTS=1",
  "    启动游戏.exe",
  "  这样房间里会补人机。默认是「纯真人」。",
  "",
].join("\r\n");
writeFileSync(join(stage, "说明.txt"), "\uFEFF" + readme, "utf8");

// 复制前端
console.log("   复制 site/ …");
run(process.platform === "win32" ? "cmd" : "cp", process.platform === "win32"
  ? ["/c", "xcopy", "/E", "/I", "/Q", "/Y", join(ROOT, "site"), join(stage, "site")]
  : ["-r", join(ROOT, "site"), join(stage, "site")]);

console.log("⑤ 压缩 zip …");
const zipName = `${APP_NAME}-win64.zip`;
const zipPath = join(DIST, zipName);
if (existsSync(zipPath)) rmSync(zipPath);
run("zip", ["-r", "-q", "-6", "-X", zipName, APP_NAME], { cwd: DIST });
const zipBytes = statSync(zipPath).size;
console.log(`\n✅ 完成：${zipPath}`);
console.log(`   压缩包 ${(zipBytes / 1048576).toFixed(1)} MB · exe ${(statSync(join(stage, EXE_NAME)).size / 1048576).toFixed(1)} MB`);
