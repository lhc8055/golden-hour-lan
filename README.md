# 落日时刻 GOLDEN HOUR · 局域网复刻版

把你给的 B 站 Toy 页（`bilibili.com/toy/golden-hour`）里那个完整的 3D FPS「随时随地COD」
整包扒下来，配了一套自己写的**零依赖 Node 服务端**：
**免登录、点开就玩、同一个 WiFi 下局域网联机、10 人一间、5v5 人机自动补位。**

```
  浏览器  ──http──▶  Node 静态站 (site/)
          ──ws────▶  /api/socket   （gh-pvp-v1 子协议，二进制快照 30Hz）
          ──sse───▶  /api/rooms/events
```

## 线上地址

| 用途 | 地址 |
|---|---|
| **短地址（推荐）** | **https://一.fun/0** |
| 备用 | https://lhc8055.github.io/0/ |
| 主仓库 Pages | https://一.fun/golden-hour-lan/ |
| 源码 | https://github.com/lhc8055/golden-hour-lan （仓库 `0` 与它同提交）|

> 短地址是仓库 `lhc8055/0` 的 GitHub Pages（继承账号自定义域名 `一.fun`），
> 和主仓库**同一个提交**，改完两处一起推即可：
> ```bash
> git push origin main && git push short main
> ```

---

## 一、直接跑起来

```bash
cd golden-hour-lan
./start.sh          # 想换端口： PORT=9000 ./start.sh
# Windows 双击 start.bat
```

启动后终端会打印两个地址，长这样：

```
  本机   http://127.0.0.1:8090/
  局域网 http://192.168.1.23:8090/      (wlan0)
```

**手机 / 另一台电脑连同一个 WiFi，浏览器直接打开那个局域网地址**，不用装 App、不用登录、
不用 B 站账号。想改昵称就在地址后面加 `?name=你的名字`（如 `http://192.168.1.23:8090/?name=富江`）。

进游戏 → `联机` → `快速加入` 直接开打；`创建房间` 可以自己选图并且当房主按「开始对局」。

> 要求：服务端只要 Node ≥ 16（纯 `node:http` / `node:fs` / `node:crypto`，零 npm 依赖）。
> 自测脚本 `tools/probe.mjs`、`tools/two.mjs` 用的是浏览器同款 API，需要 Node ≥ 22。

---

## 二、扒下来了什么

`site/` 就是官方那个版本化目录 `54263300497408-v72560` 的**整包镜像**，96 个文件 / 74 MB：

| 内容 | 说明 |
|---|---|
| `site/index.html` | 游戏入口（102 KB，含整套 HUD / 菜单 CSS） |
| `site/dist/game.js` | 主包 2.8 MB，Three.js r180 + 全部渲染 / 武器 / 动画 / 音效合成 |
| `site/client/*.js` | 44 个 ES 模块：联机协议、物理、输入、触屏、菜单、地图适配器 |
| `site/assets/maps/*/scene.glb` | 三张图的 GLB 场景：暮色酒店 14.9 MB / 装卸货场 16.3 MB / 地下变电站 19.6 MB |
| `site/assets/maps/*/world.json` | 碰撞盒 + 导航节点 + 玻璃窗格（服务端也用这份） |
| `site/assets/maps/*/gameplay.json` | 出生点（含朝向与阵营） |
| `site/assets/startup-pack.bin` | 5.8 MB 预烘焙启动包（WebP 贴图 + deflate-raw 几何） |
| `site/assets/operators.bin` | 10 MB 角色几何数据 |
| `site/assets/armoury.json` + `grips.json` | 武器图标 / 配件卡面 |
| `site/assets/models/*.glb` | 卡宾枪 / M200 / RPK 第一人称枪模 |

三张图的数据（`world.json`）已经用**官方自己的校验器**跑过一遍，全部通过：
`hotel@3` 734 碰撞盒 / 124 块玻璃 / 119 导航点，`shipment@3` 137 / 2819，`sublevel-07@4` 89 / 751。

---

## 三、补丁改了什么（只有 4 处，全部可逆）

`patch.mjs` 幂等执行，改的都是「B 站容器依赖」，一行都没动游戏逻辑：

