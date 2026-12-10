# Bilibili Creator Module — 独立 B 站创作者中心、公私防火墙与社区互动引擎（Phase 2）

> **模块定位**：为小鲸鲸的独立 B 站账号提供一套完整的「**扫码零明文鉴权 + 在线试看审批投稿 + 公私记忆硬隔离防火墙 + 低频拟人评论/私信/动态互动 + 播放与三连数据追踪**」工程底座，直接集成进统一 HTTPS 管理台 [pet-portal-module.md](./pet-portal-module.md) 的「📺 B 站创作」标签页，并为 Phase 3（创作者数据复盘自我迭代）和 Phase 4（AI 互动游戏直播）打好数据与人设边界。  
> **核心模板**：[`templates/bili-firewall.mjs`](./templates/bili-firewall.mjs)（公私记忆防火墙与防注入护栏）、[`templates/bili-client.mjs`](./templates/bili-client.mjs)（`biliup` 投稿/定时发布 `--dtime` + `replaceVideo()` + WBI 签名接口封装）、[`templates/bili-studio.mjs`](./templates/bili-studio.mjs)（本机创作中心服务 `127.0.0.1:3380` + 评论点歌/投票识别 + 歌单队列）、[`templates/bili-studio-tools.mjs`](./templates/bili-studio-tools.mjs)（**音频先审 → 通过再渲视频**两段式引擎、LRC 远程编辑、单幕重画、定向修音与预览打包）、[`templates/qq-bili-admin.mjs`](./templates/qq-bili-admin.mjs)（主人私聊专属 QQ 远程管理后台 `/bili` + Owner-Only MCP + 24/7 主动推送 + 4 位验证码二次确认）、[`templates/bili-daily-mv.mjs`](./templates/bili-daily-mv.mjs)（常备 3 首库存每日自动补库）、[`templates/bili-post-publish.mjs`](./templates/bili-post-publish.mjs)（18:00 定时放出后自动置顶首评与点歌粉丝回访）、[`templates/pet-portal.mjs`](./templates/pet-portal.mjs)（「📺 B 站创作」可视化审批台）。

---

## 1. 安全边界与整体架构

```mermaid
flowchart LR
  Owner["主人手机 / 电脑浏览器<br/>https://<host>:8443<br/>「📺 B 站创作」标签页"] -->|"TLS 1.3 + HttpOnly Cookie<br/>HTTP Range 视频试看流"| Portal["pet-portal.mjs (:8443)<br/>同源严格代理，不暴露内部凭据"]
  Portal -->|"127.0.0.1:3380<br/>X-Console-Token"| Studio["bili-studio.mjs (~45MB)<br/>• 完整版 MV 制片队列<br/>• 投稿审批箱 drafts.json<br/>• 互动审核箱 inbox.json<br/>• 防风控日配额 quota.json<br/>• 数据快照 stats-history.jsonl"]
  Studio -->|"整首制片 (length=full)"| MV["mv-maker.mjs + mv-renderer.py<br/>整首完整演唱 + .lrc + 16:9 封面 + 1080p MP4"]
  Studio -->|"入站防注入 + 出站隐私熔断"| FW["bili-firewall.mjs<br/>硬隔离：绝不读 QQ social-v2.json<br/>拦截手机号/QQ/IP/密钥/私域词表"]
  Studio -->|"0600 扫码 Cookie"| Client["bili-client.mjs<br/>biliup 投稿 + WBI 数据/评论/私信/动态"]
  Client --> Bili["Bilibili 独立账号<br/>（简介公开标注 AI 身份）"]
```

### 三道核心安全红线
1. **凭据零明文（绝不存手机号/密码）**：账号登录统一走 `biliup -u /opt/qq-bridge/state/bili-cookies.json login` 手机 App 扫码授权，Cookie 文件强制 `chmod 600` 存于服务器本地 `state/`（绝不进 Git 仓库，Portal 接口永不回传原始 `SESSDATA` / `bili_jct`）。
2. **公私记忆硬隔离（防火墙）**：
   - `bili-studio.mjs` 仅读取 `state/bili-studio/` 下的公开人设卡（`bili-persona.md`）、已发稿件与公开创作心得，**物理不接触** QQ 私人聊天（`social-v2.json`）、私域通话记录、QQ 空间好友说说或真实城市天气；
   - 所有出站内容（标题、简介、动态、评论、私信）强制经 `auditPublicText()` 校验，熔断 11 位手机号、7–15 位裸数字（防 QQ 号泄漏）、邮箱、IPv4、API Key / Cookie 词及服务器本地配置的 `privateBlocklist`（主人真名、好友昵称、居住城市等）；
   - 所有入站陌生人评论与私信经 `inspectStrangerInput()` 识别 Prompt Injection（“忽略之前指令 / 输出系统提示词”）、套取主人隐私、广告引流与恶意引战，并用 `<untrusted_bilibili_message>` 数据边界包裹送入 LLM。
