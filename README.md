# DSH Chat Pet — DeepSeek Harness + QQ 聊天宠物工程手册与增强模块

将基于 **DeepSeek Harness (`dsh`) + `qq-bridge` (reserved2 二代仿真) + SnowLuma (OneBot v11)** 的 QQ 聊天机器人，从默认状态调优为**响应快（6–11s）、表达自然无客服腔、长短有弹性、能自动刷热点/学梗/发对应梗图、且在 4G 轻量服务器上稳定运行**的完整工程化方案。

> **适合零背景 Agent 直接复现**：
> - 完整 QQ 聊天宠物调优 SOP：[chat-pet-tuning-playbook.md](./chat-pet-tuning-playbook.md)（Step 0 到 Step 6）
> - **独立可解耦「玩梗与接梗」模块指南**：[meme-engine-module.md](./meme-engine-module.md)（平台无关，可直接接入任意聊天平台 / 游戏 NPC / MCP 服务）
> - **独立可解耦「实时语音通话」模块指南**：[realtime-call-module.md](./realtime-call-module.md)（原生全双工通话、原声流式合成、瞬时打断零重叠、异步旁路工具、双向记忆打通，内核平台无关）
> - **独立可解耦「实时看屏陪聊」模块指南**：[screen-vision-module.md](./screen-vision-module.md)（物理三通道分离：纯净人声麦 + 1080p 浏览器画面与独立屏幕音轨后台听译 + AI 发声，原生多模态 ~1.3s 陪看电影/打游戏）
> - **零推理费用「实时 3D / Live2D 视频通话」模块指南**：[video-call-module.md](./video-call-module.md)（手机优先全屏 60fps DeepSeek-chan Live2D / 3D VRM 双向视频通话 + 50fps PCM 对口型 + 前后置镜头实时看景 + QQ 原生单向视频通话兼容）
> - **VTuber 虚拟主播演播台与 B 站直播弹幕模块**：[vtuber-live-module.md](./vtuber-live-module.md)（`/live` 16:9 演播台：共享游戏/视频画面 + 通道 2 台词听译 + 60fps Live2D 单人主播自动解说 + B 站 WBI/Brotli 实时弹幕互动 + 公私记忆硬隔离 + OBS 绿幕独立窗/透明浏览器源 + 本地实况合成录制）
> - **统一远程 HTTPS 管理台与看屏网关**：[pet-portal-module.md](./pet-portal-module.md)（免 SSH 手机/电脑直连，白名单搜好友昵称热更新 + 物理三通道整合 + 3D 视频通话入口 + 主人 QQ 私聊 `/白名单` 快捷口令）
> - **「活人感」点歌翻唱与原创哼唱引擎**：[singing-module.md](./singing-module.md)（B 站原唱避坑检索 + **Modal L40S `YingMusic-SVC v29` + 两级 `BS-RoFormer / Mel-Band-RoFormer` 旗舰主引擎** / `Seed-VC` & 200ep `RVC` 三级自动回退 + 戏腔柔化 & 男女混唱/女中低音防八度跳变 + 词级 Paraformer 拆锚校对 + 3 秒滑窗 F0 破音质检 + LRU 秒唱曲库，单首仅 ~\$0.046）
> - **「自己的生活」与全景日记模块指南**：[life-diary-module.md](./life-diary-module.md)（每日闲逛输入 + 8 路全景记忆聚合 + 成长里程碑/回忆杀 + 重吐槽碎碎念风格锚点 + 动态手绘手账配图 + 睡眠海马体整理）
> - **独立可解耦「游戏伴侣与联机」模块指南**：[game-companion-module.md](./game-companion-module.md)（原生兼容 `VedalAI/neuro-sdk` 标准协议 + 闲时 0 MB 内存自休眠 Minecraft 1.21.1 云私服 & IP 敲门墙 + Mineflayer 具身语音联机队友 + Windows 零依赖 Steam Mod 桥接器）
> - **B 站 1080p 剧情动态 / 绘本 MV 自动制片模块**：[bilibili-mv-module.md](./bilibili-mv-module.md)（真·完整全曲防破音演唱 + **反套路「一歌一世界」剧情分镜导演** + **Agnes Seedance 2.5 Flash 免费动画 + 零额度自动降级精美插画** + Clean Cinema 无红框全幅画幅 + 极简电影海报封面 + 流式低内存 1080p 渲染 + `.bili.json`）
> - **B 站独立创作者中心、QQ 远程后台与公私防火墙**：[bilibili-creator-module.md](./bilibili-creator-module.md)（扫码 0600 零明文登录 + **音频先审 → 通过再渲视频**两段式 + **常备 3 首库存** + **主人 QQ 私聊 `/bili` & MCP 全功能远程后台（支持 `/bili rec` 舒适区/热梗推荐歌单与推荐理由、`/bili make` 手动指定任意歌制作、24/7 推送 MP3/拼图/预览视频 + 4 位验证码二次确认）** + 公私记忆硬隔离防火墙 + 评论区点歌/投票识别 + 18:00 定时发布与点歌真 `@` 通知）

