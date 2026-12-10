# Humanized Singing Engine — 「活人感」点歌翻唱与原创哼唱引擎

> **文档定位**：打破传统 RVC 翻唱“残留原唱影子、戏腔/男女混唱翻车、±0 音分修音太稳、唱完开口像换了人”的 AI 感，提供一套以 **Modal Serverless L40S `YingMusic-SVC v29` + 两级 `BS-RoFormer / Mel-Band-RoFormer Karaoke` 分轨为主引擎（自动无缝降级 `Seed-VC` → 200-epoch `RVC v2`）**、同时支持 **点歌翻唱任意已有歌曲 (`qq_cover`)** 与 **原创写词谱曲哼唱 (`qq_sing`)** 的生产级活人感唱歌引擎，覆盖 **清唱 (`acappella`) / 房间外放跟唱 (`bedroom_bgm`) / KTV 包厢 (`ktv`) / B 站高保真立体声 MV (`studio_mv`)** 四种场景（含词级锚点锁死防漂移歌词校对、唱说声学统一与 3 秒滑窗局部 F0 破音质检）。  
> **核心模板**：[`templates/modal-yingmusic-svc.py`](./templates/modal-yingmusic-svc.py)（Modal L40S 无服务器 YingMusic-SVC v29 与两级 RoFormer 分轨服务，空闲缩容至 0、单首仅约 \$0.046）、[`templates/vocal-humanizer.py`](./templates/vocal-humanizer.py)（Praat TD-PSOLA 微瑕疵 / 长曲静音谷底切片与无痕拼接 / 3 秒滑窗局部 F0 质检 / 唱说统一板式混响声学引擎）、[`templates/humanized-sing-engine.mjs`](./templates/humanized-sing-engine.mjs)（端到端检索 / 词级 Paraformer 打点 + 锚点锁死官方参考词校对 / 分轨 / 定调 / YingMusic-SVC → Seed-VC → RVC 三级回退 / 自动清理引擎）。

---

## 1. 为什么传统 RVC 唱歌听起来“像 AI”？

单纯把原唱丢进 Demucs + RVC 只替换了**音色（共振峰）**，却 1:1 保留了录音棚母带的“非人完美度”：
1. **修音太死**：Melodyne / Auto-Tune 把每个音符锁死在 `±0` 音分，普通人唱歌的起音懒滑、尾音气短、慢速音准游走和偶发小跑调全被抹平；
2. **漏音与伪影**：低精度分离把架子鼓踩镲高频漏进干声，RVC 会把踩镲误转换成每句前的刺耳“大喘气”；若在 RVC 之后再拉音高，极易放大声码器颤抖与金属味；
3. **音域割裂**：直接翻唱男声或低音女声不测基频，唱出来的嗓音和宠物平时说话的 TTS 音色判若两人；
4. **声学割裂**：干冷录音棚人声配母带级伴奏，听起来像转发了一首 MP3，不像真人对着手机给你唱了一段发 QQ 语音。

---

## 2. 端到端流水线架构

```mermaid
flowchart TD
  A["用户点歌 (qq_cover)<br/>song + artist + mode + length(snippet/half/full/continue)"] --> B["118 首精选直连目录 / B 站原唱严格避坑检索<br/>(剔除音箱录屏/AMV/电影台词MV/大合唱/DJ/琴谱)"]
  B --> C["阶段 A：Paraformer 按篇幅宽裕粗切<br/>(浅唱 78s / 默认半首 138s / 整首 260s / 续唱自动跳过间奏)"]
  A2["用户让原创哼唱 (qq_sing)<br/>lyrics + tags + mode"] --> C2["Replicate ACE-Step<br/>生成全新旋律与人声"]
  C --> D["Demucs htdemucs_ft 无损 FLAC 分轨<br/>立体声 vocals + other（清唱跳过伴奏下载）"]
  C2 --> D
  D --> D1["[studio_mv 通用防雷] UVR_MDXNET_KARA_2.onnx (完整原曲原生域)<br/>剥离多声部合唱/和声叠轨/叠加念白 -> 100% 纯净单声部主唱 + 纯立体声和声层"]
  D1 --> D2["阶段 B：纯净人声声学分析 + 纯人声 Paraformer + LLM 音乐段落锁边<br/>完整四句联/主歌+副歌收束（绝不停在四句第 3 句）· 严守下句前 ≥160ms<br/>自动输出超 57s 长曲的乐段静音缝多段切分点"]
  D2 --> E["Praat F0 贴合说话声线智能定调（锚定 ~268Hz）<br/>女声(232~435Hz) 原调 0 / 流行男声(168~231Hz) +3~+6 半音 + rubberband 伴奏同步移调<br/>低沉男声(<168Hz) 精准升八度 +12（伴奏原调 0）"]
  E --> F["[Pre-VC] vocal-humanizer.py<br/>日常: Mid/Side提纯+5层微瑕 · studio_mv: 零相位纯Mid+95Hz高通+宽松气声门限"]
  F --> G["主引擎：Seed-VC 扩散换声 (DiT + 44.1kHz BigVGAN)<br/>直连本尊原声参考轨 · 长曲 48s 静音谷底切分 + 0.00ms 余弦无痕拼回<br/>云端不可用时自动无缝降级 200-epoch RVC v2 (rmvpe)"]
  G --> G2["[studio_mv] 自动 F0 音质门禁 (--stage qa_check)<br/>上限 1150Hz · 全局八度偏离 + 3 秒滑窗局部破音/尖啸定位 (glitch_windows)"]
  G2 --> H["[Post-VC] vocal-humanizer.py<br/>柔膝压缩 + -15dB 立体声和声叠回 + 器乐还原(--keep-orig-ranges)/柔声推子(--vocal-duck-ranges)<br/>+ 唱说统一 6 抽头板式早反射 + 前瞻峰值限制(-1dBFS)"]
  H --> H2["毫秒对齐歌词导出：Paraformer 词级拆锚 + 网易云纯文字参考校验<br/>+ 锚点锁死零时间戳严格 JSON 校对（零间奏跳过/零同音错字）"]
  H2 --> I["24kHz/44.1kHz WAV + 同步 .lrc（实时通话直播 / QQ 多条语音 / MV 直读）<br/>入 v6 LRU 60 首曲库（记录 songEndSec 支持“继续唱”）+ 自动销毁临时目录"]
```

