# 实时视频通话模块（Live2D / 3D VRM 双引擎 · 零推理费用 · 双端架构）

> **文档定位**：在不依赖任何云端 AI 视频生成 API（¥0/分钟视频渲染成本）的前提下，为聊天宠物提供**「手机优先全屏 60fps Live2D / 3D VRM 双引擎视频通话（完整版）」+「QQ 原生单向视频通话兼容模式（你开镜、她不开镜）」**双端架构。  
> **核心模板文件**：
> - [`templates/video-web-endpoint.mjs`](./templates/video-web-endpoint.mjs)：Endpoint B 全双工 `/ws/video` 服务端、自主表演调度（`clause_cue`）、主动看画面搭话（`watch_along` / `set_proactive`）与 `.vrm` 模型热上传接口（挂载在 `qq-call` `:3300`，零新增常驻进程）
> - [`templates/video-call-ui.mjs`](./templates/video-call-ui.mjs)：手机优先全屏 FaceTime/微信视频风双引擎页面（默认 **Live2D Cubism 4** 零穿模二次元形象，顶部/抽屉一键无缝切换 **3D VRM**，100% 自托管资源，PWA 无地址栏体验）
> - [`templates/call-engine.mjs`](./templates/call-engine.mjs)：视频通话隐形情绪/动作协议（14 档表情 + 16 种动作）、分句语气自动同步驱动、镜头画面主动搭话与 22 秒冷场自然破冰、手机手持近景防吐槽规则
> - [`templates/qq-screen-adapter.mjs`](./templates/qq-screen-adapter.mjs) & [`templates/qq-call-adapter.mjs`](./templates/qq-call-adapter.mjs)：Endpoint A QQ 原生单向视频通话来电识别（兼容 `360×640` / `720×640` / `800×600` 窗口与 RGB 按钮质心定位）及低开销对方镜头抓帧
> - [`templates/pet-portal.mjs`](./templates/pet-portal.mjs)：HTTPS 安全网关（`/video`、`/manifest-video.json`、自托管 `/vendor/live2d/` 与 `/vendor/three*`、受鉴权 `/live2d/*` 与预压缩 `/avatars/*.vrm.gz` 分发、`/ws/video` 同源加密代理）

---

## 1. 为什么采用双端架构 + 客户端 Live2D / 3D VRM 双引擎

在 4 核 CPU / 无 GPU 的轻量云服务器上实现低延迟视频通话，需要同时解决**延迟、成本、画质与恐怖谷效应**四个约束：

| 方案维度 | 服务端 AI 视频生成 | 服务端虚拟摄像头软渲染进 QQ | **本方案：双端架构（Live2D 默认 + 3D VRM 可切 + QQ 单向兼容）** |
| --- | --- | --- | --- |
| **端到端口型延迟** | 800–2500ms（易与声音脱节） | 400–900ms（CPU 满载易拖卡语音） | **<25ms**（客户端 WebAudio 时域 RMS + 频域共振峰直驱 5 档元音口型，打断 0ms 瞬闭嘴） |
| **视频推理成本** | ¥0.3–1.2 / 分钟 | 服务器需升级 GPU（¥500+/月） | **¥0 / 分钟**（100% 跑在手机/电脑 GPU，服务器仅收发语音与关键帧） |
| **视觉观感与穿模** | 偶发人脸扭曲/恐怖谷 | 3D 软渲帧率低且易头发穿模 | **默认 Live2D 2D 纸片人零恐怖谷、零穿模**（夸张星星眼/鼓腮/害羞都极可爱），同时支持 **一键切 3D VRM** 体验立体骨骼与自定义 `.vrm` 换装 |
| **首屏加载体积** | 持续视频流带宽 | 持续视频流带宽 | **Live2D 约 3.4 MB 秒开**（2048px 优化贴图 + gzip），3D VRM 懒加载（仅切 3D 时才拉取 ~4.4 MB `.vrm.gz`） |
| **原生 QQ 兼容性** | 需额外内核驱动 | 需编译 `v4l2loopback` + 特权容器 | **原生兼容**：Endpoint A 支持 QQ 直接打视频（你开镜她看你，她关镜免软渲）；看她动态形象进 `/video` |

---

## 2. 系统架构

