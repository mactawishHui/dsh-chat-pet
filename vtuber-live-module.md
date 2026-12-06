# VTuber 虚拟主播演播台与 B 站直播弹幕模块 (`/live`)

在 **无 GPU 的 4G 轻量云服务器** 上，以 **零云端渲染成本** 实现 AI 宠物（小鲸鲸）的 **单人 VTuber 虚拟主播直播间**：一边看清共享的游戏/视频画面、听懂视频台词与游戏语音、读取 B 站真实直播间弹幕/礼物/SC/上舰，一边以 **60fps DeepSeek-chan（大肥鱼）Live2D** 实时对口型、做表情动作、持续解说互动，并无缝接入 **OBS 推流至 B 站** 与 **本地一键录制合成实况视频**。

---

## 1. 架构概览（零服务器 GPU 负担 · v2.1 双脑互动影游架构）

```text
[电脑 Chrome / Edge: /live 演播台 + Windows Steam 游戏]     [云服务器 dsh-pet :3300 (零新增进程)]
 ├─ 16:9 舞台内容源 (🕵️ 互动影游 / 共享屏 / 本地视频 / 自玩游戏) ├─ live-web-endpoint.mjs (/ws/live & /ws/live-mirror & /ws/pilot)
 │   └─ 离屏 10×10 隐形坐标刻度网格 (仅发 AI，观众/OBS 100% 干净) │   ├─ 主语音导播大脑 (450ms 节拍 · 流式分句抢跑 TTS · 元气主播声线)
 ├─ 60fps DeepSeek-chan Live2D (Cubism 5.1.0 WebGL)         │   ├─ fmv-reflex-brain.mjs (独立并行快反视觉大脑 + 剧情/死局避坑账本)
 ├─ 50fps 样本级 PCM 对口型 + 15 微表情 + 16 动作            │   ├─ 通道 2 ScreenAudioListener (静默听译游戏配音台词, 绝不打断)
 ├─ pet-live-pilot.mjs (Windows 常驻 DPI 感知 <8ms 窗口锁区操控) │   ├─ bili-live-danmaku.mjs (WBI + buvid3 + Brotli/Zlib 实时弹幕)
 ├─ BroadcastChannel 0ms 同步 ──► OBS 绿幕独立窗              │   └─ bili-firewall.mjs (硬公私隔离 + 入站防注入 + 出站隐私拦截)
 └─ MediaRecorder 1080p30 合成录像 / 只读 OBS 透明浏览器源     └─ call-engine.mjs (isLivestream 第一人称主播模式 + 实时原声 TTS)
```

---

## 2. 核心特性（v2.0 自主控场 + v2.1 双脑影游 + v2.2 精炼节奏与闭环键位自适应）

1. **快节奏精炼表达 + 流式首句抢跑 + 专属元气主播声线（v2.2 去水分）**：
   - `call-engine.mjs` 直播模式启用专属快节奏 `LIVESTREAM_TTS_INSTRUCTION`（语速轻快活泼利落、80ms 紧凑句间换气）与 **流式分句抢跑 TTS**，按场景动态控字数：**普通剧情对话/单步操作只说 1 句利落短评（12~35 字）立刻推进**，仅在真正遇到关键线索、剧情反转、生死选项或长弹幕互动时展开 **2~3 句干货（35~68 字）**，彻底消除对着一句话唠半天与主持人水词套话。
   - 导播节拍提速至 **450ms**，三档直播频率为 **`极速 2.0s`** / **`正常 3.8s`**（默认）/ **`轻松 7.5s`**，浏览器端画面差分采样提速至 **450ms**。
2. **「主播即主体」第一人称控场视角**：
   - 彻底脱离被动“陪聊/捧哏”视角，全程以「我（小鲸鲸）」推进游戏进度、操控视频与带动弹幕，支持随时开麦插话与导播悄悄话（耳返）。