---

## 3. 核心声学设计与实测踩坑总结

### 3.1 两阶段「音乐段落锁边（Stanza-Complete）」与四档篇幅/续唱（根治半句硬切 & 四句第 3 句腰斩 & 只唱二三十秒）
- **为什么仅靠声学停顿还会停在四句段落的第 3 句？**
  - 混音状态下轻声民谣前 1~2 字易漏识；即便分轨后只看纯能量静音缝，四句联的第 3 句尾也常有 0.7s 换气，容易被纯秒数惩罚误选为终点，让人听起来“没唱完就断了”。
- **V5 两阶段段落锁边方案**：
  1. **阶段 A（按篇幅宽裕粗切）**：支持四种篇幅 `length`：
     - `snippet`（浅唱一段，~36–55s，单条 QQ 语音装下 1 个完整乐段）；
     - `half`（**默认唱半首**，~65–118s，唱完完整主歌 + 导歌 + 第一遍完整副歌，在进间奏前收尾）；
     - `full`（唱完整一首，~140–250s，覆盖全曲起止）；
     - `continue`（**无缝续唱**：“继续唱/接着往后唱”时从上一首精确 `songEndSec` 往后扫描，自动跳过 15–30s 间奏直奔下一完整乐段！）。
  2. **阶段 B（Demucs 纯净人声轨 10ms 声学边界 + 纯人声 Paraformer + LLM 音乐段落定剪）**：
     - 先用 `vocal-humanizer.py --stage find_window` 在零伴奏 `vocals.wav` 上提取精确 10ms 乐句边界、逐句 HNR / F0 跳变率 / 立体声宽度（识别多人合唱混沌段）；
     - 再对**零伴奏纯净 `vocals.wav`** 跑 Paraformer 获取高准确度歌词时间轴，交由轻量 LLM（`qwen-plus-latest`, `enable_thinking: false`, ~0.6s）结合语义、韵脚与停顿时长选定**完整四句联 / 完整主副歌**起止句号（绝不停在四句第 2/3 句），再映射回 10ms 精确声学边缘（严守 `trim_end <= next_phrase_start - 0.16s`，数学上绝不漏唱下句半个字）；
     - 若总时长 `>57.5s`：实时语音通话直接播连续整段 WAV；QQ 聊天自动按**乐段/乐句静音缝**拆成多条 ≤55s 语音条（附 50ms 柔淡入淡出防爆音），**每条语音都起于完整句首、止于完整句尾，绝不字中硬切**！
     - 若 ASR/LLM 不可用，自动回退声学降级算法（对 ≥2.2s 进间奏长停顿与 4 句/8 句偶数乐段结构高权重加分）。

### 3.2 主唱提纯（分模式零相位 / Mid-Side）+ Pre-RVC 真人微瑕
- **分模式干声提纯**：
  - **日常 QQ 模式（`acappella` / `bedroom_bgm` / `ktv`）**：对 Demucs 立体声人声先做柔和平滑 STFT Mid/Side 维纳掩码（`pm / (pm + 1.15 * ps)`，下限 `0.30`）抑制大混响与侧边和声，配合 `95 Hz` 4 阶高通与句间 `-14 dB` 柔和门限消除低频底噪；
  - **高保真 MV 模式（`studio_mv` / `level=studio`）**：**跳过 STFT 维纳掩码**，改用零相位失真的纯净居中信号 `Mid = 0.5*(L+R)` + `95 Hz` 4 阶高通，并将句间门限放宽至 `thresh_ratio=0.045, pad_sec=0.28s`，彻底避免高音长音出现水波相位伪影及弱气声/假声起尾音被误切（多声部合唱统一交由 Post-RVC 立体声合唱护栏接管）。