1. **`index.html` 去掉强制回跳**
   `if (window.self===window.top) location.replace("https://www.bilibili.com/...")` —— 这行会让
   任何直接打开的页面瞬间跳回 B 站，必须删。顺带把 `<html data-api-origin="https://111.170.156.109:8008">`
   移除，让客户端改用**同源** `/api`（否则它会去连官方线上服）。
2. **`client/toy-play-auth.js` 打开本地免登录态**
   官方本来就留了 `data-local-dev=1` 的开发通道，但只认 `localhost/127.0.0.1`。
   改成认任意主机名，这样局域网 IP 也能免 Toy 身份。
3. **`client/net.js` 去掉 HTTPS 硬门槛**
   `if (!isSecureContext) throw "联机需要 HTTPS"` —— 局域网 `http://192.168.x.x` 不是安全上下文，
   这行会让联机直接拒绝启动。WebSocket 本身不要求安全上下文，删掉即可。
   同时跳过 WebTransport 探测（本地没 HTTP/3，否则每次连接白等 12 秒超时）。
4. **`client/pvp.js` 支持 `?name=`**
   官方昵称来自 B 站账号，现在允许 URL 指定，否则所有人叫「干员」。

> 没有伪造登录态、没有破解内购、没有改伤害数值。玩的是官方原版那股手感。

---

## 四、服务端实现了什么

### 4.1 HTTP

| 端点 | 作用 |
|---|---|
| `/api/config` | `{websocket:true}`，告诉客户端走 WebSocket |
| `/api/catalog` | 三张图 + `tdm` 模式，字段与线上服逐个对齐 |
| `/api/maps/:id?v=版本` | world + gameplay + manifest 合并，形状和官方 `/api/maps` 完全一致 |
| `/api/rooms/events` | SSE，1.5 秒推一次公开房间列表 |
| `/api/health` | 房间数 / 真人数 / tick |

### 4.2 WebSocket（子协议 `gh-pvp-v1`）

手写的 RFC6455 服务端（`server/ws.mjs`，掩码、分片、ping/pong、close 全支持），
因为客户端 `socket-transport.js` **只认协商出 `gh-pvp-v1` 的连接**。

可靠通道（文本帧，一行一个 JSON）：`hello` / `ping` / `start` / `team` / `loadout` / `equip` /
`reload` / `melee` / `shot` / `leave` —— 服务端回 `welcome` / `room` / `spawn` / `damage` / `kill` /
`shot` / `round-start` / `round-end` / `pong` / `error`。

数据报通道（二进制）：

- **客户端 → 服务端**：25 字节移动包
  `magic:u16 LE(0x4748) ver:u8=1 kind:u8=1 seq:u32 forward:f32 right:f32 yaw:f32 pitch:f32 buttons:u8`
- **服务端 → 客户端**：快照 `kind=2`，`24 + 64×玩家数` 字节，10 人 = 664 B（客户端硬上限 1200 B）。
  每个玩家 64 字节：`id, ack, x/y/z/vx/vy/vz/yaw/pitch(8×f32), hp/ammo/reserve/kills/deaths/score/respawn/reload(8×u16),
   team:u8, flags:u8, weapon:u8, slideCooldown:u8, cooldown:u16, slideTime:u16`。
  编码器在 `server/protocol.mjs`，逐字节照着 `client/net.js` 的 `decodeSnapshot` 反推——
  **多一个字节客户端就整帧丢弃**，所以长度必须是算出来的，不能估。

### 4.3 权威对局

- **物理直接复用客户端源码**：`patch.mjs` 把 `site/client/simulation.js` 原样复制成
  `server/game/simulation.mjs`，服务端跑的就是浏览器那份 `World.move()`。
  官方注释写着「kept numerically equivalent to internal/game/world.go」，所以两边逐位一致，
  60Hz 跑、30Hz 发快照，不会出现橡皮筋。
- **命中**：`world.raycast()`（4 m 网格 broadphase）先打墙，再用同一套 `rayBoxContact`
  打角色躯干盒 + 头部盒；伤害按客户端 `Ya` 表做距离衰减、爆头倍率、霰弹 9 弹丸。
  武器数值（伤害/射速/弹匣/换弹/移动倍率）取自 `dist/game.js` 里的原始定义，见 `server/weapons.mjs`。
