# Bilibili MV Maker — 多幕动态绘本 MV / 网易云黑胶 1080p 完整版自动制片引擎

> **模块定位**：DeepSeek 宠物「独立 B 站创作者」工程的 **MV 制片核心引擎**——将 [singing-module.md](./singing-module.md) 的**整首完整版** YingMusic-SVC v29（自动回退 Seed-VC / RVC）防破音翻唱、`ACE-Step` 原创能力、Paraformer 词级锚点锁死零时间戳歌词校对，与 **「反套路 · 一歌一世界」剧情分镜导演 + Agnes `agnes-video-2.5-flash`（Seedance 2.5 Flash）免费动画 + 零额度自动无缝降级精美插画** 串联起来，一键产出 **1080p Clean Cinema 纯净电影画幅动态/绘本 MV（默认无红框/无 128K 黑条，兼容 `vinyl` / `cassette`）**、**极简电影风 16:9 海报封面** 及 B 站投稿元数据（`.bili.json`）。  
> **核心模板**：[`templates/agnes-video-client.mjs`](./templates/agnes-video-client.mjs)（Agnes AI 免费 Seedance 2.5 Flash 动画客户端 + 零额度断路器自动降级精美插画）、[`templates/mv-renderer.py`](./templates/mv-renderer.py)（纯 Python + Pillow + NumPy + 低内存流式 `StreamingClipReader` 渲染器，支持 `--clean-cinema` 全幅纯净电影画幅、逐幕 `--video-clips` 单向顺播平滑混排与空槽自动回退 Ken Burns 精美插画）、[`templates/cover-maker.py`](./templates/cover-maker.py)（默认 `--layout minimal` 极简电影海报封面，零红框/零杂乱徽章）、[`templates/mv-maker.mjs`](./templates/mv-maker.mjs)（端到端编排器、反套路一歌一世界美术圣经与剧情分镜导演、零额度降级逻辑、同声纹口播与 B 站元数据生成）。

---

## 0. 《琵琶曲》黄金基准日常 MV 规范与三风格预设

经多轮实测定稿，日常 QQ 一键出片默认锁定经过验证的 **「《琵琶曲》黄金基准（`ambient`）」**，同时完整保留原来的 **「经典老风格（`classic`）」** 与供未来慢慢探索剧本的 **「剧情运镜版（`narrative`）」**，在 QQ 上用不同命令随时切换：

| 风格档位 | QQ 快捷命令 | 画面与动效特征 | 封面与画幅 | 费用与兜底 |
| --- | --- | --- | --- | --- |
| **默认 · 《琵琶曲》轻柔动态基准 (`ambient`)** | `/做歌 <歌名> [full]`<br>`/bili render <歌名>` | • **一歌一世界防雷同**：8 幕动静结合诗意绘本（1 封面主视觉 + 2~3 纯空镜静物微动态 + 3~4 主角融景柔美镜头 + 1 温暖 Q 版收尾）<br>• **轻柔静谧微动态**：发丝/衣袖/鲸尾轻飘、花瓣/雨雪/水波/茶烟/烛火/花灯柔和流动，绝不剧烈抖动<br>• **零破绽铁律**：严格闭唇不张嘴唱歌、不画拨弦手部特写、实体道具不变形、单向顺播 24fps（绝不倒放 ping-pong）、0 秒直入纯净音乐（去掉奇怪开头口播） | 16:9 Clean Cinema 满幅纯净画幅（无红框/无 128K 黑条）+ 极简电影海报封面（无杂乱徽章） | 优先免费 **Agnes `agnes-image-2.5-flash` 2K 锁脸剧照**（回退 `/draw`）+ 免费 **Seedance 2.5 Flash 8s 720P 动画**（`503` 排队 12s 快试；额度耗尽自动零付费降级精美插画），常规成本 **\$0.00** |
| **保留 · 原版经典绘本风格 (`classic`)** | `/经典做歌 <歌名> [full]`<br>`/bili render <歌名> classic` | 原版 8 幕静态精美插画 Ken Burns 缓动 + 1.8s 余弦溶图 + 星尘粒子 + **同声纹开场打招呼与片尾一键三连口播** | 2.23:1 宽银幕黑边字幕台 + `CONTEXT 128K` HUD + 钩子徽章封面 | 静态绘本极速渲染（~3.5 分钟/首） |
| **探索 · 剧情运镜实验版 (`narrative`)** | `/剧情做歌 <歌名> [full]`<br>`/bili render <歌名> narrative` | 更大胆的镜头推拉摇移与人物轻动作表演（配合工作区 `.agents/skills/` 内已安装的 `ai-film-director` + `color-logic` + `seedance-production-workflow` + `seedance-prompt-library` 供后续深度剧本短片慢慢打磨） | 16:9 Clean Cinema 满幅纯净画幅 + 极简电影海报封面 | 同免费 Agnes 通道 + 零额度自动降级 |

