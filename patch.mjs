#!/usr/bin/env node
// 富江 · 免登录 / 局域网 补丁
// 对 site/ 内的客户端做最小改动：不伪造登录、不破解付费，只把「B站容器」外的
// 本地开发通道打开，并把 OAuth 依赖移除。可重复执行（幂等）。
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "site");
const log = [];
let changed = 0;

function patch(rel, rules) {
  const file = join(ROOT, rel);
  if (!existsSync(file)) { log.push(`SKIP ${rel} (缺失)`); return; }
  let text = readFileSync(file, "utf8");
  const before = text;
  for (const [from, to, label] of rules) {
    if (!text.includes(from)) { log.push(`  ~ ${rel}: 规则已应用或未命中 → ${label}`); continue; }
    text = text.split(from).join(to);
    changed++;
    log.push(`  ✓ ${rel}: ${label}`);
  }
  if (text !== before) writeFileSync(file, text);
}

// ── 1. 入口页：去掉回跳 bilibili 的重定向、去掉远程 API、打开本地开发态 ──
patch("index.html", [
  [
    `data-api-origin="https://111.170.156.109:8008"`,
    ``,
    "移除远程 data-api-origin（改用同源 /api）",
  ],
  [
    `<html lang="zh-CN" data-bundle=`,
    `<html lang="zh-CN" data-local-dev="1" data-bundle=`,
    "html 打上 data-local-dev=1（免 Toy 登录）",
  ],
  [
    `<script>if(window.self===window.top){window.location.replace("https://www.bilibili.com/toy/golden-hour/54263300497408-v72560/index.html");}</script>`,
    `<!-- 富江补丁：移除强制回跳 bilibili 容器的重定向 -->`,
    "移除 window.top 回跳脚本",
  ],
]);

// ── 2. 联机层：局域网是明文 http，去掉 isSecureContext 硬门槛 + 关掉 WebTransport ──
patch("client/net.js", [
  [
    `    if (!globalThis.isSecureContext)
      throw Error("联机需要 HTTPS。开发时请使用本机 localhost 地址。");`,
    `    // 富江补丁：局域网 http 明文也能连（WebSocket 本身不要求安全上下文）。`,
    "移除 isSecureContext 限制",
  ],
  [
    `if (typeof globalThis.WebTransport === "function" && !preferRTC) kinds.push("webtransport");`,
    `/* 富江补丁：本地服务只有 ws，跳过 WebTransport 以免 12s 超时 */
    if (false) kinds.push("webtransport");`,
    "禁用 WebTransport 传输探测",
  ],
]);

// ── 3. 鉴权层：把「本地开发免登录」从 loopback 放宽到任意局域网地址 ──
patch("client/toy-play-auth.js", [
  [
    `export function isLocalDevSession({ account = null, document = globalThis.document, location = globalThis.location } = {}) {
  if (account?.isToy) return false;
  if (document?.documentElement?.dataset?.localDev !== "1") return false;
  const hostname = String(location?.hostname || "").toLowerCase();
  if (!LOOPBACK_HOSTS.has(hostname)) return false;
  const apiOrigin = document?.documentElement?.dataset?.apiOrigin;
  if (apiOrigin) {
    try {
      if (!LOOPBACK_HOSTS.has(new URL(apiOrigin).hostname.toLowerCase())) return false;
    } catch {
      return false;
    }
  }
  return true;
}`,
    `export function isLocalDevSession({ account = null, document = globalThis.document, location = globalThis.location } = {}) {
  // 富江补丁：局域网任意主机名都视为本地开发态（免 B站 登录），
  // 仍然保留 data-local-dev 开关，方便你改回官方行为。
  if (account?.isToy) return false;
  return document?.documentElement?.dataset?.localDev === "1";
}`,
    "isLocalDevSession 支持局域网 IP",
  ],
]);