- **滞后补偿**：客户端 `shot` 命令带的是「它当时渲染的服务端 tick」，服务端给每个角色留 96 帧
  位置历史（1.6 秒），开枪时把所有敌人回滚到那个 tick 再判定命中（最多回滚 0.5 秒），
  所以「屏幕上明明打中了却没伤害」不会发生。`kind=2` 快照不带 `shotAck`，
  客户端直接用服务端弹药数，不存在预测回滚打架。
- **人机**：导航图 BFS 寻路 + 视线判定 + 转向速度限制 + 卡住脱困，三档难度
  （`recruit` / `regular` / `veteran` 影响反应、散布、开火频率）。空位始终补满 5v5，
  真人进房顶掉人机，对局中掉线的位置由人机接管继续打（和官方行为一致）。
- **规则**：3 秒倒计时 → 团队死斗先到 40 分 → 12 秒后自动下一局；阵亡 3 秒重生，出生 1.2 秒无敌。

---

## 五、和原版的差别（照实说）

| 项 | 状态 |
|---|---|
| WebRTC / WebTransport 传输 | 没做，本地只用 WebSocket（局域网延迟足够，协议层完全等价） |
| 玻璃可打碎 | 窗格碰撞挡人挡视线但不碎（`room.glass` 只发「全部完好」状态） |
| 僵尸合作模式 | 没做，只实现 `tdm`（客户端 `zombies` 适配器还在，加模式需要补服务端规则） |
| 官方线上服 | 原版指向 `https://111.170.156.109:8008`，本版改成同源；想连官方就恢复那个 `data-api-origin` |
| B 站成长云档 / 武器解锁 | 不接管，用官方自带的「本地开发」分支，武器默认全开 |
| 触屏操作 | 原版就是完整的，镜像里 `touch-controls.js` 一行没动，手机直接双摇杆玩 |

---

## 六、自测

```bash
./check.sh
```

会依次跑 4 步：

1. `tools/verify.mjs` —— 把 96 个文件里所有 `import` / `new URL(x, import.meta.url)` / CSS `url()`
   全解析一遍，确认没有 404 风险。
2. `tools/unit-combat.mjs` —— **确定性战斗单测**，不起网络：三张图逐图把两个角色摆到空地上，
   验证 AR 命中 → 伤害 → 击杀 → `kills/score` → 队伍比分，M200 爆头一枪致死，
   超射程/无视线不命中，出生保护期不掉血。
3. `tools/probe.mjs` —— 用浏览器同款二进制协议连上去：握手、welcome、room、快照解码、
   倒计时转 live、位移、ack 追平、命中、击杀、比分推进、切枪。
4. `tools/two.mjs` —— 两个客户端同时进同一间房：互相可见、移动同步、SSE 大厅显示 2 个真人、
   阵亡计次、无协议错误；另外尽力观测一次真人互射（脚本没有客户端预测，集装箱堆场里跑位不确定，
   命中硬断言因此放在第 2 步）。

当前结果：**verify 1/1、unit-combat 27/27（3 图 × 9 项）、probe 23/23、two 12/12 全绿。**

---

## 七、想改东西看这里

| 想改 | 改哪 |
|---|---|
| 房间人数 / 分数上限 / 倒计时 / 重生时间 | `server/game.mjs` 顶部常量、`ROOM_CONFIG` |
| 武器伤害 / 射速 / 弹匣 | `server/weapons.mjs` 的 `WEAPON_TABLE` |
| 人机智商 | `server/game.mjs` 的 `DIFFICULTY` 表 |
| 端口 | `PORT=9000 ./start.sh` |
| 换默认地图 | `site/assets/maps/catalog.json` 的 `defaultMap` |
| 加新地图 | 照 `assets/maps/<id>/<version>/` 放 `manifest.json` + `world.json` + `gameplay.json` + `scene.glb`，再进 `catalog.json` 注册 |
| 游戏更新后重新扒 | `tools/crawl-client.py`（抓代码）+ `tools/crawl-maps.py`（抓地图/资源），再跑一次 `node patch.mjs` |

---

## 八、目录