- **Pre-RVC 注入 5 层普通人微瑕**：日常模式下先对纯净干声执行 Praat TD-PSOLA 修改 `PitchTier` / `DurationTier`（只改元音周期、零损伤清辅音；`studio` 档跳过 TD-PSOLA 保持母带级稳定），再喂给 RVC（日常：`rmvpe, filter_radius=3, protect=0.30, index_rate=0.20, rms_mix_rate=0.25`；`studio_mv`：`mangio-crepe, crepe_hop_length=64, filter_radius=5, protect=0.25, index_rate=0.15, rms_mix_rate=0.20`）：
  1. 慢速 `1/f` 有机音准游走（±12~30 音分，0.5s 平滑窗口）；
  2. 起音懒滑入（句首 0.22s 略低滑入）；
  3. 长音尾音气短下坠（句尾 0.28s 微微掉气）；
  4. 高音区轻微吃力（Top 18% 高音微扁，且 `>440 Hz` 自动退让防破音）；
  5. 1~2 处可控可爱小跑调 + 伴奏时长严格守恒的句内微松弛（1ms 不脱拍）。

### 3.3 贴合说话声线的智能定调 + `rubberband` 伴奏同步移调（解决男声歌音调过低不像本人！）
- 实测宠物平时说话 TTS 的基频黄金区在 **`~268 Hz`**（`p25=238 Hz`, `p75=313 Hz`）。旧版只支持 `{0, +12}` 二选一，导致大量 `168–231 Hz` 的流行男声（如周杰伦、许嵩、校园民谣等）被迫原调 `0` 演唱，发声落到低沉女中低音区，与平时明快少女说话声线差距偏大。
- **V5 连续半音 KTV 女声升调策略（`vocal-humanizer.py --stage measure_f0 --mode <mode>`）**：
  - **女声/女中音 (`232~435 Hz`)**：`vocal_shift = 0, bgm_shift = 0`（原调直出，零变调）；
  - **低沉男中低音 (`<168 Hz` 且 `p90 × 2 <= 575 Hz`)**：`vocal_shift = +12, bgm_shift = 0`（精准升一个八度，伴奏原调零失真）；
  - **流行男声/男高音 (`168~231 Hz`)**：按 `round(12 × log2(272 / med))` 计算目标半音（带伴奏封顶 `+6`，清唱最高 `+8`，并严守高音上限 `p90 × 2^(s/12) <= 525 Hz` 防尖锐），将人声精准抬回她 **~268 Hz 平时说话黄金音区**；同时用专业级 **`ffmpeg rubberband`**（`formant=preserved:pitchq=quality:transients=crisp:channels=together`）对分离出的伴奏 `other.wav` 做 1:1 原速同步移调，和声零跑调、乐器零变味！
- **防长任务 HTTP 300s 断连**：`qq-tts` 的 `/cover` 与 `/song` 采用 `streamLongJson`——立即响应 `200` 头 + 每 15 秒发送 1 字节合法 JSON 空白心跳（`res.write(' ')`），彻底免疫 Node.js `undici` 默认 300s `headersTimeout`（`fetch failed`），实测 Replicate 冷启动排队超 7 分钟仍稳定交付。

