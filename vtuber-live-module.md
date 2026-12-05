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

## 2. 核心特性

1. **纯单人主播为主 + 可选开麦插话**：
   - 默认麦克风关闭（不触发 120s 电话沉默挂断），由服务端 **VTuber 导播循环** 自主控场：
     - **优先级 0**：导播悄悄话（耳返指令，观众画面不可见，随时暗中提示主播）。
     - **优先级 1**：礼物 / SC 醒目留言 / 舰长上舰立刻点名感谢并触发欢呼表情动作。
     - **优先级 2**：B 站观众弹幕批量聚合回复（结合当前共享画面与通道 2 屏幕台词一起回答）。
     - **优先级 3**：游戏/视频画面发生明显变化时自动实时解说吐槽。
     - **优先级 4**：可调 3 档防冷场节奏（`话痨 9s` / `自然 15s` / `淡定 25s`），画面长期静止时通过 `[SILENT]` 自动克制不车轱辘重复。
     - **优先级 5**：冷场时偶尔欢迎新进房/新关注观众。
   - 随时可勾选「🎤 开麦插话」切回双人连麦陪玩。
2. **B 站真直播间弹幕接入 (`templates/bili-live-danmaku.mjs`)**：
   - 自动探测本地登录态（`bili-cookies.json`，脱敏不回传凭据）对应的自有直播间号，并支持手动填入**任意短号/长号 B 站直播间**实时连接；
   - 完整支持 WBI 签名 `getDanmuInfo`、`buvid3` + `uid` 鉴权、30s 心跳、Brotli (`ver=3`) / Zlib (`ver=2`) 嵌套子包解包与断线自动重连；
   - 内置「模拟弹幕 / 模拟礼物 / 模拟 SC / 模拟上舰」演练按钮，正式上播前可完整彩排。
3. **硬性公私隔离与安全护栏 (`templates/bili-firewall.mjs`)**：
   - 直播会话绝不读取 QQ 私聊记忆、好友印象、私密日记或真实城市，下播后也不写回 QQ 记忆；
   - 入站弹幕与 SC 全部经 `inspectStrangerInput` 检测，命中 Prompt Injection / 隐私探针 / 广告引流自动标记拦截，绝不喂给主播大脑也不上 OBS 镜像墙；
   - 出站口播在送入 TTS 发声前经 `auditPublicText(..., { kind: 'livestream' })` 复检，拦截手机号、长串数字、邮箱、IP、密钥与自定义私域黑名单词表。
4. **双路径零折腾 OBS 推流 + 本地合成录制**：
   - **方式一（最稳推荐，免自签证书问题）**：点「🪟 弹出 OBS 绿幕窗」打开纯净 `#00b140` 绿幕独立窗（通过浏览器本地 `BroadcastChannel` 0ms 同步 60fps 口型/表情/字幕/弹幕），OBS 添加「窗口采集 + 色度键」即刻推流 B 站。
   - **方式二（OBS 透明浏览器源）**：使用独立只读 `overlayToken`（存储在 `state/live-overlay-token`，权限 `0600`，仅授权 `/live?mode=overlay`、`/live2d/*` 与只读 `/ws/live-mirror`，严格隔离所有管理接口，支持一键刷新重置）。
   - **本地一键录制实况**：浏览器实时合成「共享画面 + Live2D + 字幕弹幕 + 画面原声/小鲸鲸语音混音」导出 `.webm` 实况录像。

---

## 3. 相关模板文件

- [`templates/bili-live-danmaku.mjs`](./templates/bili-live-danmaku.mjs) — B 站直播间 WBI + Brotli/Zlib 实时弹幕 WebSocket 客户端与房间探测
- [`templates/live-web-endpoint.mjs`](./templates/live-web-endpoint.mjs) — `/ws/live` 演播台后端、`/ws/live-mirror` OBS 只读镜像与单人主播导播引擎
- [`templates/live-studio-ui.mjs`](./templates/live-studio-ui.mjs) — `/live` 演播台前端与 `/live?mode=overlay` OBS 绿幕/透明覆盖源
- [`templates/call-engine.mjs`](./templates/call-engine.mjs) — 新增 `isLivestream` 公开虚拟主播模式与出站隐私复检钩子
- [`templates/bili-firewall.mjs`](./templates/bili-firewall.mjs) — 新增 `livestream` 频道审核支持
- [`templates/qq-call-adapter.mjs`](./templates/qq-call-adapter.mjs) & [`templates/pet-portal.mjs`](./templates/pet-portal.mjs) — 路由挂载与只读 `overlayToken` 权限隔离

---

## 4. 模型版权与合规说明

仓库不包含任何 `.moc3` / 贴图 / `.vrm` 二进制模型文件。实际部署使用的开源免费模型署名为：
- **DeepSeek-chan（大肥鱼）Live2D**：原画及拆分：神宫凉子 · Live2D 建模：霓虹猫_NeonNeko（神宫凉子免费配布模型，遵循原作者配布条款，仅作个人非商用体验与直播互动展示）。
- **Live2D Mao**（备选）：遵循 Live2D Inc. Free Material License。
