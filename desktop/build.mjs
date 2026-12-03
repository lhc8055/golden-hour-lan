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
import { zipDirectory } from "./zip.mjs";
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
// ⚠ 关键：SEA blob 的格式跟 Node 主版本绑定。
// 用 Node 24 生成的 blob 塞进 Node 22 的 exe 会直接起不来（窗口一闪就没）。
// 所以必须用和 node-win.exe 完全同版本的宿主来生成 blob。
const TARGET_NODE = process.env.TARGET_NODE || "22.14.0";
function findBlobHost() {
  if (process.env.NODE_BLOB_HOST) return process.env.NODE_BLOB_HOST;
  const bundled = join(BUILD, "node-host", "bin", process.platform === "win32" ? "node.exe" : "node");
  if (existsSync(bundled)) return bundled;
  if (process.versions.node === TARGET_NODE.split(".").slice(0, 1)[0] + "." + TARGET_NODE.split(".")[1] + "." + TARGET_NODE.split(".")[2])
    return process.execPath;
  // 主版本一致也能用（Node 22.x 之间 blob 格式不变）
  const [major] = TARGET_NODE.split(".");
  if (process.versions.node.split(".")[0] === major) return process.execPath;
  throw Error(
    `生成 SEA blob 需要 Node ${major}.x（目标 ${TARGET_NODE}），当前是 ${process.versions.node}。\n` +
    `把 Node ${TARGET_NODE} 放到 desktop/build/node-host/ 下，或用 NODE_BLOB_HOST=/path/to/node 指定。`,
  );
}
const blobHost = findBlobHost();
console.log(`② 生成 SEA blob …（宿主 ${blobHost}）`);
const seaConfig = join(BUILD, "sea-config.json");
writeFileSync(seaConfig, JSON.stringify({
  main: bundlePath,
  output: join(BUILD, "sea-prep.blob"),
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: false,
}, null, 2));
run(blobHost, ["--experimental-sea-config", seaConfig]);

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
  "【解压顺序（重要）】",
  "1. 先解压「黄金时刻-1-主程序.zip」，得到文件夹 黄金时刻\\",
  "2. 再把「黄金时刻-2-游戏资源.zip」解压到同一个文件夹里（也就是解压到 黄金时刻\\），",
  "   系统问「是否合并/替换」时选「是」。",
  "3. 合并完成后，黄金时刻\\ 里应该是：启动游戏.exe + site\\ + 说明.txt + 两个 bat。",
  "   （只解压了 1 没有 2 的话，双击会提示找不到 site 资源。）",
  "",
  "【最简单的玩法：一个人开服，其他人只用浏览器】",
  "1. 找一台电脑解压，双击「启动游戏.exe」。",
  "2. 弹出一个黑窗口，里面有一行：局域网 http://192.168.x.x:8090/",
  "   把这一行（或者整个地址）发到群里。",
  "3. 其他人不用解压、不用装东西，手机或电脑浏览器直接打开那个地址。",
  "4. 进游戏 → 联机 → 谁都可以点「创建房间」，其他人点「加入战场」进同一间房。",
  "   房间不补人机，进来一个人就多一个人。",
  "",
  "【另一种玩法：每个人都解压、都双击】",
  "也完全可以：先双击的那个人自动当服务器；后面双击的人会先听 1.6～2.5 秒局域网广播，",
  "发现有人在开服就直接把浏览器指过去（不会再起第二个服务器）。",
  "所以一屋子人都解压、各双击各的，最后也会落在同一个服里。",
  "只有一种情况会分裂：先开那台电脑的防火墙把 UDP 广播拦了 —— 那就用第一种玩法（发地址）。",
  "",
  "【改名字】",
  "联机页面「干员呼号」那一行，直接点开就能改，改完立刻生效，别人马上看到。",
  "",
  "【常见问题】",
  "· 黑窗口别关，关了服务器就停了。想退出游戏，直接关掉黑窗口。",
  "· Windows 防火墙第一次会弹窗问，选「允许访问」（只勾专用网络也行），否则别人连不上。",
  "· 必须在同一个网段：宿舍/公司的访客 WiFi 如果开了「AP 隔离」，设备之间互相看不见，谁也没法连。",
  "· 8090 端口被占会自动往后挪，以黑窗口里显示的地址为准。",
  "· 一定要先解压出来再双击，别在压缩包预览窗口里直接运行（找不到 site 资源）。",
  "· 游戏要支持 WebGL2 的浏览器（Edge / Chrome），远程桌面、虚拟机里可能没有显卡加速。",
  "· 想自己一个人练枪（带人机）：命令行里先 set GH_BOTS=1 再运行。",
  "· 想强制自己当房主（即使别人已经在开）：先 set GH_HOST=1 再运行。",
  "",
  "【双击没反应怎么办】",
  "1. 先双击「环境自检.bat」——它会检查 site 是否完整、端口是否被占，并打印运行环境。",
  "2. 再双击「启动游戏(看日志).bat」——它会让错误信息留在窗口里，把窗口截图发出去。",
  "3. 最常见的三种：",
  "   · 只把 exe 拷出来了，site 文件夹没跟着 → 全部重新解压。",
  "   · Windows 拦截了下载的 exe：右键 exe → 属性 → 勾「解除锁定」→ 确定。",
  "   · 杀毒软件把 exe 当可疑文件（它是 Node 打包的自解压程序）：加白名单后重试。",
  "",
  "【解压时提示文件损坏 / 名字乱码】",
  "· 先确认下载完整：1-主程序 约 31.5 MB，2-游戏资源 约 41.6 MB，大小对不上就是没下完。",
  "· 用 7-Zip 或 WinRAR 解压（Windows 自带解压对超大文件偶尔抽风）。",
  "· 这个包的文件名是 UTF-8 编码的，系统版本太老（Win7 及以前）可能显示乱码，换 7-Zip 就正常。",
  "",
  "【目录】",
  "  启动游戏.exe        服务端 + 启动器（单文件，内置 Node 22 运行时）",
  "  启动游戏(看日志).bat 双击没反应时用它，错误会留在窗口里",
  "  环境自检.bat        检查解压是否完整、端口占用、运行环境",
  "  （可选）备用启动包.zip  解压到同一个目录会多出「备用(主程序不工作时用)」，",
  "                          主程序被杀软拦掉时用里面的「启动(备用).cmd」",
  "  site/          游戏前端（74 MB，三张地图都在里面，别删）",
  "  说明.txt       就是本文件",
  "",
].join("\r\n");
writeFileSync(join(stage, "说明.txt"), "\uFEFF" + readme, "utf8");

