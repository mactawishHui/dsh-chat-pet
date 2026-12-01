# Bilibili MV Maker — 多幕动态绘本 MV / 网易云黑胶 1080p 完整版自动制片引擎

> **模块定位**：DeepSeek 宠物「独立 B 站创作者」工程的 **MV 制片核心引擎**——将现有 [singing-module.md](./singing-module.md) 的**整首完整版**高保真防破音翻唱 / `ACE-Step` 原创能力、Paraformer 全曲纯人声歌词打点与 [life-diary-module.md](./life-diary-module.md) 的 `/draw` 统一人设多幕分镜绘画能力串联起来，一键产出 **1080p 30fps 多幕动态绘本 MV（`storybook` 默认，兼容 `vinyl` / `cassette`）**、**高点击率 16:9 强钩子海报封面** 及 B 站投稿元数据（`.bili.json`，含高辨识度「DeepSeek 大肥鱼」标题/标签与自动置顶首评文案）。  
> **核心模板**：[`templates/mv-renderer.py`](./templates/mv-renderer.py)（纯 Python + Pillow + NumPy 流式直写 FFmpeg 渲染器，支持 5 幕 Ken Burns 缓动推拉 + 1.8s 余弦溶图 + 星尘粒子 + 居中大字号双语电影字幕的 `storybook` 模式）、[`templates/cover-maker.py`](./templates/cover-maker.py)（16:9 B 站强钩子海报封面合成器，带「DeepSeek 大肥鱼」品牌徽章与暖金钩子缎带）、[`templates/mv-maker.mjs`](./templates/mv-maker.mjs)（端到端编排器、统一大肥鱼视觉基因分镜脚本生成、长前奏 6.2s 高潮开场钩子拼接与 B 站元数据生成器）、[`templates/humanized-sing-engine.mjs`](./templates/humanized-sing-engine.mjs)（真·全曲 `length='full'` + `studio_mv` 44.1kHz 高保真立体声防破音 + 毫秒对齐双语 `.lrc`）。

---

## 1. 端到端制片流水线

```mermaid
flowchart LR
  A["完整全曲翻唱 coverSong(length='full')<br/>或原创 makeOriginalSong()"] --> B["humanized-sing-engine.mjs<br/>保留全曲前奏/间奏/二段主副歌/尾奏（不截半首）<br/>输出 44.1kHz 立体声 WAV + 毫秒对齐全曲/双语 .lrc"]
  C["多幕分镜绘制 (--draw)<br/>LLM 生成起承转合 5 幕分镜<br/>共享「DeepSeek 蓝色大肥鱼」视觉基因"] --> D["mv-renderer.py (1920x1080 @ 30fps)<br/>• 默认 storybook：5 幕 Ken Burns 缓动 + 1.8s 溶图 + 星尘<br/>• 左上迷你转盘歌卡 + 底部居中超大单/双语电影字幕<br/>• 长前奏 (>=14s) 自动拼接 6.2s 高潮抢先听开场 Hook<br/>• 同时兼容 vinyl 黑胶 / cassette 磁带主题"]
  B --> D
  D -->|"rawvideo RGB24 管道直喂<br/>零临时帧落盘 · <220MB 内存"| E["FFmpeg 封装<br/>1080p H.264 + 48kHz AAC MP4"]
  E --> F["cover-maker.py + mv-maker.mjs<br/>• 16:9 强钩子海报封面 (.cover.jpg)<br/>• .bili.json（DeepSeek大肥鱼标题/标签/首评文案）"]
```

---

## 2. 核心设计亮点