### 3.4 零嗡鸣生活化声学 + 高音防破音/去电音 + `studio_mv` 高保真立体声
- **根治高音破音与金属电子音（六重声学修复）**：
  - **透明前瞻峰值限制器**：以「有声段 P75 响度定级 + 8ms 前瞻滑动最大峰值限制（`-1.0 dBFS`）」替换旧版「全局 RMS + `tanh` 非线性削波」，彻底解决 4–5 分钟长曲因前奏/间奏安静导致副歌高音被拉爆破音的问题；
  - **Pre-RVC 零相位保护与余量留白**：`studio_mv` 跳过 STFT 维纳掩码与破坏性 TD-PSOLA 变调拉伸，直出零相位纯 `Mid` + 95Hz 高通 + 宽松气声门限（`0.045 / 0.28s`）；日常档也将 Praat 上限拉高至 `920 Hz` 且 `>440 Hz` 自动平滑退让；所有档位送入 RVC 前均强制 `≤ -2.2 dBFS` 安全余量防 PCM16 硬削波；
  - **RVC-v2 真假声翻折与高音顺滑参数**：**修正 `protect` 方向反转陷阱**（`0.50` 为禁用！`studio_mv` 设为 **`0.25`**、日常设为 **`0.30`**）；`studio_mv` 切换 **`f0_method: 'mangio-crepe'` + `crepe_hop_length: 64` + `filter_radius: 5`** 单路直出（搭配 `index_rate: 0.15`、`rms_mix_rate: 0.20`），完美平滑驾驭 588 Hz (D5) 持续高音与日语气声假声翻折；
  - **多声部立体声合唱护栏（`apply_polyphonic_choir_rescue`）**：自动检测 Demucs 原唱人声轨逐帧立体声宽度 `Side/Mid` 相对本曲独唱基线（`p35`）的持续跃升，独唱段 100% 保持大肥鱼声线，遇到多声部宽声场大合唱（如尾奏多部 `ららら` 和声）时以 ~350ms 丝滑过渡为柔化退后 `-2.8 dB` 的立体声和声铺底，彻底杜绝单音轨 RVC 把多声部合唱转成跑调怪声；
  - **柔膝动态压缩 + 3.95 kHz / 6.4 kHz 去毛刺均衡**：混音前用软拐点压缩（`-14 dB`, `2.6:1`, `knee 7 dB`）温柔按住高潮高音突发峰值，精确衰减 `3950 Hz (-2.6 dB)` 与 `6400 Hz (-1.6 dB)` 抚平 RVC 声码器金属泛音；
  - **`studio_mv` 44.1 kHz 立体声模式**：专供 B 站 MV 制片，保留全频宽立体声伴奏 + 左右互质微差异板式早反射 + `-2.2 dB` 侧链避让，不再压成 24kHz 单声道手机音箱。
- **彻底消灭低中频“嗡嗡声”**：
  - 人声总线：`105 Hz` 高通 + `280 Hz` (`-2.2 dB`) 去浑浊凹槽 + `4.2 kHz` (`-2.0 dB`) 柔化毛刺；房间早反射先过 **`380 Hz` 高通**并采用**正负极性交替质数延迟抽头**，彻底消灭同相梳状滤波产生的盒子嗡鸣。
  - 伴奏总线：`bedroom_bgm` 切掉 `220 Hz` 以下轰鸣，精准在 `350 Hz (-3.5 dB)` 与 `2.4 kHz (-3.0 dB)` 挖出人声频段凹槽；用**分帧 `P75` 响度**对齐电平（防止安静前奏拉爆副歌音量），默认 `bedroom_bgm = -12.8 dB` / `ktv = -9.2 dB` / `studio_mv = -5.8 dB`，并叠加柔和人声侧链避让（唱歌时伴奏轻柔退让、句间停顿自然回升）。
- **防叠加柔换气**：上限随歌曲时长线性扩展（每 ~9.5s 最多 1 次）、仅在 `≥0.36s` 真实停顿且原声无自带呼吸处混入 `-25.8 dB` 暖气声。
- **默认零套话直入开唱（`framing: false`）**：取消每次固定硬塞的“我找下伴奏/凑合听吧”口白模板——无论 QQ 语音还是实时电话都直接以 `0.55s` 柔和伴奏淡入（清唱留 `0.10s` 自然气口）直接开唱，尾段伴奏 `0.90s` 柔淡出 + `0.18s` 柔收尾，彻底告别复读机感（仅当显式传入自定义 `intro`/`outro` 时才按需拼入口白）。

### 3.5 通用根因复盘：UVR Karaoke 主唱/和声分离 + 全线统一 `rmvpe` + 自动 F0 音质门禁（彻底告别单曲偏方！）
> 在完整版 MV（如《崭新的大地》《海底》《冲击 / 衝撃》）的盲听排查中，曾反复出现「QQ 里唱得非常稳，但 MV 完整版在副歌/桥段出现低沉男声八度塌陷或机枪卡顿」的现象。通过控制变量 A/B 盲听原唱 `vocals.wav` 与 `rmvpe` / `mangio-crepe` 输出，最终定位出 **100% 物理级通用根因** 并沉淀为 **5 条永久工程铁律**：