---

## 1. 端到端制片流水线

```mermaid
flowchart LR
  A["完整全曲翻唱 coverSong(length='full')<br/>或原创 makeOriginalSong()"] --> B["humanized-sing-engine.mjs<br/>Seed-VC 主引擎(200ep RVC 兜底) + 3s 滑窗 F0 质检<br/>输出 44.1kHz 立体声 WAV + 词级锚点锁死全曲/双语 .lrc"]
  C["8 幕分镜绘制 (--draw)<br/>2 路限频并发 + 429 退避重试<br/>全年龄健康构图 + 共享「DeepSeek 蓝色大肥鱼」视觉基因"] --> D["mv-renderer.py (1920x1080 @ 24fps)<br/>• 默认 storybook：8 幕 Ken Burns 缓动 + 1.8s 溶图 + 星尘<br/>• 顶部 CONTEXT 128K 彩蛋 HUD + 底部居中单/双语电影字幕<br/>• 唱说统一录音棚口播（句界防截断 + 居中人声尾音追踪防抢拍）<br/>• 同时兼容 vinyl 黑胶 / cassette 磁带主题"]
  B --> D
  D -->|"rawvideo RGB24 多线程直喂<br/>uint16 定点混合 · ~27-30fps · ~545MB 峰值"| E["FFmpeg 封装<br/>1080p H.264 (CRF 21 / maxrate 3200k)<br/>+ 48kHz AAC MP4 (~85-115 MB)"]
  E --> F["cover-maker.py + mv-maker.mjs<br/>• 16:9 强钩子海报封面 (.cover.jpg)<br/>• .bili.json（DeepSeek大肥鱼标题/标签/首评文案）"]
```

---

## 2. 核心设计亮点

### 2.1 电影宽银幕多幕绘本 LYRIC FILM（`storybook` 默认）+ 统一「大肥鱼」视觉基因
- **借鉴百万播放标杆的 2.23:1 剧场级宽银幕**：`--theme storybook`（默认）自动由 LLM 编排 **8 幕剧情递进的 16:9 动漫水彩分镜**（Ken Burns 缓慢推拉 + 1.8 秒余弦溶图 + 飘散星尘粒子），上下采用纯黑电影黑边，插画主体 **100% 通透不被字幕遮挡**；
- **DeepSeek 社区专属彩蛋 HUD & 声浪微律动**：顶部黑边内置随播放进度实时从 `0K` 增长至 `128K` 的 `• CONTEXT · XXK / 128K` 极细微 HUD 与画幅四角电影取景框角标；底部黑边接缝处嵌入极细镜像音频微声浪，副歌高潮时叠加柔和暖金呼吸光效；
- **信息流 0.3 秒一眼认出 + 「底色不变，戏路随歌」三档情绪适配**：[`templates/mv-maker.mjs`](./templates/mv-maker.mjs) 内置锁定外貌基因 `BIG_FAT_FISH_DNA`（海蓝至天蓝渐变长发、顶部居中天蓝蝴蝶结白色蕾丝女仆发带、双侧对称小鲸鱼耳饰、胸口居中蓝色小鲸鱼徽章深蓝白水手女仆裙、浅条纹天蓝鲸鱼尾巴，官方三视图存档于 `dsh-pet:/opt/qq-bridge/state/bili-studio/character-sheet.jpg`）；并依据每首歌曲曲风与歌词自动匹配 **`gentle`（柔美低沉治愈）/ `warm`（温暖抒情）/ `bright`（元气活力）** 三档演技与口播声线，做到外貌人设永久固定，但唱《海底》等深沉治愈曲时自动切为柔美沉静神态与轻柔低语口播，彻底消除情绪断层；
- **活人感「同声纹情绪自适应口播开场 + 片尾一键三连/点歌引导」（含唱说声学统一 + 双重防截断/防抢拍护栏）**：
  - 放弃生硬的开头副歌硬切，改为用小鲸鲸同声纹 TTS（`qiaoxiaojiao_v3.1`，`/tts` 按曲风动态传 `instruction` 保持清甜少女本音，`_process_mv_spoken_voice()` 与唱歌总线共用同款 6 抽头立体声板式早反射消除空间割裂，并余弦柔和避让音乐）在**片头前奏贴合曲风打招呼**（~6–8 秒，同步在底部纯黑电影字幕台分段显示口播字幕），在**唱完末句歌词后按曲风留足呼吸余韵**（`gentle` 2.75s / `warm` 2.15s / `bright` 1.85s）趁尾奏 BGM 还在播时开口收尾（道别后顺势留 ~3 秒尾韵柔和淡出）；
  - **口播双重硬护栏（彻底杜绝截半句与踩尾音）**：① [`templates/mv-maker.mjs`](./templates/mv-maker.mjs) 将口播字数上限放宽至 `intro ≤ 64` / `outro ≤ 145` 并引入 `trimSpokenAtBoundary()` 仅在句末/分句标点处自然截断，彻底解决过往“拜拜，我们”半句截断问题；② [`templates/vocal-humanizer.py`](./templates/vocal-humanizer.py) 的 `mix_mv_spoken_framing()` 新增居中人声频段（`250–3200 Hz`）连续尾音能量追踪（`detected_tail_end`），即便末句长音延展超出 LRC 估算，也自动等真正唱完再开口道别，绝不抢拍踩住最后一句歌声；
  - 正片安静前奏柔和淡入片头电影主标卡，尾奏渐入升级版电影 Staff + 暖金高亮 **「点赞 · 投币 · 收藏 · 一键三连支持大肥鱼」** 视觉引导卡（原 `--intro-hook` 仍作为可选参数保留）；