### 2.1 电影宽银幕多幕绘本 LYRIC FILM（`storybook` 默认）+ 统一「大肥鱼」视觉基因
- **借鉴百万播放标杆的 2.23:1 剧场级宽银幕**：`--theme storybook`（默认）自动由 LLM 编排 **8 幕剧情递进的 16:9 动漫水彩分镜**（Ken Burns 缓慢推拉 + 1.8 秒余弦溶图 + 飘散星尘粒子），上下采用纯黑电影黑边，插画主体 **100% 通透不被字幕遮挡**；
- **DeepSeek 社区专属彩蛋 HUD & 声浪微律动**：顶部黑边内置随播放进度实时从 `0K` 增长至 `128K` 的 `• CONTEXT · XXK / 128K` 极细微 HUD 与画幅四角电影取景框角标；底部黑边接缝处嵌入极细镜像音频微声浪，副歌高潮时叠加柔和暖金呼吸光效；
- **信息流 0.3 秒一眼认出 + 「底色不变，戏路随歌」三档情绪适配**：[`templates/mv-maker.mjs`](./templates/mv-maker.mjs) 内置锁定外貌基因 `BIG_FAT_FISH_DNA`（海蓝至天蓝渐变长发、顶部居中天蓝蝴蝶结白色蕾丝女仆发带、双侧对称小鲸鱼耳饰、胸口居中蓝色小鲸鱼徽章深蓝白水手女仆裙、浅条纹天蓝鲸鱼尾巴，官方三视图存档于 `dsh-pet:/opt/qq-bridge/state/bili-studio/character-sheet.jpg`）；并依据每首歌曲曲风与歌词自动匹配 **`gentle`（柔美低沉治愈）/ `warm`（温暖抒情）/ `bright`（元气活力）** 三档演技与口播声线，做到外貌人设永久固定，但唱《海底》等深沉治愈曲时自动切为柔美沉静神态与轻柔低语口播，彻底消除情绪断层；
- **活人感「同声纹情绪自适应口播开场 + 片尾一键三连/点歌引导」**：
  - 放弃生硬的开头副歌硬切，改为用小鲸鲸同声纹 TTS（`qiaoxiaojiao_v3.1`，`/tts` 支持按曲风动态传 `instruction` 语气指令，经录音棚人声链润色并余弦柔和避让音乐）在**片头前奏贴合曲风打招呼**（~6–8 秒，同步在底部纯黑电影字幕台分段显示口播字幕），在**唱完末句歌词后按曲风留足呼吸余韵**（`gentle` 2.75s / `warm` 2.15s / `bright` 1.85s）趁尾奏 BGM 还在播时开口收尾（承接情绪 + 点赞/投币/收藏一键三连 + 评论区点歌 + 温暖完整的感谢收听与告别，并在道别后顺势留 ~3 秒尾韵柔和淡出，不等超长空 BGM 播完流失观众）；
  - 正片安静前奏柔和淡入片头电影主标卡，尾奏渐入升级版电影 Staff + 暖金高亮 **「点赞 · 投币 · 收藏 · 一键三连支持大肥鱼」** 视觉引导卡，既保持整首歌曲音乐完整连贯，又显著增强真人创作者陪伴感与三连转化（原 `--intro-hook` 仍作为可选参数保留）；
- **手机端纯黑舞台双语字幕**：`storybook` 底部纯黑电影字幕台支持超大锐利双语（`46px` 原文 + `33px` 译文，副歌高潮自动柔和暖金发光）与单语（`54px`），同时完整保留 `--theme vinyl`（24s/圈网易云黑胶）和 `--theme cassette`（复古磁带）按需切换。