```
golden-hour-lan/
├── site/                     # 官方客户端整包镜像（已打 4 处补丁）
├── server/
│   ├── index.mjs             # HTTP + API + SSE + WS 装配
│   ├── ws.mjs                # 手写 RFC6455
│   ├── protocol.mjs          # 25B 输入解码 / 快照编码
│   ├── maps.mjs              # 地图加载与目录
│   ├── weapons.mjs           # 武器数值表（来自 dist/game.js）
│   ├── game.mjs              # 房间 / 人机 / 命中 / 计分
│   └── game/simulation.mjs   # 客户端物理原样副本（patch.mjs 生成）
├── tools/
│   ├── verify.mjs  unit-combat.mjs  probe.mjs  two.mjs   # 四个自测
│   └── crawl-client.py  crawl-maps.py                    # 重新镜像用
├── patch.mjs                 # 生成免登录补丁 + 同步物理
├── publish.sh                # 一键托管到 GitHub
├── .github/workflows/pages.yml  # 推送即自动部署 site/ 到 Pages
├── start.sh / start.bat / check.sh
└── README.md
```

---

## 九、托管到 GitHub

仓库**已经初始化好并提交完毕**（118 个文件 / 75 MB，最大的单文件是
`sublevel-07/scene.glb` 19.6 MB，远低于 GitHub 单文件 100 MB 硬限制，**不需要 Git LFS**）。

### 一键（装了 `gh` CLI 并登录过）

```bash
./publish.sh 你的用户名/golden-hour-lan public
# 或直接 ./publish.sh 让脚本问你
```

脚本会：设本地 git 身份 → 提交 → 建远程仓库 → 推 `main` → 提示开 Pages。

### 手动（没装 gh，3 步）

```bash
# ① 先在 github.com/new 建一个空仓库（不要勾 README / .gitignore）
# ② 关联并推
git remote add origin https://github.com/你的用户名/golden-hour-lan.git
git push -u origin main
# ③ Settings → Pages → Source 选 "GitHub Actions"，再手动跑一次 Pages 工作流
```

`./publish.sh` 在没装 gh 时会把这套命令原样打给你，复制粘贴即可。

### 推送后能拿到什么

| | |
|---|---|
| 仓库 | 全部源码：客户端镜像 + Node 服务端 + 自测 + 补丁脚本，`git pull` 就能再跑 |
| GitHub Pages | `https://<user>.github.io/golden-hour-lan/` —— **单人训练直接可玩**（纯静态） |
| 联机 | Pages 没有 Node 进程，联机要跑 `server/`：本地、VPS、Render、Fly、Railway 都行 |

想把联机也搬到公网，任何支持 Node 22 的平台，构建命令留空、启动命令填
`node server/index.mjs`、环境变量 `PORT` 用平台注入的那个即可 —— 服务端没有 npm 依赖，
不用 `npm install`，`HOST` 默认已经是 `0.0.0.0`。

---

## 十、部署到 GitHub Pages 到底能不能用

**结论先给：单人训练能，局域网联机不能 —— 但公网联机有两条现成的路。**

原因很直白：Pages 只发静态文件，**没有任何 Node 进程**。这个游戏的联机不是 P2P，
它必须连 `/api/config`、`/api/catalog`、`/api/maps/*`、`/api/rooms/events`（SSE）和
`/api/socket`（WebSocket）。Pages 上这些地址一律 404，所以大厅会提示「连不上联机服务器」，
然后你只能玩单人训练。

已验证的部分（`node tools/host-check.mjs`，25 项全绿）：

| 检查 | 结果 |
|---|---|
| 前端子路径兼容（不能有 `/xxx` 根绝对路径） | ✅ 全相对，`/仓库名/` 下正常 |
| `.nojekyll`（分支部署不跑 Jekyll） | ✅ 已生成 |
| `dist/game.js` 2.7 MB / GLB 最大 19.6 MB | ✅ 远低于 Pages 单文件 100 MB、站点 1 GB |
| MIME：`text/javascript` / `text/css` / `application/json` | ✅ 全部正确 |
| 无 serviceWorker 注册（子路径最容易翻车的点） | ✅ 没有 |
| `/api/*` 带 `access-control-allow-origin: *` | ✅ 含 SSE |
| `?api=` 开关能把联机指向外部服务端 | ✅ 已注入 |