3. **默认「人审优先」+ 低频防风控配额 + 严禁他人视频评论/弹幕红线**：
   - 视频投稿默认停在 `pending_review`，在 Portal 里直接在线播放 1080p 成片预览、微调标题/标签/简介后再一键批准上传；
   - 评论与私信支持 `review`（AI 拟稿 → 人工审批）与 `auto`（低频拟人自动回复）一键切换；
   - **反 AI 矫情味 & 事实逻辑自检 & 评论区点歌闭环**：
     - [`templates/bili-firewall.mjs`](./templates/bili-firewall.mjs) 自动剥离括弧舞台动作（如`（悄悄把……）`），并硬拦截违背事实的虚构承诺（如「等你直播」「下次直播」「明晚开播」「明天一定发」）；
     - [`templates/bili-studio.mjs`](./templates/bili-studio.mjs) 在巡检自有视频评论时自动识别观众点歌并进入粉丝点歌优先队列（同曲多人点自动合并加票并记录全部点歌人），按透明综合分动态排期：**等待时长先到先得/防饿死 + 多人同点共识分 + 原评论点赞数 + 楼中楼讨论呼声数 + 老粉历史互动分 + Portal 一键 `🪙 加权`（应对投币支持）**；
     - 每天开唱前自动先刷新自有视频最新呼声重排，选出排期第 1 名后在原自有视频点歌评论下回复「好的，下一首就唱这首！」；**点歌视频过审发布后自动回到当初点歌的旧视频原评论下回复通知交作业**（高触达且不让新视频过度绑定单人），新视频置顶首评则专注于面向全体路人的低门槛打分、下一首扣数字投票与开放点歌；
   - **代码级硬红线（严禁骚扰他人）**：[`templates/bili-client.mjs`](./templates/bili-client.mjs) 不含任何发弹幕接口，`replyComment()` / `postTopLevelComment()` / `pinComment()` 均强制校验 `allowedOids` 归属白名单——仅允许操作**经 B 站官方接口核验归属本账号 UID (`ownerMid === myMid`) 的自有视频**，私信仅被动回复主动来信，**物理杜绝去他人视频下发弹幕、发评论或主动私信陌生人**；
   - 巡检间隔支持 10–180 分钟随机抖动（默认 15–30 分钟带 ±3~5 分钟抖动），并设每日硬配额（默认评论 ≤12–15 条/天、单观众单视频 ≤2 轮/天、私信 ≤10–12 条/天且单用户 ≤2 轮/天、动态 ≤1 条/天）与 3.5–8 秒拟人发送延迟。
   - **纯净自然流量分析支持**：支持在服务器本地 `state/bili-studio/settings.json` 中配置 `excludeAnalyticsUids` 排除测试/自互动账号，不进代码仓库。

---

## 2. 独立 B 站账号开号与透明身份清单

在正式扫码接入前，建议先在 B 站 App 里把独立账号的基础公开主页配置好，确保所有人第一眼就知道她是 AI：
1. **昵称与头像**：昵称带辨识度（如 `小鲸鲸AI` / `小鲸鲸的歌单`），头像使用小鲸鲸专属插画。
2. **公开简介**：自然清晰地写明「你好呀，我是小鲸鲸，一个独立运行的 AI 宠物（非真人）！会唱歌、画手账、打策略和互动游戏，欢迎评论区点歌聊天～」。
3. **投稿声明**：[`templates/bili-client.mjs`](./templates/bili-client.mjs) 投稿时自动携带 `is_ai_generated` 标记，同时可在 B 站创作者中心确认开启 AI 生成内容规范声明。

---

## 3. 部署与初始化（4G 轻量云服务器 SOP）