### 2.2 真·完整整首歌 + 高音防破音/去电音高保真 `studio_mv` 混音
- [`templates/humanized-sing-engine.mjs`](./templates/humanized-sing-engine.mjs) 与 [`templates/vocal-humanizer.py`](./templates/vocal-humanizer.py) 专为 B 站 MV 深度升级（完整实测复盘见 [singing-module.md §3.5](./singing-module.md#35-真假声翻折--高音破音--多声部合唱-12-点实测复盘与避坑铁律)）：
  - **高音防破音 & 真假声翻折六重修复**：
    1. **透明前瞻真峰值限制器**：用「有声 P75 响度定级 + 8ms 前瞻滑动包络限幅（`-1.0 dBFS`）」彻底取代旧版「全局 RMS + `tanh` 非线性削波」，解决 5 分钟长歌前奏/间奏拉低均方根导致高潮高音被顶爆破音的根因；
    2. **Pre-RVC 零相位保护与余量留白**：`studio_mv` 跳过 STFT 维纳掩码与破坏性 Pre-RVC TD-PSOLA 变调拉伸，直出零相位纯 `Mid = 0.5*(L+R)` + `95 Hz` 4 阶高通 + 宽松气声门限（`0.045 / 0.28s`）并强制 `≤ -2.2 dBFS` 安全余量，消除水波相位伪影与弱气声误切；
    3. **全混音 UVR Karaoke 主唱/和声分离 + 全线统一 `rmvpe` + 自动 F0 音质门禁 + 定向母带修音**：在送入 RVC 前用轻量 CPU `onnxruntime` 运行 `UVR_MDXNET_KARA_2.onnx`（完整原曲原生域）剥离多声部合唱、和声叠轨与叠加念白，送进 RVC 的 100% 是纯净单声部主唱（同时保留 `Reverb_HQ_By_FoxJoy.onnx` 作为可选 `ENABLE_CPU_DEREVERB=1` 去混响通道）；全线与 QQ 统一使用久经实测的 **`rmvpe`**（`filter_radius=3, protect=0.33, index_rate=0.08, rms_mix_rate=0.25`，支持 `RVC_PROTECT` / `RVC_INDEX_RATE` 按需微调），多声部纯净立体声和声层以 `-15 dB`（`0.18`）轻柔叠回伴奏防双人声重影；并新增 **`--keep-orig-ranges`**（纯器乐/二胡/笛子独奏段 300ms 余弦无痕还原原曲，根治高音乐器被误换成人声）与 **`--vocal-duck-ranges`**（柔声桥段/尾段独立人声推子压低与空气混响融合，不动伴奏）；`--stage qa_check` 自动检测八度塌陷与异常跳变，不通过则拦截不自动上传 B 站；
    4. **100% 纯小鲸鲸 RVC 零原唱泄漏 + 弱唱动态托底 + LRC 防漂移护栏**：默认永久关闭原唱混回，以柔膝压缩（`-18 dB`, `2.6:1`）托起气声弱唱段；`proofreadLyricsWithLlm()` 强制校验末句时间轴漂移上限（严禁 LLM 拆分长句时把时间戳算偏超出曲长），`mv_framing` 同步硬截断 `eff_last_sing <= cur_dur - 1.0` 彻底杜绝片尾黑静音；
    5. **柔膝动态压缩 + 3.95 kHz 去毛刺均衡**：在混音前平滑接住飙高音动态，抚平 RVC 声码器金属泛音；
    6. **`44.1kHz` 真立体声 `studio_mv` 混音**：保留全频宽立体声原曲伴奏 + 左右互质立体声录音棚板式早反射 + `-2.2 dB` 侧链人声避让，不再压成 24kHz 单声道小音箱。
  - **完整整首不腰斩**：`length: 'full'` 最长支持 **360 秒（6 分钟）**，完整保留前奏/间奏/二段主副歌/尾奏；
  - **多语种 Paraformer 打点 + 双语校对**：`transcribeTimestamps` 支持 `language_hints: ['zh', 'en', 'ja']`，外语歌（如日语动漫曲）经 `proofreadLyricsWithLlm()` 自动输出带精确时间轴的「原文 + 中文译文」双语 `.lrc`。

### 2.3 零 `libass` / 零无头浏览器依赖 + 6× 实时渲染引擎（~30fps / 3.5 分钟出片）
- 许多精简版 Linux（如 OpenCloudOS / Fedora `ffmpeg-free`）或 Homebrew FFmpeg 未编入 `libass`、`libfreetype` 或 `libx264`，而在 4G 服务器上开 Chrome/Puppeteer 录屏又极易 OOM。
- [`templates/mv-renderer.py`](./templates/mv-renderer.py) 仅依赖标准 **`Python 3 + Pillow + NumPy + FFmpeg`**，经深度性能优化后在 4 vCPU 云主机上实现 **超实时 1080p 渲染（`6.0 fps → 29.5~30.6 fps`，4 分半全曲从 ~22 分钟压至 ~3.5 分钟）**：
  - **`uint16` 定点整数混合**：`alpha_composite_roi` 以 `a256 = a + (a >> 7)` 位运算取代 `float32` 浮点混合，零临时大数组；
  - **脏矩形与窄边带裁剪**：暗角拆为上下左右 4 条窄边带跳过中间 ~59% 透明区，顶栏歌名预烘焙进 RGB 底条、四角取景框改为 4 个极小脏矩形，消除每帧 207 万透明像素遍历；
  - **有界滑动窗口多线程（`ThreadPoolExecutor(workers=3, max_inflight=7)`）**：分镜图提前 `out.load()` 常驻只读像素缓冲，利用 Pillow/NumPy 释放 GIL 吃满多核并严格按帧序直写 `ffmpeg` 管道（默认 24fps 电影帧率 + `superfast` + CRF 19），**零中间图片落盘，峰值内存仅 ~545 MB**；
  - **4 路并发 8 幕绘本绘制**：[`templates/mv-maker.mjs`](./templates/mv-maker.mjs) 并发 4 路调用 `/draw`（~25 秒画完 8 幕），并内置**严禁上下黑边与严禁猫耳/兽耳**强约束。

### 2.4 唱歌引擎原生导出毫秒对齐 `.lrc` + LLM 歌词校对
- [`templates/humanized-sing-engine.mjs`](./templates/humanized-sing-engine.mjs) 已增强：
  - `full` 全曲模式支持断点续传（`-C -` + 420s）与无损 FLAC 干声上传，直接对整首纯净人声轨跑 Paraformer 识别并经 `proofreadLyricsWithLlm()` 消除唱歌高音/拖音导致的同音错字与粘连句，毫秒对齐导出干净完整的 `.lrc`；
  - 原创模式（`makeOriginalSong`）自动对成品纯净人声跑 Paraformer 对齐（无 Key 时自动按行权重回退均匀映射），最大原创生成时长放宽至 180s；
  - 同步持久化到 `song-cache`（`<cid>.lrc` + `<cid>.json` 的 `lyrics` 字段），缓存秒唱曲目同样带完整同步歌词。

### 2.5 独立 16:9 B 站海报封面（告别播放器截图）
- B 站信息流封面需要强视觉钩子与高识别度大字排版，直接截取歌词播放器画面观感粗糙且文字过小。
- [`templates/cover-maker.py`](./templates/cover-maker.py) 将插画原图合成为标准 `1920×1080`（16:9）正式海报封面：
  - **16:9 原生主视觉直出**：保留插画主体与构图（如人物/风景），在留白侧铺设轻量渐变柔暗层（36% 透光），叠加「小鲸鲸 · 完整版翻唱 / 原创单曲」胶囊徽章、大字号粗宋体歌名、封面自适应暖金→青蓝渐变装饰线与原唱信息；
  - **1:1 专辑图自适应延展**：当仅提供方形专辑封面时，自动生成模糊色氛围 16:9 宽幅画布并将主画幅错落排布于右侧，左侧配大字标题；
  - [`templates/mv-maker.mjs`](./templates/mv-maker.mjs) 已默认接入 `cover-maker.py` 生成 `<out>.cover.jpg`（仅在无封面图且海报合成失败时才降级截取视频帧）。

---

## 3. 环境准备与 CLI 使用

### 3.1 安装依赖（复用现有唱歌虚拟环境即可）
```bash
# 云服务器复用 /opt/qq-cover/venv（已有 numpy；补装 pillow + imageio-ffmpeg 自带全功能 libx264，免系统 ffmpeg-free 缺编码器坑）
/opt/qq-cover/venv/bin/pip install --no-cache-dir pillow qrcode imageio-ffmpeg

# Linux 服务器若无中文字体，安装免费思源黑体 / 文泉驿（macOS 自动命中 PingFang SC）
# OpenCloudOS / RHEL:
dnf install -y google-noto-sans-cjk-sc-fonts || dnf install -y wqy-zenhei-fonts
# Ubuntu / Debian:
apt-get install -y fonts-noto-cjk
```

### 3.2 用已有音频直接生成 1080p MV（`render`）
```bash
# 1) 默认极简网易云黑胶主题（24s/圈舒缓转速，无多余周边装饰）
node templates/mv-maker.mjs render \
  --audio /path/to/song.wav \
  --lrc /path/to/song.lrc \
  --cover /path/to/cover.jpg \
  --title "月牙湾" \
  --artist "F.I.R. 飞儿乐团" \
  --out ./out/月牙湾.mp4

# 2) 可选：复古磁带主题 / 自定义转速 / 开启底部频谱 / 自动 ASR 与绘封面
node templates/mv-maker.mjs render \
  --audio /path/to/song.wav \
  --title "月牙湾" \
  --artist "F.I.R. 飞儿乐团" \
  --theme cassette \
  --spin-period 24 \
  --spectrum \
  --auto-asr \
  --draw \
  --out ./out/月牙湾-cassette.mp4
```

### 3.3 端到端全自动：完整全曲演唱 + 画封面 + 出 MV（`produce`）
```bash
# 默认 length=full 唱完完整整首歌（绝不截半首）+ 自动手绘封面 + 极简网易云 1080p MV + .bili.json
node templates/mv-maker.mjs produce \
  --song "晴天" \
  --artist "周杰伦" \
  --draw \
  --threads 2 \
  --out ./out/晴天-完整版.mp4
```

### 3.4 1 秒单帧视觉质检（调封面/配色/字体不用等整条压完）
```bash
python3 templates/mv-renderer.py \
  --audio /path/to/song.wav \
  --cover /path/to/cover.jpg \
  --lrc /path/to/song.lrc \
  --title "月牙湾" \
  --artist "F.I.R. 飞儿乐团" \
  --dump-frame 76.5:/tmp/qa-frame.png
```

---

## 4. 后续 Phase 2–4 衔接接口

本次产出的 `<out>.mp4` + `<out>.bili.json` 已预留标准字段，后续可无缝接入：
- **Phase 2（投稿审批与社区互动）**：在 [`pet-portal.mjs`](./templates/pet-portal.mjs) 新增「B 站投稿箱」预览 `.mp4` 与 `.bili.json`，主人一键批准后由 `biliup` 投稿，并建立「公私记忆防火墙」隔离 QQ 私域聊天与 B 站公开互动；
- **Phase 3（创作者复盘闭环）**：定时拉取已发稿件播放/三连/评论反馈，沉淀进独立 `creator-playbook.json` 反哺下一首选题、封面画风与翻唱/原创比例；
- **Phase 4（互动游戏直播间）**：复用 [`game-hub.mjs`](./templates/game-hub.mjs)（Neuro-API）+ [`screen-vision-engine.mjs`](./templates/screen-vision-engine.mjs)（看屏识别选项）+ B 站弹幕网关，本地 OBS 推流开播。