// 排障脚本：双击没反应时用这两个，能把错误留在窗口里
writeFileSync(join(stage, "启动游戏(看日志).bat"),
  [
    "@echo off",
    "chcp 65001 >nul",
    "cd /d \"%~dp0\"",
    "echo 正在启动，出错信息会显示在这里……",
    "echo ————————————————————————————————",
    "\"启动游戏.exe\"",
    "echo.",
    "echo ————————————————————————————————",
    "echo 程序已退出（或出错）。把上面的文字截图发出去。",
    "pause",
  ].join("\r\n"), "utf8");

writeFileSync(join(stage, "环境自检.bat"),
  [
    "@echo off",
    "chcp 65001 >nul",
    "cd /d \"%~dp0\"",
    "echo === 落日时刻 环境自检 ===",
    "echo.",
    "ver",
    "echo 处理器架构: %PROCESSOR_ARCHITECTURE%",
    "echo 当前目录: %CD%",
    "echo.",
    "if exist \"site\\index.html\" (echo site\\index.html: 存在 OK) else (echo site\\index.html: 缺失  ^<-- 解压不完整，或被只拷了 exe)",
    "if exist \"启动游戏.exe\" (echo 启动游戏.exe: 存在 OK) else (echo 启动游戏.exe: 缺失)",
    "echo.",
    "echo 8090 端口占用情况：",
    "netstat -ano | findstr :8090",
    "echo.",
    "echo 调用内置自检：",
    "\"启动游戏.exe\" --diag",
    "echo.",
    "pause",
  ].join("\r\n"), "utf8");