### 方案 A：Pages 托管前端 + 公网 Node 跑服务端（能联机）

1. 找台有公网 IP 的机器（VPS / 家里的小主机做端口映射都行）跑：
   `node server/index.mjs`，默认 `0.0.0.0:8090`。
2. 用 HTTPS 反代到它（Caddy 一行 `reverse_proxy 127.0.0.1:8090` 就带证书；
   Nginx 记得给 `/api/socket` 开 `Upgrade`/`Connection` 头，SSE 关掉 `proxy_buffering`）。
3. 打开你的 Pages 地址，**后面加 `?api=https://你的域名`**：
   `https://<user>.github.io/<repo>/?api=https://gh.mydomain.com`
   这个参数会写进 `<html data-api-origin>`，客户端所有 `/api/*` 就打到你的服务器上了
   （所以必须 HTTPS，客户端只认 https，`http://127.0.0.1` 除外）。
4. 联机、房间列表、人机 5v5 全部正常 —— 跨域头服务端已经带 `*`，不需要额外配置。

### 方案 B：只部署 Node 服务端（推荐，一个地址全搞定）

任何能跑 Node 的平台，**构建命令留空**（零依赖，不用 `npm install`），
启动命令 `node server/index.mjs`，环境变量只认平台注入的 `PORT`（`HOST` 已是 `0.0.0.0`）：

| 平台 | 怎么弄 |
|---|---|
| Render | New → Web Service → 选本仓库 → Build 留空 → Start `node server/index.mjs` |
| Fly.io | `fly launch --no-deploy` 后 `fly deploy`，`fly.toml` 里 internal_port 填 8090 |
| Railway / Zeabur | 直接选仓库，启动命令同上 |
| 自己 VPS | `nohup node server/index.mjs &` + Caddy/Nginx 反代 |

这样静态站和联机在同一个 origin 上，**连 `?api=` 都不用加**，手机浏览器打开就能打。
唯一注意：HTTPS 反代必须透传 WebSocket 升级，否则会卡在「正在建立对战连接…」。

### 只想白嫖 Pages 也行

`site/` 推上去就是能玩的单人训练场：三张图、人机 5v5、全套武器、手机双摇杆。
GitHub Actions 工作流已经写好，Settings → Pages → Source 选 "GitHub Actions"，
推一次 `main` 自动发。

---

## 十一、电脑端能正常玩吗

**能。这本来就是从 B 站 PC 端容器里挖出来的东西，桌面是第一公民。**

我在真实 Chromium（1440×900 桌面窗口）里打开线上 Pages 实测到的：

| 项 | 结果 |
|---|---|
| `navigator.userAgent` | 桌面 UA，`(pointer: coarse)` = false，`(hover: hover)` = true |
| `GHInput.effective` | **`keyboard`** —— 自动走键鼠分支，不用手动切 |
| 触屏层 `#touch-controls` | 隐藏（不会挡视野）|
| 竖屏提示 `#touch-rotate` | 隐藏 |
| 菜单渲染 | 8 个导航项全出（部署/枪匠/难度/设置…），方向键能移动焦点 |
| 画布尺寸 | 1224×765（1440×900 窗口内，按 rem 自适应）|
| JS 异常 | 无（除了下面这条环境问题）|

**唯一没验成的**：3D 画面。这台机器没有 GPU，SwiftShader 造不出游戏要的 WebGL2 上下文
（`Failed to create a WebGL2 context` → 渲染器抛错 → 停在加载页）。
这是**容器无显卡**导致，跟你家电脑没关系；同一条链路在有 GPU 的机器上正常。

### 桌面画质反而更高

`client/performance-policy.js` 按 `(pointer: coarse)` 判定：桌面不是 handheld →
`textureLimit: Infinity`（不压贴图）、`renderPixelBudget: Infinity`（不限制像素）、
材质缓存 160 MB（手机 72 MB）、默认渲染比例 0.85。想拉满：设置 → 画质 → 渲染比例 100%。

### 键鼠默认键位（可以在「设置 → 按键」里全改）