1. **【最根本物理原因】RVC 是严格单音轨（Monophonic）模型，遇到多声部合唱/男女重唱/念白叠加必炸！**
   - QQ 唱歌极少翻车，是因为 QQ 默认只截最干净的 40–90 秒独唱主副歌，天然绕开了桥段大合唱与念白叠轨；而 B 站 MV 唱完整整首，必然撞上「男低音+女高音双八度合唱」「主唱+低语念白同时重叠」等复音段落。一旦两个声部同时送进 RVC，无论 `rmvpe` 还是 `mangio-crepe` 的 F0 提取器都会在两个音高之间疯狂反复横跳，必然产出**男低音怪声（八度塌陷）**与**机械卡顿**！
   - **通用根治方案（`vocal-humanizer.py --stage uvr_karaoke`）**：在轻量 CPU `onnxruntime`（关闭 CPU Arena + `float32`，峰值内存仅 ~400 MB）上部署 **`UVR_MDXNET_KARA_2.onnx`**（官方注册表精确参数 `n_fft=5120, hop=1024, dim_f=2048, dim_t=256, compensate=1.065`）。
   - **核心避坑**：`UVR_MDXNET_KARA_2.onnx` **必须运行在完整原曲混音（`clip.wav`）原生训练域上**，严禁跑在 Demucs 已切干的 `vocals.wav` 上（否则域偏移会切碎带混响的主唱拖音）。分离出的 `uvr_lead.wav` 为 100% 纯净单声部主唱，而纯净立体声和声层 `backing_only = demucs_vocals - uvr_lead`（零鼓点/零弦乐漏音）仅在原调无移调且 `backing_ratio >= 0.15` 时以 `-10.5 dB`（`0.30`）轻柔叠回立体声伴奏，兼得纯净大肥鱼主唱与原曲合唱/念白氛围！
2. **【最致命参数陷阱】`protect` 数值方向是反向的：`0.50` = 彻底关闭保护！**
   - `pseudoram/rvc-v2` 官方 OpenAPI Schema 明确规定：`protect` 默认 `0.33`，**“Set 0.5 to disable”**。值越低对原唱清辅音、气声、哭腔叹息与真假声过渡的保护越强。
   - **铁律**：`studio_mv` 锁死 **`protect=0.18`**、日常档锁死 **`0.25`**，严禁调到 `≥0.45`！
3. **QQ 与 MV 全线统一采用 `rmvpe` 底座（废除高风险双轨分叉）**
   - 此前为单一曲目临时将 `studio_mv` 切为 `mangio-crepe`，导致 QQ 与 MV 走两套底层参数、在强气声/复音曲目上反复出现不可预期回归。
   - 实证结果：在接入全混音 `UVR_MDXNET_KARA_2` 剥离复音和声之后，**全线统一使用久经验证的 `rmvpe`**（`studio_mv: filter_radius=5, protect=0.18, index_rate=0.16, rms_mix_rate=0.25`；日常：`filter_radius=3, protect=0.25, index_rate=0.20`），主歌气声、飙高音拖腔与复杂合唱桥段全部丝滑通透、零男低音塌陷、零机械卡顿！
4. **【严禁原唱混回 & 废弃双音区换声】**
   - 严禁在 Post-RVC 自动启用基于 `Side/Mid` 的 `apply_polyphonic_choir_rescue` 原唱混回（曾在《海底》中误把 26% 宽混响副歌替换回原唱）；彻底废弃“双音区 `-5/+5` 半音 `rubberband` 切轨”（相位重影且成本翻倍）。
5. **自动 F0 音质门禁与 3 秒滑窗局部破音定位（`vocal-humanizer.py --stage qa_check`）**
   - 每次 `studio_mv` 换声完成后，自动对比换声前后干声的 Praat F0 轨迹（**基频上限已提至 `1150 Hz`**，防止 `>950 Hz` 假声/叠唱尖啸被误判无声而漏检），统计全局**严重八度偏离帧率**与**相对原唱新增剧烈跳变帧率**；
   - **3 秒滑动窗口（步长 1.5s）局部震荡检测**：专门揪出整首 4 分钟平均值容易稀释的 **2–4 秒孤立破音/多声部叠唱撕裂段**（如无词双声部高八度假声叠唱导致的 `521 → 117 → 1196 Hz` 剧烈跳变），合并重叠异常段输出精确秒数 `glitch_windows`（含 `bad_pct` / `jump_pct`）并写入 `audioQa.summary`（如 `bad_wins=1 [240-244s]`）直推 QQ 审听告警；全局不通过（`passed=false`）则强制拦截不自动传 B 站。

### 3.6 `Seed-VC` 扩散歌声转换主引擎（路线 D）+ 唱说声学统一 + 定向母带修音
> 针对传统 RVC v2 翻唱「仍隐约听得出原唱影子、唱完转口播有空间割裂感」的痛点，经高辨识度曲目（赵本山《慌啥子嘛》）A/B 盲测验证，主链路已全面升级为 **Seed-VC 扩散换声主引擎**：
1. **零样本直连本尊原声参考轨（`SING_VC_ENGINE=seed_vc`，默认开启）**：
   - 采用 `Seed-VC`（DiT 扩散 + 44.1 kHz BigVGAN，`f0_condition=true` 精确锁音高，`cfg_rate=0.7`，`studio` 30 步 / 日常 25 步），直接对齐小鲸鲸原生参考音轨（`/opt/qq-cover/seedvc-ref-xiaojingjing.flac`），在完整保留旋律与真假声表现力的同时彻底洗掉原唱咬字影子，本尊声线还原度显著高于旧版 RVC；
   - **长曲静音谷底切片与 0.00ms 无痕拼回**：整首 3–6 分钟歌曲自动经 `vocal-humanizer.py --stage split_vc_chunks`（`target_sec=48s, search_sec=±8s, overlap_sec=0.12s`）专挑静音谷底安全切块转换，再经 `--stage stitch_vc_chunks` 做重叠余弦无痕拼回，零接缝咔哒声且突破单次推理时长上限；
   - **自动无缝降级兜底**：支持配置 `SEED_VC_FALLBACK_URLS` 多节点轮询；若云端服务异常，自动无缝降级至 200-epoch RVC v2（`rmvpe`）保证点歌与每日出片零中断。
