# VTuber 虚拟主播演播台与 B 站直播弹幕模块 (`/live`)

在 **无 GPU 的 4G 轻量云服务器** 上，以 **零云端渲染成本** 实现 AI 宠物（小鲸鲸）的 **单人 VTuber 虚拟主播直播间**：一边看清共享的游戏/视频画面、听懂视频台词与游戏语音、读取 B 站真实直播间弹幕/礼物/SC/上舰，一边以 **60fps DeepSeek-chan（大肥鱼）Live2D** 实时对口型、做表情动作、持续解说互动，并无缝接入 **OBS 推流至 B 站** 与 **本地一键录制合成实况视频**。

---

## 1. 架构概览（零服务器 GPU 负担）

```text
[电脑 Chrome / Edge: /live 演播台]                   [云服务器 dsh-pet :3300 (零新增进程)]
 ├─ 16:9 共享画面 (游戏窗口/B站/电影/桌面)             ├─ live-web-endpoint.mjs (/ws/live & /ws/live-mirror)
 ├─ 60fps DeepSeek-chan Live2D (Cubism 5.1.0 WebGL)  │   ├─ 单人主播导播循环 (礼物/SC > 弹幕 > 画面变化 > 防冷场 > 进房)
 ├─ 50fps 样本级 PCM 对口型 + 15 微表情 + 16 动作     │   ├─ 通道 2 ScreenAudioListener (静默听译视频台词, 绝不打断)
 ├─ BroadcastChannel 0ms 同步 ──► OBS 绿幕独立窗      │   ├─ bili-live-danmaku.mjs (WBI + buvid3 + Brotli/Zlib 实时弹幕)
 ├─ MediaRecorder 1080p30 合成录像 (画面+人物+混音)    │   └─ bili-firewall.mjs (硬公私隔离 + 入站防注入 + 出站隐私拦截)
 └─ 只读 /ws/live-mirror ──────► OBS 透明浏览器源      └─ call-engine.mjs (isLivestream 公开主播模式 + 实时原声 TTS)
```

---

## 2. 核心特性（v2.0 自主控场升级）

1. **快节奏高密度 + 流式首句抢跑 + 专属元气主播声线**：
   - `call-engine.mjs` 直播模式启用专属快节奏 `LIVESTREAM_TTS_INSTRUCTION`（语速轻快活泼利落、80ms 紧凑句间换气）与 **流式分句抢跑 TTS**，每轮输出 **2~4 句（55~110 字）高信息密度口语**，彻底告别电话慢速与长冷场。
   - 导播节拍提速至 **450ms**，三档直播频率为 **`极速 2.0s`** / **`正常 3.8s`**（默认）/ **`轻松 7.5s`**，浏览器端画面差分采样提速至 **450ms**。
2. **「主播即主体」第一人称控场视角**：
   - 彻底脱离被动“陪聊/捧哏”视角，全程以「我（小鲸鲸）」主导游戏决策、视频进度、话题议程与立 Flag 整活，支持随时开麦插话与导播悄悄话（耳返）。
3. **三层真正自主操作控制闭环（告别别人代玩！）**：
   - **层 1 · 零配置演播台内置自玩游戏**：舞台内置 **🧩 2048 冲分 / ⚫ 五子棋（支持开启「弹幕挑战」，B 站水友发坐标如 `H8` 即可直接落白子与小鲸鲸实战！）/ 💣 扫雷排雷**，小鲸鲸通过 `[PLAY:...]` 亲手执行每一步操作并实时高能解说。
   - **层 2 · 零配置本地视频自主遥控**：导入任意 `.mp4/.webm` 视频到舞台，小鲸鲸实时看画面 + 听通道 2 台词，并亲手输出 `[CTRL:pause|play|back|forward|speed:...]` 自己按暂停细讲、倒回 5 秒重看名场面或快进。
   - **层 3 · 电脑「主播之手」(`templates/pet-live-pilot.mjs`) + `game-hub`**：跨平台零依赖本机控制器（macOS 原生 JXA CoreGraphics / Windows 原生 PowerShell `user32.dll`），仅允许白名单播控/游戏按键与归一化点击（需显式 `--allow-click`），支持 `/live` 演播台一键紧急暂停熔断，让小鲸鲸亲手控制电脑上的 B 站网页播放器与任意桌面游戏；同时兼容 `game-hub`（Minecraft / Balatro / 杀戮尖塔）。