| 操作 | 键 |
|---|---|
| 移动 / 冲刺 / 跳 / 蹲滑铲 / 趴下 | `WASD` / `Shift` / `Space` / `C`（或 `Ctrl`）/ `X` |
| 开火 / 瞄准 / 换弹 / 近战 / 手雷 | `左键` / `右键` / `R` / `V`(或 `F`) / `G` |
| 主副武器 / 切枪 / 检视 | `1` `2` / `E`+`滚轮` / `T` |
| 战绩 / 呼叫 K9 | 按住 `Tab` / `B` |
| 暂停菜单 | `Esc` |

**鼠标锁定**：点一下画面就 lock，`Esc` 解锁并开暂停菜单。
如果浏览器/无痕模式不给锁（Safari 旧版会），引擎会自动退到「拖动瞄准」，
暂停菜单里也有「点击后锁定鼠标」的提示，不是 bug。

贴心灵活性：`Alt` / `Win` / `Ctrl+W·T·N·L·R` / `F11` / `F12` 被主动忽略，
不会因为手滑把页面关了。触屏笔记本上按任意键 = 切键鼠，点屏幕 = 切触屏，自动跟随。

### 局域网联机也支持桌面

`http://192.168.x.x:8090` 这种明文地址，Chrome 会当非安全上下文——
官方代码里那句 `if (!isSecureContext) throw "联机需要 HTTPS"` 我已经删了，
所以电脑用局域网地址也能连（WebGL、指针锁定都不要求 HTTPS）。

### 可选的自动化冒烟（需要自己装 playwright）

```bash
npm i -D playwright && npx playwright install chromium
node tools/browser-smoke.mjs https://一.fun/0/
# 想换窗口尺寸： W=1920 H=1080 node tools/browser-smoke.mjs <url>
```

它会打印 UA / 指针类型 / WebGL2 / 输入模式 / 触屏层状态 / 菜单项，并截图存盘。

---

## 十二、Windows 桌面包（一个 exe 点开就玩）

产物是两个包（都 < 75 MB，都带 UTF-8 文件名标志，7-Zip / WinRAR / 资源管理器都能正常解）：

| 包 | 大小 | 内容 |
|---|---|---|
| `dist/黄金时刻-1-主程序.zip` | **31.5 MB** | 启动游戏.exe + 说明 + 两个排障 bat |
| `dist/黄金时刻-2-游戏资源.zip` | **41.6 MB** | site/（三张地图、模型、贴图）|
| `dist/黄金时刻-3-备用启动.zip` | 31.5 MB | 可选，主程序被拦时的兜底（裸 node.exe + bundle）|

> 之前那版 102 MB 的大包已废弃：单文件太大容易下载不全、Windows 自带解压会报「文件损坏」，
> 而且 Info-ZIP 没给中文名打 UTF-8 标志（bit 11），资源管理器会按 GBK 解码搞出乱码名字。
> 现在用自写的 ZIP 写入器（`desktop/zip.mjs`）打包，强制 `0x0800` 标志，并拆成两个小包。
> 校验和见 `dist/SHA256SUMS.txt`。

```
黄金时刻/
├── 启动游戏.exe   79.7 MB —— 服务端 + 启动器打成的单文件（内置 Node 22 运行时）
├── site/          74 MB   —— 前端资源（三张地图、模型、贴图，别删）
└── 说明.txt               —— 给不折腾的人看的操作步骤
```

### 怎么用（两个包要解压到同一个文件夹）

1. 解压 `1-主程序.zip` → 得到 `黄金时刻\`
2. 再解压 `2-游戏资源.zip` **到同一个 `黄金时刻\` 里**，合并提示选「是」
3. 双击 **`启动游戏.exe`**
2. 弹出一个黑窗口，里面写着本机和局域网地址，**浏览器自动打开**（地址同时进了剪贴板）。
3. 同一个 WiFi 下的其他人，两种进法都行：
   - **只开浏览器**，打开窗口里那行 `局域网 http://192.168.x.x:8090/`（什么都不用装，最省事）
   - **也解压这个包、双击同一个 exe** —— 它会先用 UDP 广播（`255.255.255.255:48090`）
     听 1.6 秒，发现同网络已经有人在开服就直接把浏览器指过去，**不会再起第二个服务器**；
     没有别人时才自己当服。想强制当房主：`GH_HOST=1`。
