# Pet Portal — 统一远程 HTTPS 管理台与物理三通道看屏网关

> **文档定位**：消除每次看屏/改白名单都需要本机开 SSH 端口转发的繁琐流程，提供一个**手机与电脑浏览器均可直接打开的统一远程 HTTPS 管理台**（`https://<公网IP或域名>:8443`），整合 **QQ 私聊/群聊/语音白名单热管理（支持搜好友昵称一键放行）+ 物理三通道 1080p 看屏推音 + 服务状态与密码安全**；同时附带**仅管理员 QQ 生效的私聊 `/白名单` 快捷口令**。  
> **模板文件**：[`templates/pet-portal.mjs`](./templates/pet-portal.mjs)（零外部框架独立网关，~35 MB 内存）、[`templates/qq-call-adapter.mjs`](./templates/qq-call-adapter.mjs)（`GET/POST /api/call/whitelist` 热更新接口）。

---

## 1. 安全边界与架构

```mermaid
flowchart LR
  User["手机 / 电脑浏览器<br/>https://<公网IP或域名>:8443"] -->|"TLS 1.3 HTTPS + HttpOnly Cookie<br/>WSS 同源代理（免填 Token）"| Portal["pet-portal.mjs (0.0.0.0:8443)<br/>• scrypt 加盐密码哈希 (0600)<br/>• 单 IP 防爆破锁定 (5次/10min)<br/>• SameSite=Strict + Origin 校验<br/>• 最小权限代理，绝不暴露危险接口"]
  Portal -->|"127.0.0.1:3100<br/>(内部 console-token)"| Bridge["qq-bridge<br/>聊天白名单热更新 / 在线状态"]
  Portal -->|"127.0.0.1:3300<br/>(内部 console-token)"| Call["qq-call<br/>语音白名单热更新 / 看屏 WS 与通道 2 音轨"]
  Portal -->|"127.0.0.1:3000<br/>(只读 30s 缓存)"| OneBot["SnowLuma OneBot<br/>好友列表与群列表昵称匹配"]
```

- **绝不把 `qq-bridge (3100)`、`qq-call (3300)` 或 `dsh-web (3080)` 直接暴露到 `0.0.0.0`**；内部 `console-token` 永远留在服务端，绝不下发给前端浏览器。
- **为什么必须走 HTTPS**：
  1. 浏览器安全策略要求 `getDisplayMedia()`（共享屏幕 + 音频）必须在安全上下文（`https://` 或 `localhost`）下运行；明文 `http://<IP>:端口` 会直接屏蔽录屏接口。
  2. 防止公网 Wi-Fi / 4G / 5G 环境下明文传输管理密码、会话 Cookie 与屏幕画面。
- **无域名阶段 vs 后续绑域名无缝切换**：
  - **无域名阶段（开箱即用）**：首次启动自动通过 `openssl` 生成带 `SAN=IP:<公网IP>` 的 ECDSA P-256 自签证书（`state/portal-tls/`）。Chrome/Edge 首次打开点击「高级 → 继续前往」即可全功能使用 1080p 物理三通道共享屏幕；也可在「状态与安全」页下载 `.crt` 证书在 Mac 钥匙串中信任一次变永久绿锁。
  - **后续绑定正式域名**：在 `config.json` 的 `portal.certPath` / `portal.keyPath` 指向 Let's Encrypt 正式证书（或前置 Caddy / Cloudflare Tunnel 反向代理到本服务），无需改任何前端或业务代码。

---

## 2. 核心功能

### 2.1 白名单可视化热管理（手机端默认首页）
- **搜昵称 / 备注一键加减**：自动拉取 SnowLuma QQ 好友列表与群列表（30 秒内存缓存），输入好友昵称、备注或 QQ 号，一键点亮/取消「💬 聊天」或「📞 通话」按钮，**秒级热生效无需重启**。
- **支持手动按 QQ 号放行**：即使对方尚未出现在缓存列表，也可直接输入 QQ 号点「+ 聊天白名单」「+ 语音白名单」或「+ 聊天+语音全加」。
- **语音通话总开关与群通话防护开关**：随时一键暂停/恢复自动接听来电。

### 2.2 一体化看屏 & 物理三通道（免 SSH、免贴 Token、零滞后）
- 登录后自动建立同源 `wss://<host>/ws/screen` 连接（通过 `HttpOnly` 登录 Cookie 鉴权，不再需要复制 `console-token`）。
- **零滞后后台/全屏推屏引擎**：内置 **Web Worker 后台防限频定时器 + `ImageCapture.grabFrame()` 直接抓流**（切后台或全屏播放器永不冻结）+ **`ws.bufferedAmount > 32KB` 严格背压跳帧** + 默认 `720p/960px q=0.62`（~45KB/帧）+ 开口瞬间服务端下发 `snap_now` 即时抓帧，端到端画面同步压至 `<1s`。
- 电脑 Chrome/Edge 直接点「选择屏幕 / 标签页」+ 勾选「分享音频」即可与普通 QQ 语音组成**物理三通道**；手机打开同一 Tab 时自动提示并支持遥控陪看模式、静音屏幕音轨、文字提问与查看实时吐槽流。