```mermaid
flowchart LR
  subgraph EndpointB["Endpoint B（主体验 · 手机/电脑浏览器 /video）"]
    Phone["手机 / PC 浏览器 (PWA 全屏)<br/>• 默认 Live2D Cubism 4 (PixiJS 60fps · 零穿模 · 点击互动)<br/>• 一键切换 3D VRM (Three.js + three-vrm 60fps)<br/>• WebAudio 时域+频域 5 档口型 (<25ms) + 硬件 AEC 16kHz 麦"]
  end

  subgraph EndpointA["Endpoint A（QQ 原生单向视频兼容）"]
    QQ["好友 QQ 视频来电<br/>（你开镜 · 宠物关镜）"] --> X11["snowluma X11<br/>nice -n 15 轻量抓帧<br/>（AI 说话时自动暂停）"]
  end

  Phone -->|"TLS 1.3 HTTPS + Cookie<br/>WSS /ws/video (PCM16 + JPEG + JSON)"| Portal["pet-portal (:8443)<br/>• /video + /manifest-video.json<br/>• 自托管 /vendor/live2d + /vendor/three<br/>• 受鉴权 /live2d/* + /avatars/*.vrm.gz"]
  Portal -->|"127.0.0.1:3300"| VideoEp["video-web-endpoint.mjs<br/>（挂在 qq-call，零新增进程）"]
  X11 --> CallEng["RealtimeCallEngine + ScreenVisionEngine<br/>• 24kHz 原声 SSE 合成 & 0ms 打断<br/>• 分句自主表情/动作调度 (clause_cue)<br/>• 主动看镜头搭话 (watch_along + 22s 冷场破冰)<br/>• 共享查梗 / 天气 / 联网 / 点歌 / 游戏旁路与记忆"]
  VideoEp --> CallEng
```

---

## 3. 核心技术设计

### 3.1 Live2D Cubism 4/5 默认引擎（DeepSeek-chan · 大肥鱼）+ 3D VRM 一键双切
- **自动多模型适配（`DeepSeek-chan · 大肥鱼` 主推 + `Mao` 备选）**：
  - 在 `pixi-live2d-display` 的 `internalModel.on('beforeModelUpdate')` 钩子中逐帧直驱核心参数，零异步淡入延迟。
  - **DeepSeek-chan 专属高精表情、少女保守穿搭与动作映射（509 参数）**：
    - 默认开启模型原生内置的**保守少女体型与高领长裙穿搭**（`Clothes2=0.4` 清秀少女体型 + `Clothes3=1.0` 胸口全遮白衬衫 + `Clothes1=-1.0` 优雅长裙），并支持抽屉内一键切换 `🌸 少女长裙` / `🎀 少女短裙` / `🧸 Q版萌妹`。
    - **细腻日常微表情 + 物理双写**：同时驱动物理输入（`AngleX/Y/Z`、`PositionX/Y/Z`、`ParamBrowLAngleSmoothing/RAngleSmoothing`）与微表情参数（`EyeSmile`、`LEyeSquint/REyeSquint`、`BrowInnerUp`、`CheeckPuff` 鼓脸、`MouthX`、`MouthSmile_L/R`、`curious` 单侧挑眉歪头等），并结合原生情绪图层（爱心眼 `key4`、`＞＜` 笑眼 `key5`、屑屑眼 `key6`、流泪 `key2`、脸红 `key7`、黑脸 `key1`、冷汗 `key13`、兔牙 `key9`、以及思考回复时头顶专属「加载中」光圈 `key8`），让正常聊天时脸上也有真实清晰的表情起伏与头发/鲸尾随动。
  - **样本级 50fps PCM + VBridger 双保险对口型**：在 `enqueuePcm24k` 解码 24kHz PCM 时直接逐 20ms 计算精确 RMS + 低/高频共振峰比例 + 过零率，并严格绑定 `playCtx.currentTime`（与 `AnalyserNode` 双路融合，彻底免疫 iOS Safari / 蓝牙音频下 `AnalyserNode` 静默的问题），说话时同步将 `ParamSilence` 归 `0` 并驱动 `ParamMouthOpenY / JawOpen / MouthFunnel / MouthPuckerWiden / ParamMouthForm / ParamA·I·U·E·O`，打断 0ms 瞬闭嘴。
  - **Cubism 5.0 遮罩兼容性自动修复**：加载时自动识别使用黑底 `MultiplyColor + ScreenColor` 叠加的鼻影等微遮罩（兼容 `pixi-live2d-display@0.4.0`），彻底杜绝鼻尖黑块且不破坏任何原有面部遮罩。
  - **成对动作回位 + 3 区分区戳屏互动**：挥手（举手/放下）、比耶/思考（竖手指/收回）、偷笑（狗尾草/收回）自动成对播完回位；戳头部触发害羞脸红/`＞＜`，戳身体触发爱心眼举手，戳裙摆鲸尾触发屑屑眼鼓腮。