// ── 4. 昵称：?name=xxx / localStorage / 随时改名 ──
patch("client/pvp.js", [
  [
    `    const name = (query.get("name") || account.playerName).slice(0, 24);`,
    `    const name = (query.get("name") || (() => { try { return localStorage.getItem("gh-lan-name") || ""; } catch { return ""; } })() || account.playerName).slice(0, 16);`,
    "昵称来源：?name= > localStorage > 默认",
  ],
]);
{
  // 把改名事件接到联机通道上（net 是模块私有变量，只能在这里挂）
  const file = join(ROOT, "client/pvp.js");
  const MARK = "富江补丁：局域网改名";
  if (existsSync(file)) {
    let text = readFileSync(file, "utf8");
    if (!text.includes(MARK)) {
      const anchor = "const net = new Connection();";
      if (text.includes(anchor)) {
        const hook =
          anchor +
          `\n// ${MARK} —— 界面上改名字后立刻发给服务端，服务端广播新名单\n` +
          `globalThis.addEventListener?.("gh-rename", (event) => {\n` +
          `  const name = String(event?.detail || "").replace(/\\s+/g, " ").trim().slice(0, 16);\n` +
          `  if (!name || !net.writer) return;\n` +
          `  net.send({ type: "rename", name }).catch(() => {});\n` +
          `});`;
        text = text.replace(anchor, hook);
        writeFileSync(file, text);
        changed++;
        log.push(`  ✓ client/pvp.js: 挂上 gh-rename 事件`);
      }
    } else {
      log.push(`  ~ client/pvp.js: gh-rename 已存在`);
    }
  }
}

// ── 4b. 改名输入框：注入 lan-name.js ──
{
  const file = join(ROOT, "index.html");
  const MARK = "client/lan-name.js";
  if (existsSync(file)) {
    let text = readFileSync(file, "utf8");
    if (!text.includes(MARK)) {
      const anchor = `<script src="./i18n-zh.js"></script>`;
      if (text.includes(anchor)) {
        text = text.replace(
          anchor,
          anchor + `\n<script type="module" src="./client/lan-name.js"></script>`,
        );
        writeFileSync(file, text);
        changed++;
        log.push(`  ✓ index.html: 注入 client/lan-name.js（改名输入框）`);
      }
    } else {
      log.push(`  ~ index.html: lan-name.js 已存在`);
    }
  }
}

// ── 4c. 文案：局域网版没有人机，把「自动补齐人机」改成实话 ──
patch("client/pvp.js", [
  [
    `优先加入所选地图的公开对局，没空位就自动补齐人机开战。`,
    `优先加入所选地图的公开对局；房间里只有真人，没空位就自己开一间。`,
    "文案：快速加入提示（无人机）",
  ],
  [
    `快速加入或在大厅选择房间，空位自动补齐人机。`,
    `快速加入或在大厅选择房间；房间里只有真人，进来一个多一个。`,
    "文案：大厅提示（无人机）",
  ],
]);

// ── 5. 允许用 ?api=https://你的服务器 把联机指向外部服务端 ──
// 这样「GitHub Pages 托管前端 + 任意公网 Node 跑 server/」也能联机。
{
  const file = join(ROOT, "index.html");
  const MARK = "data-gh-api-hook";
  if (existsSync(file)) {
    let text = readFileSync(file, "utf8");
    if (!text.includes(MARK)) {
      const snippet =
        `<script ${MARK}>/* 富江补丁：?api=https://your-server 指向外部联机服 */` +
        `(function(){try{var v=new URLSearchParams(location.search).get("api");` +
        `if(v!==null)document.documentElement.dataset.apiOrigin=v;}catch(e){}})();</script>`;
      text = text.replace("<head>", "<head>" + snippet);
      writeFileSync(file, text);
      changed++;
      log.push(`  ✓ index.html: 注入 ?api= 外部联机服开关`);
    } else {
      log.push(`  ~ index.html: ?api= 开关已存在`);
    }
  }
}

// ── 6. Pages 用：关掉 Jekyll，免得它去处理 assets/ ──
{
  const jekyll = join(ROOT, ".nojekyll");
  if (!existsSync(jekyll)) {
    writeFileSync(jekyll, "");
    changed++;
    log.push(`  ✓ site/.nojekyll: 生成（GitHub Pages 分支部署用）`);
  }
}

// ── 7. 把客户端物理原样复制给服务端（逐位一致才不橡皮筋）──
{
  const src = join(ROOT, "client/simulation.js");
  const dst = join(dirname(fileURLToPath(import.meta.url)), "server/game/simulation.mjs");
  if (existsSync(src)) {
    const body = readFileSync(src, "utf8");
    writeFileSync(dst, `// 本文件由 patch.mjs 从 site/client/simulation.js 原样复制，别手改。\n${body}`);
    log.push(`  ✓ server/game/simulation.mjs: 同步客户端物理 (${body.length} B)`);
    changed++;
  }
}

console.log(log.join("\n"));
console.log(`\n补丁完成：${changed} 处改动写入 site/ + 物理同步`);