### 2.3 主人 QQ 私聊快捷口令（连网页都不用开）
仅对 `config.json` 中的 `ownerQQ` 生效（其他人发一律拦截），出门在外直接在 QQ 给机器人发私聊即可：

| 私聊口令 | 效果（即时热生效） |
| --- | --- |
| `/全白名单 加 <QQ号>` | 同时加入私聊聊天白名单 + 语音通话白名单 |
| `/全白名单 删 <QQ号>` | 同时移出私聊聊天白名单 + 语音通话白名单 |
| `/白名单 加 <QQ号>` / `/白名单 删 <QQ号>` | 仅增删私聊聊天白名单 |
| `/通话白名单 加 <QQ号>` / `/通话白名单 删 <QQ号>` | 仅增删语音通话白名单 |
| `/群白名单 加 <群号>` / `/群白名单 删 <群号>` | 增删群聊白名单 |
| `/白名单` | 查看当前私聊 / 群聊 / 语音全部白名单 |
| `/mc 开服` / `/mc 关服` / `/mc 状态` | 唤醒或保存休眠云端 Minecraft 1.21.1 私服与队友（含 `/mc 放行 <IP>`、`/mc 白名单 <玩家名>`） |

### 2.4 一体化「🎮 游戏伴侣」面板与 `/ws/neuro` 加密代理
- 集成 Minecraft 1.21.1 自休眠云私服控制：一键「放行当前登录 IP 并唤醒 MC + 召唤队友」、手动保存休眠关服、查看血量/坐标/背包/实时动作流与文本快捷指挥；
- 内置独立可旋转的 `Game Link Token`（`state/game-link-token`）与 `/ws/neuro` WSS 透传通道，以及 `pet-game-link.mjs` 一键下载，用于 Windows Steam Neuro-SDK 开源 Mod（小丑牌 / 杀戮尖塔 / 恶魔轮盘 / Among Us）零改动安全直连。详见 [`game-companion-module.md`](./game-companion-module.md)。

### 2.5 一体化「📺 B 站创作」中心、每日歌单队列与一键下载箱
- 内置一键官方扫码登录（`0600` 凭据零明文）、**每日 04:00 定时出片开关与可编辑唱歌列表**（仅产出待发草稿绝不自动投稿）、完整版 1080p 歌词 MV 一键制作、HTTP `Range` 在线视频试看 + **一键下载 1080p MP4 与 16:9 海报封面** + 一键复制投稿文案、评论/私信人工审批与低频自动防风控开关、空间动态发布及播放/三连数据追踪（全部经公私记忆防火墙代理至本机 `bili-studio :3380`）。详见 [`bilibili-creator-module.md`](./bilibili-creator-module.md)。

### 2.6 手机优先全屏「📹 3D 视频通话」（`/video` PWA 与预压缩资产分发）
- 顶部导航栏直达 `/video`（含 `/manifest-video.json` 支持 iOS/Android 添加到主屏幕无地址栏全屏启动），未登录访问 `/video` 自动携带 `?next=/video` 引导登录并跳回；
- 自托管分发 `/vendor/three/*` 与 `/vendor/three-vrm/*`（零海外 CDN 依赖），严格按登录态 Cookie 鉴权分发 `/avatars/*.vrm`（自动命中预压缩 `.gz` + 弱 ETag 304 零流量），并安全透传 `/api/video/*`（含 60 MB 流式 `.vrm` 换装上传）与同源加密 `/ws/video` 全双工音视频流。详见 [`video-call-module.md`](./video-call-module.md)。

---

## 3. 部署与初始化

1. 在宿主 `/opt/qq-bridge/config.json` 中补充非敏感的端口配置：
   ```json
   "portal": {
     "port": 8443,
     "host": "0.0.0.0",
     "publicHost": "<YOUR_SERVER_PUBLIC_IP_OR_DOMAIN>"
   }
   ```
2. 创建 systemd 服务 `/etc/systemd/system/pet-portal.service`（内存上限 96 MB）：
   ```ini
   [Unit]
   Description=pet-portal (HTTPS Remote Admin & 3-Channel Screen Gateway)
   After=network-online.target qq-bridge.service qq-call.service
   Wants=qq-bridge.service qq-call.service

   [Service]
   Type=simple
   User=root
   WorkingDirectory=/opt/qq-bridge
   Environment=NODE_OPTIONS=--max-old-space-size=96
   ExecStart=/usr/local/bin/node /opt/qq-bridge/src/pet-portal.mjs
   Restart=always
   RestartSec=3

   [Install]
   WantedBy=multi-user.target
   ```
3. 启动并在云厂商安全组放行 `TCP 8443`：
   ```bash
   systemctl daemon-reload && systemctl enable --now pet-portal
   cat /opt/qq-bridge/state/portal-initial-password.txt   # 查看首次随机生成的登录密码
   # 可随时在网页「状态与安全」改密码，或命令行重设：
   node /opt/qq-bridge/src/pet-portal.mjs --set-password "<NEW_STRONG_PASSWORD>"
   ```