- **贴图极致瘦身**：原始 5 张 4096×4096 PNG 贴图（45.7 MB）在部署前缩放为 2048×2048 高质 WebP（`q=88`，alpha `q=95`），体积直降 **22.6× 至 ~2.0 MB**；配合预压缩 `.moc3.gz` 与 7 天本地私有缓存，手机端画质清晰且二次打开 0 KB 秒进。
- **3D VRM 懒加载与防穿模优化**：仅当用户点击顶部 `🎨 Live2D · 切3D` 或抽屉中切至 3D 时才加载 `.vrm`；使用明亮柔和棚拍布光（`NoToneMapping` + 柔化 MToon `shadingShiftFactor`）消除鼻尖暗影，并采用 `detail_*` 眼嘴解耦微表情 + 16 种全身/30 根手指骨骼手势 + 4 套轮换自然站姿。
- **100% 自托管 + 鉴权**：`/vendor/live2d/`（`live2dcubismcore.min.js` 5.1.0、`pixi.min.js`、`cubism4.min.js`）与 `/vendor/three*` 全部自托管；`/live2d/*`、`/avatars/*`、`/api/video/*` 与 `/ws/video` 全部受 `pet-portal` 登录态 Cookie 与同源 Origin 保护。

### 3.2 自主分句表演导演（告别「指令驱动木头人」）
- **无需用户点名动作，按说话语气自动演**：`video-web-endpoint.mjs` 的 `inferClauseTone()` 在流式下发每一个 TTS 短句时，按累计播放时长计算 `delayMs`，自动结合句意标点与语气推送 `{ type: 'clause_cue', delayMs, emotion, action }`（如感叹惊喜→星星眼+双手挥舞、吐槽质疑→半眯眼+摊手耸肩、撒娇委屈→鼓腮叉腰、安慰温柔→轻歪头微笑）。
- **双通道覆盖**：既支持大模型句首显式输出 `[EMO:...]` / `[ACT:...]`（送 TTS 前彻底剥离，绝不念出），也保证即使模型未写标签，整段对话依然每一句都带自然表情切换、眉眼微动与眼神扫视（Micro-saccades）。

### 3.3 主动看画面搭话 & 自然手机镜头视角
- **画面变化主动开口（`watch_along`）**：视频通话默认以 `watch_along` 模式运行 `ScreenVisionEngine`（16 秒冷却、`minChangeScore = 0.08`），当检测到用户换了场景、拿起物品、切换后置镜头展示新东西或表情动作大变化，且双方已安静 ≥ 8.5 秒时，主动看图并自然搭话（若画面平淡无变化则静默返回 `[SILENT]` 绝不强行尬聊）。
- **22 秒静默自然破冰**：若通话中超过 22 秒没人开口（带 35 秒冷却），后台自动抓拍当前镜头并结合画面轻声找话题（如聊对方正在做的事、周围光线/物件或关心近况）；页面设置抽屉提供 **「看到新画面主动搭话」** 实时开关（`set_proactive`）。
- **手机手持构图防误判**：系统提示词内置硬规则，明确手机前置视频通话里整张脸占画面大部分是完全正常的日常视角，禁止把普通手持自拍吐槽成「大脸怼镜头/离太近/角度刁钻」，也禁止把手机摄像头画面错说成「屏幕共享」。

### 3.4 Endpoint A：QQ 原生单向视频通话兼容
- `qq-call-adapter.mjs` 通过 WM_CLASS `("qq" "QQ")` + `Map State: IsViewable` 自动识别任意标题（兼容 LinuxQQ 来电窗标题为「语音通话 / 视频通话 / 音视频通话」而非「QQ」）与任意非主窗尺寸的来电弹窗；RGB 像素质心定位兼容正常亮度与「异常提示」弹窗遮罩变暗态的绿/红/蓝按钮（精准消框、接听与挂断）。
- 识别为好友单聊视频来电后，经双层白名单校验自动接听，并保持宠物端关镜（免软渲染负担），同时以 `nice -n 15` 轻量抓取对方镜头送入 `ScreenVisionEngine`。

---

## 4. 部署与开源模型版权署名

### 4.1 开源/免费配布形象与版权署名
本代码仓库**严格不提交、不二次分发**任何 `.moc3` / `.png` / `.webp` / `.vrm` 模型二进制文件，请按原作者规范自行从原始发布渠道获取后部署到你私人鉴权保护的 `/opt/qq-bridge/assets/`：