3. **v2.1/v2.2 互动影游 & 视觉小说双脑自适应模式（通用适配《人狼村之谜》《隐形守护者》等 Steam 剧情游戏）**：
   - **独立并行「快反决策大脑」(`templates/fmv-reflex-brain.mjs`)**：开启 `🕵️ 互动影游` 后，后台独立运行轻量 `deepseek-flash (reasoningEffort: off)` 视觉会话，说话期间也能并行盯屏，在限时选项（3~8 秒倒计时）、QTE 闪光圆环或「死神降临 / 重新选择」弹窗出现时 ~1.0~1.5s 内直发 `/ws/pilot` 抢点保命；自动从锁定窗口名或标题页识别当前游戏，不再硬编码游戏名。
   - **闭环操控反馈与按键自适应（告别死按空格弹菜单！）**：
     - 统一记录快反脑与主语音脑发出的每一次操作并在下一帧核查反馈 `lastActionOutcome`；一旦发现某键弹出系统菜单（如《人狼村之谜》按 Space 会弹菜单）或连续无效，立即**拉黑该推进键** + 自动右键 `right_click` / `Esc` 收起菜单 + 切换并锁定 **左键点击安全对话区（避开底栏 `SKIP/AUTO/LOG/MENU`）或 `Enter`**，同时在主语音转发层加硬护栏彻底阻断复犯。
     - 若玩家短暂切到游戏的「按键设置 / 操作说明」页面，快反脑会自动摘记真实键位并同步给主语音大脑与侧边栏。
     - **兼顾实拍影游与文字 ADV**：实拍播片期间画面持续动态变化（绝不误点）；文字对话静止等待翻页且主播说完短评后，自动平滑左键翻页不刷屏抢话。
   - **观众不可见的 10×10 AI 隐形坐标刻度网格**：`/live` 演播台只在发给 AI 大脑的离屏 JPEG 上叠加带深色底框的 `0.1~0.9` 坐标标尺（舞台画面、OBS 推流与本地录屏 100% 干净无网格），同时开放给快反脑与主语音脑使用。
   - **剧情推理与死局避坑账本**：自动记录近期剧情节点、关键抉择、死局避坑与已探明键位，并实时展示在演播台侧边栏。
   - **Windows Steam 常驻 DPI 感知极速操控 (`templates/pet-live-pilot.mjs`)**：
     - 启动时一次编译常驻 C# Win32 引擎（Per-Monitor DPI v2 + System DPI 回退，自动兼容 125%/150%/200% 缩放与中文 CP936/UTF-8 标题，每次点击/按键延迟 **`<8ms`**，并在点击前执行 1px 悬停微移以可靠触发 Unity UGUI 悬停态）。
     - 支持 `--window "人狼村|Raging|隐形守护者|Invisible"`（可在 `/live` 直接修改关键词）自动锁定游戏窗口客户区并扣除 Windows 标题栏/边框；新增 `right_click` 右键关菜单、QTE 有界 `rapid_click` 与 `mash`，所有点击需显式 `--allow-click` 且支持演播台一键熔断。
4. **三层真正自主操作控制闭环（告别别人代玩！）**：
   - **层 1 · 零配置演播台内置自玩游戏**：舞台内置 **🧩 2048 冲分 / ⚫ 五子棋（支持开启「弹幕挑战」，B 站水友发坐标如 `H8` 即可直接落白子与小鲸鲸实战！）/ 💣 扫雷排雷**，小鲸鲸通过 `[PLAY:...]` 亲手执行每一步操作并实时高能解说。
   - **层 2 · 零配置本地视频自主遥控**：导入任意 `.mp4/.webm` 视频到舞台，小鲸鲸实时看画面 + 听通道 2 台词，并亲手输出 `[CTRL:pause|play|back|forward|speed:...]` 自己按暂停细讲、倒回 5 秒重看名场面或快进。
   - **层 3 · 电脑「主播之手」(`templates/pet-live-pilot.mjs`) + `game-hub`**：跨平台零依赖本机控制器（Windows 常驻 DPI 感知 Win32 / macOS 原生 JXA CoreGraphics），支持自主玩 Steam 互动影游、控制 B 站网页播放器与任意桌面游戏；同时兼容 `game-hub`（Minecraft / Balatro / 杀戮尖塔）。