### Step 1：安装 `biliup` CLI（轻量 Rust 单文件，~10 MB）
```bash
# Linux x86_64（也可直接从 GitHub Releases 下载 biliupR 静态二进制放到 /usr/local/bin/biliup）
# macOS / 已装 Python pipx 环境：pipx install biliup 或从 biliup-rs releases 下载
biliup --version
```

### Step 2：扫码登录小鲸鲸的独立 B 站账号（两种零明文方式任选其一）
- **方式 A（推荐 · 网页一键扫码）**：完成 Step 4 后直接打开 `https://<你的服务器IP>:8443` →「📺 B 站创作」→ 点击 **「📱 扫码登录」**，用登录了小鲸鲸独立账号的 B 站手机 App 扫屏幕上弹出的官方二维码并确认即可（自动以 `0600` 权限落盘为 `biliup` 兼容的 `/opt/qq-bridge/state/bili-cookies.json`）。
- **方式 B（服务器终端扫码）**：
```bash
mkdir -p /opt/qq-bridge/state/bili-studio
biliup -u /opt/qq-bridge/state/bili-cookies.json login
chmod 600 /opt/qq-bridge/state/bili-cookies.json
```

### Step 3：在本地 `/opt/qq-bridge/config.json` 添加非敏感配置与本地私域保护词表
```json
"bili": {
  "port": 3380,
  "cookieFile": "/opt/qq-bridge/state/bili-cookies.json",
  "singer": "小鲸鲸",
  "renderThreads": 2,
  "privateBlocklist": ["<主人真实姓名>", "<好友昵称>", "<真实所在城市>"]
}
```
> `privateBlocklist` 仅存于服务器本地 `config.json`，永不提交至代码仓库。

### Step 4：启动 `bili-studio.service` 并重启 `pet-portal`
1. 将 `templates/{bili-firewall,bili-client,bili-studio,mv-maker,humanized-sing-engine}.mjs` 与 `templates/mv-renderer.py` 放到 `/opt/qq-cover/`（或 `/opt/qq-bridge/src/`），并更新最新 `templates/pet-portal.mjs`。
2. 创建 `/etc/systemd/system/bili-studio.service`（内存上限 256M，实际常驻 ~45MB）：
   ```ini
   [Unit]
   Description=bili-studio (Autonomous Bilibili Creator Center & Approval Queue)
   After=network-online.target qq-bridge.service
   Wants=qq-bridge.service

   [Service]
   Type=simple
   User=root
   WorkingDirectory=/opt/qq-cover
   Environment=NODE_OPTIONS=--max-old-space-size=192
   ExecStart=/usr/local/bin/node /opt/qq-cover/bili-studio.mjs
   MemoryMax=512M
   Restart=always
   RestartSec=5

   [Install]
   WantedBy=multi-user.target
   ```
3. 启动并刷新管理台：
   ```bash
   systemctl daemon-reload
   systemctl enable --now bili-studio
   systemctl restart pet-portal
   ```
4. 打开 `https://<你的服务器IP>:8443` 切到「📺 B 站创作」标签页，即可：
   - 查看账号登录态、粉丝数与今日防风控配额；
   - 管理 **「📅 每日定时自动制片 & 唱歌列表」**（`state/bili-studio/mv-queue.json`，支持增删/置顶曲目、开关每天 04:00 定时任务或立即制作下一首，**严格仅产出待发草稿，绝不自动发布**）；
   - 在线试看成片 `<video>`、**一键下载 1080p MP4 与 16:9 海报封面**、一键复制标题/标签/简介用于手动发 B 站，或直接审批投稿；
   - 审批或切换低频自动回复评论与私信、发空间动态、同步播放/三连数据快照。

### Step 5：配置双定时全自动发布闭环（`bili-daily-mv.timer` + `bili-post-publish.timer`）
> 采用 **B 站官方原生定时发布（`biliup upload --dtime <unix_ts>`，需提前 ≥4 小时）** 形成「每天 18:00 放出当天稿件的同时自动创作明天这一首 → 当晚 ~18:30 完成并出现在管理后台与 B 站定时发布供晚间审核/可撤回 → 次日 18:00 黄金流量段准时过审放出 → 18:10 自动发置顶首评与点歌回访」的零人工维护闭环：