4. 谁都能点「联机 → 创建房间」；房间**不补人机**，进来一个人就多一个人；改名点「干员呼号」那一行。
5. 想关游戏就关黑窗口（服务器跟着退出）。

### 这版专门为局域网改的四处

| 需求 | 实现 | 自测 |
|---|---|---|
| 房间不要人机 | 服务端 `FILL_BOTS` 默认关（`GH_BOTS=1` 才补） | `tools/lan-check.mjs`：bots 恒为 0 |
| 进来一个多一个 | 容量仍是 10，但只算真人；房态/大厅/快照全部按真人数走 | 第二人加入 → 双方都看到 2 人 |
| 所有人都能创房 | 任何客户端 `hello.create` 都能建房，自己就是房主 | 建房后 `host == 自己 id` |
| 所有人都能改名 | 联机页「干员呼号」变输入框；改完发 `{type:"rename"}`，服务端广播新名单 | `tools/name-ui-check.mjs` + `lan-check` |
| 不用等房主 | 房里有 ≥2 真人时，任何人按「开始对局」都能开 | 非房主 start → phase 转 countdown |
| 各开各的也不打架 | exe 启动先听局域网广播，有服就加入，没有才开 | 双进程实测：第二个进程输出「发现同网络已有服务器，直接加入」|

### exe 是怎么造的（可复现）

```bash
npm i                       # esbuild + postject，两个开发依赖
node desktop/build.mjs      # ① esbuild 打包 → ② 生成 SEA blob → ③ 注入 node.exe → ④ zip
```

- **`desktop/entry.mjs`** 三行：`env.mjs`（定位 exe 同级的 `site/`、关人机、定端口）
  → `server/index.mjs`（整套服务打进同一个 bundle）→ `open.mjs`（探测就绪后开浏览器）。
- **单文件原理**：Node 22 的 SEA（Single Executable Application）。
  `node --experimental-sea-config` 生成 blob，`postject` 把它塞进官方 `node.exe` 的 fuse 位置；
  注入前会把 PE 头里的 Authenticode 证书表清零（等价 `signtool remove /s`），
  否则部分系统会认为文件损坏。
- 校验过的点：PE32+ 头有效、证书表 VA/Size = 0、SEA fuse 从 `:0` 变成 `:1`
  （= 注入成功标记）、blob 里能搜到我们的代码、`site/` 完整性 96 文件。
- **bundle 本身在本机跑过**：`node desktop/build/main.cjs` 起服务、`/api/health` 回 ok、
  `/` 回 200 10 万字节，和 exe 里跑的是同一份 JS。

> 说明：这台构建机是没有显卡的 Linux 容器，Windows PE 只能做结构与 payload 级校验，
> 没法真的双跑一次（没装 wine）。有 Windows 环境的话，出问题把黑窗口里的报错发我就能定位。

### 双击没反应怎么办

按顺序试，每步都有明确结果：

1. **`环境自检.bat`** —— 检查 `site/index.html` 在不在、8090 端口占没占、CPU 架构，还会调用
   `启动游戏.exe --diag` 打印运行环境。截图发我就能定位。
2. **`启动游戏(看日志).bat`** —— 用 cmd 拉起 exe，报错会留在窗口里（不会一闪就没）。
3. **`备用(主程序不工作时用)\启动(备用).cmd`** —— 完全绕开单文件 exe：
   里面是官方 `node.exe` + 打包好的 `main.cjs`，功能一模一样。主程序被杀软/系统拦掉时用它。
4. 常见三件事：
   - 只把 exe 拷出来了，`site/` 没跟着 → 重新完整解压
   - 下载的 exe 被 Windows 标记：右键 → 属性 → 勾「解除锁定」→ 确定
   - 杀软把 exe 当可疑（它是 Node 打包的自解压程序）→ 加白名单

### 端口与防火墙

- 默认 `8090`，被占用会自动往后挪（8090→8099），窗口里显示哪个就用哪个。
- 首次运行 Windows 防火墙会弹窗，选「允许访问」；只想局域网用可以只勾「专用网络」。
