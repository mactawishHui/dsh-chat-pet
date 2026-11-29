# 实时 3D 视频通话模块（零推理费用 · 双端架构）

> **文档定位**：在不依赖任何云端 AI 视频生成 API（¥0/分钟视频渲染成本）的前提下，为聊天宠物提供**「手机优先全屏 60fps 3D VRM 双向视频通话（完整版）」+「QQ 原生单向视频通话兼容模式（你开镜、她不开镜）」**双端架构。  
> **核心模板文件**：
> - [`templates/video-web-endpoint.mjs`](./templates/video-web-endpoint.mjs)：Endpoint B 全双工 `/ws/video` 服务端与 `.vrm` 模型热上传接口（挂载在 `qq-call` `:3300`，零新增常驻进程）
> - [`templates/video-call-ui.mjs`](./templates/video-call-ui.mjs)：手机优先全屏 FaceTime/微信视频风 3D VRM 页面（自托管 `three` + `@pixiv/three-vrm`，PWA 无地址栏体验）
> - [`templates/call-engine.mjs`](./templates/call-engine.mjs)：新增视频通话隐形情绪/动作标签协议 `[EMO:...]` / `[ACT:...]` 与实时状态回调
> - [`templates/qq-screen-adapter.mjs`](./templates/qq-screen-adapter.mjs) & [`templates/qq-call-adapter.mjs`](./templates/qq-call-adapter.mjs)：Endpoint A QQ 原生单向视频通话来电识别与低开销对方镜头抓帧
> - [`templates/pet-portal.mjs`](./templates/pet-portal.mjs)：HTTPS 安全网关（`/video`、`/manifest-video.json`、`/vendor/` 与受鉴权 `/avatars/` 预压缩 gzip 分发、`/ws/video` 同源加密代理）

---

## 1. 为什么采用双端架构 + 客户端 3D VRM（而非云端 AI 视频流）

在 4 核 CPU / 无 GPU 的轻量云服务器上实现低延迟视频通话，需要同时解决**延迟、成本与画质**三个约束：

| 方案维度 | 服务端 AI 视频生成 | 服务端虚拟摄像头软渲染进 QQ | **本方案：双端架构（Endpoint B 3D VRM + Endpoint A QQ 单向兼容）** |
| --- | --- | --- | --- |
| **端到端口型延迟** | 800–2500ms（易与声音脱节） | 400–900ms（CPU 满载易拖卡语音） | **<25ms**（客户端 WebAudio 频谱直驱 5 档元音口型，打断 0ms 瞬闭嘴） |
| **视频推理成本** | ¥0.3–1.2 / 分钟 | 服务器需升级 GPU（¥500+/月） | **¥0 / 分钟**（100% 跑在手机/电脑 GPU，服务器仅收发语音与关键帧） |
| **原生 QQ 兼容性** | 需额外内核驱动 | 需编译 `v4l2loopback` + 特权容器 | **原生兼容**：Endpoint A 支持 QQ 直接打视频（你开镜她看你，她关镜免软渲）；看她动态 3D 进 `/video` |
| **动作与换装自由度** | 头部微动，难做挥手/物理摆动 | 受限于服务端算力 | **60fps 骨骼动作 + 弹簧物理（发丝/丝带/鲸鱼尾）+ 一键上传任意 `.vrm` 换装** |

---

## 2. 系统架构

```mermaid
flowchart LR
  subgraph EndpointB["Endpoint B（主体验 · 手机/电脑浏览器 /video）"]
    Phone["手机 / PC 浏览器 (PWA 全屏)<br/>• WebGL 60fps Three.js + @pixiv/three-vrm<br/>• WebAudio FFT 5 档共振峰口型 (<25ms)<br/>• 硬件 AEC 16kHz 麦 + 前后置镜头翻转"]
  end

  subgraph EndpointA["Endpoint A（QQ 原生单向视频兼容）"]
    QQ["好友 QQ 视频来电<br/>（你开镜 · 宠物关镜）"] --> X11["snowluma X11<br/>nice -n 15 轻量抓帧<br/>（AI 说话时自动暂停）"]
  end

  Phone -->|"TLS 1.3 HTTPS + Cookie<br/>WSS /ws/video (PCM16 + JPEG + JSON)"| Portal["pet-portal (:8443)<br/>• /video + /manifest-video.json<br/>• 自托管 /vendor/ + 预压缩 /avatars/*.vrm.gz"]
  Portal -->|"127.0.0.1:3300"| VideoEp["video-web-endpoint.mjs<br/>（挂在 qq-call，零新增进程）"]
  X11 --> CallEng["RealtimeCallEngine + ScreenVisionEngine<br/>• 24kHz 原声 SSE 合成 & 0ms 打断<br/>• deepseek-flash 原生多模态看镜头 (~1.3s)<br/>• [EMO:...] / [ACT:...] 隐形驱动标签<br/>• 共享查梗 / 天气 / 联网 / 点歌 / 游戏旁路与记忆"]
  VideoEp --> CallEng
```

---

## 3. 核心技术设计