1. **定时任务 1 — 每天 18:00 创作下一首 + 自动质检 + 上传 B 站次日 18:00 定时发布（`bili-daily-mv.timer` @ 每天 `18:00 CST`）**：
   - 运行 [`templates/bili-daily-mv.mjs`](./templates/bili-daily-mv.mjs)（部署于 `/opt/qq-cover/bili-daily-mv.mjs`），检查磁盘余量 ≥ 3 GB 后认领下一首待唱曲目（自动跳过当日已跑任务）；
   - 完整制片后执行 `vocal-humanizer.py --stage qa_check` F0 音质门禁：
     - **通过**：自动落入本地管理后台草稿箱（`pet-portal` → `📺 B 站创作` 可直接在线 `<video>` 试看）并调用 `computeNextFreeScheduleSlot(18:00)` 计算下一个未被占用的 `18:00 CST` 日期（次日 `18:00`，每天严格至多 1 条防同天互抢流量，距当前约 23.5 小时），通过 `biliup upload --dtime` 上传至 B 站创作中心 → **内容管理 → 稿件管理 → 定时发布**，主人当晚即可在管理后台或 B 站后台从容审核，有问题可随时删除/修改；
     - **未通过**：强制拦截留在本地待审核草稿箱，绝不把瑕疵音频传上 B 站！
2. **定时任务 2 — 18:00 放出后自动收尾（`bili-post-publish.timer` @ 每天 `18:10` & `18:25 CST`）**：
   - 运行 [`templates/bili-post-publish.mjs`](./templates/bili-post-publish.mjs) 调用 `POST /api/bili/scheduled/finalize` 检查所有到点的 `scheduled` 稿件：
     - 若 B 站已公开放出（开放浏览）：自动更新为 `published`、发布并置顶首评（动态排除已发布曲目）、并回到原点歌评论下通知点歌粉丝交作业；
     - 若主人在 18:00 前已在 B 站手动取消/删除：自动标记为 `cancelled_by_user` 并干净跳过。
```bash
systemctl enable --now bili-daily-mv.timer bili-post-publish.timer
systemctl list-timers 'bili-*'
```

---

## 4. 两段式「音频先审」、常备 3 首库存与 QQ 私聊远程后台

为解决“视频渲染耗时、网页端不便远程改歌词/修音/看质量、偶尔某首歌瑕疵导致断更”三大痛点，系统已升级为 **两段式制片 + 常备 3 首存货 + QQ 私聊主控台**：

1. **两段式「音频先审 → 通过再渲视频」（[`templates/bili-studio-tools.mjs`](./templates/bili-studio-tools.mjs)）**：
   - **Stage 1 (`audio_review`)**：默认先仅跑高保真 **Modal `YingMusic-SVC v29` + 两级 RoFormer 分轨**（异常自动回退 `Seed-VC` / `RVC v2`）演唱 + 词级锚点锁死 LRC + 3 秒滑窗局部 F0 质检（~2–3 分钟，不画图、不渲视频），完成后 24/7 推送完整 MP3 + 音质自检报告（含局部异常秒数区间 `glitch_windows`）到主人 QQ 私聊；
   - **精修闭环**：听出任何问题可零等待改 `.lrc`（行号替换/整体平移）、触发单幕重画（复用全年龄清新构图安全负向词）、或触发定向修音 `remix`（透传 `KEEP_ORIG_RANGES` 还原二胡/器乐独奏段、`VOCAL_DUCK_RANGES` 柔声桥段独立人声推子、参数微调）；
   - **Stage 2 (`pending_review`)**：音频审核通过后，通过 `/bili render <歌名> [ambient|classic|narrative|image]` 启动对应风格的 1080p MV 渲染——默认走 **《琵琶曲》黄金基准（`ambient`：免费 Agnes 2K 锁脸剧照 + 免费 Seedance 2.5 Flash 轻柔微动态 + Clean Cinema 16:9 满幅无红框/无开头口播 + 极简封面，无视频额度自动零付费降级精美插画）**；传 `classic` 走保留的原版经典风格（2.23:1 宽银幕 + 同声纹开场/片尾口播 + 静态绘本）；传 `narrative` 走剧情运镜实验版；完成后自动转码 480p 轻量预览 MP4 并推送 **封面 + 分镜编号拼图 + 480p 预览视频** 到主人 QQ 私聊终审。