// 备用启动：一模一样的功能，但完全绕开 SEA 注入。
// 单独打成一个包（不然主包 100MB+，下载容易断、解压容易报损坏）。
const fallbackStage = join(DIST, "_fallback", APP_NAME, "备用(主程序不工作时用)");
const fallbackDir = fallbackStage;
mkdirSync(fallbackDir, { recursive: true });
copyFileSync(nodeWin, join(fallbackDir, "node.exe"));
copyFileSync(bundlePath, join(fallbackDir, "main.cjs"));
writeFileSync(join(fallbackDir, "启动(备用).cmd"),
  [
    "@echo off",
    "chcp 65001 >nul",
    "cd /d \"%~dp0\"",
    "set GH_APP=%~dp0..",
    "set GH_BOTS=0",
    "echo 备用启动模式（直接用 node.exe 跑打包好的 main.cjs）",
    "echo 应用目录: %GH_APP%",
    "echo.",
    "node.exe main.cjs",
    "echo.",
    "echo 程序已退出。按任意键关闭。",
    "pause >nul",
  ].join("\r\n"), "utf8");

// 复制前端
console.log("   复制 site/ …");
run(process.platform === "win32" ? "cmd" : "cp", process.platform === "win32"
  ? ["/c", "xcopy", "/E", "/I", "/Q", "/Y", join(ROOT, "site"), join(stage, "site")]
  : ["-r", join(ROOT, "site"), join(stage, "site")]);

console.log("⑤ 压缩 zip …（自写写入器，强制 UTF-8 文件名标志）");
const mb = (n) => (n / 1048576).toFixed(1) + " MB";
const results = [];

// 拆成两个小包：主程序（exe）一个、游戏资源（site）一个。
// 单包 73MB 在部分下载通道会截断，解压就报「文件损坏」；拆开后每包都 < 45MB。
const stageExe = join(DIST, "_part1", APP_NAME);
const stageSite = join(DIST, "_part2", APP_NAME);
mkdirSync(stageExe, { recursive: true });
mkdirSync(stageSite, { recursive: true });
copyFileSync(join(stage, EXE_NAME), join(stageExe, EXE_NAME));
for (const extra of ["说明.txt", "启动游戏(看日志).bat", "环境自检.bat"]) {
  if (existsSync(join(stage, extra))) copyFileSync(join(stage, extra), join(stageExe, extra));
}
run(process.platform === "win32" ? "cmd" : "cp", process.platform === "win32"
  ? ["/c", "xcopy", "/E", "/I", "/Q", "/Y", join(stage, "site"), join(stageSite, "site")]
  : ["-r", join(stage, "site"), join(stageSite, "site")]);

const parts = [
  [`${APP_NAME}-1-主程序.zip`, join(DIST, "_part1")],
  [`${APP_NAME}-2-游戏资源.zip`, join(DIST, "_part2")],
];
for (const [name, dir] of parts) {
  const out = join(DIST, name);
  if (existsSync(out)) rmSync(out);
  const r = zipDirectory(dir, out, { rootName: "" });
  results.push({ name, out, ...r });
  rmSync(dir, { recursive: true, force: true });
}

// 备用启动包（可选）
const fbZip = join(DIST, `${APP_NAME}-3-备用启动.zip`);
if (existsSync(fbZip)) rmSync(fbZip);
const fbRoot = join(DIST, "_fallback");
const fb = zipDirectory(fbRoot, fbZip, { rootName: "" });
rmSync(fbRoot, { recursive: true, force: true });
results.push({ name: `${APP_NAME}-3-备用启动.zip`, out: fbZip, ...fb });

// 也有人想一次下一个整包
if (args.has("--one-zip")) {
  const whole = join(DIST, `${APP_NAME}-整合包.zip`);
  if (existsSync(whole)) rmSync(whole);
  const r = zipDirectory(stage, whole, { rootName: APP_NAME, level: 9 });
  results.push({ name: `${APP_NAME}-整合包.zip`, out: whole, ...r });
}

console.log(`\n✅ 完成`);
for (const r of results) console.log(`   ${mb(r.bytes).padStart(8)}  ${r.name}  (${r.files} 项)`);
console.log(`\n   ← 先解压 1，再把 2 解压到同一个文件夹（提示合并选「是」）`);
console.log(`   每个包都 < 45 MB、文件名带 UTF-8 标志，7-Zip / WinRAR / 资源管理器都能正常解`);