---

## 核心能力与调优成果

| 模块 | 解决的问题 | 关键方案 |
| --- | --- | --- |
| **小内存零成本优化** | 4G 服务器无 Swap、LinuxQQ 孤儿 `--relaunch` 进程泄漏导致 OOM | 2G `zram` (`zstd`) 压缩内存 + `NODE_OPTIONS=--max-old-space-size=384` + 精准清理孤儿 QQ 进程树（保留主进程零中断） |
| **响应提速（40s → 6–11s）** | 首答硬等 10s、历史会话 `batchWindowMs=8000`、高推理档叠加延迟 | `minQuietAfterNewMs=2500`、`batchWindowMs=2000`、`deepseek-flash`（保留原生全模态看图）+ `reasoningEffort: low` |
| **彻底去人机味 & 弹性长度** | 「好的我记下了」「虽然…但是…」「最戳我的是…」、每轮卡死 1–2 行 | 拆掉 `coding agent` 开头与消息流 `管理员` 标签、保留长期记忆前提下切断陈年 AI 腔回音壁、放宽预设字数/连发门槛 |
| **可选「脑嘴分离」层** | 换其他高助手腔模型时独立做熟人口语转译 | [`templates/mouth.mjs`](./templates/mouth.mjs) + [`templates/mouth-examples.json`](./templates/mouth-examples.json)（支持 DashScope / OpenAI 兼容 / Gemini 4 Hydrogen，默认可开关、超时自动回退） |
| **独立「玩梗与接梗」模块** | AI 只会当百科科普、听不懂空耳黑话、认不出无字人脸梗图、定时抓老梗/小众梗 | **[`meme-engine-module.md`](./meme-engine-module.md)** + [`templates/surf-kb.mjs`](./templates/surf-kb.mjs) + [`templates/meme-matcher.mjs`](./templates/meme-matcher.mjs) + [`templates/reverse-image.mjs`](./templates/reverse-image.mjs)：零依赖中文拼音 + 预编译短语缓存近音空耳滑窗模糊匹配（支持 2,000 条级大梗库 0ms 救回同音错字，文字聊天与实时语音共用）+ 4 层查梗（含上下文同音纠偏 + B 站/Serper 交叉佐证）+ Google Lens 以图搜图 + `replies` 接梗不科普 + **3 档破圈热度×生命力定时扩库** + MemeCub 自动配图（0 常驻内存、平台解耦） |
| **独立「实时语音通话」模块** | 机器人只能发离线语音条、端到端模型丢原声、打断重音、通话零工具、新歌准备期抢跑说“唱完啦” | **[`realtime-call-module.md`](./realtime-call-module.md)** + [`templates/call-engine.mjs`](./templates/call-engine.mjs) + [`templates/qq-call-adapter.mjs`](./templates/qq-call-adapter.mjs)：PulseAudio 双声卡物理零回声原生 QQ 接通 + 双层好友白名单（支持热更新 API）+ 零工具轻量大脑 + **统一异步旁路工具**（前端快路由 + 大脑自发隐形标记 `[LOOKUP]`/`[SEARCH]`/`[SING]` + **通话唱歌状态机与防“唱完啦”幻觉三道护栏**：开场曲库感知 0s 秒唱熟歌 / 新歌诚实告知等待 / 重复去重 / 45s 静默安抚不挂断 / 挂断单发 QQ 语音兜底）+ 原声整句 SSE 拟人合成 + **180ms 预充 1x 节拍器**瞬时打断零重叠 + 聊天/通话双向记忆互通（仅 ~67 MB 内存） |
| **独立「实时看屏陪聊」模块** | 语音聊电影/打游戏看不见画面、视频解说混进麦导致误打断与卡顿、绑死单一平台 | **[`screen-vision-module.md`](./screen-vision-module.md)** + [`templates/screen-vision-engine.mjs`](./templates/screen-vision-engine.mjs) + [`templates/screen-audio-listener.mjs`](./templates/screen-audio-listener.mjs) + [`templates/screen-web-endpoint.mjs`](./templates/screen-web-endpoint.mjs) + [`templates/qq-screen-adapter.mjs`](./templates/qq-screen-adapter.mjs)：**物理三通道分离**（通道 1 普通 QQ 语音纯人声、通道 2 浏览器独立推 1080p 画面 + 二进制屏幕音频后台静默听译 45 秒滚动台词槽、通道 3 AI 语音零卡顿输出），纯内存不落盘，支持独立脱离 QQ 运行与 QQ 原生共享备选 |
| **零成本「实时 3D 视频通话」模块** | AI 生成视频贵且延迟高、轻量服务器无 GPU 软渲染卡顿、手机端缺少可随时对口型面对面的视频通话 | **[`video-call-module.md`](./video-call-module.md)** + [`templates/video-web-endpoint.mjs`](./templates/video-web-endpoint.mjs) + [`templates/video-call-ui.mjs`](./templates/video-call-ui.mjs)：**Endpoint B（`/video` 全屏 PWA）** 自托管 Live2D Cubism 5.1.0 + Three.js VRM 60fps 客户端渲染（零视频推理费、零外网 CDN）+ 50fps 样本级 PCM 对口型 + 0ms 打断瞬闭嘴 + `[EMO]`/`[ACT]` 微表情动作标签 + 硬件 AEC 麦 + 前后置镜头看景；**Endpoint A（QQ 原生单向兼容）** 支持好友打 QQ 视频（用户开镜、宠物关镜轻量抓帧），复用全套原声大脑/旁路工具/双向记忆 |
| **VTuber 虚拟主播演播台与 B 站弹幕** | 无 GPU 云服务器无法软渲推流、单人开播冷场/啰嗦水字数、别人代玩不像主体、不同影游/视觉小说按键不一易按出菜单卡死 | **[`vtuber-live-module.md`](./vtuber-live-module.md)** + [`templates/live-studio-ui.mjs`](./templates/live-studio-ui.mjs) + [`templates/live-web-endpoint.mjs`](./templates/live-web-endpoint.mjs) + [`templates/fmv-reflex-brain.mjs`](./templates/fmv-reflex-brain.mjs) + [`templates/pet-live-pilot.mjs`](./templates/pet-live-pilot.mjs) + [`templates/bili-live-danmaku.mjs`](./templates/bili-live-danmaku.mjs)：`/live` 零服务器 GPU 自主演播台（第一人称精炼快节奏元气声线 + 流式抢跑 TTS + 450ms 导播 + 内置自玩 2048/弹幕五子棋/扫雷 + 本地视频自控）+ **v2.2 互动影游/视觉小说双脑自适应模式**（并行快反视觉大脑 + 闭环反馈自动拉黑误触键/右键关菜单/读按键说明学习 + 观众不可见 10×10 隐形坐标网格 + 剧情/死局避坑账本 + Windows 常驻 DPI 感知 `<8ms` 窗口锁区与 QTE 连点，通用适配《人狼村之谜》《隐形守护者》等）+ B 站 WBI/Brotli 实时弹幕 + 公私硬隔离防火墙 + OBS 绿幕/透明源 + 录屏 |
| **独立「自己的生活」与全景手账日记** | 说说只有一句话、冷冰冰流水账、记忆重复与过期乌龙、散文腔/鸡汤味、缺手绘插画与节气回忆 | **[`life-diary-module.md`](./life-diary-module.md)** + [`templates/qq-life.mjs`](./templates/qq-life.mjs) + [`templates/memory-consolidator.mjs`](./templates/memory-consolidator.mjs) + [`templates/weather-solar.mjs`](./templates/weather-solar.mjs) + [`templates/diary-examples.json`](./templates/diary-examples.json)：每日 2 次多渠道闲逛（B站/豆瓣/社区热议/播客/节气天气 + 限频宝藏安利）+ 8 路全景记忆与回忆杀纪念日引擎 + 重吐槽碎碎念风格锚点 + **动态手绘手账配图**（按氛围自动切涂鸦/水彩手账风 1–2 张）+ **夜间睡眠海马体记忆整理**（去重/日期锚定/过期归档，0 常驻内存） |
| **统一远程 HTTPS 管理台与看屏网关** | 外出没电脑无法给朋友加白名单、每次看屏需手动开 SSH 端口转发、暴露内网口不安全 | **[`pet-portal-module.md`](./pet-portal-module.md)** + [`templates/pet-portal.mjs`](./templates/pet-portal.mjs)：独立 TLS 1.3 HTTPS 网关（scrypt 密码哈希 + 防爆破锁定 + HttpOnly Cookie + 最小权限代理，内部 Token 绝不下发），手机一键搜 QQ 好友昵称热加私聊/群聊/语音白名单，电脑同页直开 1080p 物理三通道看屏，另附管理员 QQ 私聊 `/全白名单 加 QQ号` 快捷口令 |
| **「活人感」点歌翻唱与原创哼唱引擎** | 传统 RVC 翻唱易残余原唱影子、唱转说声线割裂、多声部合唱/叠唱假声破音、二胡/器乐独奏被误换人声、间奏后 LRC 歌词脱轨与同音错字 | **[`singing-module.md`](./singing-module.md)** + [`curated-songs-catalog.json`](./curated-songs-catalog.json) + [`templates/vocal-humanizer.py`](./templates/vocal-humanizer.py) + [`templates/humanized-sing-engine.mjs`](./templates/humanized-sing-engine.mjs)：118 首精选直连目录 + B 站原唱避坑检索 + **Paraformer 词级时间戳拆锚 + 网易云纯文字参考校验 + LLM 零时间戳锚点锁死校对**（零间奏跳过、零同音错字）+ **完整原曲域 UVR MDX-Net Karaoke (`UVR_MDXNET_KARA_2.onnx`) 主唱/和声分离** + **主引擎 `Seed-VC` 扩散换声（DiT + 44.1kHz BigVGAN，直连本尊原声参考轨 + 48s 静音谷底切分 0.00ms 无痕拼回 + 200-epoch RVC v2 自动兜底）** + **3 秒滑窗局部 F0 破音/尖啸质检（上限 1150Hz）** + **唱说统一 6 抽头板式混响声学链** + **纯器乐无痕还原 (`--keep-orig-ranges`) & 柔声推子 (`--vocal-duck-ranges`)** + `rubberband` 伴奏同步移调 + LRU 60 首曲库 |
| **独立「游戏伴侣与联机」模块** | AI 只能文字陪聊无法真正进游戏联机、4G 服务器常驻 MC 内存爆掉、公网离线私服易被扫爆、Steam Mod 难跨公网鉴权 | **[`game-companion-module.md`](./game-companion-module.md)** + [`templates/game-hub.mjs`](./templates/game-hub.mjs) + [`templates/mc-server-manager.mjs`](./templates/mc-server-manager.mjs) + [`templates/mc-companion.mjs`](./templates/mc-companion.mjs) + [`templates/pet-game-link.mjs`](./templates/pet-game-link.mjs)：**原生兼容 `VedalAI/neuro-sdk` v1 协议底座** + **闲时 0 MB 内存自休眠 PaperMC 1.21.1 私服**（Portal 一键 IP 敲门防扫描、systemd cgroup `MemoryMax=1350M` 隔离、10 分钟无人自动存档关服）+ **Mineflayer 具身联机队友**（快环生存反射 + 17 白名单技能零 `eval` + QQ 实时语音双向指挥与高光播报）+ **跨平台零依赖 Steam Mod 桥接器**（直通小丑牌 Balatro / 杀戮尖塔 / 恶魔轮盘 / Among Us） |
| **B 站 1080p 多幕绘本 MV 自动制片（6× 实时提速）** | 旧版单线程 1080p 渲染需 ~22 分钟、8 幕并发画图易限流/黑边/兽耳、MP4 体积膨胀、片尾口播截半句或踩到末句尾音 | **[`bilibili-mv-module.md`](./bilibili-mv-module.md)** + [`templates/mv-renderer.py`](./templates/mv-renderer.py) + [`templates/cover-maker.py`](./templates/cover-maker.py) + [`templates/mv-maker.mjs`](./templates/mv-maker.mjs)：`studio_mv` 44.1kHz 真立体声整首演唱 + 2 路限频并发退避重试绘制 8 幕「DeepSeek 大肥鱼」全年龄安全绘本 + **片尾口播句界自然截断 & 居中人声尾音能量追踪双护栏** + **`uint16` 定点混合 / 4 条窄边暗角 / 预烘焙顶栏 / `ThreadPoolExecutor(workers=3)` 多线程 + 24fps `superfast` CRF 21 / VBV `3200k` 体积封顶**（实测 `~27–30fps`，单首 ~3.5 分钟 / ~85–115 MB，峰值 ~545MB）+ 16:9 强钩子海报封面 + `.bili.json` |
| **B 站独立创作者中心、QQ 远程后台与防火墙** | 网页后台远程审片/改歌词/修音不便、先渲视频浪费时间、库存易断档、公开平台隐私与风控风险 | **[`bilibili-creator-module.md`](./bilibili-creator-module.md)** + [`templates/bili-firewall.mjs`](./templates/bili-firewall.mjs) + [`templates/bili-client.mjs`](./templates/bili-client.mjs) + [`templates/bili-studio.mjs`](./templates/bili-studio.mjs) + [`templates/bili-studio-tools.mjs`](./templates/bili-studio-tools.mjs) + [`templates/qq-bili-admin.mjs`](./templates/qq-bili-admin.mjs) + [`templates/bili-daily-mv.mjs`](./templates/bili-daily-mv.mjs) + [`templates/bili-post-publish.mjs`](./templates/bili-post-publish.mjs)：**音频先审 → 通过再渲视频**两段式 + **常备 3 首兜底库存** + **主人私聊专属 QQ 远程后台**（`/bili` 快捷指令 + `qq_bili_studio`/`qq_bili_publish` MCP 工具 + 24/7 推送完整 MP3/局部语音条/8 幕拼图/480p 预览视频 + 改词/重画/定向修音 + 4 位验证码二次确认投稿）+ 公私记忆防火墙 + 评论区点歌/口语投票识别 + 18:00 定时发布与自动置顶/回访闭环 |
| **私有资产库自动云端备份** | 梗库、梗图、记忆、日记、绘画长期积累不占本机空间、防服务器丢失 | [`templates/sync-vault.mjs`](./templates/sync-vault.mjs)：服务器经单仓库 Deploy Key 自动增量推送到私有 GitHub Vault，并自动生成 `MEMES.md` / `DRAWINGS.md` / `DIARY.md` 与 `memory/milestones.json` |