2. **唱歌与口播统一录音棚声学链**：
   - `mix_mv_spoken_framing()` 中的 `_process_mv_spoken_voice()` 与唱歌总线采用**同款 6 抽头立体声板式早反射**（按 `0.68~0.76` 缩放保吐字清晰）与一致的少女本音提示词，彻底消除“唱完一开口说话像换了房间或换了人”的割裂感。
3. **定向母带精修参数（配合 QQ `/bili remix` 使用）**：
   - `--keep-orig-ranges "a:b,c:d"`：二胡、笛子等纯器乐独奏段 300ms 余弦无痕还原原曲，彻底根治高音乐器被误换成人声；
   - `--vocal-duck-ranges "a:b:-3.0"`：柔声/轻唱桥段独立人声推子压低（不动伴奏），恢复歌曲情绪起伏；
   - **多声部无词假声叠唱精修范式**：遇到无法单轨分离的双声部无词高八度假声（如《小幸运》`4:00.85–4:03.35`），以伴奏立体声 Side 声道（`L-R`）做采样级 FFT 互相关对齐（误差 `0.00ms`），仅对该 2.5 秒无词区做柔化低通 + 居中轻降的余弦淡入淡出过渡，实现零破音零违和衔接。

### 3.7 词级锚点锁死「零时间戳」歌词校对 + 官方参考词校验（彻底根绝中后段脱轨）
> 此前《小美满》《小幸运》均在 11 秒纯器乐间奏后出现整段歌词提前 11–15 秒脱轨，根因是旧版让 LLM 自由重输出整首 `[mm:ss.xx]` LRC——大模型自回归生成惯性会跳过间奏，且旧护栏只拦截“偏晚”而放过了“偏早”和中段漂移。现已从架构层面**永久根治**：
1. **Paraformer 原生词级时间戳拆锚**：`transcribeTimestamps()` 读取 `sentence.words` 精确词级起止时间，凡超过 `6.5s` 的粘连大段（如主歌尾句+副歌首句粘成 18–21s），自动在句末标点、长分句逗号或 `≥0.55s` 气口处精准拆回真实乐句锚点；
2. **官方标准参考词检索（严禁采用外部时间戳）**：`fetchOfficialReferenceLyrics()` 轻量查询网易云标准歌词**仅剥离纯文字**（剔除词曲制作人员行），并与本曲 Paraformer 实唱文本计算字符重合度（须 `≥35%`）交叉验证，杜绝同名异曲误配，彻底消灭高音同音错字；
3. **锚点锁死零时间戳严格 JSON 校对**：`proofreadLyricsWithLlm()` 启用 `response_format: json_object` 并**禁止 LLM 输出任何时间戳**——模型仅按不可变锚点编号 `id` 输出纠错/自然断句后的 `lines`（纯哼唱杂音输出 `[]` 丢弃；日文歌输出 `pairs: [[日文, 中文]]`），附**双向字数长度护栏**（严禁跨锚点挪词），最终由确定性代码在每个锚点原生的 `[start, end]` 区间内按字数/音节权重插值。**数学上彻底不可能跳过任何间奏或发生中后段字幕脱轨！**

### 3.8 工程稳定性、选源避坑与零磁盘膨胀
- **精选金曲直连目录 + B 站原唱精准避坑**：优先命中预筛 118 首纯净原唱目录 [`curated-songs-catalog.json`](./curated-songs-catalog.json)（已验 BVID 直连零误搜，未命中自动回退实时检索）；实时检索自动屏蔽“录音棚大声听/专业录音棚试听/百万豪装/音响试听”（外放录屏大混响）、AMV 混剪、DJ/琴谱/光遇/KTV/MTV、左右耳、毕业歌会、多人大合唱与翻唱，并在同等条件下优先纯无损音频源而非夹带电影台词的影视 MV。
- **全链路无损 FLAC 分轨传输 + `curl` 定向代理加速 + 同曲并发合并**：
  - 送入 Demucs 的粗切音频与分轨输出均采用 **100% 无损 FLAC**（`acappella` 模式跳过 `other` 伴奏下载），传输体积相比原始 WAV 缩减 **3~6 倍**且逐比特保留立体声相位（零损 Mid/Side 主唱提取）；
  - Replicate 文件上传、分轨下载与 `ensureRvcModelUrl()` 24h 声模 `HEAD` 校验全线改用 `curl` + 可选 `REPLICATE_PROXY` 环境变量加速（国内 B 站与 DashScope 仍强制 `--noproxy '*'` 直连），消除低带宽云主机 `fetch failed` 与误判重传 51MB 声模（实测分轨下载 5.3s、声模校验 2.9s）；
  - `INFLIGHT_COVERS` 对相同 `(歌名, 模式)` 的并发点歌做 Promise 合并，彻底杜绝重复拉源、重复分轨与 Replicate 冷启动排队互掐。