4. **B 站真直播间弹幕接入 (`templates/bili-live-danmaku.mjs`) & 公私防火墙 (`templates/bili-firewall.mjs`)**：
   - 完整实现 WBI 签名 `getDanmuInfo`、`buvid3` + `uid` 鉴权、30s 心跳、Brotli/Zlib 嵌套解包与断线重连，支持自动检测自有直播间号、连接任意房间与模拟弹幕/礼物/SC/上舰演练。
   - 硬性公私隔离（绝不读/写 QQ 私聊记忆）+ 入站弹幕 Prompt Injection 过滤 + 出站流式逐句隐私审计。
5. **双路径零折腾 OBS 推流 + 本地合成录制**：
   - **方式一（最稳推荐）**：一键弹出 `#00b140` 绿幕独立窗（本地 `BroadcastChannel` 0ms 同步，免自签证书问题），OBS 窗口采集 + 色度键直推 B 站。
   - **方式二（OBS 透明浏览器源）**：独立只读 `overlayToken` 仅授权 `/live?mode=overlay`、`/live2d/*` 与只读 `/ws/live-mirror`，严格隔离后台管理接口。
   - **本地一键录制实况**：自动兼容内置自玩游戏 / 本地视频 / 共享桌面，本地合成 WebM 实况视频并下载。

---

## 3. 相关模板文件

- [`templates/bili-live-danmaku.mjs`](./templates/bili-live-danmaku.mjs) — B 站直播间 WBI + Brotli/Zlib 实时弹幕 WebSocket 客户端与房间探测
- [`templates/live-web-endpoint.mjs`](./templates/live-web-endpoint.mjs) — `/ws/live` 演播台、`/ws/live-mirror` OBS 只读镜像、`/ws/pilot` 主播之手与 450ms 自主导播引擎
- [`templates/live-studio-ui.mjs`](./templates/live-studio-ui.mjs) — `/live` 四大内容源自主演播台（内置 2048/五子棋/扫雷 + 本地视频自控 + 共享屏 + OBS 绿幕/透明源 + 实况录屏）
- [`templates/pet-live-pilot.mjs`](./templates/pet-live-pilot.mjs) — 跨平台（macOS / Windows）零依赖「主播之手」本机键鼠安全控制器
- [`templates/call-engine.mjs`](./templates/call-engine.mjs) — `isLivestream` 快节奏元气主播声线、流式分句抢跑 TTS、`[PLAY]`/`[CTRL]` 实时同步执行与出站审计
- [`templates/bili-firewall.mjs`](./templates/bili-firewall.mjs) — `livestream` 频道隐私审核支持
- [`templates/qq-call-adapter.mjs`](./templates/qq-call-adapter.mjs) & [`templates/pet-portal.mjs`](./templates/pet-portal.mjs) — `/ws/live`、`/ws/live-mirror`、`/ws/pilot` 与 `/api/live/pilot-script` 安全代理

---

## 4. 模型版权与合规说明

仓库不包含任何 `.moc3` / 贴图 / `.vrm` 二进制模型文件。实际部署使用的开源免费模型署名为：
- **DeepSeek-chan（大肥鱼）Live2D**：原画及拆分：神宫凉子 · Live2D 建模：霓虹猫_NeonNeko（神宫凉子免费配布模型，遵循原作者配布条款，仅作个人非商用体验与直播互动展示）。
- **Live2D Mao**（备选）：遵循 Live2D Inc. Free Material License。