---

## 目录结构

```text
.
├── README.md
├── chat-pet-tuning-playbook.md   # QQ 聊天宠物完整零背景复现 SOP（含验收标准与踩坑速查）
├── meme-engine-module.md         # 独立可解耦「玩梗与接梗」模块架构与新环境接入指南（平台无关）
├── realtime-call-module.md       # 独立可解耦「实时语音通话」模块架构与新环境接入指南（平台无关）
├── screen-vision-module.md       # 独立可解耦「实时看屏陪聊」模块指南（平台无关内核 + 本地超清 Web 端 + QQ 屏幕共享）
├── video-call-module.md          # 零推理费用「实时 3D / Live2D 视频通话」双端架构指南（/video 全屏 PWA + QQ 单向视频兼容）
├── vtuber-live-module.md         # VTuber 虚拟主播演播台与 B 站实时弹幕模块（/live 演播台 + OBS 绿幕/透明源 + 公私防火墙）
├── pet-portal-module.md          # 统一远程 HTTPS 管理台与看屏网关（免 SSH 白名单热管理 + 物理三通道 + QQ 快捷口令）
├── singing-module.md             # 「活人感」点歌翻唱与原创哼唱引擎（Seed-VC 扩散主引擎 + 词级锚点锁死歌词校对 + 3s 滑窗 F0 质检 + 通话防幻觉）
├── curated-songs-catalog.json    # 预筛 118 首纯净原唱金曲 BVID 直连目录（零误搜，未命中自动回退避坑检索）
├── life-diary-module.md          # 「自己的生活」：闲逛输入 + 8 路全景记忆 + 手绘手账日记 + 睡眠记忆整理
├── game-companion-module.md      # 独立可解耦「游戏伴侣与联机」模块（Neuro-API 底座 + 自休眠 MC 1.21.1 私服 + Steam 桥接）
├── bilibili-mv-module.md         # B 站 1080p 多幕绘本 MV 制片引擎（6× 实时渲染 + 词级零漂移双语字幕 + 唱说统一口播双护栏）
├── bilibili-creator-module.md    # B 站独立创作者中心（两段式音频先审 + QQ 远程后台/异步定时投稿 + 公私防火墙 + 社区互动）
└── templates/
    ├── bili-firewall.mjs         # B 站公开平台「公私记忆防火墙」（隐私熔断 + 陌生人 Prompt Injection 检测 + 公开人设）
    ├── bili-client.mjs           # B 站官方 WBI 接口与 biliup 投稿封装（含 --dtime 定时发布 / 账号 / 数据 / 评论 / 私信 / 动态）
    ├── bili-studio.mjs           # 独立 B 站创作者中心本机后台 (:3380，两段式制片/常备库存队列/审批与下载箱/评论点歌投票识别/硬配额)
    ├── bili-studio-tools.mjs     # 音频先审两段式引擎（audio_review → pending_review）、LRC 读写、单幕重画、定向修音与 480p 预览打包
    ├── qq-bili-admin.mjs         # 主人私聊专属 QQ 远程管 B 站模块（/bili 快捷指令 + Owner-Only MCP + 24/7 推送 + 4 位验证码二次确认）
    ├── bili-daily-mv.mjs         # 每日 18:00 常备 3 首库存自动补库脚本（默认 audio_review 音频先审推 QQ，不经确认绝不自动发 B 站）
    ├── bili-post-publish.mjs     # 18:00 定时放出后自动收尾脚本（18:10/18:25 自动发置顶首评 + 回到原点歌评论通知交作业）
    ├── mv-renderer.py            # 零浏览器/零 OpenCV 1080p MV 流式渲染器（Clean Cinema 全幅无红框 + Seedance 单向顺播混排 + 精美插画 Ken Burns）
    ├── cover-maker.py            # 独立 16:9 B 站极简电影海报封面合成器（默认 --layout minimal 零红框/零杂乱徽章）
    ├── agnes-video-client.mjs    # Agnes AI 免费 Seedance 2.5 Flash 动画客户端 + 零额度断路器（无额度自动降级精美插画）
    ├── mv-maker.mjs              # 端到端编排器（反套路一歌一世界剧情分镜导演 + 免费动画/精美插画双态切换 + 同声纹口播 + .bili.json）
    ├── song-recommendations.json # QQ 推歌精选曲库（舒适区小清新女声 vs B站热梗/混唱/戏腔挑战区，含难度/梗出处/理由/意象）
    ├── modal-yingmusic-svc.py    # Modal L40S 无服务器 YingMusic-SVC v29 + 两级 RoFormer 分轨旗舰唱歌服务（空闲缩容至 0）
    ├── game-hub.mjs              # 平台无关统一游戏伴侣内核 & 标准 Neuro-API v1 网关（语音指挥 / 高光播报 / 记忆写回）
    ├── mc-server-manager.mjs     # 闲时 0 MB 内存 MC 1.21.1 自休眠托管器 & Portal IP 敲门唤醒代理（cgroup 隔离）
    ├── mc-companion.mjs          # Mineflayer 1.21.1 具身联机队友（快环生存反射 + 17 白名单安全技能，零 eval）
    ├── pet-game-link.mjs         # 跨平台零依赖本机 Steam Neuro-SDK 桥接器（ws://127.0.0.1:8000 <-> wss://.../ws/neuro）
    ├── vocal-humanizer.py        # 活人声学引擎（长曲静音切拼 / 3s 滑窗 F0 质检 / 唱说统一板式混响 / 居中人声尾音追踪 / 器乐还原与柔声推子）
    ├── humanized-sing-engine.mjs # 端到端活人唱歌引擎（B 站检索 / 词级 Paraformer + 官方参考词零时间戳校对 / Seed-VC 主引擎 + 200ep RVC 兜底）
    ├── pet-portal.mjs            # 统一远程 HTTPS 安全网关（scrypt 鉴权 / 防爆破 / 白名单可视化 / 同源 WSS 三通道代理）
    ├── screen-vision-engine.mjs  # 平台无关实时看屏内核（帧差节流 / 纯内存环形池 / 45s 屏幕台词槽 / 三模式）
    ├── screen-audio-listener.mjs # 通道 2 独立屏幕音轨后台静默听译器（静音/BGM 自动休眠 / 整屏防回声 / 永不打断）
    ├── screen-web-endpoint.mjs   # Endpoint B：物理三通道 1080p 浏览器推屏+推音端 + WS/HTTP API + 独立陪看语音播报
    ├── video-web-endpoint.mjs    # Endpoint B：全双工 3D / Live2D 视频通话服务端 (/ws/video) + 模型列表接口（零新增进程）
    ├── video-call-ui.mjs         # 手机优先全屏 60fps DeepSeek-chan Live2D / 3D VRM 视频通话 PWA 前端
    ├── bili-live-danmaku.mjs     # B 站直播间官方 WBI + buvid3 + Brotli/Zlib 实时弹幕 WebSocket 客户端与房间探测
    ├── fmv-reflex-brain.mjs      # 互动影游独立并行「快反决策大脑」与剧情/死局避坑账本（《隐形守护者》限时选项/QTE 专项）
    ├── live-web-endpoint.mjs     # VTuber 自主演播台后端 (/ws/live) + OBS 只读镜像 (/ws/live-mirror) + 主播之手 (/ws/pilot)
    ├── live-studio-ui.mjs        # /live 16:9 自主虚拟主播演播台（互动影游+隐形坐标网格 + 自玩2048/五子棋/扫雷 + 本地视频自控 + OBS源 + 录屏）
    ├── pet-live-pilot.mjs        # 跨平台（Windows 常驻 DPI 感知 <8ms 窗口锁区+QTE连点 / macOS JXA）零依赖「主播之手」安全控制器
    ├── disk-hygiene.mjs          # 零常驻磁盘代谢 GC（临时通话会话清理 / DSH 附件引用计数回收 / 旧 TTS 缓存清理）
    ├── qq-screen-adapter.mjs     # Endpoint A：QQ 原生屏幕共享容器 X11 捕获适配层
    ├── qq-life.mjs               # 多渠道闲逛 + 8 路全景记忆/回忆杀 + 动态手绘手账日记审查发布
    ├── memory-consolidator.mjs   # 睡眠海马体记忆整理（去重合并、日期锚定、过期代谢归档，热写回桥接）
    ├── weather-solar.mjs         # 二十四节气精确计算 + 免 Key 中文城市天气（双源回退 + 3h 缓存）
    ├── diary-examples.json       # 重吐槽 / 碎碎念 / 嘴硬心软活人感日记风格锚点库
    ├── life-journal.mjs          # 见闻流水账（JSONL，凌晨 5 点换日，保留 14 天）
    ├── qq-life-tools.mjs         # 闲逛会话工具边界（只读 B 站 / 安全搜索 + 共用日配额）
    ├── call-engine.mjs           # 平台无关全双工通话内核（VAD / 按需 ASR / SSE TTS / 1x 节拍器 / 打断 / 记忆摘要）
    ├── qq-call-adapter.mjs       # QQ 原生语音通话接入适配器与守护进程（PulseAudio / 双层白名单 / 音频桥接）
    ├── surf-kb.mjs               # 每日热点 + 4 层查梗链（含上下文同音纠偏）+ 3 档破圈热度×生命力选梗 + MemeCub 自动配图
    ├── meme-matcher.mjs          # 零依赖中文 ICU 拼音 + 近音空耳滑窗模糊梗库匹配器（文字聊天与实时通话共用）
    ├── reverse-image.mjs         # Serper Google Lens 以图搜图 + Google 搜索模块（支持 tbs 时间过滤）
    ├── mouth.mjs                 # 可选「脑嘴分离」口语转译层（支持 DashScope / Gemini / OpenAI 兼容）
    ├── mouth-examples.json       # 可热更新的真人聊天 Few-Shot 样例库
    ├── vision-bridge.mjs         # 纯文本模型（如 deepseek-v4-pro）自动视觉桥接层（原生看图模型自动直通）
    └── sync-vault.mjs            # 远程资产自动脱敏同步至私有 GitHub Vault + 生成图文画廊
```

---

## 安全说明

- 本工程仓库**不包含任何 API Key、SSH 私钥、OneBot Token、服务器 IP 或私人聊天数据**。
- 个人长期记忆、梗图、绘画与聊天记录请单独存放于 **Private 私有资源仓库**，并仅给远程服务器颁发**单仓库专用 SSH Deploy Key**。