5. **B 站真直播间弹幕接入 (`templates/bili-live-danmaku.mjs`) & 公私防火墙 (`templates/bili-firewall.mjs`)**：
   - 完整实现 WBI 签名 `getDanmuInfo`、`buvid3` + `uid` 鉴权、30s 心跳、Brotli/Zlib 嵌套解包与断线重连，支持自动检测自有直播间号、连接任意房间与模拟弹幕/礼物/SC/上舰演练。
   - 硬性公私隔离（绝不读/写 QQ 私聊记忆）+ 入站弹幕 Prompt Injection 过滤 + 出站流式逐句隐私审计。
6. **双路径零折腾 OBS 推流 + 本地合成录制**：
   - **方式一（最稳推荐）**：一键弹出 `#00b140` 绿幕独立窗（本地 `BroadcastChannel` 0ms 同步，免自签证书问题），OBS 窗口采集 + 色度键直推 B 站。
   - **方式二（OBS 透明浏览器源）**：独立只读 `overlayToken` 仅授权 `/live?mode=overlay`、`/live2d/*` 与只读 `/ws/live-mirror`，严格隔离后台管理接口。
   - **本地一键录制实况**：自动兼容内置自玩游戏 / 本地视频 / 共享桌面 / 互动影游，本地合成 WebM 实况视频并下载。

---

## 3. 相关模板文件

- [`templates/fmv-reflex-brain.mjs`](./templates/fmv-reflex-brain.mjs) — 互动影游独立并行「快反决策大脑」与剧情/死局避坑账本（限时选项 / QTE / 坏结局极速识别）
- [`templates/pet-live-pilot.mjs`](./templates/pet-live-pilot.mjs) — 跨平台（Windows 常驻 DPI 感知 `<8ms` 窗口锁区 + QTE 连点 / macOS JXA）零依赖「主播之手」安全控制器
- [`templates/bili-live-danmaku.mjs`](./templates/bili-live-danmaku.mjs) — B 站直播间 WBI + Brotli/Zlib 实时弹幕 WebSocket 客户端与房间探测
- [`templates/live-web-endpoint.mjs`](./templates/live-web-endpoint.mjs) — `/ws/live` 演播台、`/ws/live-mirror` OBS 只读镜像、`/ws/pilot` 主播之手与双脑 450ms 自主导播引擎
- [`templates/live-studio-ui.mjs`](./templates/live-studio-ui.mjs) — `/live` 五大内容源自主演播台（互动影游 + 10×10 隐形标尺 + 剧情账本 + 自玩 2048/五子棋/扫雷 + 本地视频自控 + OBS 源 + 录屏）
- [`templates/call-engine.mjs`](./templates/call-engine.mjs) — `isLivestream` 快节奏元气主播声线、互动影游人设、流式分句抢跑 TTS、`[PLAY]`/`[CTRL]` 实时同步执行与出站审计
- [`templates/bili-firewall.mjs`](./templates/bili-firewall.mjs) — `livestream` 频道隐私审核支持
- [`templates/qq-call-adapter.mjs`](./templates/qq-call-adapter.mjs) & [`templates/pet-portal.mjs`](./templates/pet-portal.mjs) — `/ws/live`、`/ws/live-mirror`、`/ws/pilot` 与 `/api/live/pilot-script` 安全代理

---

## 4. 模型版权与合规说明

仓库不包含任何 `.moc3` / 贴图 / `.vrm` 二进制模型文件。实际部署使用的开源免费模型署名为：
- **DeepSeek-chan（大肥鱼）Live2D**：原画及拆分：神宫凉子 · Live2D 建模：霓虹猫_NeonNeko（神宫凉子免费配布模型，遵循原作者配布条款，仅作个人非商用体验与直播互动展示）。
- **Live2D Mao**（备选）：遵循 Live2D Inc. Free Material License。