- **会话态唱歌任务感知**：`qq-bridge` 实时追踪每条会话的 `singTask` 状态（`running` / `done` / `failed`）并注入唤醒提示，杜绝失败后 AI 误以为仍在后台录歌而光嘴上敷衍“正在弄”却不调工具。
- **零磁盘膨胀**：任务结束 `finally` 即清工作目录，[`templates/disk-hygiene.mjs`](./templates/disk-hygiene.mjs) 夜间兜底清理残留。

### 3.9 Modal L40S 无服务器 `YingMusic-SVC v29` + 两级 RoFormer 旗舰演唱引擎（单首 ~\$0.046，空闲零费用）
> 针对传统模型在**戏腔/古风腔过浓、男女混唱八度乱跳、女中低音误抬八度、多声部漏音**上的瓶颈，现已上线生产级 Modal L40S 无服务器旗舰管线（[`templates/modal-yingmusic-svc.py`](./templates/modal-yingmusic-svc.py)）：
1. **两级 RoFormer 母带分轨（`modal_roformer` → 异常自动回退 `Demucs`）**：
   - Stage 1：`BS-RoFormer` 剥离纯净人声与立体声伴奏（高频泛音与乐器分离度远超传统 Demucs）；
   - Stage 2：`Mel-Band-RoFormer Karaoke` 在完整人声域精准拆出单声部主唱与立体声和声层。
2. **`YingMusic-SVC v29` 零样本扩散歌声转换 + 四道音准/戏腔护栏（`yingmusic_svc` → 自动无缝降级 `seed_vc` → `rvc_v2`）**：
   - **STFT 亚谐波防倍频守卫（`_spectral_octave_fix`）**：根治 RMVPE 偶发高八度/低八度倍频误判；
   - **局部八度毛刺消除（`_despike_octave_glitches`）**：平滑相邻音符异常跳变，实测《琵琶曲》《关山酒》全曲 `0` 处八度跳变；
   - **真男声 / 女中低音精确分水岭（`52.5` MIDI / `~170 Hz`）**：支持 `duetMode`（`auto` / `solo` / `duet`）——《琵琶曲》等男女混唱自动将男声段无缝抬升 +12 半音实现“一人无缝独唱”，而《关山酒》等纯女声低音区（G3 `195 Hz`）绝不误触发抬调；
   - **戏腔柔化曲线（`_deopera_f0_curve`，默认 `0.65`）**：在完整保真旋律的前提下适度收敛过重的戏腔抖颤与滑音，更贴合小鲸鲸清亮自然的本音。
3. **无服务器按秒计费成本与密钥配置**：
   - Modal 容器闲时自动缩容至 `0`（**空闲 \$0.00/月**），L40S 满载单首完整 4 分钟歌曲实测耗时 ~85 秒、总算力成本约 **\$0.046/首**（约 ¥0.33/首）；
   - 服务鉴权与端点仅存于服务器本地 `chmod 600` 文件（`/opt/qq-cover/modal_svc_url.txt`、`/opt/qq-cover/modal_sep_url.txt`、`/opt/qq-cover/modal_svc_token.txt`）与 Modal Secrets，**绝不写入 Git 仓库**。

---

## 4. 部署与接入要点

### 4.1 Python 轻量环境与核心环境变量
```bash
python3.11 -m venv /opt/qq-cover/venv
/opt/qq-cover/venv/bin/pip install --no-cache-dir numpy scipy praat-parselmouth soundfile onnxruntime
```
- `SING_VC_ENGINE=seed_vc`（默认启用 Seed-VC 主引擎；设为 `rvc_v2` 可强制回退 RVC）
- `SEED_VC_URL` / `SEED_VC_FALLBACK_URLS` / `HF_TOKEN_FILE`（默认 `/opt/qq-cover/hf_token.txt`）/ `SEED_VC_REF_AUDIO`（默认 `/opt/qq-cover/seedvc-ref-xiaojingjing.flac`）
- `KEEP_ORIG_RANGES` / `VOCAL_DUCK_RANGES`（可选，单曲精修时由 `/bili remix` 自动透传）