- **手机端纯黑舞台双语字幕**：`storybook` 底部纯黑电影字幕台支持超大锐利双语（`46px` 原文 + `33px` 译文，副歌高潮自动柔和暖金发光）与单语（`54px`），同时完整保留 `--theme vinyl`（24s/圈网易云黑胶）和 `--theme cassette`（复古磁带）按需切换。

### 2.2 真·完整整首歌 + 高音防破音/去电音高保真 `studio_mv` 混音
- [`templates/humanized-sing-engine.mjs`](./templates/humanized-sing-engine.mjs) 与 [`templates/vocal-humanizer.py`](./templates/vocal-humanizer.py) 专为 B 站 MV 深度升级（完整实测复盘见 [singing-module.md §3.5](./singing-module.md#35-真假声翻折--高音破音--多声部合唱-12-点实测复盘与避坑铁律)）：
  - **高音防破音 & 真假声翻折六重修复**：
    1. **透明前瞻真峰值限制器**：用「有声 P75 响度定级 + 8ms 前瞻滑动包络限幅（`-1.0 dBFS`）」彻底取代旧版「全局 RMS + `tanh` 非线性削波」，解决 5 分钟长歌前奏/间奏拉低均方根导致高潮高音被顶爆破音的根因；
    2. **Pre-RVC 零相位保护与余量留白**：`studio_mv` 跳过 STFT 维纳掩码与破坏性 Pre-RVC TD-PSOLA 变调拉伸，直出零相位纯 `Mid = 0.5*(L+R)` + `95 Hz` 4 阶高通 + 宽松气声门限（`0.045 / 0.28s`）并强制 `≤ -2.2 dBFS` 安全余量，消除水波相位伪影与弱气声误切；
    3. **全混音 UVR Karaoke 主唱/和声分离 + `Seed-VC` 扩散主引擎（RVC 兜底）+ 3 秒滑窗 F0 质检 + 定向母带修音**：先以轻量 CPU `onnxruntime` 运行 `UVR_MDXNET_KARA_2.onnx`（完整原曲原生域）剥离多声部合唱、和声叠轨与叠加念白，再送入主引擎 **`Seed-VC`**（DiT + 44.1kHz BigVGAN，直连本尊参考音轨 + 48s 静音谷底切分 / 0.00ms 无痕拼回；异常自动降级 200-epoch `rmvpe` RVC v2）；多声部纯净立体声和声层以 `-15 dB`（`0.18`）轻柔叠回伴奏；并支持 **`--keep-orig-ranges`**（二胡/笛子纯器乐独奏 300ms 无痕还原）与 **`--vocal-duck-ranges`**（柔声桥段独立人声推子）；`--stage qa_check`（上限 `1150 Hz`）同时检查全局八度塌陷与 **3 秒滑动窗口局部破音/尖啸区间**（`glitch_windows`），全局不通过拦截不自动上传 B 站；
    4. **100% 纯小鲸鲸声线零原唱泄漏 + 弱唱动态托底 + 词级锚点锁死防脱轨**：默认永久关闭原唱混回，以柔膝压缩托起气声弱唱段；歌词校对升级为 **Paraformer 词级时间戳拆锚 + 网易云纯文字参考校验 + LLM 零时间戳严格 JSON 锚点锁死**，彻底杜绝跳过 10 秒以上纯器乐间奏导致中后段歌词脱轨，`mv_framing` 同步接入人声尾音追踪与 `eff_last_sing <= cur_dur - 1.0` 硬截断；
    5. **柔膝动态压缩 + 3.95 kHz 去毛刺均衡**：在混音前平滑接住飙高音动态，抚平 RVC 声码器金属泛音；
    6. **`44.1kHz` 真立体声 `studio_mv` 混音**：保留全频宽立体声原曲伴奏 + 左右互质立体声录音棚板式早反射 + `-2.2 dB` 侧链人声避让，不再压成 24kHz 单声道小音箱。
  - **完整整首不腰斩**：`length: 'full'` 最长支持 **360 秒（6 分钟）**，完整保留前奏/间奏/二段主副歌/尾奏；
  - **多语种 Paraformer 打点 + 双语校对**：`transcribeTimestamps` 支持 `language_hints: ['zh', 'en', 'ja']`，外语歌（如日语动漫曲）经 `proofreadLyricsWithLlm()` 自动输出带精确时间轴的「原文 + 中文译文」双语 `.lrc`。

### 2.3 零 `libass` / 零无头浏览器依赖 + 6× 实时渲染引擎（~30fps / 3.5 分钟出片）
- 许多精简版 Linux（如 OpenCloudOS / Fedora `ffmpeg-free`）或 Homebrew FFmpeg 未编入 `libass`、`libfreetype` 或 `libx264`，而在 4G 服务器上开 Chrome/Puppeteer 录屏又极易 OOM。
- [`templates/mv-renderer.py`](./templates/mv-renderer.py) 仅依赖标准 **`Python 3 + Pillow + NumPy + FFmpeg`**，经深度性能优化后在 4 vCPU 云主机上实现 **超实时 1080p 渲染（`6.0 fps → 29.5~30.6 fps`，4 分半全曲从 ~22 分钟压至 ~3.5 分钟）**：
  - **`uint16` 定点整数混合**：`alpha_composite_roi` 以 `a256 = a + (a >> 7)` 位运算取代 `float32` 浮点混合，零临时大数组；
  - **脏矩形与窄边带裁剪**：暗角拆为上下左右 4 条窄边带跳过中间 ~59% 透明区，顶栏歌名预烘焙进 RGB 底条、四角取景框改为 4 个极小脏矩形，消除每帧 207 万透明像素遍历；
  - **有界滑动窗口多线程（`ThreadPoolExecutor(workers=3, max_inflight=7)`）+ VBV 体积封顶**：分镜图提前 `out.load()` 常驻只读像素缓冲，利用 Pillow/NumPy 释放 GIL 吃满多核并严格按帧序直写 `ffmpeg` 管道（默认 24fps 电影帧率 + `superfast` + `CRF 21` + **`--maxrate 3200k`** VBV 峰值码率上限，防止 `superfast` 体积膨胀至 300MB+，实测 4 分钟 1080p 成片稳定在 **~85–115 MB**），**零中间图片落盘，峰值内存仅 ~545 MB**；
  - **2 路限频并发 + 自动退避重试 8 幕绘本绘制 + 全年龄安全构图护栏**：[`templates/mv-maker.mjs`](./templates/mv-maker.mjs) 采用 2 路错峰并发调用 `/draw`（遇 DashScope `RateQuota` / `429` 自动退避重试，彻底避免并发限流缺幕），并内置**全年龄清新健康平视/微俯视构图、严禁上下黑边、严禁文字水印与严禁猫耳/兽耳**强约束。

### 2.4 唱歌引擎原生导出毫秒对齐 `.lrc` + 词级锚点锁死零时间戳校对
- [`templates/humanized-sing-engine.mjs`](./templates/humanized-sing-engine.mjs) 与 [`templates/mv-maker.mjs`](./templates/mv-maker.mjs)（含 `--auto-asr` 模式）统一升级为三段式防脱轨字幕管线（详见 [singing-module.md §3.7](./singing-module.md#37-词级锚点锁死零时间戳歌词校对--官方参考词校验彻底根绝中后段脱轨)）：
  - **词级拆锚**：`transcribeTimestamps()` 读取 Paraformer `words` 词级时间戳，在真实句末/长分句/气口处拆分 15–20s 粘连大段；
  - **官方纯文字参考校验**：`fetchOfficialReferenceLyrics()` 检索标准歌词纯文字（经实唱重合度 ≥35% 校验，绝不使用外部时间戳）彻底消除高音同音错字；
  - **零时间戳锚点锁死校对**：`proofreadLyricsWithLlm()` 仅按锚点 `id` 输出严格 JSON 词句并由程序在原生 `[start, end]` 内权重插值（附双向长度护栏），外语歌自动生成标准双语 `.lrc`，数学上杜绝跳过间奏与中后段漂移；
  - 原创模式（`makeOriginalSong`）与 `song-cache` 同步持久化最新 `.lrc` 与 `lyrics` 字段。

### 2.5 独立 16:9 B 站海报封面（告别播放器截图）
- B 站信息流封面需要强视觉钩子与高识别度大字排版，直接截取歌词播放器画面观感粗糙且文字过小。
- [`templates/cover-maker.py`](./templates/cover-maker.py) 将插画原图合成为标准 `1920×1080`（16:9）正式海报封面：
  - **16:9 原生主视觉直出**：保留插画主体与构图（如人物/风景），在留白侧铺设轻量渐变柔暗层（36% 透光），叠加「小鲸鲸 · 完整版翻唱 / 原创单曲」胶囊徽章、大字号粗宋体歌名、封面自适应暖金→青蓝渐变装饰线与原唱信息；
  - **1:1 专辑图自适应延展**：当仅提供方形专辑封面时，自动生成模糊色氛围 16:9 宽幅画布并将主画幅错落排布于右侧，左侧配大字标题；
  - [`templates/mv-maker.mjs`](./templates/mv-maker.mjs) 已默认接入 `cover-maker.py` 生成 `<out>.cover.jpg`（仅在无封面图且海报合成失败时才降级截取视频帧）。

### 2.6 旗舰动效 MV 管线：反套路一歌一世界导演 + 免费 Seedance 2.5 Flash 动画 + 零额度自动降级精美插画
> 为打破「每首歌套用同一套雪夜红梅/天上巨鲸静态模板」的审美疲劳，同时在免费视频额度耗尽时保证制片零中断、零额外付费，MV 引擎现已全面升级为 **动态剧情动画优先 + 零额度精美插画无缝兜底** 双态架构：
1. **反套路「一歌一世界」美术圣经与剧情分镜导演（[`templates/mv-maker.mjs`](./templates/mv-maker.mjs)）**：
   - 生图前先由 LLM 导演为当前歌曲定制独一无二的 `artStyle`（画风）、`palette`（配色）、`outfit`（服化道）与连贯 `storyArc`（剧情起承转合），明令禁止无脑套用「雪夜红梅 / 木窗烛台 / 天上巨鲸 / 每幕抱乐器」旧套路；
   - 每幕同步输出静态关键帧 `image`（严格闭唇不张嘴唱歌、允许穿插纯空镜增强电影呼吸感）与给视频模型的英文镜头调度指令 `motion`（推拉摇移、转身回眸、步伐与环境动态）。
2. **Agnes AI 免费 Seedance 2.5 Flash 动画 + 零额度断路器（[`templates/agnes-video-client.mjs`](./templates/agnes-video-client.mjs)）**：
   - 默认 `videoMode='auto'` 调用 `agnes-video-2.5-flash`（免费档 `max_conc=2` + `65s` 礼貌限流队列，**视频成本 \$0.00**）；
   - **零额度优雅降级断路器**：若未配置 `AGNES_API_KEY`（`/opt/qq-cover/agnes_apikey.txt`）、鉴权失效（401/402/403）或无活跃任务连续 429，立即熔断返回 `{ fallbackToImage: true }`，绝不报错、绝不回落付费视频 GPU，剩余分镜自动无缝切换「精美插画 Ken Burns 绘本模式」（已生成好的幕仍可动静混排 `hybrid_video_image`），并在 `.bili.json` 与 QQ 推送中清晰标明当前视觉模式！
3. **Clean Cinema 纯净电影画幅 + 极简海报封面 + 低内存单向顺播混合渲染（[`templates/mv-renderer.py`](./templates/mv-renderer.py) + [`templates/cover-maker.py`](./templates/cover-maker.py)）**：
   - `--clean-cinema`（默认开启）：16:9 满幅全屏纯净电影画面，彻底移除旧版红框/标签胶囊/顶部 `CONTEXT 128K` 黑条与高潮闪烁抖动，仅留柔和底部歌词压暗带与右上角极简水印；
   - `StreamingClipReader` 零 OpenCV 依赖（纯 `ffmpeg` rawvideo 流式管道 + 2 帧滑动缓冲，峰值仅 ~12–20 MB 内存），严格**单向顺播 + 帧间 `uint16` 线性平滑**（彻底杜绝倒放 ping-pong）；
   - `cover-maker.py --layout minimal`（默认）：极简电影大字海报封面，保留画幅通透美感，告别杂乱贴纸与红框。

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
