/**
 * live-studio-ui.mjs — 小鲸鲸 VTuber 虚拟主播演播台（/live）与 OBS 透明/绿幕覆盖源（/live?mode=overlay）
 *
 * 零服务器 GPU 负担设计：
 *   - 60fps DeepSeek-chan（大肥鱼）Live2D 渲染、屏幕画面合成、实时字幕/弹幕 HUD 与本地 1080p 实况录制全部在电脑浏览器端完成；
 *   - 支持两种零折腾 OBS 接入方式：
 *       1) 一键弹出「OBS 绿幕/纯净独立窗」（通过 BroadcastChannel 0ms 本地同步，彻底免自签证书与登录态折腾）
 *       2) OBS 浏览器源直连（/live?mode=overlay&bg=transparent&ot=<只读Token>，通过 /ws/live-mirror 实时同步口型/表情/字幕/弹幕）
 *   - 物理双通道音频：通道 2（共享游戏/视频独立音轨，前缀 0x02）静默听译绝不打断主播；通道 1（可选开麦插话，前缀 0x01）默认关闭即纯单人主播模式。
 */

export function renderLiveStudioHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
<title>小鲸鲸 · VTuber 虚拟主播直播间</title>
<style>
  :root{
    --bg:#070b14; --panel:#0d1424; --card:#121b30; --line:#21304f;
    --text:#eef4ff; --muted:#8fa5cc; --accent:#4e8dff; --accent2:#7c5cff;
    --live:#ff4769; --ok:#22c55e; --warn:#f59e0b; --gold:#fbbf24;
  }
  *{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
  html,body{width:100%;height:100%;overflow:hidden;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",Roboto,sans-serif;font-size:13px}
  button,input,select,textarea{font-family:inherit;color:inherit}
  button{cursor:pointer;border:1px solid var(--line);background:#17223a;color:var(--text);border-radius:10px;padding:7px 12px;font-size:12.5px;font-weight:600;transition:all .15s}
  button:hover{background:#203052;border-color:#354d7c}
  button:disabled{opacity:.45;cursor:not-allowed}
  button.primary{background:linear-gradient(135deg,#3b82f6,#6366f1);border-color:transparent;color:#fff}
  button.primary:hover{filter:brightness(1.08)}
  button.liveBtn{background:linear-gradient(135deg,#f43f5e,#e11d48);border-color:transparent;color:#fff;box-shadow:0 6px 20px rgba(244,63,94,.32)}
  button.liveBtn.active{background:linear-gradient(135deg,#334155,#1e293b);box-shadow:none;border-color:#475569}
  button.okBtn{background:rgba(34,197,94,.16);border-color:rgba(34,197,94,.42);color:#86efac}
  button.warnBtn{background:rgba(245,158,11,.16);border-color:rgba(245,158,11,.42);color:#fcd34d}
  button.sm{padding:5px 9px;font-size:11.5px;border-radius:8px}
  button.pillActive{background:rgba(78,141,255,.26);border-color:#60a5fa;color:#dbeafe}
  input[type="text"],input[type="number"],select,textarea{
    background:#0a1020;border:1px solid var(--line);border-radius:9px;padding:7px 10px;font-size:12.5px;outline:none;width:100%;
  }
  input:focus,select:focus,textarea:focus{border-color:#60a5fa}
  a{color:#7dd3fc;text-decoration:none}

  /* ── 顶栏 ── */
  #topbar{
    height:50px;display:flex;align-items:center;justify-content:space-between;gap:10px;
    padding:0 14px;background:rgba(10,15,28,.94);border-bottom:1px solid var(--line);
  }
  .brand{display:flex;align-items:center;gap:9px;font-weight:700;font-size:14.5px;white-space:nowrap}
  .brandTag{font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(99,102,241,.2);border:1px solid rgba(129,140,248,.4);color:#c7d2fe}
  .topPills{display:flex;align-items:center;gap:7px;flex-wrap:wrap}
  .statusPill{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;background:#121b30;border:1px solid var(--line);font-size:11.5px;color:#cbd5e1}
  .dot{width:8px;height:8px;border-radius:50%;background:#64748b}
  .dot.live{background:var(--live);box-shadow:0 0 10px var(--live);animation:pulse 1.3s infinite}
  .dot.ok{background:var(--ok);box-shadow:0 0 8px var(--ok)}
  .dot.warn{background:var(--warn)}
  @keyframes pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.45;transform:scale(.82)}}
  .topNav{display:flex;align-items:center;gap:6px}
  .navLink{padding:5px 10px;border-radius:8px;background:#131d33;border:1px solid var(--line);color:#cbd5e1;font-size:12px;font-weight:600}
  .navLink:hover{background:#1d2b4a;color:#fff}

  /* ── 主演播区布局 ── */
  #workspace{
    height:calc(100% - 50px);
    display:grid;
    grid-template-columns:minmax(0,1fr) 360px;
    overflow:hidden;
  }
  #stageCol{
    display:flex;flex-direction:column;min-width:0;min-height:0;
    background:radial-gradient(circle at 30% 20%,#111c36 0%,#060a13 72%);
    padding:12px 14px 10px;gap:10px;
  }
  #stageWrap{
    flex:1;min-height:0;display:flex;align-items:center;justify-content:center;position:relative;
  }
  #stageBox{
    position:relative;width:100%;max-height:100%;aspect-ratio:16/9;
    background:#050811;border-radius:14px;overflow:hidden;
    border:1px solid rgba(96,165,250,.22);box-shadow:0 18px 50px rgba(0,0,0,.55);
    user-select:none;
  }
  #studioBackdrop{
    position:absolute;inset:0;
    background:
      radial-gradient(circle at 22% 28%,rgba(59,130,246,.22),transparent 46%),
      radial-gradient(circle at 78% 74%,rgba(139,92,246,.20),transparent 52%),
      linear-gradient(135deg,#081022 0%,#0c1730 50%,#070d1b 100%);
    display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;text-align:center;padding:24px;
  }
  .emptyTitle{font-size:18px;font-weight:700;color:#dbeafe;text-shadow:0 2px 14px rgba(59,130,246,.4)}
  .emptySub{font-size:13px;color:#94a3b8;max-width:460px;line-height:1.6}
  #screenVideo{
    position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000;display:none;
  }
  #screenVideo.active{display:block}

  /* Live2D 可拖拽主播层 */
  #avatarBox{
    position:absolute;right:1.5%;bottom:0;width:36%;height:74%;
    z-index:12;cursor:grab;touch-action:none;
    display:flex;align-items:flex-end;justify-content:center;
  }
  #avatarBox.dragging{cursor:grabbing;outline:2px dashed rgba(96,165,250,.75);border-radius:12px}
  #avatarBox:hover .dragHint{opacity:1}
  .dragHint{
    position:absolute;top:6px;left:50%;transform:translateX(-50%);
    background:rgba(15,23,42,.82);border:1px solid rgba(148,163,184,.35);
    color:#cbd5e1;font-size:10.5px;padding:2px 8px;border-radius:999px;
    opacity:0;transition:opacity .15s;pointer-events:none;white-space:nowrap;z-index:3;
  }
  #l2dCanvas{width:100%;height:100%;display:block;pointer-events:auto}

  /* 舞台 HUD 浮层（角标 + 弹幕墙 + 字幕） */
  #hudLayer{position:absolute;inset:0;z-index:16;pointer-events:none}
  #hudBadge{
    position:absolute;top:14px;left:14px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;
    background:rgba(7,12,24,.72);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);
    border:1px solid rgba(148,163,184,.24);border-radius:999px;padding:5px 12px;
    box-shadow:0 6px 20px rgba(0,0,0,.35);
  }
  .liveTag{display:inline-flex;align-items:center;gap:5px;font-weight:800;font-size:11px;letter-spacing:.6px;color:#cbd5e1}
  .liveTag.on{color:#ff6b86}
  .hudTitle{font-weight:700;font-size:12.5px;color:#f8fafc;max-width:340px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .hudMeta{font-size:11px;color:#93c5fd;padding-left:6px;border-left:1px solid rgba(148,163,184,.25)}

  #hudScreenCap{
    position:absolute;top:14px;right:14px;max-width:320px;
    background:rgba(7,12,24,.72);border:1px solid rgba(56,189,248,.32);border-radius:10px;
    padding:5px 10px;font-size:11.5px;color:#bae6fd;display:none;
    backdrop-filter:blur(8px);
  }
  #hudScreenCap.show{display:block}

  #hudDanmaku{
    position:absolute;left:14px;bottom:76px;width:min(360px,46%);
    display:flex;flex-direction:column;gap:5px;
  }
  .dmBubble{
    display:inline-flex;align-items:baseline;gap:6px;align-self:flex-start;max-width:100%;
    padding:5px 10px;border-radius:12px;
    background:rgba(9,14,27,.72);backdrop-filter:blur(8px);
    border:1px solid rgba(148,163,184,.2);color:#f1f5f9;font-size:12.5px;line-height:1.35;
    box-shadow:0 4px 14px rgba(0,0,0,.3);animation:dmIn .22s ease-out;
  }
  .dmBubble.gift{background:linear-gradient(135deg,rgba(245,158,11,.32),rgba(234,88,12,.32));border-color:rgba(251,191,36,.65);color:#fef3c7}
  .dmBubble.sc{background:linear-gradient(135deg,rgba(236,72,153,.38),rgba(99,102,241,.38));border-color:rgba(244,114,182,.75);color:#fff}
  .dmBubble.guard{background:linear-gradient(135deg,rgba(59,130,246,.42),rgba(16,185,129,.35));border-color:rgba(96,165,250,.8);color:#fff}
  .dmName{font-weight:700;color:#7dd3fc;white-space:nowrap;flex-shrink:0}
  .dmBubble.gift .dmName,.dmBubble.sc .dmName{color:#fde68a}
  .dmText{word-break:break-word}
  @keyframes dmIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}

  #hudSubtitleWrap{
    position:absolute;left:50%;bottom:16px;transform:translateX(-50%);
    width:min(78%,760px);display:flex;justify-content:center;
  }
  #hudSubtitle{
    background:rgba(7,11,22,.82);backdrop-filter:blur(10px);
    border:1px solid rgba(129,140,248,.42);border-radius:14px;
    padding:8px 16px;font-size:16px;font-weight:700;line-height:1.45;color:#fff;
    text-align:center;text-shadow:0 2px 6px rgba(0,0,0,.8);
    box-shadow:0 8px 28px rgba(0,0,0,.48);
    opacity:0;transform:translateY(6px);transition:opacity .22s,transform .22s;
  }
  #hudSubtitle.show{opacity:1;transform:translateY(0)}

  /* 底部舞台操作栏 */
  #stageBar{
    display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;
    background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:8px 12px;
  }
  .barGroup{display:flex;align-items:center;gap:7px;flex-wrap:wrap}
  .recDot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#ef4444;margin-right:4px;animation:pulse 1s infinite}

  /* ── 右侧导播控台 ── */
  #sidebar{
    background:var(--panel);border-left:1px solid var(--line);
    display:flex;flex-direction:column;min-height:0;overflow:hidden;
  }
  .sideTabs{display:grid;grid-template-columns:repeat(4,1fr);gap:4px;padding:8px;border-bottom:1px solid var(--line);background:#0a1020}
  .sideTab{padding:7px 4px;font-size:11.5px;border-radius:8px;background:transparent;border:1px solid transparent;color:var(--muted)}
  .sideTab.active{background:rgba(78,141,255,.18);border-color:rgba(96,165,250,.45);color:#eff6ff}
  #sideBody{flex:1;overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:10px}
  .pane{display:none;flex-direction:column;gap:10px}
  .pane.active{display:flex}
  .card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 11px;display:flex;flex-direction:column;gap:8px}
  .cardTitle{font-size:12px;font-weight:700;color:#cbd5e1;display:flex;align-items:center;justify-content:space-between;gap:6px}
  .field{display:flex;flex-direction:column;gap:4px}
  .field label{font-size:11px;color:var(--muted);display:flex;justify-content:space-between}
  .segRow{display:flex;gap:5px;flex-wrap:wrap}
  .segRow button{flex:1;min-width:70px;padding:6px 6px;font-size:11.5px}
  .toggleRow{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 0;font-size:12px;color:#dbeafe}
  .hint{font-size:11px;color:var(--muted);line-height:1.5}
  .row{display:flex;gap:6px;align-items:center}
  .row > input{flex:1}
  .dmLog{
    height:230px;overflow-y:auto;background:#080d1a;border:1px solid var(--line);border-radius:10px;
    padding:7px;display:flex;flex-direction:column;gap:5px;font-size:12px;
  }
  .dmLogItem{line-height:1.4;padding:4px 6px;border-radius:7px;background:rgba(255,255,255,.03)}
  .dmLogItem.blocked{opacity:.48;border-left:2px solid #f43f5e}
  .dmLogItem.gift{background:rgba(245,158,11,.13);border-left:2px solid #fbbf24}
  .dmLogItem.sc{background:rgba(236,72,153,.16);border-left:2px solid #f472b6}
  .dmLogItem.ai{background:rgba(99,102,241,.14);border-left:2px solid #818cf8}
  .dmTag{font-size:10px;padding:1px 5px;border-radius:4px;background:rgba(255,255,255,.1);margin-right:4px}
  .urlBox{
    font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;
    background:#070c18;border:1px solid var(--line);border-radius:8px;padding:7px;
    word-break:break-all;color:#93c5fd;
  }
  .noticeBox{
    background:rgba(59,130,246,.12);border:1px solid rgba(96,165,250,.35);
    border-radius:9px;padding:8px 9px;font-size:11.5px;line-height:1.55;color:#dbeafe;
  }
  .noticeBox.warn{background:rgba(245,158,11,.12);border-color:rgba(251,191,36,.4);color:#fef3c7}

  /* ── 纯净舞台全屏模式 ── */
  body.zen #topbar, body.zen #sidebar, body.zen #stageBar{display:none !important}
  body.zen #workspace{height:100% !important;grid-template-columns:1fr !important;grid-template-rows:1fr !important}
  body.zen #stageCol{padding:0;background:#000}
  body.zen #stageBox{border-radius:0;border:none;max-width:100vw;max-height:100vh}
  #zenExitBtn{
    position:fixed;top:12px;right:12px;z-index:40;display:none;
    background:rgba(15,23,42,.78);border:1px solid rgba(148,163,184,.4);color:#fff;
  }
  body.zen #zenExitBtn{display:inline-flex}

  /* ── OBS 透明/绿幕独立覆盖源模式 (?mode=overlay) ── */
  body.overlayMode{background:transparent !important}
  body.overlayMode.bgGreen{background:#00b140 !important}
  body.overlayMode.bgDark{background:#070b14 !important}
  body.overlayMode #topbar,
  body.overlayMode #sidebar,
  body.overlayMode #stageBar,
  body.overlayMode #studioBackdrop,
  body.overlayMode #screenVideo,
  body.overlayMode #hudScreenCap,
  body.overlayMode .dragHint{display:none !important}
  body.overlayMode #workspace{height:100% !important;grid-template-columns:1fr !important;grid-template-rows:1fr !important}
  body.overlayMode #stageCol{padding:0;background:transparent !important}
  body.overlayMode #stageWrap{width:100%;height:100%}
  body.overlayMode #stageBox{
    width:100%;height:100%;max-width:none;max-height:none;aspect-ratio:auto;
    background:transparent !important;border:none;border-radius:0;box-shadow:none;
  }
  body.overlayMode #avatarBox{
    left:0 !important;top:0 !important;right:auto !important;bottom:auto !important;
    width:100% !important;height:100% !important;cursor:default;
  }
  body.overlayMode.hideHud #hudLayer{display:none !important}
  body.overlayMode #hudBadge{display:none !important}
  body.overlayMode #hudDanmaku{bottom:86px;left:14px;width:calc(100% - 28px)}
  body.overlayMode #hudSubtitleWrap{bottom:16px;width:calc(100% - 24px)}
  body.overlayMode #hudSubtitle{font-size:15px;padding:7px 14px}

  /* 登录遮罩 */
  #loginMask{
    position:fixed;inset:0;z-index:80;background:rgba(5,9,18,.92);backdrop-filter:blur(10px);
    display:none;align-items:center;justify-content:center;padding:20px;
  }
  #loginMask.show{display:flex}
  .loginCard{
    width:min(360px,100%);background:var(--panel);border:1px solid var(--line);
    border-radius:16px;padding:20px;display:flex;flex-direction:column;gap:12px;
  }

  /* Toast 提示 */
  #toast{
    position:fixed;left:50%;top:62px;transform:translateX(-50%) translateY(-10px);
    z-index:90;background:rgba(15,23,42,.95);border:1px solid rgba(96,165,250,.5);
    color:#eff6ff;padding:8px 14px;border-radius:999px;font-size:12.5px;font-weight:600;
    opacity:0;pointer-events:none;transition:opacity .2s,transform .2s;box-shadow:0 8px 24px rgba(0,0,0,.45);
  }
  #toast.show{opacity:1;transform:translateX(-50%) translateY(0)}

  @media (max-width: 980px){
    #workspace{grid-template-columns:1fr;grid-template-rows:minmax(240px,46vh) 1fr}
    #sidebar{border-left:none;border-top:1px solid var(--line)}
  }
</style>
</head>
<body>
<div id="topbar">
  <div class="brand">
    <span>🐳 小鲸鲸 · VTuber 直播间</span>
    <span class="brandTag">单人主播 + OBS 演播台</span>
  </div>
  <div class="topPills">
    <span class="statusPill"><span id="liveDot" class="dot"></span><span id="liveStatusText">演播台待机</span></span>
    <span class="statusPill"><span id="screenDot" class="dot"></span><span id="screenStatusText">未共享画面</span></span>
    <span class="statusPill"><span id="roomDot" class="dot"></span><span id="roomStatusText">弹幕未连接</span></span>
  </div>
  <div class="topNav">
    <a class="navLink" href="/video">📹 视频通话</a>
    <a class="navLink" href="/">⚙️ 管理台</a>
  </div>
</div>

<div id="workspace">
  <div id="stageCol">
    <div id="stageWrap">
      <div id="stageBox">
        <div id="studioBackdrop">
          <div style="font-size:38px">🎙️🐳</div>
          <div class="emptyTitle">VTuber 直播舞台已就绪</div>
          <div class="emptySub">
            点击下方 <b>「🖥️ 共享游戏/视频画面」</b> 把你的游戏窗口、B 站视频页或桌面拉进舞台（记得勾选共享音频，小鲸鲸能同时看画面 + 听台词解说），或直接点 <b>「🔴 开始直播」</b> 切弹幕杂谈模式！
          </div>
        </div>
        <video id="screenVideo" autoplay muted playsinline></video>

        <div id="avatarBox" title="按住可拖拽主播位置">
          <div class="dragHint">✥ 拖拽移动位置 · 点击互动</div>
          <canvas id="l2dCanvas"></canvas>
        </div>

        <div id="hudLayer">
          <div id="hudBadge">
            <span id="hudLiveTag" class="liveTag"><span id="hudLiveDot" class="dot"></span><span id="hudLiveWord">STANDBY</span></span>
            <span id="hudTitleText" class="hudTitle">小鲸鲸的 AI 虚拟主播直播间</span>
            <span id="hudSceneText" class="hudMeta">🎮 游戏实况</span>
            <span id="hudStatsText" class="hudMeta" style="display:none">👁 0</span>
          </div>
          <div id="hudScreenCap">🎧 听译中…</div>
          <div id="hudDanmaku"></div>
          <div id="hudSubtitleWrap">
            <div id="hudSubtitle"></div>
          </div>
        </div>
      </div>
    </div>

    <div id="stageBar">
      <div class="barGroup">
        <button id="btnShareScreen" class="primary">🖥️ 共享游戏/视频画面</button>
        <button id="btnToggleLive" class="liveBtn">🔴 开始直播</button>
        <button id="btnCueNow" disabled>👀 立刻点评画面</button>
      </div>
      <div class="barGroup">
        <button id="btnRecord" class="warnBtn">⏺️ 录制实况视频</button>
        <button id="btnPopupObs" class="okBtn">🪟 弹出 OBS 绿幕窗</button>
        <button id="btnZen">⛶ 纯净舞台 (F)</button>
      </div>
    </div>
  </div>

  <aside id="sidebar">
    <div class="sideTabs">
      <button class="sideTab active" data-pane="pane-live">🎙️ 直播控台</button>
      <button class="sideTab" data-pane="pane-bili">📺 B站弹幕</button>
      <button class="sideTab" data-pane="pane-avatar">🎀 主播外观</button>
      <button class="sideTab" data-pane="pane-obs">🎬 OBS推流</button>
    </div>

    <div id="sideBody">
      <!-- PANE 1: 直播控台 -->
      <div id="pane-live" class="pane active">
        <div class="card">
          <div class="cardTitle"><span>📋 本场直播设定</span><span id="uptimeBadge" style="font-size:11px;color:#93c5fd">00:00</span></div>
          <div class="field">
            <label>直播间标题</label>
            <input id="inpTitle" type="text" value="小鲸鲸的 AI 虚拟主播直播间" maxlength="40" />
          </div>
          <div class="field">
            <label>直播场景风格</label>
            <div class="segRow">
              <button class="sceneBtn pillActive" data-scene="game">🎮 游戏实况</button>
              <button class="sceneBtn" data-scene="watch">🎬 陪看视频</button>
              <button class="sceneBtn" data-scene="chat">💬 弹幕杂谈</button>
            </div>
          </div>
          <div class="field">
            <label>单人主播解说频率（防冷场）</label>
            <div class="segRow">
              <button class="paceBtn" data-pace="lively">🔥 话痨 9s</button>
              <button class="paceBtn pillActive" data-pace="normal">✨ 自然 15s</button>
              <button class="paceBtn" data-pace="chill">☕ 淡定 25s</button>
            </div>
          </div>
          <div class="field">
            <label>背景/游戏说明（可选，让解说更懂梗）</label>
            <input id="inpTopicHint" type="text" placeholder="例如：今天玩我的世界生存 / 看鬼畜区热榜视频" maxlength="120" />
          </div>
        </div>

        <div class="card">
          <div class="cardTitle"><span>🎛️ 声音与自动化开关</span></div>
          <div class="toggleRow">
            <span>🤖 自动看画面/听台词解说</span>
            <input id="chkAutoComment" type="checkbox" checked />
          </div>
          <div class="toggleRow">
            <span>🎤 开麦插话（默认关=纯单人主播）</span>
            <input id="chkMic" type="checkbox" />
          </div>
          <div class="toggleRow">
            <span>🔊 网页监听共享画面声（防回声默认关）</span>
            <input id="chkPreviewAudio" type="checkbox" />
          </div>
          <div class="hint">
            提示：关闭「网页监听」只静音本页预览防双份回声；通道 2 后台听译与本地实况录制依然完整采集游戏/视频原声！
          </div>
        </div>

        <div class="card">
          <div class="cardTitle"><span>🎧 导播悄悄话（耳返指令）</span></div>
          <div class="hint">只有小鲸鲸能看见，直播画面不显示。可随时悄悄指挥她看画面、唱某首歌或玩某个梗。</div>
          <div class="row">
            <input id="inpCue" type="text" placeholder="例如：夸一下刚才这波操作 / 唱一首稻香…" />
            <button id="btnSendCue" class="sm primary">发送</button>
          </div>
        </div>
      </div>

      <!-- PANE 2: B 站直播间实时弹幕 -->
      <div id="pane-bili" class="pane">
        <div id="ownRoomBanner" class="noticeBox">正在检测小鲸鲸 B 站账号直播间状态…</div>

        <div class="card">
          <div class="cardTitle"><span>📡 连接 B 站实时弹幕</span><span id="roomMetaPill" style="font-size:11px;color:#93c5fd">未连接</span></div>
          <div class="row">
            <input id="inpRoomId" type="text" inputmode="numeric" placeholder="输入 B 站直播间号（短号/长号均可）" />
            <button id="btnConnectRoom" class="sm primary">连接</button>
            <button id="btnDisconnectRoom" class="sm" style="display:none">断开</button>
          </div>
          <div class="hint">
            已内置公私防火墙：公开直播绝不读取 QQ 私聊记忆，高危弹幕注入自动拦截过滤。
          </div>
        </div>

        <div class="card">
          <div class="cardTitle"><span>🧪 演练测试弹幕 / 礼物</span></div>
          <div class="row">
            <input id="inpMockDm" type="text" placeholder="输入模拟观众弹幕测试反应…" />
            <button id="btnMockDm" class="sm primary">发弹幕</button>
          </div>
          <div class="segRow">
            <button id="btnMockGift" class="sm warnBtn">🎁 模拟送礼</button>
            <button id="btnMockSc" class="sm" style="background:rgba(236,72,153,.2);border-color:rgba(244,114,182,.5);color:#fbcfe8">💎 模拟 SC</button>
            <button id="btnMockGuard" class="sm okBtn">⚓ 模拟上舰</button>
          </div>
        </div>

        <div class="card">
          <div class="cardTitle"><span>💬 实时弹幕与台词日志</span><button id="btnClearLog" class="sm">清空</button></div>
          <div id="dmLog" class="dmLog">
            <div class="hint">等待弹幕或开播发言…</div>
          </div>
        </div>
      </div>

      <!-- PANE 3: 主播外观与导播动作 -->
      <div id="pane-avatar" class="pane">
        <div class="card">
          <div class="cardTitle"><span>👗 DeepSeek-chan（大肥鱼）造型</span></div>
          <div class="segRow">
            <button class="styleBtn pillActive" data-style="girl_long">👗 长裙少女</button>
            <button class="styleBtn" data-style="girl_short">🎀 学院短裙</button>
            <button class="styleBtn" data-style="chibi">🫧 Q版大头</button>
          </div>
          <div class="row" style="margin-top:2px">
            <button id="btnFlipX" class="sm" style="flex:1">↔️ 左右镜像翻转</button>
            <button id="btnResetPos" class="sm" style="flex:1">📌 重置右下角</button>
          </div>
          <div class="field">
            <label><span>主播画幅大小</span><span id="valSize">36%</span></label>
            <input id="rngSize" type="range" min="20" max="62" step="1" value="36" />
          </div>
          <div class="field">
            <label><span>镜头景别（特写 ↔ 半身）</span><span id="valZoom">0.00</span></label>
            <input id="rngZoom" type="range" min="-0.30" max="0.45" step="0.02" value="0" />
          </div>
        </div>

        <div class="card">
          <div class="cardTitle"><span>🎭 导播快捷表情动作</span></div>
          <div class="segRow">
            <button class="cueBtn sm" data-emo="excited" data-act="wave">👋 挥手问好</button>
            <button class="cueBtn sm" data-emo="wink" data-act="peace">✌️ 眨眼比耶</button>
            <button class="cueBtn sm" data-emo="laugh" data-act="cheer">😄 开心大笑</button>
          </div>
          <div class="segRow">
            <button class="cueBtn sm" data-emo="surprised" data-act="flinch">😮 震惊后仰</button>
            <button class="cueBtn sm" data-emo="pout" data-act="tilt">😤 鼓脸傲娇</button>
            <button class="cueBtn sm" data-emo="thinking" data-act="think_chin">🤔 加载思考</button>
          </div>
        </div>

        <div class="card">
          <div class="cardTitle"><span>🧩 舞台浮层 HUD 开关</span></div>
          <div class="toggleRow"><span>🔴 左上直播标题角标</span><input id="chkHudBadge" type="checkbox" checked /></div>
          <div class="toggleRow"><span>💬 底部主播实时字幕</span><input id="chkHudSub" type="checkbox" checked /></div>
          <div class="toggleRow"><span>🫧 左下弹幕与礼物浮窗</span><input id="chkHudDm" type="checkbox" checked /></div>
        </div>
      </div>

      <!-- PANE 4: OBS 推流与录制指南 -->
      <div id="pane-obs" class="pane">
        <div class="card">
          <div class="cardTitle"><span>⭐ 方式一：OBS 绿幕独立窗（最稳推荐）</span></div>
          <div class="hint">
            通过浏览器本地 <code>BroadcastChannel</code> 零延迟 60fps 同步，彻底免 OBS 自签证书与登录问题：
            <br/>1. 点击下方按钮弹出纯净绿幕小窗（保持本演播台页面打开）；
            <br/>2. 在 OBS 添加 <b>窗口采集 / 屏幕采集</b> 选中该弹窗，加一个 <b>色度键（绿色 #00b140）</b> 滤镜；
            <br/>3. 再叠加你的游戏源/桌面源，音频采集系统桌面音频即可推流 B 站！
          </div>
          <div class="segRow">
            <button id="btnPopupGreen" class="okBtn">🟩 弹出绿幕主播窗（含字幕）</button>
            <button id="btnPopupGreenPure" class="sm">🟩 纯人物绿幕窗</button>
          </div>
        </div>

        <div class="card">
          <div class="cardTitle"><span>🌐 方式二：OBS 透明浏览器源 URL</span></div>
          <div class="hint">
            适用于已在系统信任本机证书（或配置正式域名 HTTPS）的 OBS 浏览器源，原生 Alpha 透明免抠图（使用独立只读 Token，绝不泄露后台权限）：
          </div>
          <div id="obsUrlBox" class="urlBox">加载中…</div>
          <div class="row">
            <button id="btnCopyObsUrl" class="sm primary" style="flex:1">📋 复制透明源 URL</button>
            <button id="btnRotateObsTok" class="sm">🔄 重置 Token</button>
          </div>
        </div>

        <div class="card">
          <div class="cardTitle"><span>🎞️ 本地实况录制说明</span></div>
          <div class="hint">
            点击舞台下方 <b>「⏺️ 录制实况视频」</b> 可直接在本地合成 <b>1080p 共享画面 + 60fps 小鲸鲸 + 字幕弹幕 + 完整混音（游戏/视频声 + 小鲸鲸声）</b> 的 WebM 录像，录完自动下载，方便直接剪辑发 B 站投稿！
          </div>
        </div>
      </div>
    </div>
  </aside>
</div>

<button id="zenExitBtn" class="sm">✕ 退出纯净舞台 (Esc)</button>

<div id="loginMask">
  <div class="loginCard">
    <div style="font-size:16px;font-weight:700">🔐 登录小鲸鲸演播台</div>
    <div class="hint">复用统一管理台账号密码，登录后自动进入 VTuber 直播间。</div>
    <input id="loginUser" type="text" placeholder="用户名" value="admin" />
    <input id="loginPass" type="password" placeholder="密码" />
    <button id="btnLogin" class="primary">登录进入演播台</button>
    <div id="loginErr" class="hint" style="color:#fda4af"></div>
  </div>
</div>

<div id="toast"></div>

<script src="/vendor/live2d/live2dcubismcore.min.js"></script>
<script src="/vendor/live2d/pixi.min.js"></script>
<script src="/vendor/live2d/cubism4.min.js"></script>
<script type="module">
const $ = (id) => document.getElementById(id);
const urlParams = new URLSearchParams(location.search);
const isOverlayMode = urlParams.get('mode') === 'overlay';
const overlayBg = urlParams.get('bg') || 'transparent';
const overlayHud = urlParams.get('hud') !== '0';
const overlayTokenParam = urlParams.get('ot') || '';

if (isOverlayMode) {
  document.body.classList.add('overlayMode');
  if (overlayBg === 'green') document.body.classList.add('bgGreen');
  else if (overlayBg === 'dark') document.body.classList.add('bgDark');
  if (!overlayHud) document.body.classList.add('hideHud');
}

function toast(msg, ms = 2600) {
  if (isOverlayMode) return;
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), ms);
}

// ── BroadcastChannel 零延迟本地同步（演播台主控 ↔ OBS 绿幕独立窗） ──
const bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('dsh-vtuber-live') : null;

// ── 全局演播台状态 ──
let ws = null;
let isLive = false;
let liveStartedAt = 0;
let uptimeTimer = null;
let cachedOverlayToken = overlayTokenParam;
let screenStream = null;
let micStream = null;
let captureCtx = null;
let screenAudioNode = null;
let micAudioNode = null;
let frameSamplerTimer = null;
let prevLumaGrid = null;
let lastFrameSentAt = 0;

// ── Live2D 引擎与 DeepSeek-chan（大肥鱼）状态 ──
let pixiApp = null;
let live2dModel = null;
let l2dBaseWidth = 1000;
let l2dBaseHeight = 1000;
let l2dProfile = 'deepseek';
let l2dStyle = localStorage.getItem('pet_live_style') || 'girl_long';
let l2dFlipX = localStorage.getItem('pet_live_flipx') === '1';
let l2dZoom = Number(localStorage.getItem('pet_live_zoom') || 0);
let l2dSizePct = Number(localStorage.getItem('pet_live_size') || 36);
let l2dReturnTimer = null;
let l2dPokeParity = 0;
let avatarDragMoved = false;
let syncManualCueToMirrors = () => {};
let remoteLip = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0, energy: 0, speakingNow: false, ts: 0 };

const avatarState = {
  mode: 'idle',
  emotion: 'neutral',
  emotionUntil: 0,
  action: '',
  actionStart: 0,
  actionDur: 0,
  saccadeX: 0,
  saccadeY: 0,
  saccadeNextAt: performance.now() + 1800,
  blinkNextAt: performance.now() + 2400,
};

const l2dSmooth = {
  eyeLOpen: 1, eyeROpen: 1, eyeLSmile: 0.25, eyeRSmile: 0.25, eyeLForm: 0, eyeRForm: 0,
  eyeSquintL: 0.05, eyeSquintR: 0.05,
  eyeBallX: 0, eyeBallY: 0, eyeBallForm: 0, eyeEffect: 0, cheek: 0.28, cheekPuff: 0,
  browLY: 0, browRY: 0, browLAngle: 0, browRAngle: 0, browLForm: 0, browRForm: 0, browInnerUp: 0,
  mouthUp: 0.42, mouthDown: 0, mouthAngry: 0, mouthAngryLine: 0,
  mouthOpenY: 0, mouthForm: 0.35, mouthSmileL: 0.38, mouthSmileR: 0.38,
  mouthPucker: 0, mouthFunnel: 0, mouthWiden: 0, mouthX: 0, silence: 1,
  a: 0, i: 0, u: 0, e: 0, o: 0,
  angleX: 0, angleY: 0, angleZ: 0, bodyX: 0, bodyY: 0, bodyZ: 0, shL: 0, shR: 0, leanInput: 0,
  clothes1: -1, clothes2: 0.4, clothes3: 1,
  key1: 0, key2: 0, key3: 0, key4: 0, key5: 0, key6: 0, key7: 0.24, key8: 0, key9: 0, key13: 0,
};

const lerp = (a, b, t) => a + (b - a) * Math.min(1, Math.max(0, t));

function triggerEmotion(emo, durMs = 6800) {
  if (!emo) return;
  avatarState.emotion = emo;
  avatarState.emotionUntil = performance.now() + durMs;
}

function triggerLive2dMotionForAction(act) {
  if (!live2dModel) return;
  if (l2dProfile === 'deepseek') {
    const pairMap = {
      wave: [0, 1, 2500], wave_left: [0, 1, 2500], wave_both: [0, 1, 2700], cheer: [0, 1, 2600],
      peace: [2, 3, 2600], think_chin: [2, 3, 2800], shrug: [2, 3, 2300],
      giggle: [4, 5, 2800],
    };
    const pair = pairMap[act];
    if (pair) {
      if (l2dReturnTimer) { clearTimeout(l2dReturnTimer); l2dReturnTimer = null; }
      try { live2dModel.motion('', pair[0]); } catch {}
      l2dReturnTimer = setTimeout(() => {
        l2dReturnTimer = null;
        if (live2dModel && l2dProfile === 'deepseek') {
          try { live2dModel.motion('', pair[1]); } catch {}
        }
      }, pair[2]);
    }
    return;
  }
  const map = { wave: 0, wave_both: 1, peace: 3, cheer: 3, giggle: 1, shy: 2, flinch: 5 };
  if (act in map) {
    try { live2dModel.motion('', map[act]); } catch {}
  }
}

function triggerAction(act) {
  if (!act) return;
  avatarState.action = act;
  avatarState.actionStart = performance.now();
  const durs = {
    cry: 5600, hands_hips: 4800, think_chin: 4200, peace: 3600,
    shrug: 3000, giggle: 3000, wave: 2800, wave_left: 2800, wave_both: 3000,
    cheer: 2800, flinch: 2000, lean_in: 2800, step_back: 1800, tilt: 2400,
    nod: 1600, shake: 1700,
  };
  avatarState.actionDur = durs[act] || 2200;
  triggerLive2dMotionForAction(act);
}

function resizePixiToBox() {
  if (!pixiApp) return;
  const box = $('avatarBox');
  const w = Math.max(120, Math.round(box.clientWidth));
  const h = Math.max(120, Math.round(box.clientHeight));
  if (Math.round(pixiApp.screen.width) !== w || Math.round(pixiApp.screen.height) !== h) {
    pixiApp.renderer.resize(w, h);
  }
  layoutLive2dModel(0);
}

function layoutLive2dModel(extraZoom = 0) {
  if (!live2dModel || !pixiApp) return;
  const w = pixiApp.screen.width;
  const h = pixiApp.screen.height;
  const isDs = l2dProfile === 'deepseek';
  const isChibi = isDs && l2dStyle === 'chibi';
  let baseScale, anchorY, posY;
  if (isChibi) {
    baseScale = Math.min((w / l2dBaseWidth) * 4.4, (h / l2dBaseHeight) * 3.35);
    anchorY = 0.23;
    posY = h * 0.56;
  } else if (isDs) {
    // VTuber 经典贴底半身/七分身构图：无视模型左右透明边距，紧贴底部边缘且脸部眉眼与对口型超级清晰
    baseScale = Math.min((w / l2dBaseWidth) * 3.45, (h / l2dBaseHeight) * 2.18);
    anchorY = 0.30;
    posY = h * 0.62;
  } else {
    baseScale = Math.min((w / l2dBaseWidth) * 2.4, (h / l2dBaseHeight) * 1.82);
    anchorY = 0.40;
    posY = h * 0.62;
  }
  const zoomMul = Math.max(0.62, Math.min(1.55, 1 - (l2dZoom + extraZoom) * 0.65));
  const sc = baseScale * zoomMul;
  live2dModel.scale.set(l2dFlipX ? -sc : sc, sc);
  live2dModel.anchor.set(0.5, anchorY);
  live2dModel.position.set(w * 0.5, posY);
}

// ── 24kHz PCM 播放引擎 + 50fps 样本级对口型 + 录制混音总线 ──
let playCtx = null;
let playAnalyser = null;
let playFreqBins = null;
let playTimeBins = null;
let recAudioDest = null;
let recScreenSource = null;
let recMicSource = null;
let nextPlayTime = 0;
const activeAudioSources = new Set();
let scheduledLipFrames = [];

function ensurePlayAudio() {
  if (!playCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    try { playCtx = new AC({ sampleRate: 24000 }); } catch { playCtx = new AC(); }
    playAnalyser = playCtx.createAnalyser();
    playAnalyser.fftSize = 256;
    playAnalyser.smoothingTimeConstant = 0.35;
    playAnalyser.connect(playCtx.destination);
    recAudioDest = playCtx.createMediaStreamDestination();
    playAnalyser.connect(recAudioDest);
    playFreqBins = new Uint8Array(playAnalyser.frequencyBinCount);
    playTimeBins = new Uint8Array(playAnalyser.fftSize);
  }
  if (playCtx.state === 'suspended') playCtx.resume().catch(() => {});
}

function clearPlaybackAudio() {
  for (const src of activeAudioSources) {
    try { src.stop(); } catch {}
  }
  activeAudioSources.clear();
  scheduledLipFrames = [];
  nextPlayTime = 0;
}

function enqueuePcm24k(arrayBuffer) {
  if (isOverlayMode) return;
  ensurePlayAudio();
  const int16 = new Int16Array(arrayBuffer);
  if (!int16.length) return;
  const f32 = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i++) f32[i] = int16[i] / 32768;

  const buf = playCtx.createBuffer(1, f32.length, 24000);
  buf.getChannelData(0).set(f32);
  const src = playCtx.createBufferSource();
  src.buffer = buf;
  src.connect(playAnalyser);

  const now = playCtx.currentTime;
  if (nextPlayTime < now + 0.015) nextPlayTime = now + 0.035;
  const chunkStart = nextPlayTime;
  src.start(chunkStart);
  nextPlayTime += buf.duration;

  const step = 480;
  let lp = 0;
  for (let off = 0; off < f32.length; off += step) {
    const end = Math.min(f32.length, off + step);
    const n = end - off;
    if (n < 32) continue;
    let sumSq = 0, lowSq = 0, highSq = 0, zc = 0, prev = f32[off];
    for (let i = off; i < end; i++) {
      const s = f32[i];
      sumSq += s * s;
      lp += 0.22 * (s - lp);
      const hp = s - lp;
      lowSq += lp * lp;
      highSq += hp * hp;
      if ((s >= 0 && prev < 0) || (s < 0 && prev >= 0)) zc++;
      prev = s;
    }
    const rms = Math.sqrt(sumSq / n);
    const t0 = chunkStart + off / 24000;
    const t1 = chunkStart + end / 24000;
    if (rms < 0.010) {
      scheduledLipFrames.push({ t0, t1, aa: 0, oh: 0, ou: 0, ih: 0, ee: 0, energy: 0 });
      continue;
    }
    const gain = Math.min(1, Math.pow(Math.min(1, (rms - 0.008) * 5.2), 0.72));
    const lowR = Math.sqrt(lowSq / n) / (rms + 1e-5);
    const highR = Math.sqrt(highSq / n) / (rms + 1e-5);
    const zcr = zc / n;
    const roundness = Math.max(0, Math.min(1, (lowR - 0.58) * 3.1 - zcr * 1.4));
    const spread = Math.max(0, Math.min(1, (highR - 0.34) * 2.2 + Math.max(0, zcr - 0.09) * 2.6));
    scheduledLipFrames.push({
      t0, t1,
      aa: Math.min(1, gain * (0.62 + (1 - roundness) * 0.38)),
      oh: Math.min(0.92, gain * roundness * 1.15),
      ou: Math.min(0.85, gain * Math.max(0, roundness - 0.28) * 1.35),
      ih: Math.min(0.85, gain * spread * 1.05),
      ee: Math.min(0.82, gain * Math.max(0, 1 - Math.abs(lowR - 0.65) * 2.6) * 0.85),
      energy: gain,
    });
  }
  if (scheduledLipFrames.length > 800) scheduledLipFrames = scheduledLipFrames.slice(-600);
  activeAudioSources.add(src);
  src.onended = () => activeAudioSources.delete(src);
}

function sampleLipSyncWeights() {
  const zero = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0, energy: 0, speakingNow: false };
  if (isOverlayMode) {
    if (performance.now() - remoteLip.ts > 260) return zero;
    return remoteLip;
  }
  if (!playCtx || activeAudioSources.size === 0 || playCtx.state !== 'running') return zero;
  const nowT = playCtx.currentTime;
  while (scheduledLipFrames.length && scheduledLipFrames[0].t1 < nowT - 0.04) scheduledLipFrames.shift();
  let pcm = null;
  for (let i = 0; i < scheduledLipFrames.length; i++) {
    const f = scheduledLipFrames[i];
    if (nowT >= f.t0 - 0.015 && nowT <= f.t1 + 0.015) { pcm = f; break; }
    if (f.t0 > nowT + 0.03) break;
  }
  let ana = null;
  if (playAnalyser && playTimeBins && playFreqBins) {
    playAnalyser.getByteTimeDomainData(playTimeBins);
    let sumSq = 0;
    for (let i = 0; i < playTimeBins.length; i++) {
      const v = (playTimeBins[i] - 128) / 128;
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / playTimeBins.length);
    playAnalyser.getByteFrequencyData(playFreqBins);
    const binHz = (playCtx.sampleRate || 24000) / playAnalyser.fftSize;
    const hzToBin = (hz) => Math.max(1, Math.min(playFreqBins.length - 1, Math.round(hz / binHz)));
    const avg = (sHz, eHz) => {
      const s = hzToBin(sHz), e = Math.max(s, hzToBin(eHz));
      let sum = 0;
      for (let i = s; i <= e; i++) sum += playFreqBins[i];
      return sum / ((e - s + 1) * 255);
    };
    const low = avg(190, 680), mid = avg(720, 2100), high = avg(2150, 4800);
    const energy = Math.max(rms * 3.4, (low * 0.52 + mid * 0.36 + high * 0.12) * 1.45);
    if (energy >= 0.026) {
      const gain = Math.min(1, (energy - 0.020) * 2.45);
      const lowR = low / (low + mid + high + 0.001);
      const highR = (mid * 0.5 + high) / (low + mid + high + 0.001);
      ana = {
        aa: Math.min(0.98, gain * (0.60 + mid * 1.15)),
        oh: Math.min(0.85, gain * Math.max(0, lowR - 0.28) * 2.0),
        ou: Math.min(0.75, gain * Math.max(0, lowR - 0.42) * 2.1),
        ih: Math.min(0.75, gain * Math.max(0, highR - 0.32) * 1.8),
        ee: Math.min(0.68, gain * Math.max(0, mid - low * 0.52) * 1.7),
        energy: Math.min(1, gain),
      };
    }
  }
  const aa = Math.max(pcm?.aa || 0, ana?.aa || 0);
  const oh = Math.max(pcm?.oh || 0, ana?.oh || 0);
  const ou = Math.max(pcm?.ou || 0, ana?.ou || 0);
  const ih = Math.max(pcm?.ih || 0, ana?.ih || 0);
  const ee = Math.max(pcm?.ee || 0, ana?.ee || 0);
  const energy = Math.max(pcm?.energy || 0, ana?.energy || 0);
  if (energy < 0.03) return zero;
  return { aa, ih, ou, ee, oh, energy, speakingNow: true };
}

let lastLipBroadcastAt = 0;
let lastLipWasSpeaking = false;

async function initLive2d(modelUrl = '/live2d/deepseek_chan/deepseek_chan.model3.json') {
  if (!window.PIXI?.live2d?.Live2DModel) throw new Error('Live2D 运行时未加载');
  const box = $('avatarBox');
  const w = Math.max(160, Math.round(box.clientWidth));
  const h = Math.max(160, Math.round(box.clientHeight));

  if (!pixiApp) {
    pixiApp = new window.PIXI.Application({
      view: $('l2dCanvas'),
      width: w,
      height: h,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
      autoDensity: true,
      backgroundAlpha: 0,
      antialias: true,
      preserveDrawingBuffer: true, // 支持实况合成画布 drawImage
    });
    if (!isOverlayMode) {
      $('l2dCanvas').addEventListener('click', (e) => {
        if (avatarDragMoved) return;
        const rect = $('l2dCanvas').getBoundingClientRect();
        const ry = (e.clientY - rect.top) / Math.max(1, rect.height);
        l2dPokeParity = (l2dPokeParity + 1) % 2;
        const emo = ry < 0.42 ? (l2dPokeParity ? 'shy' : 'laugh') : (ry < 0.72 ? (l2dPokeParity ? 'excited' : 'wink') : (l2dPokeParity ? 'pout' : 'sus'));
        const act = ry < 0.72 ? (l2dPokeParity ? 'wave' : 'peace') : 'tilt';
        triggerEmotion(emo, 3200);
        triggerAction(act);
        syncManualCueToMirrors(emo, act);
      });
    }
  }

  const model = await window.PIXI.live2d.Live2DModel.from(modelUrl, { autoInteract: false });
  l2dBaseWidth = model.width || 1000;
  l2dBaseHeight = model.height || 1000;

  const cmRaw = model.internalModel?.coreModel?._model;
  const paramIds = new Set(cmRaw?.parameters?.ids || []);
  l2dProfile = (paramIds.has('key4') && paramIds.has('key8')) ? 'deepseek' : 'mao';

  // 自动修复 Cubism 5.0 鼻梁黑底 ScreenColor 遮罩层
  const screenOverlayIdxs = [];
  if (cmRaw?.drawables?.multiplyColors && cmRaw?.drawables?.screenColors) {
    const mc = cmRaw.drawables.multiplyColors;
    const sc = cmRaw.drawables.screenColors;
    for (let i = 0; i < cmRaw.drawables.count; i++) {
      if (mc[i * 4] < 0.05 && mc[i * 4 + 1] < 0.05 && mc[i * 4 + 2] < 0.05 &&
          (sc[i * 4] > 0.5 || sc[i * 4 + 1] > 0.5 || sc[i * 4 + 2] > 0.5)) {
        screenOverlayIdxs.push(i);
      }
    }
  }
  if (screenOverlayIdxs.length) {
    const origUpdate = model.internalModel.coreModel.update.bind(model.internalModel.coreModel);
    model.internalModel.coreModel.update = () => {
      origUpdate();
      for (const idx of screenOverlayIdxs) cmRaw.drawables.opacities[idx] = 0;
    };
  }

  pixiApp.stage.addChild(model);
  live2dModel = model;
  resizePixiToBox();

  const t0Ms = performance.now();
  model.internalModel.on('beforeModelUpdate', () => {
    if (!live2dModel) return;
    const c = model.internalModel.coreModel;
    const dt = 0.016;
    const nowMs = performance.now();
    const t = (nowMs - t0Ms) / 1000;
    const lip = sampleLipSyncWeights();

    // 演播台主控将 30fps 轻量口型包络同步给本地 OBS 绿幕窗与远程 OBS 浏览器源
    if (!isOverlayMode && (lip.speakingNow || lastLipWasSpeaking) && nowMs - lastLipBroadcastAt >= 33) {
      lastLipBroadcastAt = nowMs;
      lastLipWasSpeaking = lip.speakingNow;
      const lipMsg = {
        aa: Number(lip.aa.toFixed(2)),
        ih: Number(lip.ih.toFixed(2)),
        ou: Number(lip.ou.toFixed(2)),
        ee: Number(lip.ee.toFixed(2)),
        oh: Number(lip.oh.toFixed(2)),
        energy: Number(lip.energy.toFixed(2)),
        speakingNow: lip.speakingNow,
      };
      bc?.postMessage({ type: 'lip', lip: lipMsg });
      if (ws?.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'mirror_sync', lip: lipMsg })); } catch {}
      }
    }

    if (nowMs >= avatarState.saccadeNextAt) {
      // 直播时未说话微微瞟向共享画面方向，说话时看回镜头/弹幕观众，超有活人感！
      const watchBias = (!lip.speakingNow && screenStream) ? (l2dFlipX ? 0.32 : -0.32) : 0;
      avatarState.saccadeX = watchBias + (Math.random() - 0.5) * 0.42;
      avatarState.saccadeY = (Math.random() - 0.5) * 0.24;
      avatarState.saccadeNextAt = nowMs + 1400 + Math.random() * 2100;
    }
    if (avatarState.emotion !== 'neutral' && nowMs > avatarState.emotionUntil) {
      avatarState.emotion = 'neutral';
    }
    const emo = avatarState.emotion;
    const isDs = l2dProfile === 'deepseek';
    const microSmile = 0.30 + 0.14 * Math.sin(t * 0.85);
    const microBrow = 0.12 * Math.sin(t * 1.15);

    const tgt = {
      eyeLOpen: 1.0, eyeROpen: 1.0, eyeLSmile: microSmile, eyeRSmile: microSmile, eyeLForm: 0, eyeRForm: 0,
      eyeSquintL: 0.06, eyeSquintR: 0.06,
      eyeBallX: avatarState.saccadeX, eyeBallY: avatarState.saccadeY, eyeBallForm: 0, eyeEffect: 0, cheek: 0.28, cheekPuff: 0,
      browLY: microBrow, browRY: microBrow, browLAngle: 0, browRAngle: 0, browLForm: 0, browRForm: 0, browInnerUp: 0,
      mouthUp: 0.42, mouthDown: 0, mouthAngry: 0, mouthAngryLine: 0,
      mouthForm: 0.36, mouthSmileL: 0.40, mouthSmileR: 0.40, mouthPucker: 0, mouthX: 0,
      angleX: Math.sin(t * 0.65) * 8.5, angleY: Math.sin(t * 1.05) * 4.2, angleZ: Math.cos(t * 0.72) * 5.8,
      bodyX: Math.sin(t * 0.55) * 4.8, bodyY: Math.sin(t * 1.7) * 2.4, bodyZ: Math.cos(t * 0.62) * 3.8,
      shL: 0, shR: 0, leanInput: 0,
      clothes1: l2dStyle === 'girl_short' ? 0 : -1,
      clothes2: l2dStyle === 'chibi' ? 1.0 : 0.4,
      clothes3: 1.0,
      key1: 0, key2: 0, key3: 0, key4: 0, key5: 0, key6: 0, key7: 0.24, key8: 0, key9: 0, key13: 0,
    };

    if (emo === 'happy') {
      tgt.eyeLSmile = 0.88; tgt.eyeRSmile = 0.88; tgt.eyeSquintL = 0.32; tgt.eyeSquintR = 0.32;
      tgt.cheek = 0.55; tgt.key7 = 0.50; tgt.key9 = 0.45;
      tgt.mouthUp = 0.95; tgt.mouthForm = 0.92; tgt.mouthSmileL = 0.95; tgt.mouthSmileR = 0.95;
      tgt.browLY = 0.58; tgt.browRY = 0.58; tgt.angleZ += 7; tgt.angleY += 4;
    } else if (emo === 'curious') {
      tgt.eyeLSmile = 0.38; tgt.eyeRSmile = 0.25; tgt.eyeSquintL = 0.30;
      tgt.browLY = 0.78; tgt.browRY = -0.22; tgt.browLAngle = 0.45; tgt.browRAngle = -0.35;
      tgt.mouthForm = 0.45; tgt.mouthSmileL = 0.75; tgt.mouthX = 0.28;
      tgt.eyeBallX = 0.42; tgt.eyeBallY = 0.22; tgt.key7 = 0.36;
      tgt.angleX = 12; tgt.angleY = 5; tgt.angleZ = 14; tgt.bodyZ = 6;
    } else if (emo === 'laugh') {
      tgt.eyeLSmile = 1.0; tgt.eyeRSmile = 1.0; tgt.cheek = 0.78; tgt.mouthUp = 1.0;
      tgt.mouthForm = 1.0; tgt.mouthSmileL = 1.0; tgt.mouthSmileR = 1.0;
      tgt.browLY = 0.65; tgt.browRY = 0.65; tgt.key5 = 1.0; tgt.key7 = 0.80;
      tgt.angleY += 7; tgt.bodyY += Math.sin(t * 9) * 3.5;
    } else if (emo === 'wink') {
      tgt.eyeLOpen = 0.0; tgt.eyeLSmile = 1.0; tgt.eyeROpen = 1.15; tgt.eyeRSmile = 0.85;
      tgt.cheek = 0.78; tgt.mouthForm = 1.0; tgt.mouthSmileL = 1.0; tgt.mouthSmileR = 1.0;
      tgt.browRY = 0.72; tgt.key7 = 0.75; tgt.key9 = 1.0; tgt.angleZ = -14; tgt.angleX = 11;
    } else if (emo === 'excited') {
      tgt.eyeLOpen = 1.22; tgt.eyeROpen = 1.22; tgt.eyeLSmile = 0.92; tgt.eyeRSmile = 0.92;
      tgt.cheek = 0.72; tgt.mouthForm = 1.0; tgt.mouthSmileL = 1.0; tgt.mouthSmileR = 1.0;
      tgt.browLY = 0.82; tgt.browRY = 0.82; tgt.key4 = 1.0; tgt.key7 = 0.75;
      tgt.angleY += 6; tgt.bodyY += Math.abs(Math.sin(t * 6.5)) * 5;
    } else if (emo === 'smirk') {
      tgt.eyeROpen = 0.76; tgt.eyeLOpen = 1.08; tgt.eyeSquintR = 0.55;
      tgt.browLY = 0.72; tgt.browRY = -0.35; tgt.browRAngle = -0.75;
      tgt.mouthSmileL = 0.95; tgt.mouthSmileR = 0.05; tgt.mouthX = 0.45;
      tgt.key7 = 0.40; tgt.key9 = 0.55; tgt.eyeBallX = -0.45; tgt.angleX = 14; tgt.angleZ = -11;
    } else if (emo === 'sus') {
      tgt.eyeSquintL = 0.65; tgt.eyeSquintR = 0.65;
      tgt.browLY = -0.55; tgt.browRY = -0.55; tgt.browLAngle = -0.65; tgt.browRAngle = -0.65;
      tgt.mouthForm = -0.55; tgt.mouthSmileL = 0; tgt.mouthSmileR = 0; tgt.mouthX = -0.35;
      tgt.key6 = 1.0; tgt.eyeBallX = 0.55; tgt.angleX = -10; tgt.angleZ = 12;
    } else if (emo === 'sad') {
      tgt.eyeLOpen = 0.62; tgt.eyeROpen = 0.62; tgt.browLAngle = -1.0; tgt.browRAngle = -1.0;
      tgt.browInnerUp = 1.0; tgt.mouthForm = -1.0; tgt.mouthSmileL = 0; tgt.mouthSmileR = 0;
      tgt.cheek = 0.62; tgt.key2 = 1.0; tgt.key7 = 0.65; tgt.angleY = -13; tgt.angleZ = 12;
    } else if (emo === 'pout') {
      tgt.browLAngle = -0.9; tgt.browRAngle = -0.9; tgt.browLY = -0.6; tgt.browRY = -0.6;
      tgt.mouthForm = -0.85; tgt.mouthPucker = 1.0; tgt.mouthSmileL = 0; tgt.mouthSmileR = 0;
      tgt.cheek = 0.92; tgt.cheekPuff = 1.0; tgt.key7 = 0.88;
      tgt.eyeBallX = 0.58; tgt.angleX = -17; tgt.angleY = -6; tgt.angleZ = 12;
    } else if (emo === 'annoyed') {
      tgt.eyeSquintL = 0.55; tgt.eyeSquintR = 0.55;
      tgt.browLAngle = -1.0; tgt.browRAngle = -1.0; tgt.browLY = -0.85; tgt.browRY = -0.85;
      tgt.mouthForm = -1.0; tgt.mouthSmileL = 0; tgt.mouthSmileR = 0;
      tgt.key1 = 1.0; tgt.angleY = -8; tgt.angleZ = -7;
    } else if (emo === 'surprised') {
      tgt.eyeLOpen = 1.42; tgt.eyeROpen = 1.42; tgt.browLY = 1.0; tgt.browRY = 1.0;
      tgt.browInnerUp = 0.6; tgt.key13 = 0.88; tgt.eyeBallX = 0; tgt.eyeBallY = 0; tgt.angleY = 12;
    } else if (emo === 'shy') {
      tgt.cheek = 1.0; tgt.key7 = 1.0; tgt.eyeLSmile = 0.55; tgt.eyeRSmile = 0.55;
      tgt.browLAngle = -0.65; tgt.browRAngle = -0.65; tgt.browInnerUp = 0.72;
      tgt.eyeBallX = -0.58; tgt.eyeBallY = -0.45; tgt.angleY = -9; tgt.angleZ = 13;
    } else if (emo === 'thinking') {
      tgt.eyeBallX = 0.58; tgt.eyeBallY = 0.55; tgt.browLY = 0.65; tgt.browRY = -0.15;
      tgt.mouthX = -0.35; tgt.mouthPucker = 0.35; tgt.key8 = 1.0;
      tgt.angleX = 14; tgt.angleY = 8; tgt.angleZ = -11;
    } else if (emo === 'sleepy') {
      tgt.eyeLOpen = 0.42; tgt.eyeROpen = 0.42; tgt.browLY = -0.35; tgt.browRY = -0.35;
      tgt.angleY = -11 + Math.sin(t * 1.1) * 4; tgt.angleZ = 12;
    } else if (emo === 'gentle') {
      tgt.eyeLSmile = 0.78; tgt.eyeRSmile = 0.78; tgt.cheek = 0.52; tgt.key7 = 0.48;
      tgt.mouthForm = 0.82; tgt.mouthSmileL = 0.85; tgt.mouthSmileR = 0.85; tgt.angleZ = 10;
    }

    if (isDs && avatarState.mode === 'thinking') {
      tgt.key8 = 1.0;
      tgt.eyeBallX = 0.45;
      tgt.eyeBallY = 0.45;
      tgt.browLY = Math.max(tgt.browLY, 0.45);
    }

    if (lip.speakingNow) {
      tgt.angleY += Math.sin(t * 5.2) * 6.5 * lip.energy;
      tgt.angleZ += Math.cos(t * 2.5) * 6.0 * lip.energy;
      tgt.angleX += Math.sin(t * 1.9) * 5.5 * lip.energy;
      tgt.bodyZ += Math.sin(t * 2.1) * 4.5 * lip.energy;
      tgt.browLY += lip.energy * 0.42;
      tgt.browRY += lip.energy * 0.42;
    }

    let extraZoom = 0;
    if (avatarState.action) {
      const p = (nowMs - avatarState.actionStart) / Math.max(1, avatarState.actionDur);
      if (p >= 1) {
        avatarState.action = '';
      } else {
        const env = Math.sin(p * Math.PI);
        const act = avatarState.action;
        if (act === 'nod') tgt.angleY -= Math.sin(p * Math.PI * 4) * 18 * env;
        else if (act === 'shake') tgt.angleX += Math.sin(p * Math.PI * 4) * 22 * env;
        else if (act === 'tilt') tgt.angleZ += 17 * env;
        else if (act === 'flinch') { tgt.angleY += 14 * env; tgt.key13 = Math.max(tgt.key13, env); extraZoom = 0.14 * env; }
        else if (act === 'lean_in') { tgt.angleY -= 5 * env; tgt.leanInput = -24 * env; extraZoom = -0.12 * env; }
        else if (act === 'wave' || act === 'wave_both' || act === 'cheer') tgt.bodyZ += Math.sin(p * Math.PI * 6) * 7 * env;
      }
    }

    let blinkMul = 1;
    const specialEyes = isDs && (tgt.key3 > 0.5 || tgt.key4 > 0.5 || tgt.key5 > 0.5 || tgt.key6 > 0.5);
    if (emo !== 'wink' && emo !== 'laugh' && !specialEyes) {
      if (nowMs >= avatarState.blinkNextAt) {
        const bp = (nowMs - avatarState.blinkNextAt) / 150;
        if (bp <= 1) blinkMul = 1 - Math.sin(bp * Math.PI);
        else avatarState.blinkNextAt = nowMs + 2200 + Math.random() * 3200;
      }
    }

    const kExp = dt * 9.5;
    const kLip = dt * (lip.speakingNow ? 30 : 18);
    const mouthFree = Math.max(0, 1 - lip.energy * 2.8);
    const lipT = {
      a: lip.speakingNow ? Math.min(1, lip.aa * 1.18) : (emo === 'laugh' ? 0.58 : (emo === 'excited' ? 0.62 : 0)),
      i: lip.speakingNow ? Math.min(1, lip.ih * 1.15) : 0,
      u: lip.speakingNow ? Math.min(1, lip.ou * 1.15) : (emo === 'pout' ? 0.15 : 0),
      e: lip.speakingNow ? Math.min(1, lip.ee * 1.15) : 0,
      o: lip.speakingNow ? Math.min(1, lip.oh * 1.18) : (emo === 'surprised' ? 0.78 : 0),
    };
    const openTarget = lip.speakingNow
      ? Math.min(1.0, Math.max(lip.aa * 1.12, lip.oh * 0.96, lip.ee * 0.85, lip.ih * 0.64, lip.ou * 0.72, lip.energy * 0.92))
      : (emo === 'laugh' ? 0.56 : (emo === 'excited' ? 0.64 : (emo === 'surprised' ? 0.72 : 0)));
    const funnelTarget = lip.speakingNow ? Math.min(1.0, lip.oh * 0.95 + lip.ou * 1.05) : (emo === 'surprised' ? 0.65 : 0);
    const widenTarget = lip.speakingNow
      ? Math.max(-0.85, Math.min(0.85, (lip.ih + lip.ee) * 0.72 - (lip.oh + lip.ou) * 0.82))
      : (emo === 'pout' ? -0.75 : (emo === 'happy' || emo === 'laugh' ? 0.45 : 0));
    const silenceTarget = (lip.speakingNow || openTarget > 0.15) ? 0 : 1;

    l2dSmooth.mouthOpenY = lerp(l2dSmooth.mouthOpenY, openTarget, kLip);
    l2dSmooth.mouthFunnel = lerp(l2dSmooth.mouthFunnel, funnelTarget, kLip);
    l2dSmooth.mouthWiden = lerp(l2dSmooth.mouthWiden, widenTarget, kLip);
    l2dSmooth.silence = lerp(l2dSmooth.silence, silenceTarget, kLip);
    for (const k of ['a', 'i', 'u', 'e', 'o']) l2dSmooth[k] = lerp(l2dSmooth[k], lipT[k], kLip);
    for (const k of Object.keys(tgt)) {
      if (k in l2dSmooth) l2dSmooth[k] = lerp(l2dSmooth[k], tgt[k], kExp);
    }

    const set = (id, v) => { try { c.setParameterValueById(id, v); } catch {} };
    set('ParamEyeLOpen', l2dSmooth.eyeLOpen * blinkMul);
    set('ParamEyeROpen', l2dSmooth.eyeROpen * (emo === 'wink' ? 1 : blinkMul));
    set('ParamEyeBallX', l2dSmooth.eyeBallX);
    set('ParamEyeBallY', l2dSmooth.eyeBallY);
    set('ParamBrowLY', l2dSmooth.browLY);
    set('ParamBrowRY', l2dSmooth.browRY);
    set('ParamBrowLAngle', l2dSmooth.browLAngle);
    set('ParamBrowRAngle', l2dSmooth.browRAngle);
    set('ParamA', l2dSmooth.a); set('ParamI', l2dSmooth.i); set('ParamU', l2dSmooth.u); set('ParamE', l2dSmooth.e); set('ParamO', l2dSmooth.o);
    set('ParamAngleX', l2dSmooth.angleX); set('ParamAngleY', l2dSmooth.angleY); set('ParamAngleZ', l2dSmooth.angleZ);
    set('ParamBodyAngleX', l2dSmooth.bodyX); set('ParamBodyAngleY', l2dSmooth.bodyY); set('ParamBodyAngleZ', l2dSmooth.bodyZ);
    set('ParamBreath', 0.5 + Math.sin(t * 2.1) * 0.5);

    if (isDs) {
      set('Clothes1', l2dSmooth.clothes1);
      set('Clothes2', l2dSmooth.clothes2);
      set('Clothes3', l2dSmooth.clothes3);
      set('AngleX', l2dSmooth.angleX); set('AngleY', l2dSmooth.angleY); set('AngleZ', l2dSmooth.angleZ);
      set('PositionX', l2dSmooth.angleX * 0.65); set('PositionY', l2dSmooth.angleY * 0.55); set('PositionZ', l2dSmooth.angleZ * 0.72);
      set('ParamBrowLAngleSmoothing', l2dSmooth.browLAngle); set('ParamBrowRAngleSmoothing', l2dSmooth.browRAngle);
      set('EyeSmile', (l2dSmooth.eyeLSmile + l2dSmooth.eyeRSmile) * 0.5);
      set('LEyeSquint', l2dSmooth.eyeSquintL); set('REyeSquint', l2dSmooth.eyeSquintR);
      set('BrowInnerUp', l2dSmooth.browInnerUp);
      set('CheeckPuff', l2dSmooth.cheekPuff * mouthFree);
      set('ParamSilence', l2dSmooth.silence);
      set('ParamMouthOpenY', l2dSmooth.mouthOpenY);
      set('JawOpen', l2dSmooth.mouthOpenY);
      set('MouthFunnel', l2dSmooth.mouthFunnel);
      set('MouthPuckerWiden', l2dSmooth.mouthWiden);
      set('MouthX', l2dSmooth.mouthX * (0.35 + 0.65 * mouthFree));
      set('ParamMouthForm', l2dSmooth.mouthForm * (0.45 + 0.55 * mouthFree) + (lip.speakingNow ? (lip.ih + lip.ee - lip.ou - lip.oh) * 0.45 : 0));
      set('MouthSmile_L', Math.max(0, l2dSmooth.mouthSmileL * (0.45 + 0.55 * mouthFree)));
      set('MouthSmile_R', Math.max(0, l2dSmooth.mouthSmileR * (0.45 + 0.55 * mouthFree)));
      set('Mouthpucker', l2dSmooth.mouthPucker * mouthFree + (lip.speakingNow ? lip.ou * 0.72 : 0));
      set('LeanInput', l2dSmooth.leanInput);
      set('key1', l2dSmooth.key1); set('key2', l2dSmooth.key2); set('key3', l2dSmooth.key3);
      set('key4', l2dSmooth.key4); set('key5', l2dSmooth.key5); set('key6', l2dSmooth.key6);
      set('key7', l2dSmooth.key7); set('key8', l2dSmooth.key8); set('key9', l2dSmooth.key9); set('key13', l2dSmooth.key13);
    }
    layoutLive2dModel(extraZoom);
  });

  triggerEmotion('wink', 3200);
  triggerAction('wave');
}

// ── 舞台字幕与弹幕墙渲染 ──
let subtitleHideTimer = null;
let currentSubtitleText = '';
const activeStageDanmaku = [];

function showSubtitle(text, holdMs = 8500) {
  currentSubtitleText = String(text || '').trim();
  const el = $('hudSubtitle');
  if (!currentSubtitleText) {
    el.classList.remove('show');
    return;
  }
  el.textContent = currentSubtitleText;
  el.classList.add('show');
  clearTimeout(subtitleHideTimer);
  subtitleHideTimer = setTimeout(() => {
    el.classList.remove('show');
    currentSubtitleText = '';
  }, holdMs);
}

function appendStageDanmaku(ev) {
  if (!ev || ev.blocked) return;
  if (!['danmaku', 'gift', 'sc', 'guard', 'follow'].includes(ev.kind)) return;
  const wrap = $('hudDanmaku');
  const div = document.createElement('div');
  div.className = 'dmBubble ' + (ev.kind === 'gift' ? 'gift' : ev.kind === 'sc' ? 'sc' : ev.kind === 'guard' ? 'guard' : '');
  const name = document.createElement('span');
  name.className = 'dmName';
  name.textContent = ev.uname || '观众';
  const txt = document.createElement('span');
  txt.className = 'dmText';
  if (ev.kind === 'gift') txt.textContent = '送出了 ' + (ev.giftName || '礼物') + ' ×' + (ev.num || 1);
  else if (ev.kind === 'sc') txt.textContent = '[SC ¥' + (ev.price || 0) + '] ' + (ev.text || '');
  else if (ev.kind === 'guard') txt.textContent = '开通了 ' + (ev.guardName || '舰长') + '！';
  else if (ev.kind === 'follow') txt.textContent = '关注了直播间！';
  else txt.textContent = ev.text || '';
  div.append(name, txt);
  wrap.appendChild(div);
  activeStageDanmaku.push({ el: div, ev, label: (ev.uname || '观众') + '：' + txt.textContent, kind: ev.kind });
  while (activeStageDanmaku.length > 6) {
    const old = activeStageDanmaku.shift();
    old?.el?.remove();
  }
  setTimeout(() => {
    div.style.transition = 'opacity .5s';
    div.style.opacity = '0';
    setTimeout(() => {
      div.remove();
      const idx = activeStageDanmaku.findIndex((x) => x.el === div);
      if (idx >= 0) activeStageDanmaku.splice(idx, 1);
    }, 520);
  }, ev.kind === 'sc' || ev.kind === 'guard' ? 16000 : 10000);
}

function appendConsoleLog(kind, title, text, extraClass = '') {
  if (isOverlayMode) return;
  const log = $('dmLog');
  if (log.firstElementChild?.classList.contains('hint')) log.innerHTML = '';
  const item = document.createElement('div');
  item.className = 'dmLogItem ' + extraClass;
  const tag = document.createElement('span');
  tag.className = 'dmTag';
  tag.textContent = kind;
  const strong = document.createElement('b');
  strong.textContent = title ? (title + '：') : '';
  const body = document.createElement('span');
  body.textContent = text;
  item.append(tag, strong, body);
  log.appendChild(item);
  while (log.children.length > 100) log.removeChild(log.firstChild);
  log.scrollTop = log.scrollHeight;
}

function applyHudConfig(cfg) {
  if (!cfg) return;
  $('hudBadge').style.display = cfg.showBadge === false ? 'none' : 'flex';
  $('hudSubtitleWrap').style.display = cfg.showSubtitles === false ? 'none' : 'flex';
  $('hudDanmaku').style.display = cfg.showDanmaku === false ? 'none' : 'flex';
}

function applyAvatarConfig(cfg) {
  if (!cfg) return;
  if (cfg.style) l2dStyle = cfg.style;
  if (typeof cfg.flipX === 'boolean') l2dFlipX = cfg.flipX;
  if (typeof cfg.zoom === 'number') l2dZoom = cfg.zoom;
  layoutLive2dModel(0);
}

function updateBadgeLiveState(live, title, scene) {
  const sceneMap = { game: '🎮 游戏实况', watch: '🎬 陪看视频', chat: '💬 弹幕杂谈' };
  $('hudLiveTag').classList.toggle('on', Boolean(live));
  $('hudLiveDot').classList.toggle('live', Boolean(live));
  $('hudLiveWord').textContent = live ? 'LIVE' : 'STANDBY';
  if (title) $('hudTitleText').textContent = title;
  if (scene) $('hudSceneText').textContent = sceneMap[scene] || '🎮 游戏实况';
}

function updateStatsHud(stats) {
  if (!stats) return;
  const n = Number(stats.online || stats.watched || stats.popularity || 0);
  if (n > 0) {
    $('hudStatsText').style.display = 'inline';
    $('hudStatsText').textContent = (stats.online ? '👥 ' : '🔥 ') + n;
  }
}

// ── OBS 覆盖源模式：仅接管 BroadcastChannel + /ws/live-mirror 只读镜像 ──
if (isOverlayMode) {
  if (bc) {
    bc.onmessage = (e) => {
      const m = e.data || {};
      if (m.type === 'lip' && m.lip) {
        remoteLip = { ...m.lip, ts: performance.now() };
      } else if (m.type === 'clause_cue') {
        if (m.emotion) triggerEmotion(m.emotion, 6800);
        if (m.action) triggerAction(m.action);
      } else if (m.type === 'state') {
        avatarState.mode = m.state || 'idle';
        if (m.emotion) triggerEmotion(m.emotion, 6800);
        if (m.action) triggerAction(m.action);
      } else if (m.type === 'ai_text') {
        if (m.emotion) triggerEmotion(m.emotion, 7200);
        if (m.action) triggerAction(m.action);
        showSubtitle(m.text);
      } else if (m.type === 'danmaku' && m.event) {
        appendStageDanmaku(m.event);
        if (m.event.kind === 'gift' || m.event.kind === 'sc' || m.event.kind === 'guard') {
          triggerEmotion('excited', 4500);
          triggerAction('cheer');
        }
      } else if (m.type === 'avatar_config') {
        applyAvatarConfig(m.avatarConfig);
      } else if (m.type === 'hud_config') {
        applyHudConfig(m.hudConfig);
      } else if (m.type === 'live_state') {
        updateBadgeLiveState(m.live, m.title, m.scene);
      } else if (m.type === 'stats') {
        updateStatsHud(m.stats);
      }
    };
    bc.postMessage({ type: 'overlay_hello' });
  }

  function connectMirrorWs() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = overlayTokenParam ? ('?ot=' + encodeURIComponent(overlayTokenParam)) : '';
    const mws = new WebSocket(proto + '//' + location.host + '/ws/live-mirror' + qs);
    mws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === 'mirror_snapshot') {
        updateBadgeLiveState(m.live, m.title, m.scene);
        applyAvatarConfig(m.avatarConfig);
        applyHudConfig(m.hudConfig);
        updateStatsHud(m.stats);
        if (m.lastSubtitle) showSubtitle(m.lastSubtitle, 5000);
      } else if (m.type === 'lip' && m.lip) {
        remoteLip = { ...m.lip, ts: performance.now() };
      } else if (m.type === 'clause_cue') {
        setTimeout(() => {
          if (m.emotion) triggerEmotion(m.emotion, 6800);
          if (m.action) triggerAction(m.action);
        }, Number(m.delayMs || 0));
      } else if (m.type === 'state') {
        avatarState.mode = m.state || 'idle';
        if (m.emotion) triggerEmotion(m.emotion, 6800);
        if (m.action) triggerAction(m.action);
      } else if (m.type === 'ai_text') {
        if (m.emotion) triggerEmotion(m.emotion, 7200);
        if (m.action) triggerAction(m.action);
        showSubtitle(m.text);
      } else if (m.type === 'danmaku' && m.event) {
        appendStageDanmaku(m.event);
      } else if (m.type === 'avatar_config') {
        applyAvatarConfig(m.avatarConfig);
      } else if (m.type === 'hud_config') {
        applyHudConfig(m.hudConfig);
      } else if (m.type === 'live_state') {
        updateBadgeLiveState(m.live, m.title, m.scene);
      } else if (m.type === 'stats') {
        updateStatsHud(m.stats);
      }
    };
    mws.onclose = () => setTimeout(connectMirrorWs, 2500);
  }

  window.addEventListener('resize', resizePixiToBox);
  initLive2d().catch((e) => console.error('[overlay-l2d]', e));
  connectMirrorWs();
}

// ── 主演播台模式逻辑 ──
if (!isOverlayMode) {
  // 1. 主播浮窗拖拽与尺寸
  const avatarBox = $('avatarBox');
  const stageBox = $('stageBox');
  function applyAvatarBoxSize() {
    avatarBox.style.width = l2dSizePct + '%';
    avatarBox.style.height = Math.min(92, Math.round(l2dSizePct * 2.02)) + '%';
    $('valSize').textContent = l2dSizePct + '%';
    requestAnimationFrame(resizePixiToBox);
  }
  applyAvatarBoxSize();
  $('rngSize').value = String(l2dSizePct);
  $('rngZoom').value = l2dZoom.toFixed(2);
  $('valZoom').textContent = l2dZoom.toFixed(2);
  document.querySelectorAll('.styleBtn').forEach((b) => b.classList.toggle('pillActive', b.dataset.style === l2dStyle));

  let dragging = false, dragStartX = 0, dragStartY = 0, boxStartLeft = 0, boxStartTop = 0;
  avatarBox.addEventListener('pointerdown', (e) => {
    dragging = true;
    avatarDragMoved = false;
    const sr = stageBox.getBoundingClientRect();
    const br = avatarBox.getBoundingClientRect();
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    boxStartLeft = br.left - sr.left;
    boxStartTop = br.top - sr.top;
    avatarBox.style.right = 'auto';
    avatarBox.style.bottom = 'auto';
    avatarBox.style.left = (boxStartLeft / sr.width * 100).toFixed(2) + '%';
    avatarBox.style.top = (boxStartTop / sr.height * 100).toFixed(2) + '%';
    avatarBox.classList.add('dragging');
    avatarBox.setPointerCapture(e.pointerId);
  });
  avatarBox.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    if (Math.hypot(dx, dy) > 4) avatarDragMoved = true;
    const sr = stageBox.getBoundingClientRect();
    const br = avatarBox.getBoundingClientRect();
    const nextL = Math.max(-br.width * 0.25, Math.min(sr.width - br.width * 0.75, boxStartLeft + dx));
    const nextT = Math.max(-br.height * 0.15, Math.min(sr.height - br.height * 0.75, boxStartTop + dy));
    avatarBox.style.left = (nextL / sr.width * 100).toFixed(2) + '%';
    avatarBox.style.top = (nextT / sr.height * 100).toFixed(2) + '%';
  });
  const endDrag = () => { dragging = false; avatarBox.classList.remove('dragging'); };
  avatarBox.addEventListener('pointerup', endDrag);
  avatarBox.addEventListener('pointercancel', endDrag);

  window.addEventListener('resize', resizePixiToBox);
  new ResizeObserver(() => resizePixiToBox()).observe(avatarBox);

  function currentAvatarConfig() {
    return { style: l2dStyle, flipX: l2dFlipX, zoom: l2dZoom };
  }
  function currentHudConfig() {
    return {
      showBadge: $('chkHudBadge').checked,
      showSubtitles: $('chkHudSub').checked,
      showDanmaku: $('chkHudDm').checked,
    };
  }
  function syncConfigsToMirrors() {
    const avatarConfig = currentAvatarConfig();
    const hudConfig = currentHudConfig();
    applyHudConfig(hudConfig);
    bc?.postMessage({ type: 'avatar_config', avatarConfig });
    bc?.postMessage({ type: 'hud_config', hudConfig });
    bc?.postMessage({ type: 'live_state', live: isLive, title: $('inpTitle').value.trim(), scene: getSelectedScene() });
    if (ws?.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: 'mirror_sync', avatarConfig, hudConfig })); } catch {}
    }
  }
  syncManualCueToMirrors = function (emotion, action) {
    bc?.postMessage({ type: 'clause_cue', emotion, action });
    if (ws?.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: 'mirror_sync', manualCue: { emotion, action } })); } catch {}
    }
  };
  if (bc) {
    bc.onmessage = (e) => {
      if (e.data?.type === 'overlay_hello') syncConfigsToMirrors();
    };
  }

  // 2. 右侧栏 Tab 切换与控件绑定
  document.querySelectorAll('.sideTab').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.sideTab').forEach((b) => b.classList.remove('active'));
      document.querySelectorAll('.pane').forEach((p) => p.classList.remove('active'));
      btn.classList.add('active');
      $(btn.dataset.pane).classList.add('active');
    });
  });

  function getSelectedScene() {
    return document.querySelector('.sceneBtn.pillActive')?.dataset.scene || 'game';
  }
  function getSelectedPace() {
    return document.querySelector('.paceBtn.pillActive')?.dataset.pace || 'normal';
  }

  function pushConfigUpdate() {
    const payload = {
      type: 'update_config',
      title: $('inpTitle').value.trim() || '小鲸鲸的 AI 虚拟主播直播间',
      scene: getSelectedScene(),
      pace: getSelectedPace(),
      topicHint: $('inpTopicHint').value.trim(),
      micEnabled: $('chkMic').checked,
      commentaryEnabled: $('chkAutoComment').checked,
    };
    updateBadgeLiveState(isLive, payload.title, payload.scene);
    bc?.postMessage({ type: 'live_state', live: isLive, title: payload.title, scene: payload.scene });
    if (ws?.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify(payload)); } catch {}
    }
  }

  document.querySelectorAll('.sceneBtn').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.sceneBtn').forEach((x) => x.classList.remove('pillActive'));
    b.classList.add('pillActive');
    pushConfigUpdate();
  }));
  document.querySelectorAll('.paceBtn').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.paceBtn').forEach((x) => x.classList.remove('pillActive'));
    b.classList.add('pillActive');
    pushConfigUpdate();
  }));
  $('inpTitle').addEventListener('change', pushConfigUpdate);
  $('inpTopicHint').addEventListener('change', pushConfigUpdate);
  $('chkAutoComment').addEventListener('change', pushConfigUpdate);

  $('chkPreviewAudio').addEventListener('change', () => {
    $('screenVideo').muted = !$('chkPreviewAudio').checked;
  });

  $('chkMic').addEventListener('change', async () => {
    if ($('chkMic').checked) {
      try {
        await startMicCapture();
        toast('🎤 已开启麦克风插话（双人连麦模式）');
      } catch (err) {
        $('chkMic').checked = false;
        toast('麦克风开启失败: ' + (err?.message || err));
      }
    } else {
      stopMicCapture();
      toast('🎙️ 已切回纯单人主播模式');
    }
    pushConfigUpdate();
  });

  // 造型/镜像/大小/景别
  document.querySelectorAll('.styleBtn').forEach((b) => b.addEventListener('click', () => {
    l2dStyle = b.dataset.style;
    localStorage.setItem('pet_live_style', l2dStyle);
    document.querySelectorAll('.styleBtn').forEach((x) => x.classList.toggle('pillActive', x === b));
    layoutLive2dModel(0);
    syncConfigsToMirrors();
  }));
  $('btnFlipX').addEventListener('click', () => {
    l2dFlipX = !l2dFlipX;
    localStorage.setItem('pet_live_flipx', l2dFlipX ? '1' : '0');
    layoutLive2dModel(0);
    syncConfigsToMirrors();
  });
  $('btnResetPos').addEventListener('click', () => {
    avatarBox.style.left = 'auto';
    avatarBox.style.top = 'auto';
    avatarBox.style.right = '1.5%';
    avatarBox.style.bottom = '0';
  });
  $('rngSize').addEventListener('input', () => {
    l2dSizePct = Number($('rngSize').value);
    localStorage.setItem('pet_live_size', String(l2dSizePct));
    applyAvatarBoxSize();
  });
  $('rngZoom').addEventListener('input', () => {
    l2dZoom = Number($('rngZoom').value);
    localStorage.setItem('pet_live_zoom', l2dZoom.toFixed(2));
    $('valZoom').textContent = l2dZoom.toFixed(2);
    layoutLive2dModel(0);
    syncConfigsToMirrors();
  });
  document.querySelectorAll('.cueBtn').forEach((b) => b.addEventListener('click', () => {
    triggerEmotion(b.dataset.emo, 4200);
    triggerAction(b.dataset.act);
    syncManualCueToMirrors(b.dataset.emo, b.dataset.act);
  }));
  ['chkHudBadge', 'chkHudSub', 'chkHudDm'].forEach((id) => $(id).addEventListener('change', syncConfigsToMirrors));

  // 3. 共享屏幕 + 通道 2 独立屏幕音轨采集 + 关键帧智能采样
  function downsampleToPcm16k(float32, inputRate) {
    const ratio = inputRate / 16000;
    const outLen = Math.max(1, Math.floor(float32.length / ratio));
    const pcm = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const idx = Math.min(float32.length - 1, Math.floor(i * ratio));
      const s = Math.max(-1, Math.min(1, float32[idx]));
      pcm[i] = s < 0 ? s * 32768 : s * 32767;
    }
    return pcm;
  }

  function sendTaggedPcm(channelByte, int16Arr) {
    if (!ws || ws.readyState !== WebSocket.OPEN || !isLive || !int16Arr.length) return;
    const out = new Uint8Array(1 + int16Arr.byteLength);
    out[0] = channelByte;
    out.set(new Uint8Array(int16Arr.buffer, int16Arr.byteOffset, int16Arr.byteLength), 1);
    try { ws.send(out); } catch {}
  }

  function ensureCaptureCtx() {
    if (!captureCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      captureCtx = new AC();
    }
    if (captureCtx.state === 'suspended') captureCtx.resume().catch(() => {});
  }

  async function startMicCapture() {
    if (micStream) return;
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
    ensureCaptureCtx();
    const src = captureCtx.createMediaStreamSource(micStream);
    const proc = captureCtx.createScriptProcessor(4096, 1, 1);
    const silentGain = captureCtx.createGain();
    silentGain.gain.value = 0;
    proc.onaudioprocess = (e) => {
      if (!$('chkMic').checked || !isLive) return;
      const pcm = downsampleToPcm16k(e.inputBuffer.getChannelData(0), captureCtx.sampleRate);
      sendTaggedPcm(1, pcm);
    };
    src.connect(proc);
    proc.connect(silentGain);
    silentGain.connect(captureCtx.destination);
    micAudioNode = { src, proc, silentGain };

    // 同步接入录制混音总线
    if (playCtx && recAudioDest) {
      try {
        recMicSource = playCtx.createMediaStreamSource(micStream);
        recMicSource.connect(recAudioDest);
      } catch {}
    }
  }

  function stopMicCapture() {
    if (micAudioNode) {
      try { micAudioNode.src.disconnect(); micAudioNode.proc.disconnect(); micAudioNode.silentGain.disconnect(); } catch {}
      micAudioNode = null;
    }
    if (recMicSource) { try { recMicSource.disconnect(); } catch {} recMicSource = null; }
    if (micStream) {
      micStream.getTracks().forEach((t) => t.stop());
      micStream = null;
    }
  }

  const diffCanvas = document.createElement('canvas');
  diffCanvas.width = 16; diffCanvas.height = 9;
  const diffCtx = diffCanvas.getContext('2d', { willReadFrequently: true });
  const snapCanvas = document.createElement('canvas');
  const snapCtx = snapCanvas.getContext('2d');

  function captureAndSendScreenFrame(force = false) {
    if (!screenStream || !isLive || !ws || ws.readyState !== WebSocket.OPEN) return;
    const vid = $('screenVideo');
    if (vid.readyState < 2 || !vid.videoWidth || !vid.videoHeight) return;

    diffCtx.drawImage(vid, 0, 0, 16, 9);
    const pixels = diffCtx.getImageData(0, 0, 16, 9).data;
    const luma = new Uint8Array(144);
    for (let i = 0; i < 144; i++) {
      luma[i] = Math.round(pixels[i * 4] * 0.299 + pixels[i * 4 + 1] * 0.587 + pixels[i * 4 + 2] * 0.114);
    }
    let changeScore = 1;
    if (prevLumaGrid) {
      let diff = 0;
      for (let i = 0; i < 144; i++) diff += Math.abs(luma[i] - prevLumaGrid[i]);
      changeScore = Math.min(1, diff / (144 * 255));
    }
    const now = Date.now();
    if (!force && changeScore < 0.04 && now - lastFrameSentAt < 9500) return;

    prevLumaGrid = luma;
    lastFrameSentAt = now;
    const maxW = 1024;
    const scale = Math.min(1, maxW / vid.videoWidth);
    const cw = Math.max(320, Math.round(vid.videoWidth * scale));
    const ch = Math.max(180, Math.round(vid.videoHeight * scale));
    if (snapCanvas.width !== cw || snapCanvas.height !== ch) {
      snapCanvas.width = cw;
      snapCanvas.height = ch;
    }
    snapCtx.drawImage(vid, 0, 0, cw, ch);
    const dataUrl = snapCanvas.toDataURL('image/jpeg', 0.76);
    const b64 = dataUrl.split(',')[1] || '';
    if (!b64) return;
    try {
      ws.send(JSON.stringify({
        type: 'frame',
        data: b64,
        width: cw,
        height: ch,
        changeScore: Number(changeScore.toFixed(4)),
        label: getSelectedScene() === 'watch' ? '直播共享视频画面' : '直播共享游戏画面',
        force,
      }));
    } catch {}
  }

  async function toggleScreenShare() {
    if (screenStream) {
      stopScreenShare();
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
        audio: true,
      });
      screenStream = stream;
      const vid = $('screenVideo');
      vid.srcObject = stream;
      vid.muted = !$('chkPreviewAudio').checked;
      vid.classList.add('active');
      await vid.play().catch(() => {});

      const vTrack = stream.getVideoTracks()[0];
      const surface = vTrack?.getSettings?.().displaySurface || 'unknown';
      vTrack.onended = () => stopScreenShare();

      if (ws?.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'screen_surface', surface }));
      }

      // 通道 2：屏幕独立音轨（用于后台听译台词 + 本地实况录制混音）
      const aTracks = stream.getAudioTracks();
      if (aTracks.length > 0) {
        ensureCaptureCtx();
        const aStream = new MediaStream([aTracks[0]]);
        const src = captureCtx.createMediaStreamSource(aStream);
        const proc = captureCtx.createScriptProcessor(4096, 1, 1);
        const silentGain = captureCtx.createGain();
        silentGain.gain.value = 0;
        proc.onaudioprocess = (e) => {
          if (!isLive) return;
          const pcm = downsampleToPcm16k(e.inputBuffer.getChannelData(0), captureCtx.sampleRate);
          sendTaggedPcm(2, pcm);
        };
        src.connect(proc);
        proc.connect(silentGain);
        silentGain.connect(captureCtx.destination);
        screenAudioNode = { src, proc, silentGain };

        ensurePlayAudio();
        try {
          recScreenSource = playCtx.createMediaStreamSource(aStream);
          recScreenSource.connect(recAudioDest);
        } catch {}
      }

      $('screenDot').className = 'dot ok';
      $('screenStatusText').textContent = aTracks.length ? '画面+音轨已共享' : '画面已共享(无音频)';
      $('btnShareScreen').textContent = '⏹️ 停止共享画面';
      prevLumaGrid = null;
      lastFrameSentAt = 0;
      frameSamplerTimer = setInterval(() => captureAndSendScreenFrame(false), 1200);
      setTimeout(() => captureAndSendScreenFrame(true), 400);
      toast(aTracks.length ? '🖥️ 共享画面与独立音轨就绪！' : '🖥️ 画面已共享（未勾选音频，小鲸鲸仅看画面解说）');
    } catch (err) {
      if (err?.name !== 'NotAllowedError') toast('共享画面失败: ' + (err?.message || err));
    }
  }

  function stopScreenShare() {
    if (frameSamplerTimer) { clearInterval(frameSamplerTimer); frameSamplerTimer = null; }
    if (screenAudioNode) {
      try { screenAudioNode.src.disconnect(); screenAudioNode.proc.disconnect(); screenAudioNode.silentGain.disconnect(); } catch {}
      screenAudioNode = null;
    }
    if (recScreenSource) { try { recScreenSource.disconnect(); } catch {} recScreenSource = null; }
    if (screenStream) {
      screenStream.getTracks().forEach((t) => t.stop());
      screenStream = null;
    }
    const vid = $('screenVideo');
    vid.srcObject = null;
    vid.classList.remove('active');
    $('screenDot').className = 'dot';
    $('screenStatusText').textContent = '未共享画面';
    $('btnShareScreen').textContent = '🖥️ 共享游戏/视频画面';
    $('hudScreenCap').classList.remove('show');
    if (ws?.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: 'screen_stopped' })); } catch {}
    }
  }
  $('btnShareScreen').addEventListener('click', toggleScreenShare);

  // 4. 本地一键录制合成实况视频（共享画面 + 60fps Live2D + 字幕弹幕 + 混音）
  let mediaRecorder = null;
  let recChunks = [];
  let recRaf = 0;
  let recCanvas = null;
  let recCtx = null;
  let recStartAt = 0;
  let recTickTimer = null;

  function drawCompositeFrame() {
    if (!mediaRecorder || mediaRecorder.state !== 'recording') return;
    const W = recCanvas.width, H = recCanvas.height;
    // 背景
    const grad = recCtx.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, '#081022');
    grad.addColorStop(1, '#0c1730');
    recCtx.fillStyle = grad;
    recCtx.fillRect(0, 0, W, H);

    // 共享画面（16:9 居中保持比例）
    const vid = $('screenVideo');
    if (screenStream && vid.readyState >= 2 && vid.videoWidth > 0) {
      const vw = vid.videoWidth, vh = vid.videoHeight;
      const s = Math.min(W / vw, H / vh);
      const dw = vw * s, dh = vh * s;
      recCtx.drawImage(vid, (W - dw) / 2, (H - dh) / 2, dw, dh);
    }

    // 60fps Live2D 虚拟主播（按舞台相对位置合成）
    const sr = stageBox.getBoundingClientRect();
    const ar = avatarBox.getBoundingClientRect();
    const l2d = $('l2dCanvas');
    if (sr.width > 0 && sr.height > 0 && l2d.width > 0) {
      const ax = ((ar.left - sr.left) / sr.width) * W;
      const ay = ((ar.top - sr.top) / sr.height) * H;
      const aw = (ar.width / sr.width) * W;
      const ah = (ar.height / sr.height) * H;
      try { recCtx.drawImage(l2d, ax, ay, aw, ah); } catch {}
    }

    // 直播角标
    if ($('chkHudBadge').checked) {
      recCtx.save();
      recCtx.fillStyle = 'rgba(7,12,24,0.74)';
      recCtx.beginPath();
      recCtx.roundRect(18, 18, 360, 34, 17);
      recCtx.fill();
      recCtx.fillStyle = isLive ? '#ff4769' : '#94a3b8';
      recCtx.beginPath(); recCtx.arc(36, 35, 5, 0, Math.PI * 2); recCtx.fill();
      recCtx.fillStyle = '#f8fafc';
      recCtx.font = 'bold 15px -apple-system,PingFang SC,sans-serif';
      recCtx.fillText((isLive ? 'LIVE  ' : 'REC  ') + ($('inpTitle').value.trim() || '小鲸鲸直播间').slice(0, 20), 48, 40);
      recCtx.restore();
    }

    // 实时弹幕气泡
    if ($('chkHudDm').checked && activeStageDanmaku.length) {
      recCtx.save();
      recCtx.font = '600 15px -apple-system,PingFang SC,sans-serif';
      let y = H - 96;
      for (let i = activeStageDanmaku.length - 1; i >= 0; i--) {
        const d = activeStageDanmaku[i];
        const txt = d.label.slice(0, 32);
        const tw = Math.min(460, recCtx.measureText(txt).width + 24);
        recCtx.fillStyle = d.kind === 'gift' ? 'rgba(217,119,6,0.82)' : d.kind === 'sc' ? 'rgba(219,39,119,0.84)' : 'rgba(9,14,27,0.72)';
        recCtx.beginPath();
        recCtx.roundRect(18, y - 26, tw, 30, 12);
        recCtx.fill();
        recCtx.fillStyle = '#fff';
        recCtx.fillText(txt, 30, y - 6);
        y -= 36;
      }
      recCtx.restore();
    }

    // 底部实时字幕条
    if ($('chkHudSub').checked && currentSubtitleText) {
      recCtx.save();
      recCtx.font = 'bold 22px -apple-system,PingFang SC,sans-serif';
      const txt = currentSubtitleText.slice(0, 38);
      const tw = Math.min(W - 80, recCtx.measureText(txt).width + 38);
      const bx = (W - tw) / 2;
      const by = H - 56;
      recCtx.fillStyle = 'rgba(7,11,22,0.82)';
      recCtx.beginPath();
      recCtx.roundRect(bx, by, tw, 40, 14);
      recCtx.fill();
      recCtx.fillStyle = '#ffffff';
      recCtx.textAlign = 'center';
      recCtx.fillText(txt, W / 2, by + 27);
      recCtx.restore();
    }

    recRaf = requestAnimationFrame(drawCompositeFrame);
  }

  function toggleRecording() {
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      mediaRecorder.stop();
      return;
    }
    ensurePlayAudio();
    recCanvas = document.createElement('canvas');
    recCanvas.width = 1280;
    recCanvas.height = 720;
    recCtx = recCanvas.getContext('2d');
    const vidStream = recCanvas.captureStream(30);
    const tracks = [...vidStream.getVideoTracks()];
    if (recAudioDest?.stream) tracks.push(...recAudioDest.stream.getAudioTracks());
    const mixed = new MediaStream(tracks);
    const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
      ? 'video/webm;codecs=vp9,opus'
      : (MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus') ? 'video/webm;codecs=vp8,opus' : 'video/webm');
    recChunks = [];
    mediaRecorder = new MediaRecorder(mixed, { mimeType: mime, videoBitsPerSecond: 4500000 });
    mediaRecorder.ondataavailable = (e) => { if (e.data?.size > 0) recChunks.push(e.data); };
    mediaRecorder.onstop = () => {
      cancelAnimationFrame(recRaf);
      clearInterval(recTickTimer);
      $('btnRecord').innerHTML = '⏺️ 录制实况视频';
      const blob = new Blob(recChunks, { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
      a.href = url;
      a.download = 'xiaojingjing-live-' + stamp + '.webm';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 15000);
      toast('🎬 实况录像已保存到本地下载目录！');
    };
    mediaRecorder.start(1000);
    recStartAt = Date.now();
    recRaf = requestAnimationFrame(drawCompositeFrame);
    recTickTimer = setInterval(() => {
      const s = Math.floor((Date.now() - recStartAt) / 1000);
      const mm = String(Math.floor(s / 60)).padStart(2, '0');
      const ss = String(s % 60).padStart(2, '0');
      $('btnRecord').innerHTML = '<span class="recDot"></span>停止录制 ' + mm + ':' + ss;
    }, 500);
    $('btnRecord').innerHTML = '<span class="recDot"></span>停止录制 00:00';
    toast('⏺️ 已开始本地合成录制（画面 + 小鲸鲸 + 字幕 + 混音）');
  }
  $('btnRecord').addEventListener('click', toggleRecording);

  // 5. OBS 绿幕独立窗 + 透明 URL + 纯净全屏
  function openObsGreenPopup(withHud = true) {
    const u = '/live?mode=overlay&bg=green&hud=' + (withHud ? '1' : '0');
    const w = window.open(u, 'dsh_vtuber_obs_green', 'width=640,height=720,menubar=no,toolbar=no,location=no,status=no');
    if (!w) toast('浏览器拦截了弹窗，请允许本站点弹出窗口');
    else setTimeout(syncConfigsToMirrors, 900);
  }
  $('btnPopupObs').addEventListener('click', () => openObsGreenPopup(true));
  $('btnPopupGreen').addEventListener('click', () => openObsGreenPopup(true));
  $('btnPopupGreenPure').addEventListener('click', () => openObsGreenPopup(false));

  function renderObsUrl() {
    const base = location.origin + '/live?mode=overlay&bg=transparent&hud=1&ot=' + encodeURIComponent(cachedOverlayToken || '');
    $('obsUrlBox').textContent = base;
  }
  $('btnCopyObsUrl').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('obsUrlBox').textContent);
      toast('📋 已复制 OBS 透明浏览器源 URL');
    } catch {
      toast('复制失败，请手动选中复制');
    }
  });
  $('btnRotateObsTok').addEventListener('click', async () => {
    const r = await fetch('/api/live/overlay-token/rotate', { method: 'POST' }).then((x) => x.json()).catch(() => null);
    if (r?.ok && r.overlayToken) {
      cachedOverlayToken = r.overlayToken;
      renderObsUrl();
      toast('🔄 OBS 只读 Token 已刷新，旧链接已失效');
    }
  });

  function toggleZen(force) {
    const next = typeof force === 'boolean' ? force : !document.body.classList.contains('zen');
    document.body.classList.toggle('zen', next);
    setTimeout(resizePixiToBox, 60);
  }
  $('btnZen').addEventListener('click', () => toggleZen());
  $('zenExitBtn').addEventListener('click', () => toggleZen(false));
  window.addEventListener('keydown', (e) => {
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if (e.key === 'f' || e.key === 'F') toggleZen();
    if (e.key === 'Escape' && document.body.classList.contains('zen')) toggleZen(false);
  });

  // 6. WebSocket /ws/live 与开播控台
  function setLiveUi(active) {
    isLive = Boolean(active);
    $('liveDot').className = active ? 'dot live' : 'dot';
    $('liveStatusText').textContent = active ? '正在直播' : '演播台待机';
    $('btnToggleLive').textContent = active ? '⏹️ 结束直播' : '🔴 开始直播';
    $('btnToggleLive').classList.toggle('active', active);
    $('btnCueNow').disabled = !active;
    updateBadgeLiveState(active, $('inpTitle').value.trim(), getSelectedScene());
    bc?.postMessage({ type: 'live_state', live: active, title: $('inpTitle').value.trim(), scene: getSelectedScene() });
    clearInterval(uptimeTimer);
    if (active) {
      liveStartedAt = Date.now();
      uptimeTimer = setInterval(() => {
        const s = Math.floor((Date.now() - liveStartedAt) / 1000);
        const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
        $('uptimeBadge').textContent = (hh ? String(hh).padStart(2, '0') + ':' : '') + String(mm).padStart(2, '0') + ':' + String(ss).padStart(2, '0');
      }, 1000);
    } else {
      $('uptimeBadge').textContent = '00:00';
      clearPlaybackAudio();
    }
  }

  function updateRoomUi(st) {
    const connected = st?.state === 'connected';
    const info = st?.roomInfo;
    $('roomDot').className = connected ? 'dot ok' : (st?.state === 'connecting' || st?.state === 'reconnecting' ? 'dot warn' : 'dot');
    $('roomStatusText').textContent = connected && info
      ? ('弹幕 #' + info.roomId)
      : (st?.state === 'connecting' ? '连接弹幕中…' : (st?.state === 'reconnecting' ? '弹幕重连中…' : '弹幕未连接'));
    $('roomMetaPill').textContent = connected && info ? ((info.uname || '直播间') + ' · #' + info.roomId) : '未连接';
    $('btnDisconnectRoom').style.display = connected ? 'inline-block' : 'none';
    if (st?.stats) updateStatsHud(st.stats);
  }

  function connectStudioWs() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(proto + '//' + location.host + '/ws/live');
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      syncConfigsToMirrors();
    };
    ws.onmessage = (e) => {
      if (e.data instanceof ArrayBuffer) {
        enqueuePcm24k(e.data);
        return;
      }
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === 'hello') {
        if (m.overlayToken) { cachedOverlayToken = m.overlayToken; renderObsUrl(); }
        if (m.room?.roomInfo) {
          $('inpRoomId').value = String(m.room.roomInfo.roomId);
          updateRoomUi({ state: m.room.connected ? 'connected' : 'disconnected', ...m.room });
        }
        if (m.live) setLiveUi(true);
      } else if (m.type === 'started') {
        setLiveUi(true);
        if (screenStream) setTimeout(() => captureAndSendScreenFrame(true), 350);
        toast('🔴 已开播！小鲸鲸正在向直播间问好');
      } else if (m.type === 'stopped') {
        setLiveUi(false);
        toast('⏹️ 已结束本场直播');
      } else if (m.type === 'error') {
        toast('⚠️ ' + (m.error || '发生错误'), 4000);
      } else if (m.type === 'clear_audio') {
        clearPlaybackAudio();
      } else if (m.type === 'snap_now') {
        captureAndSendScreenFrame(true);
      } else if (m.type === 'state') {
        avatarState.mode = m.state || 'idle';
        if (m.emotion) triggerEmotion(m.emotion, 6800);
        if (m.action) triggerAction(m.action);
        bc?.postMessage({ type: 'state', state: m.state, emotion: m.emotion, action: m.action });
      } else if (m.type === 'clause_cue') {
        setTimeout(() => {
          if (m.emotion) triggerEmotion(m.emotion, 6800);
          if (m.action) triggerAction(m.action);
          bc?.postMessage({ type: 'clause_cue', emotion: m.emotion, action: m.action });
        }, Number(m.delayMs || 0));
      } else if (m.type === 'ai_text') {
        if (m.emotion) triggerEmotion(m.emotion, 7200);
        if (m.action) triggerAction(m.action);
        showSubtitle(m.text);
        bc?.postMessage({ type: 'ai_text', text: m.text, emotion: m.emotion, action: m.action });
        appendConsoleLog('🐳 主播', '小鲸鲸', m.text, 'ai');
      } else if (m.type === 'screen_caption') {
        const cap = $('hudScreenCap');
        cap.textContent = '🎧 屏幕台词：' + String(m.text || '').slice(0, 48);
        cap.classList.add('show');
        clearTimeout(cap._t);
        cap._t = setTimeout(() => cap.classList.remove('show'), 7000);
      } else if (m.type === 'room_status') {
        updateRoomUi(m);
      } else if (m.type === 'room_connected') {
        toast('✅ 已接通 B 站直播间 #' + m.roomInfo?.roomId + ' 实时弹幕！');
      } else if (m.type === 'room_error') {
        toast('⚠️ 弹幕连接失败：' + (m.error || '未知错误'), 4200);
      } else if (m.type === 'stats') {
        updateStatsHud(m.stats);
        bc?.postMessage({ type: 'stats', stats: m.stats });
      } else if (m.type === 'danmaku' && m.event) {
        const ev = m.event;
        if (!ev.blocked) {
          appendStageDanmaku(ev);
          bc?.postMessage({ type: 'danmaku', event: ev });
          if (ev.kind === 'gift' || ev.kind === 'sc' || ev.kind === 'guard') {
            triggerEmotion('excited', 4800);
            triggerAction('cheer');
          }
        }
        if (ev.kind === 'danmaku') {
          appendConsoleLog(ev.blocked ? '🛡️ 拦截' : (ev.mock ? '🧪 模拟' : '💬 弹幕'), ev.uname, ev.text + (ev.blocked ? ' [' + (ev.flags || []).join(',') + ']' : ''), ev.blocked ? 'blocked' : '');
        } else if (ev.kind === 'gift') {
          appendConsoleLog('🎁 礼物', ev.uname, '送出 ' + ev.giftName + ' ×' + ev.num, 'gift');
        } else if (ev.kind === 'sc') {
          appendConsoleLog('💎 SC ¥' + ev.price, ev.uname, ev.text, ev.blocked ? 'blocked' : 'sc');
        } else if (ev.kind === 'guard') {
          appendConsoleLog('⚓ 舰长', ev.uname, '开通了 ' + ev.guardName, 'gift');
        } else if (ev.kind === 'enter' || ev.kind === 'follow') {
          appendConsoleLog(ev.kind === 'follow' ? '⭐ 关注' : '👋 进房', ev.uname, ev.kind === 'follow' ? '关注了直播间' : '进入直播间');
        }
      }
    };
    ws.onclose = () => {
      if (isLive) setLiveUi(false);
      setTimeout(connectStudioWs, 2500);
    };
  }

  $('btnToggleLive').addEventListener('click', () => {
    ensurePlayAudio();
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      toast('正在连接演播台服务，请稍候…');
      return;
    }
    if (isLive) {
      ws.send(JSON.stringify({ type: 'stop' }));
      return;
    }
    ws.send(JSON.stringify({
      type: 'start',
      title: $('inpTitle').value.trim() || '小鲸鲸的 AI 虚拟主播直播间',
      scene: getSelectedScene(),
      pace: getSelectedPace(),
      topicHint: $('inpTopicHint').value.trim(),
      micEnabled: $('chkMic').checked,
      commentaryEnabled: $('chkAutoComment').checked,
    }));
  });

  $('btnCueNow').addEventListener('click', () => {
    if (!isLive || ws?.readyState !== WebSocket.OPEN) return;
    captureAndSendScreenFrame(true);
    ws.send(JSON.stringify({ type: 'trigger_commentary' }));
    toast('👀 已提醒小鲸鲸立刻看画面点评！');
  });

  function sendDirectorCue() {
    const text = $('inpCue').value.trim();
    if (!text) return;
    if (!isLive || ws?.readyState !== WebSocket.OPEN) {
      toast('请先点「开始直播」再发导播耳返');
      return;
    }
    ws.send(JSON.stringify({ type: 'director_cue', text, withScreen: Boolean(screenStream) }));
    appendConsoleLog('🎧 耳返', '导播', text);
    $('inpCue').value = '';
  }
  $('btnSendCue').addEventListener('click', sendDirectorCue);
  $('inpCue').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendDirectorCue(); });

  // B 站直播间弹幕控制与演练按钮
  $('btnConnectRoom').addEventListener('click', () => {
    const rid = $('inpRoomId').value.replace(/[^\\d]/g, '').trim();
    if (!rid) { toast('请先输入数字直播间号'); return; }
    if (ws?.readyState !== WebSocket.OPEN) { toast('演播台未连线'); return; }
    ws.send(JSON.stringify({ type: 'connect_room', roomId: rid }));
  });
  $('btnDisconnectRoom').addEventListener('click', () => {
    ws?.send(JSON.stringify({ type: 'disconnect_room' }));
  });
  $('btnClearLog').addEventListener('click', () => { $('dmLog').innerHTML = ''; });

  function sendMockDanmaku() {
    const text = $('inpMockDm').value.trim();
    if (!text) return;
    ws?.send(JSON.stringify({ type: 'mock_danmaku', kind: 'danmaku', uname: '热心水友', text }));
    $('inpMockDm').value = '';
  }
  $('btnMockDm').addEventListener('click', sendMockDanmaku);
  $('inpMockDm').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendMockDanmaku(); });
  $('btnMockGift').addEventListener('click', () => {
    ws?.send(JSON.stringify({ type: 'mock_danmaku', kind: 'gift', uname: '鲸鱼头号粉', giftName: '小花花', num: 10, yuan: 1 }));
  });
  $('btnMockSc').addEventListener('click', () => {
    ws?.send(JSON.stringify({ type: 'mock_danmaku', kind: 'sc', uname: '老板大气', price: 30, text: '小鲸鲸直播太可爱啦！今天能清唱几句吗？' }));
  });
  $('btnMockGuard').addEventListener('click', () => {
    ws?.send(JSON.stringify({ type: 'mock_danmaku', kind: 'guard', uname: '深海大航海', guardName: '舰长' }));
  });

  // 7. 鉴权检查 + 拉取自有 B 站直播间状态 + 初始化 Live2D
  async function bootstrapStudio() {
    const me = await fetch('/auth/me').then((r) => r.json()).catch(() => null);
    if (!me?.ok) {
      $('loginMask').classList.add('show');
      return;
    }
    $('loginMask').classList.remove('show');
    initLive2d().catch((e) => toast('Live2D 加载失败: ' + (e?.message || e), 4500));
    connectStudioWs();

    const st = await fetch('/api/live/status').then((r) => r.json()).catch(() => null);
    if (st?.ok) {
      const own = st.ownRoom || {};
      const banner = $('ownRoomBanner');
      if (own.hasRoom && own.roomId) {
        banner.className = 'noticeBox';
        banner.innerHTML = '✅ 已检测到小鲸鲸 B 站直播间 <b>#' + own.roomId + '</b>（' + (own.liveStatus === 1 ? '直播中' : '未开播') + '）<div style="margin-top:6px"><button id="btnQuickOwnRoom" class="sm primary">一键接入我的直播间弹幕</button></div>';
        if (!$('inpRoomId').value) $('inpRoomId').value = String(own.roomId);
        $('btnQuickOwnRoom')?.addEventListener('click', () => {
          $('inpRoomId').value = String(own.roomId);
          ws?.send(JSON.stringify({ type: 'connect_room', roomId: String(own.roomId) }));
        });
      } else {
        banner.className = 'noticeBox warn';
        banner.innerHTML = '📢 检测到当前 B 站账号尚未开通直播间。前往 <a href="https://link.bilibili.com/p/center/index#/my-room/start-live" target="_blank" rel="noopener">B 站直播中心 ↗</a> 完成实名开播即可获取房间号与 OBS 推流码；<b>现在也可直接输入任意房间号或用下方模拟弹幕演练！</b>';
      }
    }
    const tokRes = await fetch('/api/live/overlay-token').then((r) => r.json()).catch(() => null);
    if (tokRes?.overlayToken) {
      cachedOverlayToken = tokRes.overlayToken;
      renderObsUrl();
    }
  }

  $('btnLogin').addEventListener('click', async () => {
    $('loginErr').textContent = '';
    const r = await fetch('/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: $('loginUser').value.trim(), password: $('loginPass').value }),
    }).then((x) => x.json()).catch(() => ({ ok: false, error: '网络异常' }));
    if (r?.ok) bootstrapStudio();
    else $('loginErr').textContent = r?.error || '登录失败';
  });
  $('loginPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnLogin').click(); });

  bootstrapStudio();
}
</script>
</body>
</html>`;
}