1. **默认 2D Live2D 形象：DeepSeek-chan（大肥鱼）**
   - **模型名称**：DeepSeek-chan（大肥鱼）
   - **原画及拆分**：神宫凉子（Bilibili：神宫凉子）
   - **Live2D 建模**：霓虹猫_NeonNeko
   - **模型来源与许可**：神宫凉子免费配布模型（参考公开仓库 `YJackie-Li/DeepSeek-chan` 及作者 B 站发布页）。允许个人直播、视频创作、日常自用与参数调整；**严禁二次销售、严禁擅自重新打包分发完整模型文件、严禁隐去原作者署名**，商业合作请联系原作者。
   - **资源位置**：`/opt/qq-bridge/assets/live2d/deepseek_chan/`（建议将 5 张 4096px 贴图优化为 2048px WebP 并生成 `deepseek_chan.moc3.gz` 以兼顾清晰度与手机首屏速度）。
2. **备选 2D Live2D 形象：Mao (`mao_pro`)**
   - **版权与协议**：Live2D Inc. 官方 Cubism 4 Sample Model，受 **Live2D Free Material License Agreement** 约束（适用于个人/非商业及符合协议条款的小规模独立使用，部署前请阅读官方协议并保留版权声明）。
   - **资源位置**：`/opt/qq-bridge/assets/live2d/mao_pro/` 与 `/opt/qq-bridge/assets/vendor-live2d/`（`live2dcubismcore.min.js`、`pixi.min.js` `6.5.10`、`cubism4.min.js` `pixi-live2d-display@0.4.0`）。
3. **可选 3D VRM 形象：DeepSeek-chan (`DeepSeek-chan.vrm`)**
   - **来源仓库**：[tegnike/deepseek-chan-vrm](https://github.com/tegnike/deepseek-chan-vrm)
   - **开源协议**：**CC BY-NC-SA 4.0**（署名-非商业性使用-相同方式共享；仅用于个人非商业交流与展示，二次分发需保留原作者署名与相同协议）。
   - **资源位置**：`/opt/qq-bridge/assets/avatars/DeepSeek-chan.vrm` 及预压缩 `.vrm.gz`（或在 `/video` 页面切至 3D 后于右下角 ⚙️ 上传任意 `.vrm` 模型热换装）。

### 4.2 服务端部署依赖与重启
```bash
# 1. 安装自托管 Three.js 与 @pixiv/three-vrm（用于 3D VRM 模式）
mkdir -p /opt/qq-bridge/assets/vendor-pkg /opt/qq-bridge/assets/avatars \
         /opt/qq-bridge/assets/vendor-live2d /opt/qq-bridge/assets/live2d
cd /opt/qq-bridge/assets/vendor-pkg
npm init -y >/dev/null
npm install --omit=dev three @pixiv/three-vrm

# 2. 放置自托管 Live2D 运行时（live2dcubismcore.min.js / pixi.min.js / cubism4.min.js）
#    至 /opt/qq-bridge/assets/vendor-live2d/，并放置 Cubism 4 模型目录至 /opt/qq-bridge/assets/live2d/mao_pro/

# 3. （可选）拉取 DeepSeek-chan.vrm 并生成预压缩 .gz
curl -fL "https://raw.githubusercontent.com/tegnike/deepseek-chan-vrm/main/DeepSeek-chan.vrm" \
  -o /opt/qq-bridge/assets/avatars/DeepSeek-chan.vrm
gzip -6 -k -f /opt/qq-bridge/assets/avatars/DeepSeek-chan.vrm

# 4. 同步模板文件到 /opt/qq-bridge/src/ 并重启服务
systemctl restart qq-call pet-portal
```

### 4.3 手机端使用方式（推荐添加到主屏幕）
1. 手机浏览器访问 `https://<你的服务器IP或域名>:8443/video`（未登录时自动引导至管理台登录并跳回 `/video`）；或从管理台首页点击顶部 **「📹 视频通话」** 按钮进入。
2. **默认 Live2D 体验**：首屏直接展示零穿模 Live2D 形象，轻点她头部/身体有互动表情，点击左上角 **`🎨 Live2D · 切3D`** 可随时无缝切换 3D VRM。
3. **iOS Safari / Android Chrome**：添加到主屏幕即可作为全屏独立 PWA App 打开（无地址栏、安全区自动适配）。
4. **底部 5 键控制**：🎙️ 静音 · 🔄 翻转前后置镜头 · 📹 接通/挂断 · 📷 开关自己镜头 · ⚙️ 切换 2D/3D 引擎、开关主动看画面搭话、氛围背景、3D `.vrm` 热上传与文字输入。