### 4.2 HTTP 接口（`qq-tts` 本地服务 `:3210`）
| 端点 | 参数 | 说明 |
| --- | --- | --- |
| `POST /cover` | `{ song, artist?, bvid?, mode?, length?, continueFromSec?, level?, file?, url?, start?, seconds?, framing?, intro?, outro? }` | 点歌翻唱（`length`: `snippet`/`half`(默认)/`full`/`continue`；默认 `framing=false` 纯唱无套话），返回连续 `file`、同步歌词 `lrcFile`/`syncedLyrics` 与乐段切分 `segments` + `songEndSec` |
| `POST /song` | `{ lyrics, title?, tags?, duration?, mode?, level?, framing?, intro?, outro? }` | 原创写词谱曲并经同一套活人引擎渲染（默认 `framing=false`，自动导出同步 `.lrc`） |

> 同步歌词 `.lrc` 默认随成品 WAV 自动导出并持久化至曲库缓存（`--no-lrc` 可关闭），可直接喂给 [bilibili-mv-module.md](./bilibili-mv-module.md) 一键合成 1080p 歌词 MV。

### 4.3 QQ 聊天 Agent 工具（`mcp-snowluma-safe.js`）
- `qq_cover`：支持按 `song` / `artist` 点歌翻唱任意曲目，可选 `mode`（`acappella` / `bedroom_bgm` / `ktv`）、`length`（`half` 默认唱完整前半首 / `snippet` 浅唱一小段 / `full` 唱完整一首 / `continue` 接着刚才那首继续往后唱）与 `level`；默认直接开唱无重复口白，超 57s 自动按乐段无痕分多条 QQ 语音发送。
- `qq_sing`：支持即兴写词原创哼唱，同样可选 `mode` / `level` / `intro` / `outro`。
- 两个工具均为**后台异步执行 + 立即返回回执**，渲染完毕后由 `qq-bridge` 直接发出真实 QQ 语音，记录 `lastSong`（含 `songEndSec` 供“继续唱”续唱），并自动写入每日活动与晚安日记流水。

### 4.4 实时语音通话内异步点歌 + 曲库秒唱缓存 + 唱歌状态机防幻觉（零阻塞）
- **LRU 曲库秒唱缓存 + 开场曲库注入**：[`templates/humanized-sing-engine.mjs`](./templates/humanized-sing-engine.mjs) 自动将每首已唱过的歌曲缓存至 `/opt/qq-bridge/audio/song-cache/`（LRU 上限默认 60 首 ≈ 150 MB，可通过 `SING_CACHE_MAX` 调整，QQ 聊天与实时语音通话共享）；通话建连时 [`templates/call-engine.mjs`](./templates/call-engine.mjs) 自动扫描曲库并注入首轮上下文，让小鲸鲸明确区分“曲库里 0 秒秒唱的熟歌”与“需要现找伴奏等 2~3 分钟的新歌”。
- **通话唱歌状态机与防“唱完啦”幻觉三道护栏**：
  1. **逐轮注入 `[唱歌实时状态]`**：新歌后台渲染期间（`preparing`），每轮对话都会注入已准备秒数与“一秒都还没开唱、严禁说唱完啦或重复发 `[SING]`”的强提醒；仅在音频真正通过 1x 节拍器播完最后一个字节后才切换 `done` 并写入“已完整唱完”。
  2. **TTS 前口播硬护栏 + 重复点歌去重**：若模型对未缓存新歌漏说等待提示，系统在送入 TTS 前自动补上自然告知；若模型在 `preparing` 期间仍误吐“唱完啦/咋样”，会被硬拦截并改口如实说明正在准备伴奏；同一首歌准备中再次收到 `[SING]` 自动去重，绝不重复并发打爆后端。
  3. **准备期静默防挂断 + 失败诚实播报 + 挂断兜底单发**：新歌准备期间暂停沉默自动挂断，静默满 45 秒主动安抚一句；音频就绪后等对话安静空档直接注入 1x 节拍器唱进听筒（全程支持随时开口 **0ms 打断**）；若未唱完前已挂断，仅对最新一次有效点歌（校验 `seq === _singSeq`）转成一条 QQ 语音私聊补发，绝不重复刷屏。

### 4.5 本地 CLI 快速单测
```bash
# 点歌翻唱（清唱 / 房间外放）
node /opt/qq-cover/humanized-sing-engine.mjs cover --song 红色高跟鞋 --artist 蔡健雅 --mode acappella
node /opt/qq-cover/humanized-sing-engine.mjs cover --song 晴天 --artist 周杰伦 --mode bedroom_bgm

# 原创哼唱
node /opt/qq-cover/humanized-sing-engine.mjs original --lyrics "[verse]\n晚风吹过窗台\n[chorus]\n今天也很开心" --mode bedroom_bgm
```
