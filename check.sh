#!/usr/bin/env bash
# 一键自检：资源完整性 → 战斗单测 → 起两台服务 → 托管兼容 → 局域网规则 → 联网协议 → 双人对战
#   8090  ：默认配置（无人机，验证「进来一个就多一个」）
#   8099  ：GH_BOTS=1（只用来验证打人机能掉血/能击杀/能加分）
set -e
cd "$(dirname "$0")"
PORT="${PORT:-8090}"
BOT_PORT="${BOT_PORT:-8099}"

echo "== 1/8 客户端资源完整性 =="
node tools/verify.mjs

echo
echo "== 2/8 战斗逻辑单测（三张图逐图跑，不起服务） =="
node tools/unit-combat.mjs

echo
echo "== 3/8 启动服务端（$PORT 无人机 / $BOT_PORT 带人机） =="
PORT="$PORT" node server/index.mjs & SRV1=$!
GH_BOTS=1 PORT="$BOT_PORT" node server/index.mjs & SRV2=$!
trap 'kill $SRV1 $SRV2 2>/dev/null || true' EXIT
sleep 2.5

echo
echo "== 4/8 托管兼容性（Pages 子路径 / CORS / ?api 钩子） =="
BASE="http://127.0.0.1:$PORT" node tools/host-check.mjs

echo
echo "== 5/8 局域网规则（无人机 / 全员创房 / 改名 / 非房主开局） =="
HTTP="http://127.0.0.1:$PORT" WS="ws://127.0.0.1:$PORT/api/socket" node tools/lan-check.mjs

echo
echo "== 6/8 多人房场景（一人建房 · 其余凭房号进 · 全员可再开） =="
HTTP="http://127.0.0.1:$PORT" WS="ws://127.0.0.1:$PORT/api/socket" node tools/party-check.mjs

echo
echo "== 7/8 房态字段契约（客户端能不能认这个房间） =="
HTTP="http://127.0.0.1:$PORT" WS="ws://127.0.0.1:$PORT/api/socket" node tools/room-shape-check.mjs

echo
echo "== 8/8 联网自测（协议 + 双人对战） =="
WS="ws://127.0.0.1:$BOT_PORT/api/socket" node tools/probe.mjs
WS="ws://127.0.0.1:$PORT/api/socket" node tools/two.mjs