### 3.1 100% 自托管资源与手机端极致加载优化
- **零外部 CDN 依赖**：`three` 与 `@pixiv/three-vrm` 直接安装在 `/opt/qq-bridge/assets/vendor-pkg`，通过 `pet-portal` 的 `/vendor/three/` 与 `/vendor/three-vrm/` + `<script type="importmap">` 供应，国内 4G/5G 永不因海外 CDN 超时白屏。
- **贴图瘦身 + 预压缩 `.vrm.gz` 零 CPU 分发**：将 4K 贴图按头部/皮肤 `1536px`、服饰/头发 `1024px` 重采样为移动优化版 `.vrm`（保留全部 53 根骨骼、SpringBone 物理与全部表情形态键），并提前生成同目录 `.vrm.gz`；首次打开仅需下载约 `4.4 MB`，配合弱 ETag 与 `Cache-Control: private, max-age=604800`，二次打开秒进（304 零流量）。
- **鉴权保护**：`/avatars/*`、`/api/video/*` 与 `/ws/video` 均强制校验 `pet-portal` 登录态 Cookie 与同源 Origin，自定义模型与视频流绝不裸奔。

### 3.2 活人感 3D 驱动与 <25ms 口型同步
- **自动构图与自然姿态**：加载 `.vrm` 后自动读取 `head` 归一化骨骼世界坐标构图（竖屏半身挥手 / 横屏亲切近景），并覆盖默认 T-pose 为自然垂臂站姿、呼吸起伏、视线跟随与随机眨眼。
- **5 档共振峰口型 + 眼嘴解耦**：
  - 浏览器端 `AudioContext` + `AnalyserNode(fftSize=256)` 实时按当前采样率自适应计算低频（190–680Hz）、中频（720–2100Hz）、高频（2150–4800Hz）能量比，驱动 VRM `aa / ih / ou / ee / oh` 5 档口型。
  - 说话期间微笑优先走 `detail_happy_eye` 等眼部微表情，避免「微笑嘴」锁死口型；用户开口打断时收到 `clear_audio` 立即清空所有在播 `AudioBufferSourceNode`，0ms 闭嘴切入歪头倾听姿态。
- **隐形标签驱动表情与动作**：
  - 大脑在视频通话模式下可于句首附带 `[EMO:happy|laugh|shy|surprised|thinking|annoyed|sad|gentle]` 或 `[ACT:wave|nod|shake|lean_in|tilt]`；`call-engine.mjs` 会在送往 TTS 前彻底剥离标签（绝不念出），同时经 WS 下发给客户端触发平滑混合与程序化骨骼动作（如挥手、点头、摇头、前倾、歪头）。

### 3.3 Endpoint A：QQ 原生单向视频通话兼容
- `qq-call-adapter.mjs` 在来电视觉校验 JSON 中新增 `isVideoCall` 字段；识别为好友单聊视频来电后，仍走双层白名单校验并点击接听。
- 若容器内无物理摄像头弹出「异常提示 / 我知道了」弹窗，自动点击消框并保持宠物端关镜（零额外编码与内核驱动负担）；同时以 `captureVideoCall: true` 启动 `qq-screen-adapter.mjs`，以 `nice -n 15` 轻量抓取对方摄像头画面送入 `ScreenVisionEngine`（宠物说话期间自动暂停抓帧让出 CPU 给 PulseAudio）。

---

## 4. 部署与获取开源 3D 模型

### 4.1 开源默认形象与版权署名
本模块默认适配开源 3D VRM 1.0 模型 **DeepSeek-chan**（含鲸鱼尾巴与发丝物理骨骼、18 个标准表情 + 23 个精细微表情）：
- **来源仓库**：[tegnike/deepseek-chan-vrm](https://github.com/tegnike/deepseek-chan-vrm)
- **开源协议**：**CC BY-NC-SA 4.0**（署名-非商业性使用-相同方式共享；请仅用于个人非商业交流与展示，二次分发需保留原作者署名与相同协议）
- 本代码仓库不提交大体积 `.vrm` 二进制文件，请在新环境中按下方命令独立拉取并放入 `/opt/qq-bridge/assets/avatars/`（或在 `/video` 页面右下角 ⚙️ 直接上传任意 `.vrm` 模型热换装）。

### 4.2 在服务端安装前端自托管依赖与默认模型
```bash
# 1. 安装自托管 Three.js 与 @pixiv/three-vrm（无需构建工具）
mkdir -p /opt/qq-bridge/assets/vendor-pkg /opt/qq-bridge/assets/avatars
cd /opt/qq-bridge/assets/vendor-pkg
npm init -y >/dev/null
npm install --omit=dev three @pixiv/three-vrm

# 2. 拉取开源 DeepSeek-chan.vrm 并生成预压缩 .gz（建议先做贴图缩放至 1024–1536px 以加快手机首屏加载）
curl -fL "https://raw.githubusercontent.com/tegnike/deepseek-chan-vrm/main/DeepSeek-chan.vrm" \
  -o /opt/qq-bridge/assets/avatars/DeepSeek-chan.vrm
gzip -6 -k -f /opt/qq-bridge/assets/avatars/DeepSeek-chan.vrm

# 3. 同步模板文件到 /opt/qq-bridge/src/ 并重启服务
systemctl restart qq-call pet-portal
```

### 4.3 手机端使用方式（推荐添加到主屏幕）
1. 手机浏览器访问 `https://<你的服务器IP或域名>:8443/video`（若未登录会自动引导至管理台登录并自动跳回 `/video`）；或登录管理台首页后点击顶部绿色 **「📹 3D视频通话」** 按钮。
2. **iOS Safari**：点底部分享按钮 →「添加到主屏幕」，即可作为全屏独立 App 图标打开（无地址栏、安全区自动适配）。
3. **Android Chrome/Edge**：点右上角菜单 →「添加到主屏幕 / 安装应用」。
4. 底部 5 键控制：🎙️ 静音 · 🔄 翻转前后置镜头 · 📹 接通/挂断 · 📷 开关自己镜头（可纯语音看她） · ⚙️ 切换氛围背景 / 一键上传任意 `.vrm` 换装 / 文字消息输入框。