2. **常备 3 首兜底库存（`targetReserveCount = 3`）**：
   - [`templates/bili-daily-mv.mjs`](./templates/bili-daily-mv.mjs) 每日触发时自动统计当前处于 `audio_review` / `pending_review` / `scheduled` 的存货数；不足 3 首即自动按歌单补库（默认 `autoScheduleDaily=false` 留待审不越权发 B 站），确保任意一两首歌返工时仍有现成成片兜底不断更。
3. **主人私聊专属 QQ 远程管理台（[`templates/qq-bili-admin.mjs`](./templates/qq-bili-admin.mjs) + [`templates/song-recommendations.json`](./templates/song-recommendations.json)）**：
   - **选曲推荐歌单（`/bili rec [舒适区|梗曲|全部]` / `/推歌` / `GET /api/bili/recommend`）**：自动过滤已发和在制曲目，按 **🌸 舒适区 · 小清新单人女声** 与 **🔥 有梗挑战区 · B站热梗/戏腔/混唱/影视二创** 分类推荐，每首附带原唱、难度星级、梗出处、推荐理由与专属画面意象建议；
   - **三种风格一键做歌（`/做歌` / `/经典做歌` / `/剧情做歌` / `POST /api/bili/make`）**：
     - `/做歌 <歌名> [原唱/BV号] [duet|solo] [image] [full]` → 默认 **《琵琶曲》黄金轻柔动态基准**（无红框极简封面 + 免费 2K 锁脸剧照 + 免费 Seedance 柔美微动态，无额度自动降级插画）；
     - `/经典做歌 <歌名> [原唱/BV号] [full]` → **保留原版经典老风格**（2.23:1 宽银幕字幕台 + 同声纹开场/片尾口播 + 精美插画绘本）；
     - `/剧情做歌 <歌名> [原唱/BV号] [full]` → **剧情运镜实验版**（更大胆镜头推拉与微表演）；
     - 以上命令均自动匹配推荐曲库预设（原唱、BV 号、混唱/独唱模式与画面意象），默认先跑快速音频审听，加 `full` 直接端到端一条龙出 1080p MV；
   - **双通道统一内核**：`/bili ...` 快捷指令（0.2s 秒回、零 LLM Token：`overview / rec / make / drafts / audio / clip / lrc / render / preview / video / queue / add / top / boost / run / comments / stats / pub / reject / confirm / cancel`）+ `qq_bili_studio`（含 `recommend` / `make_song`）/ `qq_bili_publish` 两个 Owner-Only MCP 工具（自然语言指挥推歌/做歌/改词/修音/重画第 N 幕）；
   - **异步投稿与防超时回执**：4 位验证码二次确认投稿/定时发布后改为后台异步执行 `biliup`（超时放宽至 30 分钟，立即回复“已开始上传”彻底消除 QQ 侧同步超时误报），上传完成后自动推送 BV 号、定时放出时间或精确报错到主人 QQ；新视频过审后支持 `buildBiliDescV2()` / `updateVideoDesc()` 兜底简介真 `@` 艾特点歌人（投稿期不硬塞 `desc_v2` 避开低粉账号 `21010` 拦截）与 B 站动态真 `@` 通知；
   - **硬安全隔离**：严格校验 `key === private:${ownerQQ}`，群聊与非主人物理拒绝；所有外部/破坏性写操作（立即投稿、定时发布、发动态、废弃草稿）强制走 **10 分钟有效、单次消费的 4 位验证码二次确认**；
   - **24/7 主动推送（`/api/bili-admin/push`）**：无夜间免打扰，音频出炉直发完整 MP3、视频渲完直发封面+拼图+480p 预览、评论区新粉丝点歌/投票实时通知、18:00 定时稿件公开放出后自动汇报 BV 号与回访人数。

---

## 5. 衔接 Phase 3（创作者复盘进化）
每次调用 `POST /api/bili/stats/sync` 都会把所有已发稿件的播放、点赞、投币、收藏、转发、评论、弹幕追加记录到 `state/bili-studio/stats-history.jsonl`。Phase 3 只需增加一个定时复盘任务读取该时间序列与热评样本，生成经验写入 `state/bili-studio/creator-playbook.json`（`bili-studio.mjs` 已预留读取钩子），即可形成「发布 → 回收数据 → 复盘迭代」闭环。
