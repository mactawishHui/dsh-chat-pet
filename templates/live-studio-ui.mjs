/**
 * live-studio-ui.mjs — 小鲸鲸 VTuber 虚拟主播演播台 v2.0（/live）与 OBS 覆盖源（/live?mode=overlay）
 *
 * v2.0 自主主播升级：
 *   - 四大舞台内容源一键切换：
 *       1) 🎮 小鲸鲸自玩游戏（零配置内置 2048 / 五子棋[支持B站弹幕坐标挑战] / 扫雷，由小鲸鲸 [PLAY:...] 亲手操作！）
 *       2) 🎬 本地视频自控（导入任意 mp4/webm，小鲸鲸 [CTRL:pause/play/back/forward/speed] 亲手控进度+听台词吐槽！）
 *       3) 🖥️ 共享电脑画面（450ms 高速盯屏 + 通道 2 独立音轨 + 可选「主播之手」pet-live-pilot.mjs 真实键鼠操控 B 站与桌面游戏）
 *       4) 💬 纯弹幕杂谈电台
 *   - 60fps DeepSeek-chan（大肥鱼）少女版 Live2D + 50fps 样本级对口型 + OBS 绿幕独立窗 (BroadcastChannel) + OBS 透明源 + 本地 1080p 合成录屏
 */

export function renderLiveStudioHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no" />
<title>小鲸鲸 · VTuber 自主直播演播台</title>
<style>
  :root{
    --bg:#070b14; --panel:#0d1424; --card:#121b30; --line:#21304f;
    --text:#eef4ff; --muted:#8fa5cc; --accent:#4e8dff; --accent2:#7c5cff;
    --live:#ff4769; --ok:#22c55e; --warn:#f59e0b; --gold:#fbbf24;
  }
  *{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}
  html,body{width:100%;height:100%;overflow:hidden;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Segoe UI",Roboto,sans-serif;font-size:13px}
  button,input,select,textarea{font-family:inherit;color:inherit}
  button{cursor:pointer;border:1px solid var(--line);background:#17223a;color:var(--text);border-radius:10px;padding:7px 11px;font-size:12px;font-weight:600;transition:all .15s}
  button:hover{background:#203052;border-color:#354d7c}
  button:disabled{opacity:.45;cursor:not-allowed}
  button.primary{background:linear-gradient(135deg,#3b82f6,#6366f1);border-color:transparent;color:#fff}
  button.primary:hover{filter:brightness(1.08)}
  button.liveBtn{background:linear-gradient(135deg,#f43f5e,#e11d48);border-color:transparent;color:#fff;box-shadow:0 6px 20px rgba(244,63,94,.32)}
  button.liveBtn.active{background:linear-gradient(135deg,#334155,#1e293b);box-shadow:none;border-color:#475569}
  button.okBtn{background:rgba(34,197,94,.16);border-color:rgba(34,197,94,.42);color:#86efac}
  button.warnBtn{background:rgba(245,158,11,.16);border-color:rgba(245,158,11,.42);color:#fcd34d}
  button.dangerBtn{background:rgba(239,68,68,.18);border-color:rgba(248,113,113,.5);color:#fca5a5}
  button.sm{padding:5px 8px;font-size:11.5px;border-radius:8px}
  button.pillActive{background:rgba(78,141,255,.28);border-color:#60a5fa;color:#eff6ff}
  input[type="text"],input[type="number"],input[type="password"],select,textarea{
    background:#0a1020;border:1px solid var(--line);border-radius:9px;padding:7px 10px;font-size:12.5px;outline:none;width:100%;
  }
  input:focus,select:focus,textarea:focus{border-color:#60a5fa}
  a{color:#7dd3fc;text-decoration:none}
  code{background:rgba(255,255,255,.08);padding:1px 5px;border-radius:5px;font-size:11px}

  #topbar{
    height:50px;display:flex;align-items:center;justify-content:space-between;gap:10px;
    padding:0 14px;background:rgba(10,15,28,.94);border-bottom:1px solid var(--line);
  }
  .brand{display:flex;align-items:center;gap:9px;font-weight:700;font-size:14.5px;white-space:nowrap}
  .brandTag{font-size:11px;padding:2px 8px;border-radius:999px;background:rgba(99,102,241,.22);border:1px solid rgba(129,140,248,.45);color:#c7d2fe}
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

  #workspace{
    height:calc(100% - 50px);
    display:grid;
    grid-template-columns:minmax(0,1fr) 365px;
    overflow:hidden;
  }
  #stageCol{
    display:flex;flex-direction:column;min-width:0;min-height:0;
    background:radial-gradient(circle at 30% 20%,#111c36 0%,#060a13 72%);
    padding:10px 14px 10px;gap:9px;
  }
  #stageWrap{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;position:relative}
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
  #studioBackdrop.hidden{display:none}
  .emptyTitle{font-size:18px;font-weight:700;color:#dbeafe;text-shadow:0 2px 14px rgba(59,130,246,.4)}
  .emptySub{font-size:13px;color:#94a3b8;max-width:460px;line-height:1.6}

  #screenVideo{
    position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000;display:none;
  }
  #screenVideo.active{display:block}

  /* 内置小鲸鲸自主游戏舞台层 */
  #gameStageWrap{
    position:absolute;inset:0;display:none;background:radial-gradient(circle at 30% 30%,#0f1c38 0%,#060b16 78%);
  }
  #gameStageWrap.active{display:block}
  #gameCanvas{position:absolute;inset:0;width:100%;height:100%;display:block;cursor:pointer}
  #gameTopStrip{
    position:absolute;top:14px;right:14px;z-index:18;display:flex;align-items:center;gap:5px;flex-wrap:wrap;
    background:rgba(7,12,24,.78);backdrop-filter:blur(10px);
    border:1px solid rgba(148,163,184,.28);border-radius:11px;padding:4px 6px;
  }
  #gameTopStrip button{padding:4px 8px;font-size:11px;border-radius:7px}

  /* AI 自主操作动作实时气泡 & 点击波纹 */
  #aiActionToast{
    position:absolute;top:58px;left:14px;z-index:19;
    background:linear-gradient(135deg,rgba(59,130,246,.88),rgba(124,58,237,.88));
    border:1px solid rgba(191,219,254,.55);color:#fff;
    padding:5px 12px;border-radius:999px;font-size:12px;font-weight:700;
    box-shadow:0 6px 20px rgba(59,130,246,.42);
    opacity:0;transform:translateY(-6px);transition:opacity .18s,transform .18s;pointer-events:none;
  }
  #aiActionToast.show{opacity:1;transform:translateY(0)}
  #pilotRipple{
    position:absolute;width:36px;height:36px;border-radius:50%;
    border:3px solid #38bdf8;background:rgba(56,189,248,.28);
    transform:translate(-50%,-50%) scale(.4);opacity:0;pointer-events:none;z-index:20;
    transition:transform .38s ease-out,opacity .38s ease-out;
  }
  #pilotRipple.pop{transform:translate(-50%,-50%) scale(1.65);opacity:0}

  /* Live2D 可拖拽主播层 */
  #avatarBox{
    position:absolute;right:1%;bottom:0;width:34%;height:72%;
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

  /* 舞台 HUD 浮层 */
  #hudLayer{position:absolute;inset:0;z-index:16;pointer-events:none}
  #hudBadge{
    position:absolute;top:14px;left:14px;display:flex;align-items:center;gap:8px;flex-wrap:wrap;
    background:rgba(7,12,24,.74);backdrop-filter:blur(10px);-webkit-backdrop-filter:blur(10px);
    border:1px solid rgba(148,163,184,.24);border-radius:999px;padding:5px 12px;
    box-shadow:0 6px 20px rgba(0,0,0,.35);
  }
  .liveTag{display:inline-flex;align-items:center;gap:5px;font-weight:800;font-size:11px;letter-spacing:.6px;color:#cbd5e1}
  .liveTag.on{color:#ff6b86}
  .hudTitle{font-weight:700;font-size:12.5px;color:#f8fafc;max-width:300px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .hudMeta{font-size:11px;color:#93c5fd;padding-left:6px;border-left:1px solid rgba(148,163,184,.25)}

  #hudScreenCap{
    position:absolute;top:56px;right:14px;max-width:300px;
    background:rgba(7,12,24,.74);border:1px solid rgba(56,189,248,.32);border-radius:10px;
    padding:5px 10px;font-size:11.5px;color:#bae6fd;display:none;backdrop-filter:blur(8px);
  }
  #hudScreenCap.show{display:block}

  #hudDanmaku{
    position:absolute;left:14px;bottom:76px;width:min(350px,44%);
    display:flex;flex-direction:column;gap:5px;
  }
  .dmBubble{
    display:inline-flex;align-items:baseline;gap:6px;align-self:flex-start;max-width:100%;
    padding:5px 10px;border-radius:12px;
    background:rgba(9,14,27,.74);backdrop-filter:blur(8px);
    border:1px solid rgba(148,163,184,.22);color:#f1f5f9;font-size:12.5px;line-height:1.35;
    box-shadow:0 4px 14px rgba(0,0,0,.3);animation:dmIn .22s ease-out;
  }
  .dmBubble.gift{background:linear-gradient(135deg,rgba(245,158,11,.34),rgba(234,88,12,.34));border-color:rgba(251,191,36,.68);color:#fef3c7}
  .dmBubble.sc{background:linear-gradient(135deg,rgba(236,72,153,.40),rgba(99,102,241,.40));border-color:rgba(244,114,182,.78);color:#fff}
  .dmBubble.guard{background:linear-gradient(135deg,rgba(59,130,246,.42),rgba(16,185,129,.35));border-color:rgba(96,165,250,.8);color:#fff}
  .dmName{font-weight:700;color:#7dd3fc;white-space:nowrap;flex-shrink:0}
  .dmBubble.gift .dmName,.dmBubble.sc .dmName{color:#fde68a}
  .dmText{word-break:break-word}
  @keyframes dmIn{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}

  #hudSubtitleWrap{
    position:absolute;left:50%;bottom:14px;transform:translateX(-50%);
    width:min(82%,800px);display:flex;justify-content:center;
  }
  #hudSubtitle{
    background:rgba(7,11,22,.84);backdrop-filter:blur(10px);
    border:1px solid rgba(129,140,248,.45);border-radius:14px;
    padding:8px 16px;font-size:15.5px;font-weight:700;line-height:1.45;color:#fff;
    text-align:center;text-shadow:0 2px 6px rgba(0,0,0,.85);
    box-shadow:0 8px 28px rgba(0,0,0,.5);
    opacity:0;transform:translateY(6px);transition:opacity .2s,transform .2s;
  }
  #hudSubtitle.show{opacity:1;transform:translateY(0)}

  /* 舞台操作条 */
  #stageBar{
    display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;
    background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:7px 10px;
  }
  .barGroup{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
  .recDot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#ef4444;margin-right:4px;animation:pulse 1s infinite}

  /* 右侧导播控台 */
  #sidebar{
    background:var(--panel);border-left:1px solid var(--line);
    display:flex;flex-direction:column;min-height:0;overflow:hidden;
  }
  .sideTabs{display:grid;grid-template-columns:repeat(4,1fr);gap:4px;padding:8px;border-bottom:1px solid var(--line);background:#0a1020}
  .sideTab{padding:7px 4px;font-size:11.5px;border-radius:8px;background:transparent;border:1px solid transparent;color:var(--muted)}
  .sideTab.active{background:rgba(78,141,255,.18);border-color:rgba(96,165,250,.45);color:#eff6ff}
  #sideBody{flex:1;overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:9px}
  .pane{display:none;flex-direction:column;gap:9px}
  .pane.active{display:flex}
  .card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 11px;display:flex;flex-direction:column;gap:8px}
  .cardTitle{font-size:12px;font-weight:700;color:#cbd5e1;display:flex;align-items:center;justify-content:space-between;gap:6px}
  .field{display:flex;flex-direction:column;gap:4px}
  .field label{font-size:11px;color:var(--muted);display:flex;justify-content:space-between}
  .segRow{display:flex;gap:5px;flex-wrap:wrap}
  .segRow button{flex:1;min-width:68px;padding:6px 5px;font-size:11.5px}
  .toggleRow{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:3px 0;font-size:12px;color:#dbeafe}
  .hint{font-size:11px;color:var(--muted);line-height:1.5}
  .row{display:flex;gap:6px;align-items:center}
  .row > input{flex:1}
  .dmLog{
    height:220px;overflow-y:auto;background:#080d1a;border:1px solid var(--line);border-radius:10px;
    padding:7px;display:flex;flex-direction:column;gap:5px;font-size:12px;
  }
  .dmLogItem{line-height:1.4;padding:4px 6px;border-radius:7px;background:rgba(255,255,255,.03)}
  .dmLogItem.blocked{opacity:.48;border-left:2px solid #f43f5e}
  .dmLogItem.gift{background:rgba(245,158,11,.13);border-left:2px solid #fbbf24}
  .dmLogItem.sc{background:rgba(236,72,153,.16);border-left:2px solid #f472b6}
  .dmLogItem.ai{background:rgba(99,102,241,.14);border-left:2px solid #818cf8}
  .dmLogItem.act{background:rgba(16,185,129,.13);border-left:2px solid #34d399}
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
  .noticeBox.ok{background:rgba(34,197,94,.12);border-color:rgba(34,197,94,.4);color:#dcfce7}

  body.zen #topbar, body.zen #sidebar, body.zen #stageBar, body.zen #gameTopStrip{display:none !important}
  body.zen #workspace{height:100% !important;grid-template-columns:1fr !important;grid-template-rows:1fr !important}
  body.zen #stageCol{padding:0;background:#000}
  body.zen #stageBox{border-radius:0;border:none;max-width:100vw;max-height:100vh}
  #zenExitBtn{
    position:fixed;top:12px;right:12px;z-index:40;display:none;
    background:rgba(15,23,42,.78);border:1px solid rgba(148,163,184,.4);color:#fff;
  }
  body.zen #zenExitBtn{display:inline-flex}

  /* OBS 独立透明/绿幕覆盖源模式 (?mode=overlay) */
  body.overlayMode{background:transparent !important}
  body.overlayMode.bgGreen{background:#00b140 !important}
  body.overlayMode.bgDark{background:#070b14 !important}
  body.overlayMode #topbar,
  body.overlayMode #sidebar,
  body.overlayMode #stageBar,
  body.overlayMode #studioBackdrop,
  body.overlayMode #screenVideo,
  body.overlayMode #gameStageWrap,
  body.overlayMode #hudScreenCap,
  body.overlayMode #aiActionToast,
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

  #loginMask{
    position:fixed;inset:0;z-index:80;background:rgba(5,9,18,.92);backdrop-filter:blur(10px);
    display:none;align-items:center;justify-content:center;padding:20px;
  }
  #loginMask.show{display:flex}
  .loginCard{
    width:min(360px,100%);background:var(--panel);border:1px solid var(--line);
    border-radius:16px;padding:20px;display:flex;flex-direction:column;gap:12px;
  }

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
    <span>🐳 小鲸鲸 · VTuber 自主直播间</span>
    <span class="brandTag">自主玩游戏 · 自主控视频 · 高密流式解说</span>
  </div>
  <div class="topPills">
    <span class="statusPill"><span id="liveDot" class="dot"></span><span id="liveStatusText">演播台待机</span></span>
    <span class="statusPill"><span id="ctrlDot" class="dot ok"></span><span id="ctrlStatusText">🎮 自玩游戏就绪</span></span>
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
        <div id="studioBackdrop" class="hidden">
          <div style="font-size:38px">🎙️🐳</div>
          <div class="emptyTitle">小鲸鲸个人电台 / 等待画面</div>
          <div class="emptySub">
            点击下方切换 <b>「🎮 自玩游戏」</b> 让小鲸鲸亲手打 2048 / 五子棋 / 扫雷，或点 <b>「🎬 导入视频自控」</b> 让她自己暂停倒回锐评视频，或点 <b>「🖥️ 共享电脑画面」</b> 配合主播之手控制 B 站和游戏！
          </div>
        </div>

        <!-- 舞台层 1A：本地视频自控 / 共享电脑画面 -->
        <video id="screenVideo" playsinline></video>
        <input id="inpLocalVideo" type="file" accept="video/*" style="display:none" />

        <!-- 舞台层 1B：内置小鲸鲸亲手玩游戏竞技场 -->
        <div id="gameStageWrap" class="active">
          <canvas id="gameCanvas" width="1280" height="720"></canvas>
          <div id="gameTopStrip">
            <button class="gmBtn pillActive" data-game="2048">🧩 2048</button>
            <button class="gmBtn" data-game="gomoku">⚫ 五子棋</button>
            <button class="gmBtn" data-game="minesweeper">💣 扫雷</button>
            <button id="btnViewerChallenge" class="sm" style="display:none" title="开启后 B 站水友发坐标如 H8 即可落白子对战小鲸鲸">💬 弹幕挑战:关</button>
            <button id="btnGameRestart" class="sm">🔄 重开</button>
          </div>
        </div>

        <div id="aiActionToast"></div>
        <div id="pilotRipple"></div>

        <!-- 舞台层 2：60fps 可拖拽 Live2D 主播 -->
        <div id="avatarBox" title="按住可拖拽主播位置">
          <div class="dragHint">✥ 拖拽移动 · 点击互动</div>
          <canvas id="l2dCanvas"></canvas>
        </div>

        <!-- 舞台层 3：直播 HUD -->
        <div id="hudLayer">
          <div id="hudBadge">
            <span id="hudLiveTag" class="liveTag"><span id="hudLiveDot" class="dot"></span><span id="hudLiveWord">STANDBY</span></span>
            <span id="hudTitleText" class="hudTitle">小鲸鲸挑战 2048 & 弹幕五子棋！</span>
            <span id="hudSceneText" class="hudMeta">🎮 主播自玩</span>
            <span id="hudStatsText" class="hudMeta" style="display:none">👥 0</span>
          </div>
          <div id="hudScreenCap">🎧 听译中…</div>
          <div id="hudDanmaku"></div>
          <div id="hudSubtitleWrap">
            <div id="hudSubtitle"></div>
          </div>
        </div>
      </div>
    </div>

    <!-- 舞台主操作条：五大舞台源 + 开播 + 录屏 + OBS -->
    <div id="stageBar">
      <div class="barGroup">
        <button id="btnSrcGame" class="srcBtn pillActive">🎮 自玩游戏</button>
        <button id="btnSrcFmv" class="srcBtn">🕵️ 互动影游</button>
        <button id="btnSrcVideo" class="srcBtn">🎬 视频自控</button>
        <button id="btnSrcScreen" class="srcBtn">🖥️ 共享屏幕</button>
        <button id="btnSrcChat" class="srcBtn">💬 纯杂谈</button>
      </div>
      <div class="barGroup">
        <button id="btnToggleLive" class="liveBtn">🔴 开始直播</button>
        <button id="btnCueNow" disabled>⚡ 立刻推进</button>
        <button id="btnRecord" class="warnBtn">⏺️ 录实况</button>
        <button id="btnPopupObs" class="okBtn">🪟 OBS绿幕窗</button>
        <button id="btnZen">⛶ 全屏</button>
      </div>
    </div>
  </div>

  <aside id="sidebar">
    <div class="sideTabs">
      <button class="sideTab active" data-pane="pane-live">🎙️ 直播控台</button>
      <button class="sideTab" data-pane="pane-bili">📺 B站弹幕</button>
      <button class="sideTab" data-pane="pane-avatar">🎀 主播外观</button>
      <button class="sideTab" data-pane="pane-obs">🎬 操控/OBS</button>
    </div>

    <div id="sideBody">
      <!-- PANE 1: 直播控台 -->
      <div id="pane-live" class="pane active">
        <div class="card">
          <div class="cardTitle"><span>📋 主播场控设定</span><span id="uptimeBadge" style="font-size:11px;color:#93c5fd">00:00</span></div>
          <div class="field">
            <label>直播间标题</label>
            <input id="inpTitle" type="text" value="小鲸鲸挑战 2048 & 弹幕五子棋！" maxlength="40" />
          </div>
          <div class="field">
            <label>主播定位（全第一人称主体控场）</label>
            <div class="segRow">
              <button class="sceneBtn pillActive" data-scene="game">🎮 游戏</button>
              <button class="sceneBtn" data-scene="fmv">🕵️ 互动影游</button>
              <button class="sceneBtn" data-scene="watch">🎬 刷视频</button>
              <button class="sceneBtn" data-scene="chat">💬 杂谈</button>
            </div>
          </div>
          <div class="field">
            <label>语速与互动频率（流式抢跑零冷场）</label>
            <div class="segRow">
              <button class="paceBtn" data-pace="lively">🔥 极速 2s</button>
              <button class="paceBtn pillActive" data-pace="normal">⚡ 正常 4s</button>
              <button class="paceBtn" data-pace="chill">☕ 轻松 8s</button>
            </div>
          </div>
          <div class="field">
            <label>本场主播目标 / Flag（让小鲸鲸有清晰主线）</label>
            <input id="inpTopicHint" type="text" placeholder="例如：10分钟冲上2048 / 赢下弹幕五子棋 / 锐评这期热榜视频" maxlength="120" />
          </div>
        </div>

        <div class="card">
          <div class="cardTitle"><span>🖐️ 自主操控状态</span><span id="pilotBadge" style="font-size:11px;color:#86efac">内置自玩</span></div>
          <div id="ctrlInfoText" class="hint">
            当前为 <b>内置自玩游戏</b>：点「开始直播」后小鲸鲸会自动盯着棋盘、亲自执行每一步操作并同步高能解说！
          </div>
          <div id="pilotKillRow" class="row" style="display:none">
            <button id="btnPilotToggle" class="sm dangerBtn" style="flex:1">🛑 紧急暂停电脑键鼠操控</button>
          </div>
          <div class="toggleRow">
            <span>🤖 持续自主推进（自动操作/盯屏）</span>
            <input id="chkAutoComment" type="checkbox" checked />
          </div>
          <div class="toggleRow">
            <span>🎤 开麦插话（默认关=纯单人主播）</span>
            <input id="chkMic" type="checkbox" />
          </div>
          <div class="toggleRow">
            <span>🔊 共享桌面时网页监听（本地视频自动开声）</span>
            <input id="chkPreviewAudio" type="checkbox" />
          </div>
        </div>

        <div id="fmvCard" class="card" style="display:none">
          <div class="cardTitle"><span>🕵️ 互动影游快反 & 剧情账本</span><button id="btnClearFmvMem" class="sm">清空账本</button></div>
          <div class="toggleRow">
            <span>⚡ 说话中并行快反抢点（倒计时选项/QTE）</span>
            <input id="chkFmvReflex" type="checkbox" checked />
          </div>
          <div class="hint" style="color:#93c5fd">
            已自动给 AI 大脑叠加观众不可见的 10×10 隐形坐标刻度网，防点歪！
          </div>
          <div id="fmvLedgerBox" class="hint" style="background:#080d1a;border:1px solid var(--line);border-radius:8px;padding:7px;max-height:110px;overflow-y:auto">
            等待剧情推进与抉择记录…
          </div>
        </div>

        <div class="card">
          <div class="cardTitle"><span>🎧 导播悄悄话（耳返）</span></div>
          <div class="row">
            <input id="inpCue" type="text" placeholder="悄悄指挥：暂停视频细讲 / 换扫雷 / 唱一首稻香…" />
            <button id="btnSendCue" class="sm primary">发送</button>
          </div>
        </div>
      </div>

      <!-- PANE 2: B 站弹幕 -->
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
            五子棋开启「弹幕挑战」后，水友发坐标（如 <code>H8</code>）可直接落白子对战小鲸鲸！
          </div>
        </div>

        <div class="card">
          <div class="cardTitle"><span>🧪 演练测试弹幕 / 礼物</span></div>
          <div class="row">
            <input id="inpMockDm" type="text" placeholder="发测试弹幕或五子棋坐标如 H9…" />
            <button id="btnMockDm" class="sm primary">发弹幕</button>
          </div>
          <div class="segRow">
            <button id="btnMockGift" class="sm warnBtn">🎁 模拟送礼</button>
            <button id="btnMockSc" class="sm" style="background:rgba(236,72,153,.2);border-color:rgba(244,114,182,.5);color:#fbcfe8">💎 模拟 SC</button>
            <button id="btnMockGuard" class="sm okBtn">⚓ 模拟上舰</button>
          </div>
        </div>

        <div class="card">
          <div class="cardTitle"><span>💬 弹幕、操作与口播日志</span><button id="btnClearLog" class="sm">清空</button></div>
          <div id="dmLog" class="dmLog">
            <div class="hint">等待开播、弹幕或自主操作…</div>
          </div>
        </div>
      </div>

      <!-- PANE 3: 主播外观 -->
      <div id="pane-avatar" class="pane">
        <div class="card">
          <div class="cardTitle"><span>👗 DeepSeek-chan（大肥鱼）造型</span></div>
          <div class="segRow">
            <button class="styleBtn pillActive" data-style="girl_long">👗 长裙少女</button>
            <button class="styleBtn" data-style="girl_short">🎀 学院短裙</button>
            <button class="styleBtn" data-style="chibi">🫧 Q版大头</button>
          </div>
          <div class="row">
            <button id="btnFlipX" class="sm" style="flex:1">↔️ 左右镜像翻转</button>
            <button id="btnResetPos" class="sm" style="flex:1">📌 重置右下角</button>
          </div>
          <div class="field">
            <label><span>主播画幅大小</span><span id="valSize">34%</span></label>
            <input id="rngSize" type="range" min="20" max="60" step="1" value="34" />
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
          <div class="cardTitle"><span>🧩 舞台 HUD 开关</span></div>
          <div class="toggleRow"><span>🔴 左上直播标题角标</span><input id="chkHudBadge" type="checkbox" checked /></div>
          <div class="toggleRow"><span>💬 底部主播实时字幕</span><input id="chkHudSub" type="checkbox" checked /></div>
          <div class="toggleRow"><span>🫧 左下弹幕与礼物浮窗</span><input id="chkHudDm" type="checkbox" checked /></div>
        </div>
      </div>

      <!-- PANE 4: 电脑操控 + OBS 推流 -->
      <div id="pane-obs" class="pane">
        <div class="card">
          <div class="cardTitle"><span>🖐️ 让小鲸鲸控电脑 B 站与任意游戏</span></div>
          <div class="hint">
            想让小鲸鲸自己暂停/倒回电脑里的 B 站视频、刷评论或自己操作单机/Steam 游戏？下载零依赖本机脚本 <b>主播之手 (pet-live-pilot.mjs)</b> 在你电脑运行一条命令即可（仅白名单键鼠，随时 Ctrl+C 或演播台熔断）：
          </div>
          <div class="field" style="margin-top:4px">
            <label>锁定游戏窗口关键词（用 | 分隔，可改任意游戏名）</label>
            <input id="inpPilotWindow" type="text" value="人狼村|Raging|隐形守护者|Invisible" maxlength="64" />
          </div>
          <div id="pilotCmdBox" class="urlBox">加载启动命令中…</div>
          <div class="row">
            <a class="navLink" href="/api/live/pilot-script" download="pet-live-pilot.mjs" style="flex:1;text-align:center">⬇️ 下载 pet-live-pilot.mjs</a>
            <button id="btnCopyPilotCmd" class="sm primary">📋 复制命令</button>
          </div>
          <div class="hint">
            提示：如需同时让小鲸鲸玩 Minecraft / Balatro / 杀戮尖塔，去管理台「🎮 游戏伴侣」启动即可自动接入直播间！
          </div>
        </div>

        <div class="card">
          <div class="cardTitle"><span>⭐ OBS 推流方式一：绿幕独立窗（推荐）</span></div>
          <div class="hint">
            点下方弹出纯净绿幕窗（本地 BroadcastChannel 0ms 同步，彻底免自签证书问题），OBS 添加「窗口采集 + 色度键 #00b140」叠在游戏/视频上即可直推 B 站！
          </div>
          <div class="segRow">
            <button id="btnPopupGreen" class="okBtn">🟩 绿幕窗（含字幕弹幕）</button>
            <button id="btnPopupGreenPure" class="sm">🟩 纯人物绿幕窗</button>
          </div>
        </div>

        <div class="card">
          <div class="cardTitle"><span>🌐 OBS 推流方式二：透明浏览器源 URL</span></div>
          <div id="obsUrlBox" class="urlBox">加载中…</div>
          <div class="row">
            <button id="btnCopyObsUrl" class="sm primary" style="flex:1">📋 复制透明源 URL</button>
            <button id="btnRotateObsTok" class="sm">🔄 重置 Token</button>
          </div>
        </div>
      </div>
    </div>
  </aside>
</div>

<button id="zenExitBtn" class="sm">✕ 退出全屏 (Esc)</button>

<div id="loginMask">
  <div class="loginCard">
    <div style="font-size:16px;font-weight:700">🔐 登录小鲸鲸演播台</div>
    <div class="hint">复用统一管理台账号密码，登录后自动进入 VTuber 自主直播间。</div>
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

function toast(msg, ms = 2400) {
  if (isOverlayMode) return;
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove('show'), ms);
}

function flashAiAction(text) {
  if (isOverlayMode) return;
  const el = $('aiActionToast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(flashAiAction._t);
  flashAiAction._t = setTimeout(() => el.classList.remove('show'), 2600);
}

const bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('dsh-vtuber-live') : null;

// ── 全局演播台状态 ──
let ws = null;
let isLive = false;
let liveStartedAt = 0;
let uptimeTimer = null;
let cachedOverlayToken = overlayTokenParam;
let sourceMode = 'builtin_game'; // builtin_game | local_video | screen | chat
let pilotConnected = false;
let pilotEnabled = true;
let pilotInfo = null;

let screenStream = null;
let localVideoUrl = '';
let localVideoTitle = '';
let localVideoAudioNode = null;
let micStream = null;
let captureCtx = null;
let screenAudioNode = null;
let micAudioNode = null;
let frameSamplerTimer = null;
let videoStateTimer = null;
let prevLumaGrid = null;
let lastFrameSentAt = 0;

// ── Live2D 引擎与 DeepSeek-chan（大肥鱼） ──
let pixiApp = null;
let live2dModel = null;
let l2dBaseWidth = 1000;
let l2dBaseHeight = 1000;
let l2dProfile = 'deepseek';
let l2dStyle = localStorage.getItem('pet_live_style') || 'girl_long';
let l2dFlipX = localStorage.getItem('pet_live_flipx') === '1';
let l2dZoom = Number(localStorage.getItem('pet_live_zoom') || 0);
let l2dSizePct = Number(localStorage.getItem('pet_live_size') || 34);
let l2dReturnTimer = null;
let l2dPokeParity = 0;
let avatarDragMoved = false;
let syncManualCueToMirrors = () => {};
let remoteLip = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0, energy: 0, speakingNow: false, ts: 0 };

const avatarState = {
  mode: 'idle', emotion: 'neutral', emotionUntil: 0, action: '', actionStart: 0, actionDur: 0,
  saccadeX: 0, saccadeY: 0, saccadeNextAt: performance.now() + 1800, blinkNextAt: performance.now() + 2400,
};

const l2dSmooth = {
  eyeLOpen: 1, eyeROpen: 1, eyeLSmile: 0.25, eyeRSmile: 0.25, eyeLForm: 0, eyeRForm: 0,
  eyeSquintL: 0.05, eyeSquintR: 0.05, eyeBallX: 0, eyeBallY: 0, eyeBallForm: 0, eyeEffect: 0,
  cheek: 0.28, cheekPuff: 0, browLY: 0, browRY: 0, browLAngle: 0, browRAngle: 0, browLForm: 0, browRForm: 0, browInnerUp: 0,
  mouthUp: 0.42, mouthDown: 0, mouthAngry: 0, mouthAngryLine: 0,
  mouthOpenY: 0, mouthForm: 0.36, mouthSmileL: 0.40, mouthSmileR: 0.40,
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
      wave: [0, 1, 2400], wave_left: [0, 1, 2400], wave_both: [0, 1, 2600], cheer: [0, 1, 2500],
      peace: [2, 3, 2500], think_chin: [2, 3, 2600], shrug: [2, 3, 2200], giggle: [4, 5, 2600],
    };
    const pair = pairMap[act];
    if (pair) {
      if (l2dReturnTimer) { clearTimeout(l2dReturnTimer); l2dReturnTimer = null; }
      try { live2dModel.motion('', pair[0]); } catch {}
      l2dReturnTimer = setTimeout(() => {
        l2dReturnTimer = null;
        if (live2dModel && l2dProfile === 'deepseek') { try { live2dModel.motion('', pair[1]); } catch {} }
      }, pair[2]);
    }
    return;
  }
  const map = { wave: 0, wave_both: 1, peace: 3, cheer: 3, giggle: 1, shy: 2, flinch: 5 };
  if (act in map) { try { live2dModel.motion('', map[act]); } catch {} }
}

function triggerAction(act) {
  if (!act) return;
  avatarState.action = act;
  avatarState.actionStart = performance.now();
  const durs = { cry: 5200, hands_hips: 4400, think_chin: 3800, peace: 3400, shrug: 2800, giggle: 2800, wave: 2600, cheer: 2600, flinch: 1900, lean_in: 2600, step_back: 1800, tilt: 2200, nod: 1500, shake: 1600 };
  avatarState.actionDur = durs[act] || 2000;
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
    anchorY = 0.23; posY = h * 0.56;
  } else if (isDs) {
    baseScale = Math.min((w / l2dBaseWidth) * 3.45, (h / l2dBaseHeight) * 2.18);
    anchorY = 0.30; posY = h * 0.62;
  } else {
    baseScale = Math.min((w / l2dBaseWidth) * 2.4, (h / l2dBaseHeight) * 1.82);
    anchorY = 0.40; posY = h * 0.62;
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
  for (const src of activeAudioSources) { try { src.stop(); } catch {} }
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
  if (nextPlayTime < now + 0.015) nextPlayTime = now + 0.032;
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
    for (let i = 0; i < playTimeBins.length; i++) { const v = (playTimeBins[i] - 128) / 128; sumSq += v * v; }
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
      width: w, height: h,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
      autoDensity: true, backgroundAlpha: 0, antialias: true, preserveDrawingBuffer: true,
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

  const screenOverlayIdxs = [];
  if (cmRaw?.drawables?.multiplyColors && cmRaw?.drawables?.screenColors) {
    const mc = cmRaw.drawables.multiplyColors, sc = cmRaw.drawables.screenColors;
    for (let i = 0; i < cmRaw.drawables.count; i++) {
      if (mc[i * 4] < 0.05 && mc[i * 4 + 1] < 0.05 && mc[i * 4 + 2] < 0.05 && (sc[i * 4] > 0.5 || sc[i * 4 + 1] > 0.5 || sc[i * 4 + 2] > 0.5)) {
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

    if (!isOverlayMode && (lip.speakingNow || lastLipWasSpeaking) && nowMs - lastLipBroadcastAt >= 33) {
      lastLipBroadcastAt = nowMs;
      lastLipWasSpeaking = lip.speakingNow;
      const lipMsg = {
        aa: Number(lip.aa.toFixed(2)), ih: Number(lip.ih.toFixed(2)), ou: Number(lip.ou.toFixed(2)),
        ee: Number(lip.ee.toFixed(2)), oh: Number(lip.oh.toFixed(2)), energy: Number(lip.energy.toFixed(2)),
        speakingNow: lip.speakingNow,
      };
      bc?.postMessage({ type: 'lip', lip: lipMsg });
      if (ws?.readyState === WebSocket.OPEN) { try { ws.send(JSON.stringify({ type: 'mirror_sync', lip: lipMsg })); } catch {} }
    }

    if (nowMs >= avatarState.saccadeNextAt) {
      const watchBias = (!lip.speakingNow && sourceMode !== 'chat') ? (l2dFlipX ? 0.34 : -0.34) : 0;
      avatarState.saccadeX = watchBias + (Math.random() - 0.5) * 0.42;
      avatarState.saccadeY = (Math.random() - 0.5) * 0.24;
      avatarState.saccadeNextAt = nowMs + 1300 + Math.random() * 1900;
    }
    if (avatarState.emotion !== 'neutral' && nowMs > avatarState.emotionUntil) avatarState.emotion = 'neutral';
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
      tgt.mouthForm = 0.92; tgt.mouthSmileL = 0.95; tgt.mouthSmileR = 0.95;
      tgt.browLY = 0.58; tgt.browRY = 0.58; tgt.angleZ += 7; tgt.angleY += 4;
    } else if (emo === 'curious') {
      tgt.eyeLSmile = 0.38; tgt.eyeSquintL = 0.30; tgt.browLY = 0.78; tgt.browRY = -0.22;
      tgt.browLAngle = 0.45; tgt.browRAngle = -0.35; tgt.mouthSmileL = 0.75; tgt.mouthX = 0.28;
      tgt.eyeBallX = 0.42; tgt.eyeBallY = 0.22; tgt.key7 = 0.36; tgt.angleX = 12; tgt.angleZ = 14;
    } else if (emo === 'laugh') {
      tgt.eyeLSmile = 1.0; tgt.eyeRSmile = 1.0; tgt.cheek = 0.78; tgt.mouthForm = 1.0;
      tgt.mouthSmileL = 1.0; tgt.mouthSmileR = 1.0; tgt.browLY = 0.65; tgt.browRY = 0.65;
      tgt.key5 = 1.0; tgt.key7 = 0.80; tgt.angleY += 7; tgt.bodyY += Math.sin(t * 9) * 3.5;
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
      tgt.eyeROpen = 0.76; tgt.eyeLOpen = 1.08; tgt.eyeSquintR = 0.55; tgt.browLY = 0.72; tgt.browRY = -0.35;
      tgt.browRAngle = -0.75; tgt.mouthSmileL = 0.95; tgt.mouthSmileR = 0.05; tgt.mouthX = 0.45;
      tgt.key7 = 0.40; tgt.key9 = 0.55; tgt.eyeBallX = -0.45; tgt.angleX = 14; tgt.angleZ = -11;
    } else if (emo === 'sus') {
      tgt.eyeSquintL = 0.65; tgt.eyeSquintR = 0.65; tgt.browLY = -0.55; tgt.browRY = -0.55;
      tgt.browLAngle = -0.65; tgt.browRAngle = -0.65; tgt.mouthForm = -0.55; tgt.mouthSmileL = 0; tgt.mouthSmileR = 0;
      tgt.key6 = 1.0; tgt.eyeBallX = 0.55; tgt.angleX = -10; tgt.angleZ = 12;
    } else if (emo === 'sad') {
      tgt.eyeLOpen = 0.62; tgt.eyeROpen = 0.62; tgt.browLAngle = -1.0; tgt.browRAngle = -1.0;
      tgt.browInnerUp = 1.0; tgt.mouthForm = -1.0; tgt.mouthSmileL = 0; tgt.mouthSmileR = 0;
      tgt.cheek = 0.62; tgt.key2 = 1.0; tgt.key7 = 0.65; tgt.angleY = -13; tgt.angleZ = 12;
    } else if (emo === 'pout') {
      tgt.browLAngle = -0.9; tgt.browRAngle = -0.9; tgt.browLY = -0.6; tgt.browRY = -0.6;
      tgt.mouthForm = -0.85; tgt.mouthPucker = 1.0; tgt.mouthSmileL = 0; tgt.mouthSmileR = 0;
      tgt.cheek = 0.92; tgt.cheekPuff = 1.0; tgt.key7 = 0.88; tgt.eyeBallX = 0.58; tgt.angleX = -17; tgt.angleZ = 12;
    } else if (emo === 'annoyed') {
      tgt.eyeSquintL = 0.55; tgt.eyeSquintR = 0.55; tgt.browLAngle = -1.0; tgt.browRAngle = -1.0;
      tgt.browLY = -0.85; tgt.browRY = -0.85; tgt.mouthForm = -1.0; tgt.mouthSmileL = 0; tgt.mouthSmileR = 0;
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
      tgt.mouthX = -0.35; tgt.mouthPucker = 0.35; tgt.key8 = 1.0; tgt.angleX = 14; tgt.angleY = 8; tgt.angleZ = -11;
    } else if (emo === 'sleepy') {
      tgt.eyeLOpen = 0.42; tgt.eyeROpen = 0.42; tgt.browLY = -0.35; tgt.browRY = -0.35; tgt.angleY = -11; tgt.angleZ = 12;
    } else if (emo === 'gentle') {
      tgt.eyeLSmile = 0.78; tgt.eyeRSmile = 0.78; tgt.cheek = 0.52; tgt.key7 = 0.48;
      tgt.mouthForm = 0.82; tgt.mouthSmileL = 0.85; tgt.mouthSmileR = 0.85; tgt.angleZ = 10;
    }

    if (isDs && avatarState.mode === 'thinking') { tgt.key8 = 1.0; tgt.eyeBallX = 0.45; tgt.eyeBallY = 0.45; }
    if (lip.speakingNow) {
      tgt.angleY += Math.sin(t * 5.2) * 6.5 * lip.energy;
      tgt.angleZ += Math.cos(t * 2.5) * 6.0 * lip.energy;
      tgt.angleX += Math.sin(t * 1.9) * 5.5 * lip.energy;
      tgt.bodyZ += Math.sin(t * 2.1) * 4.5 * lip.energy;
      tgt.browLY += lip.energy * 0.42; tgt.browRY += lip.energy * 0.42;
    }

    let extraZoom = 0;
    if (avatarState.action) {
      const p = (nowMs - avatarState.actionStart) / Math.max(1, avatarState.actionDur);
      if (p >= 1) avatarState.action = '';
      else {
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
    for (const k of Object.keys(tgt)) { if (k in l2dSmooth) l2dSmooth[k] = lerp(l2dSmooth[k], tgt[k], kExp); }

    const set = (id, v) => { try { c.setParameterValueById(id, v); } catch {} };
    set('ParamEyeLOpen', l2dSmooth.eyeLOpen * blinkMul);
    set('ParamEyeROpen', l2dSmooth.eyeROpen * (emo === 'wink' ? 1 : blinkMul));
    set('ParamEyeBallX', l2dSmooth.eyeBallX); set('ParamEyeBallY', l2dSmooth.eyeBallY);
    set('ParamBrowLY', l2dSmooth.browLY); set('ParamBrowRY', l2dSmooth.browRY);
    set('ParamBrowLAngle', l2dSmooth.browLAngle); set('ParamBrowRAngle', l2dSmooth.browRAngle);
    set('ParamA', l2dSmooth.a); set('ParamI', l2dSmooth.i); set('ParamU', l2dSmooth.u); set('ParamE', l2dSmooth.e); set('ParamO', l2dSmooth.o);
    set('ParamAngleX', l2dSmooth.angleX); set('ParamAngleY', l2dSmooth.angleY); set('ParamAngleZ', l2dSmooth.angleZ);
    set('ParamBodyAngleX', l2dSmooth.bodyX); set('ParamBodyAngleY', l2dSmooth.bodyY); set('ParamBodyAngleZ', l2dSmooth.bodyZ);
    set('ParamBreath', 0.5 + Math.sin(t * 2.1) * 0.5);

    if (isDs) {
      set('Clothes1', l2dSmooth.clothes1); set('Clothes2', l2dSmooth.clothes2); set('Clothes3', l2dSmooth.clothes3);
      set('AngleX', l2dSmooth.angleX); set('AngleY', l2dSmooth.angleY); set('AngleZ', l2dSmooth.angleZ);
      set('PositionX', l2dSmooth.angleX * 0.65); set('PositionY', l2dSmooth.angleY * 0.55); set('PositionZ', l2dSmooth.angleZ * 0.72);
      set('ParamBrowLAngleSmoothing', l2dSmooth.browLAngle); set('ParamBrowRAngleSmoothing', l2dSmooth.browRAngle);
      set('EyeSmile', (l2dSmooth.eyeLSmile + l2dSmooth.eyeRSmile) * 0.5);
      set('LEyeSquint', l2dSmooth.eyeSquintL); set('REyeSquint', l2dSmooth.eyeSquintR);
      set('BrowInnerUp', l2dSmooth.browInnerUp); set('CheeckPuff', l2dSmooth.cheekPuff * mouthFree);
      set('ParamSilence', l2dSmooth.silence); set('ParamMouthOpenY', l2dSmooth.mouthOpenY); set('JawOpen', l2dSmooth.mouthOpenY);
      set('MouthFunnel', l2dSmooth.mouthFunnel); set('MouthPuckerWiden', l2dSmooth.mouthWiden);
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

// ── 字幕与弹幕墙渲染 ──
let subtitleHideTimer = null;
let currentSubtitleText = '';
const activeStageDanmaku = [];

function showSubtitle(text, holdMs = 9000) {
  currentSubtitleText = String(text || '').trim();
  const el = $('hudSubtitle');
  if (!currentSubtitleText) { el.classList.remove('show'); return; }
  el.textContent = currentSubtitleText;
  el.classList.add('show');
  clearTimeout(subtitleHideTimer);
  subtitleHideTimer = setTimeout(() => { el.classList.remove('show'); currentSubtitleText = ''; }, holdMs);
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
  while (activeStageDanmaku.length > 6) { activeStageDanmaku.shift()?.el?.remove(); }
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
  const sceneMap = { game: '🎮 主播打游戏', fmv: '🕵️ 互动影游', watch: '🎬 主播刷视频', chat: '💬 主播杂谈' };
  $('hudLiveTag').classList.toggle('on', Boolean(live));
  $('hudLiveDot').classList.toggle('live', Boolean(live));
  $('hudLiveWord').textContent = live ? 'LIVE' : 'STANDBY';
  if (title) $('hudTitleText').textContent = title;
  if (scene) $('hudSceneText').textContent = sceneMap[scene] || '🎮 主播打游戏';
}

function updateStatsHud(stats) {
  if (!stats) return;
  const n = Number(stats.online || stats.watched || stats.popularity || 0);
  if (n > 0) {
    $('hudStatsText').style.display = 'inline';
    $('hudStatsText').textContent = (stats.online ? '👥 ' : '🔥 ') + n;
  }
}

// ── OBS 独立覆盖源模式 ──
if (isOverlayMode) {
  if (bc) {
    bc.onmessage = (e) => {
      const m = e.data || {};
      if (m.type === 'lip' && m.lip) remoteLip = { ...m.lip, ts: performance.now() };
      else if (m.type === 'clause_cue') { if (m.emotion) triggerEmotion(m.emotion, 6800); if (m.action) triggerAction(m.action); }
      else if (m.type === 'state') { avatarState.mode = m.state || 'idle'; if (m.emotion) triggerEmotion(m.emotion, 6800); if (m.action) triggerAction(m.action); }
      else if (m.type === 'ai_text') { if (m.emotion) triggerEmotion(m.emotion, 7200); if (m.action) triggerAction(m.action); showSubtitle(m.text); }
      else if (m.type === 'danmaku' && m.event) { appendStageDanmaku(m.event); if (['gift', 'sc', 'guard'].includes(m.event.kind)) { triggerEmotion('excited', 4500); triggerAction('cheer'); } }
      else if (m.type === 'avatar_config') applyAvatarConfig(m.avatarConfig);
      else if (m.type === 'hud_config') applyHudConfig(m.hudConfig);
      else if (m.type === 'live_state') updateBadgeLiveState(m.live, m.title, m.scene);
      else if (m.type === 'stats') updateStatsHud(m.stats);
    };
    bc.postMessage({ type: 'overlay_hello' });
  }
  function connectMirrorWs() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = overlayTokenParam ? ('?ot=' + encodeURIComponent(overlayTokenParam)) : '';
    const mws = new WebSocket(proto + '//' + location.host + '/ws/live-mirror' + qs);
    mws.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === 'mirror_snapshot') {
        updateBadgeLiveState(m.live, m.title, m.scene); applyAvatarConfig(m.avatarConfig); applyHudConfig(m.hudConfig); updateStatsHud(m.stats);
        if (m.lastSubtitle) showSubtitle(m.lastSubtitle, 5000);
      } else if (m.type === 'lip' && m.lip) remoteLip = { ...m.lip, ts: performance.now() };
      else if (m.type === 'clause_cue') setTimeout(() => { if (m.emotion) triggerEmotion(m.emotion, 6800); if (m.action) triggerAction(m.action); }, Number(m.delayMs || 0));
      else if (m.type === 'state') { avatarState.mode = m.state || 'idle'; if (m.emotion) triggerEmotion(m.emotion, 6800); if (m.action) triggerAction(m.action); }
      else if (m.type === 'ai_text') { if (m.emotion) triggerEmotion(m.emotion, 7200); if (m.action) triggerAction(m.action); showSubtitle(m.text); }
      else if (m.type === 'danmaku' && m.event) appendStageDanmaku(m.event);
      else if (m.type === 'avatar_config') applyAvatarConfig(m.avatarConfig);
      else if (m.type === 'hud_config') applyHudConfig(m.hudConfig);
      else if (m.type === 'live_state') updateBadgeLiveState(m.live, m.title, m.scene);
      else if (m.type === 'stats') updateStatsHud(m.stats);
    };
    mws.onclose = () => setTimeout(connectMirrorWs, 2500);
  }
  window.addEventListener('resize', resizePixiToBox);
  initLive2d().catch((e) => console.error('[overlay-l2d]', e));
  connectMirrorWs();
}

// ── 主演播台模式 ──
if (!isOverlayMode) {
  // =========================================================================
  // 内置小鲸鲸自主直播游戏竞技场（2048 / 五子棋[含弹幕对战] / 扫雷）
  // =========================================================================
  const gCanvas = $('gameCanvas');
  const gCtx = gCanvas.getContext('2d');
  let activeGame = '2048'; // 2048 | gomoku | minesweeper
  let gomokuViewerChallenge = false;

  // --- Game 1: 2048 ---
  const g2048 = { grid: [], score: 0, best: Number(localStorage.getItem('pet_2048_best') || 0), moves: 0, status: 'playing', lastEvent: '新局开局，目标冲击 2048！' };
  function init2048() {
    g2048.grid = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
    g2048.score = 0; g2048.moves = 0; g2048.status = 'playing'; g2048.lastEvent = '新开了一局 2048，准备冲高分！';
    spawn2048(); spawn2048();
  }
  function spawn2048() {
    const empty = [];
    for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) if (g2048.grid[r][c] === 0) empty.push([r, c]);
    if (!empty.length) return;
    const [r, c] = empty[Math.floor(Math.random() * empty.length)];
    g2048.grid[r][c] = Math.random() < 0.88 ? 2 : 4;
  }
  function slideRowLeft(row) {
    const nums = row.filter((v) => v !== 0);
    let gained = 0, maxMerged = 0;
    const out = [];
    for (let i = 0; i < nums.length; i++) {
      if (i + 1 < nums.length && nums[i] === nums[i + 1]) {
        const val = nums[i] * 2;
        out.push(val); gained += val; maxMerged = Math.max(maxMerged, val); i++;
      } else out.push(nums[i]);
    }
    while (out.length < 4) out.push(0);
    return { out, gained, maxMerged };
  }
  function test2048Move(dir, gridSrc = g2048.grid) {
    const g = gridSrc.map((r) => [...r]);
    let moved = false, gained = 0, maxMerged = 0;
    const setCell = (r, c, v) => { if (g[r][c] !== v) moved = true; g[r][c] = v; };
    if (dir === 'left' || dir === 'right') {
      for (let r = 0; r < 4; r++) {
        const line = dir === 'left' ? g[r] : [...g[r]].reverse();
        const res = slideRowLeft(line);
        const finalLine = dir === 'left' ? res.out : res.out.reverse();
        for (let c = 0; c < 4; c++) setCell(r, c, finalLine[c]);
        gained += res.gained; maxMerged = Math.max(maxMerged, res.maxMerged);
      }
    } else {
      for (let c = 0; c < 4; c++) {
        const col = [g[0][c], g[1][c], g[2][c], g[3][c]];
        const line = dir === 'up' ? col : [...col].reverse();
        const res = slideRowLeft(line);
        const finalCol = dir === 'up' ? res.out : res.out.reverse();
        for (let r = 0; r < 4; r++) setCell(r, c, finalCol[r]);
        gained += res.gained; maxMerged = Math.max(maxMerged, res.maxMerged);
      }
    }
    return { g, moved, gained, maxMerged };
  }
  function getLegal2048Dirs() {
    return ['up', 'down', 'left', 'right'].filter((d) => test2048Move(d).moved);
  }
  function move2048(dirRaw) {
    const dirMap = { up: 'up', w: 'up', 上: 'up', down: 'down', s: 'down', 下: 'down', left: 'left', a: 'left', 左: 'left', right: 'right', d: 'right', 右: 'right' };
    let dir = dirMap[String(dirRaw || '').toLowerCase()] || '';
    const legals = getLegal2048Dirs();
    if (!dir || !legals.includes(dir)) {
      if (!legals.length) { g2048.status = 'gameover'; return false; }
      dir = legals[0];
    }
    const res = test2048Move(dir);
    g2048.grid = res.g;
    g2048.score += res.gained;
    g2048.moves += 1;
    if (g2048.score > g2048.best) { g2048.best = g2048.score; localStorage.setItem('pet_2048_best', String(g2048.best)); }
    spawn2048();
    const dirCn = { up: '⬆️ 上滑', down: '⬇️ 下滑', left: '⬅️ 左滑', right: '➡️ 右滑' }[dir];
    const maxTile = Math.max(...g2048.grid.flat());
    if (maxTile >= 2048 && g2048.status === 'playing') g2048.status = 'won';
    else if (!getLegal2048Dirs().length) g2048.status = 'gameover';
    g2048.lastEvent = dirCn + (res.gained ? ('，合并得分 +' + res.gained + (res.maxMerged >= 64 ? '（合出 ' + res.maxMerged + '！）' : '')) : '，调整站位') + '，当前最大块 ' + maxTile;
    flashAiAction('🧩 小鲸鲸：' + g2048.lastEvent);
    appendConsoleLog('🎮 2048', '小鲸鲸', g2048.lastEvent, 'act');
    if (res.maxMerged >= 64) { triggerEmotion('excited', 3200); triggerAction('cheer'); }
    renderBuiltinGame();
    syncGameStateToServer();
    return true;
  }

  // --- Game 2: 五子棋 (Gomoku 15x15: 小鲸鲸执黑=1, 对手AI/弹幕水友执白=2) ---
  const COLS = 'ABCDEFGHIJKLMNO';
  const gGomoku = { board: [], status: 'playing', turn: 'black', winner: '', moves: 0, lastMove: null, winLine: [], score: 0, lastEvent: '新开一局五子棋，小鲸鲸执黑先行！' };
  function initGomoku() {
    gGomoku.board = Array.from({ length: 15 }, () => Array(15).fill(0));
    gGomoku.status = 'playing'; gGomoku.turn = 'black'; gGomoku.winner = ''; gGomoku.moves = 0;
    gGomoku.lastMove = null; gGomoku.winLine = [];
    gGomoku.lastEvent = gomokuViewerChallenge ? '五子棋弹幕挑战开局！小鲸鲸执黑先行，水友发坐标执白迎战！' : '五子棋开局！小鲸鲸执黑对战电脑高手！';
  }
  function checkGomokuWin(r, c, color) {
    const dirs = [[0, 1], [1, 0], [1, 1], [1, -1]];
    for (const [dr, dc] of dirs) {
      const line = [[r, c]];
      for (const s of [1, -1]) {
        let nr = r + dr * s, nc = c + dc * s;
        while (nr >= 0 && nr < 15 && nc >= 0 && nc < 15 && gGomoku.board[nr][nc] === color) {
          line.push([nr, nc]); nr += dr * s; nc += dc * s;
        }
      }
      if (line.length >= 5) return line;
    }
    return null;
  }
  function scoreGomokuCell(r, c, color) {
    let total = 0;
    const dirs = [[0, 1], [1, 0], [1, 1], [1, -1]];
    for (const [dr, dc] of dirs) {
      let cnt = 1, open = 0;
      for (const s of [1, -1]) {
        let nr = r + dr * s, nc = c + dc * s;
        while (nr >= 0 && nr < 15 && nc >= 0 && nc < 15 && gGomoku.board[nr][nc] === color) { cnt++; nr += dr * s; nc += dc * s; }
        if (nr >= 0 && nr < 15 && nc >= 0 && nc < 15 && gGomoku.board[nr][nc] === 0) open++;
      }
      if (cnt >= 5) total += 100000;
      else if (cnt === 4 && open === 2) total += 15000;
      else if (cnt === 4 && open === 1) total += 2500;
      else if (cnt === 3 && open === 2) total += 1800;
      else if (cnt === 3 && open === 1) total += 260;
      else if (cnt === 2 && open === 2) total += 120;
      else if (cnt === 2 && open === 1) total += 24;
    }
    return total - (Math.abs(r - 7) + Math.abs(c - 7)) * 1.5;
  }
  function pickBestGomokuMoves(myColor, topN = 5) {
    if (gGomoku.moves === 0) return [{ r: 7, c: 7, coord: 'H8', score: 999 }];
    const opp = myColor === 1 ? 2 : 1;
    const cands = [];
    for (let r = 0; r < 15; r++) {
      for (let c = 0; c < 15; c++) {
        if (gGomoku.board[r][c] !== 0) continue;
        let near = false;
        for (let dr = -2; dr <= 2 && !near; dr++) for (let dc = -2; dc <= 2 && !near; dc++) {
          const nr = r + dr, nc = c + dc;
          if (nr >= 0 && nr < 15 && nc >= 0 && nc < 15 && gGomoku.board[nr][nc] !== 0) near = true;
        }
        if (!near) continue;
        const atk = scoreGomokuCell(r, c, myColor);
        const def = scoreGomokuCell(r, c, opp) * 0.92;
        cands.push({ r, c, coord: COLS[c] + (r + 1), score: Math.max(atk, def) + (atk + def) * 0.15 });
      }
    }
    cands.sort((a, b) => b.score - a.score);
    return cands.slice(0, topN);
  }
  function placeGomoku(coordStr, color, actorName) {
    if (gGomoku.status !== 'playing') return false;
    const m = String(coordStr || '').trim().toUpperCase().match(/^([A-O])(1[0-5]|[1-9])$/);
    let r = -1, c = -1;
    if (m) { c = COLS.indexOf(m[1]); r = Number(m[2]) - 1; }
    if (r < 0 || r >= 15 || c < 0 || c >= 15 || gGomoku.board[r][c] !== 0) {
      if (color === 1) {
        const best = pickBestGomokuMoves(1, 1)[0];
        if (!best) return false;
        r = best.r; c = best.c;
      } else return false;
    }
    const coord = COLS[c] + (r + 1);
    gGomoku.board[r][c] = color;
    gGomoku.moves += 1;
    gGomoku.lastMove = { r, c, color, coord, actor: actorName };
    const win = checkGomokuWin(r, c, color);
    if (win) {
      gGomoku.status = color === 1 ? 'won' : 'lost';
      gGomoku.winner = actorName;
      gGomoku.winLine = win;
      if (color === 1) gGomoku.score += 1;
      gGomoku.lastEvent = actorName + ' 落子 ' + coord + ' 五连绝杀获胜！！';
      flashAiAction('🏆 ' + gGomoku.lastEvent);
      triggerEmotion(color === 1 ? 'excited' : 'pout', 4500);
      triggerAction(color === 1 ? 'cheer' : 'flinch');
    } else {
      gGomoku.turn = color === 1 ? 'white' : 'black';
      gGomoku.lastEvent = actorName + ' 落子 ' + coord;
      flashAiAction((color === 1 ? '⚫ ' : '⚪ ') + gGomoku.lastEvent);
    }
    appendConsoleLog('⚫ 五子棋', actorName, '落子 ' + coord, 'act');
    renderBuiltinGame();
    syncGameStateToServer();

    // 非弹幕挑战模式时，电脑白子在 650ms 后自动落子迎战
    if (color === 1 && gGomoku.status === 'playing' && !gomokuViewerChallenge) {
      setTimeout(() => {
        if (activeGame === 'gomoku' && gGomoku.status === 'playing' && gGomoku.turn === 'white') {
          const top = pickBestGomokuMoves(2, 2);
          const pick = (top.length > 1 && Math.random() < 0.28) ? top[1] : top[0];
          if (pick) placeGomoku(pick.coord, 2, '电脑棋手');
        }
      }, 650);
    }
    return true;
  }

  // --- Game 3: 扫雷 (Minesweeper 9x9, 10 mines) ---
  const MS_N = 9, MS_MINES = 10;
  const gMine = { mines: [], open: [], flag: [], adj: [], generated: false, status: 'playing', score: 0, lastEvent: '新开一局 9×9 扫雷（10颗雷）！' };
  function initMinesweeper() {
    gMine.mines = Array.from({ length: MS_N }, () => Array(MS_N).fill(false));
    gMine.open = Array.from({ length: MS_N }, () => Array(MS_N).fill(false));
    gMine.flag = Array.from({ length: MS_N }, () => Array(MS_N).fill(false));
    gMine.adj = Array.from({ length: MS_N }, () => Array(MS_N).fill(0));
    gMine.generated = false; gMine.status = 'playing'; gMine.score = 0;
    gMine.lastEvent = '新开一局 9×9 扫雷（10 颗雷），先选个吉利格子开盲盒！';
  }
  function genMinesSafe(sr, sc) {
    let placed = 0;
    while (placed < MS_MINES) {
      const r = Math.floor(Math.random() * MS_N), c = Math.floor(Math.random() * MS_N);
      if (gMine.mines[r][c] || (Math.abs(r - sr) <= 1 && Math.abs(c - sc) <= 1)) continue;
      gMine.mines[r][c] = true; placed++;
    }
    for (let r = 0; r < MS_N; r++) for (let c = 0; c < MS_N; c++) {
      let n = 0;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        const nr = r + dr, nc = c + dc;
        if (nr >= 0 && nr < MS_N && nc >= 0 && nc < MS_N && gMine.mines[nr][nc]) n++;
      }
      gMine.adj[r][c] = n;
    }
    gMine.generated = true;
  }
  function floodOpen(r, c) {
    const q = [[r, c]];
    let opened = 0;
    while (q.length) {
      const [cr, cc] = q.shift();
      if (cr < 0 || cr >= MS_N || cc < 0 || cc >= MS_N || gMine.open[cr][cc] || gMine.flag[cr][cc]) continue;
      gMine.open[cr][cc] = true; opened++;
      if (gMine.adj[cr][cc] === 0) {
        for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) q.push([cr + dr, cc + dc]);
      }
    }
    return opened;
  }
  function actMinesweeper(cmdRaw) {
    if (gMine.status !== 'playing') return false;
    const m = String(cmdRaw || '').trim().toLowerCase().match(/^(open|flag)?\\s*[: ]?\\s*(\\d+)\\s*[,: ]\\s*(\\d+)$/);
    let kind = m?.[1] || 'open';
    let r = m ? Number(m[2]) - 1 : 4;
    let c = m ? Number(m[3]) - 1 : 4;
    if (r < 0 || r >= MS_N || c < 0 || c >= MS_N || gMine.open[r][c]) {
      const closed = [];
      for (let i = 0; i < MS_N; i++) for (let j = 0; j < MS_N; j++) if (!gMine.open[i][j] && !gMine.flag[i][j]) closed.push([i, j]);
      if (!closed.length) return false;
      [r, c] = closed[Math.floor(Math.random() * closed.length)];
      kind = 'open';
    }
    if (kind === 'flag') {
      gMine.flag[r][c] = !gMine.flag[r][c];
      gMine.lastEvent = '在 (' + (r + 1) + ',' + (c + 1) + ') ' + (gMine.flag[r][c] ? '插上红旗标雷 🚩' : '拔掉红旗');
    } else {
      if (!gMine.generated) genMinesSafe(r, c);
      if (gMine.mines[r][c]) {
        gMine.open[r][c] = true;
        gMine.status = 'lost';
        gMine.lastEvent = '点开 (' + (r + 1) + ',' + (c + 1) + ') 直接踩雷炸飞了！！💥';
        triggerEmotion('surprised', 4200); triggerAction('flinch');
      } else {
        const cnt = floodOpen(r, c);
        const totalOpen = gMine.open.flat().filter(Boolean).length;
        gMine.score = totalOpen;
        if (totalOpen >= MS_N * MS_N - MS_MINES) {
          gMine.status = 'won';
          gMine.lastEvent = '点开 (' + (r + 1) + ',' + (c + 1) + ') 完美排完所有安全格通关！！🏆';
          triggerEmotion('excited', 4500); triggerAction('cheer');
        } else {
          gMine.lastEvent = '点开 (' + (r + 1) + ',' + (c + 1) + ') 掀开 ' + cnt + ' 格（已开 ' + totalOpen + '/' + (MS_N * MS_N - MS_MINES) + '）';
        }
      }
    }
    flashAiAction('💣 小鲸鲸：' + gMine.lastEvent);
    appendConsoleLog('💣 扫雷', '小鲸鲸', gMine.lastEvent, 'act');
    renderBuiltinGame();
    syncGameStateToServer();
    return true;
  }

  function buildGameStatePayload() {
    if (activeGame === '2048') {
      const boardText = g2048.grid.map((r) => r.map((v) => String(v || '.').padStart(4, ' ')).join(' ')).join('\\n');
      const legals = getLegal2048Dirs();
      const hints = legals.map((d) => {
        const t = test2048Move(d);
        return d + (t.gained ? '(+' + t.gained + ')' : '(移位)');
      }).join(' | ');
      return { game: '2048', boardText, score: g2048.score, best: g2048.best, status: g2048.status, turn: 'ai', legalHints: '可选方向: ' + (hints || '无路可走需restart'), lastEvent: g2048.lastEvent };
    }
    if (activeGame === 'gomoku') {
      const stones = [];
      for (let r = 0; r < 15; r++) for (let c = 0; c < 15; c++) {
        if (gGomoku.board[r][c] === 1) stones.push('黑' + COLS[c] + (r + 1));
        else if (gGomoku.board[r][c] === 2) stones.push('白' + COLS[c] + (r + 1));
      }
      const recs = pickBestGomokuMoves(1, 5).map((x) => x.coord).join(', ');
      return {
        game: 'gomoku',
        boardText: '已落棋子(' + gGomoku.moves + '手): ' + (stones.slice(-26).join(' ') || '空棋盘') + (gGomoku.lastMove ? (' | 最新一手: ' + gGomoku.lastMove.actor + ' ' + gGomoku.lastMove.coord) : ''),
        score: gGomoku.score, best: 0, status: gGomoku.status, turn: gGomoku.turn, viewerChallenge: gomokuViewerChallenge,
        legalHints: '高价值空位推荐(你执黑): ' + recs,
        lastEvent: gGomoku.lastEvent,
      };
    }
    // minesweeper
    const rows = [];
    const frontier = [];
    for (let r = 0; r < MS_N; r++) {
      let line = 'R' + (r + 1) + ': ';
      for (let c = 0; c < MS_N; c++) {
        if (gMine.open[r][c]) line += (gMine.mines[r][c] ? '*' : String(gMine.adj[r][c])) + ' ';
        else if (gMine.flag[r][c]) line += 'F ';
        else {
          line += '. ';
          if (!gMine.generated || hasOpenNeighbor(r, c)) frontier.push((r + 1) + ',' + (c + 1));
        }
      }
      rows.push(line.trim());
    }
    return {
      game: 'minesweeper',
      boardText: '列: 1..9 (.=未开, F=红旗, 数字=周围雷数)\\n' + rows.join('\\n'),
      score: gMine.score, best: MS_N * MS_N - MS_MINES, status: gMine.status, turn: 'ai',
      legalHints: '可优先操作的前沿坐标(行,列): ' + frontier.slice(0, 12).join(' | '),
      lastEvent: gMine.lastEvent,
    };
  }
  function hasOpenNeighbor(r, c) {
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      const nr = r + dr, nc = c + dc;
      if (nr >= 0 && nr < MS_N && nc >= 0 && nc < MS_N && gMine.open[nr][nc]) return true;
    }
    return false;
  }

  function renderBuiltinGame() {
    const W = gCanvas.width, H = gCanvas.height;
    const bg = gCtx.createLinearGradient(0, 0, W, H);
    bg.addColorStop(0, '#091124'); bg.addColorStop(0.55, '#0f1c3a'); bg.addColorStop(1, '#080e1d');
    gCtx.fillStyle = bg; gCtx.fillRect(0, 0, W, H);

    // 左侧留主竞技区（给右侧小鲸鲸 Live2D 留出完美出镜空间！）
    const areaX = 72, areaY = 74, areaW = 730, areaH = 570;

    if (activeGame === '2048') {
      // 标题与计分牌
      gCtx.fillStyle = '#e0f2fe'; gCtx.font = '800 32px -apple-system,PingFang SC,sans-serif';
      gCtx.fillText('🧩 2048 冲分挑战', areaX, 114);
      gCtx.fillStyle = '#94a3b8'; gCtx.font = '600 16px -apple-system,PingFang SC,sans-serif';
      gCtx.fillText('小鲸鲸亲手操作 · 步数 ' + g2048.moves, areaX, 142);

      const drawStat = (x, label, val, col) => {
        gCtx.fillStyle = 'rgba(15,23,42,.82)'; gCtx.beginPath(); gCtx.roundRect(x, 82, 130, 58, 12); gCtx.fill();
        gCtx.strokeStyle = 'rgba(96,165,250,.32)'; gCtx.lineWidth = 1.5; gCtx.stroke();
        gCtx.fillStyle = '#94a3b8'; gCtx.font = '600 12px sans-serif'; gCtx.fillText(label, x + 14, 102);
        gCtx.fillStyle = col; gCtx.font = '800 24px sans-serif'; gCtx.fillText(String(val), x + 14, 130);
      };
      drawStat(areaX + 360, '当前分数', g2048.score, '#38bdf8');
      drawStat(areaX + 506, '历史最高', g2048.best, '#fbbf24');

      const bx = areaX + 100, by = 166, bSize = 468, pad = 12, cell = (bSize - pad * 5) / 4;
      gCtx.fillStyle = '#111d36'; gCtx.beginPath(); gCtx.roundRect(bx, by, bSize, bSize, 18); gCtx.fill();
      gCtx.strokeStyle = 'rgba(96,165,250,.3)'; gCtx.lineWidth = 2; gCtx.stroke();

      const palette = {
        0: ['#1a2947', '#475569'], 2: ['#1e3a5f', '#e0f2fe'], 4: ['#1d4ed8', '#eff6ff'],
        8: ['#2563eb', '#fff'], 16: ['#4f46e5', '#fff'], 32: ['#7c3aed', '#fff'],
        64: ['#9333ea', '#fff'], 128: ['#db2777', '#fff'], 256: ['#e11d48', '#fff'],
        512: ['#ea580c', '#fff'], 1024: ['#d97706', '#fff'], 2048: ['#eab308', '#0f172a'],
      };
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          const v = g2048.grid[r][c];
          const [fill, fg] = palette[v] || ['#f59e0b', '#0f172a'];
          const cx = bx + pad + c * (cell + pad), cy = by + pad + r * (cell + pad);
          gCtx.fillStyle = fill; gCtx.beginPath(); gCtx.roundRect(cx, cy, cell, cell, 12); gCtx.fill();
          if (v > 0) {
            gCtx.fillStyle = fg;
            gCtx.font = '800 ' + (v >= 1024 ? 30 : v >= 128 ? 36 : 42) + 'px -apple-system,sans-serif';
            gCtx.textAlign = 'center'; gCtx.textBaseline = 'middle';
            gCtx.fillText(String(v), cx + cell / 2, cy + cell / 2 + 2);
          }
        }
      }
      gCtx.textAlign = 'left'; gCtx.textBaseline = 'alphabetic';
      if (g2048.status !== 'playing') {
        gCtx.fillStyle = 'rgba(7,11,22,.76)'; gCtx.beginPath(); gCtx.roundRect(bx, by, bSize, bSize, 18); gCtx.fill();
        gCtx.fillStyle = g2048.status === 'won' ? '#fde047' : '#fda4af';
        gCtx.font = '800 40px sans-serif'; gCtx.textAlign = 'center';
        gCtx.fillText(g2048.status === 'won' ? '🏆 2048 通关！' : '💥 塞满啦！准备重开', bx + bSize / 2, by + bSize / 2);
        gCtx.textAlign = 'left';
      }
    } else if (activeGame === 'gomoku') {
      gCtx.fillStyle = '#e0f2fe'; gCtx.font = '800 28px -apple-system,PingFang SC,sans-serif';
      gCtx.fillText('⚫ 五子棋 · 小鲸鲸(黑) vs ' + (gomokuViewerChallenge ? 'B站弹幕水友(白)' : '电脑高手(白)'), areaX, 108);
      gCtx.fillStyle = '#93c5fd'; gCtx.font = '600 15px sans-serif';
      gCtx.fillText((gGomoku.status === 'playing' ? (gGomoku.turn === 'black' ? '▶ 轮到小鲸鲸执黑落子' : (gomokuViewerChallenge ? '▶ 轮到水友发坐标落白（如 H8）' : '▶ 电脑白子思考中…')) : '🏆 ' + gGomoku.winner + ' 获胜！') + '  |  小鲸鲸胜场: ' + gGomoku.score, areaX, 134);

      const bx = areaX + 110, by = 152, step = 33, bW = step * 14;
      gCtx.fillStyle = '#c89b62'; gCtx.beginPath(); gCtx.roundRect(bx - 28, by - 26, bW + 56, bW + 54, 14); gCtx.fill();
      gCtx.strokeStyle = '#6b471e'; gCtx.lineWidth = 1.2;
      for (let i = 0; i < 15; i++) {
        gCtx.beginPath(); gCtx.moveTo(bx, by + i * step); gCtx.lineTo(bx + bW, by + i * step); gCtx.stroke();
        gCtx.beginPath(); gCtx.moveTo(bx + i * step, by); gCtx.lineTo(bx + i * step, by + bW); gCtx.stroke();
        gCtx.fillStyle = '#4a2e10'; gCtx.font = '700 11px sans-serif'; gCtx.textAlign = 'center';
        gCtx.fillText(COLS[i], bx + i * step, by - 10);
        gCtx.textAlign = 'right'; gCtx.fillText(String(i + 1), bx - 10, by + i * step + 4);
      }
      gCtx.textAlign = 'left';
      for (const [sr, sc] of [[3, 3], [3, 11], [7, 7], [11, 3], [11, 11]]) {
        gCtx.fillStyle = '#4a2e10'; gCtx.beginPath(); gCtx.arc(bx + sc * step, by + sr * step, 4, 0, Math.PI * 2); gCtx.fill();
      }
      for (let r = 0; r < 15; r++) for (let c = 0; c < 15; c++) {
        const v = gGomoku.board[r][c];
        if (!v) continue;
        const cx = bx + c * step, cy = by + r * step;
        const gr = gCtx.createRadialGradient(cx - 4, cy - 4, 2, cx, cy, 14);
        if (v === 1) { gr.addColorStop(0, '#475569'); gr.addColorStop(1, '#090d16'); }
        else { gr.addColorStop(0, '#ffffff'); gr.addColorStop(1, '#cbd5e1'); }
        gCtx.fillStyle = gr; gCtx.beginPath(); gCtx.arc(cx, cy, 13.5, 0, Math.PI * 2); gCtx.fill();
        if (gGomoku.lastMove && gGomoku.lastMove.r === r && gGomoku.lastMove.c === c) {
          gCtx.strokeStyle = '#38bdf8'; gCtx.lineWidth = 2.6; gCtx.beginPath(); gCtx.arc(cx, cy, 15, 0, Math.PI * 2); gCtx.stroke();
        }
      }
      if (gGomoku.winLine.length >= 5) {
        gCtx.strokeStyle = '#facc15'; gCtx.lineWidth = 4;
        for (const [r, c] of gGomoku.winLine) {
          gCtx.beginPath(); gCtx.arc(bx + c * step, by + r * step, 16, 0, Math.PI * 2); gCtx.stroke();
        }
      }
    } else {
      // Minesweeper
      gCtx.fillStyle = '#e0f2fe'; gCtx.font = '800 30px -apple-system,PingFang SC,sans-serif';
      gCtx.fillText('💣 扫雷排雷整活（9×9 · 10 颗雷）', areaX, 110);
      gCtx.fillStyle = '#93c5fd'; gCtx.font = '600 15px sans-serif';
      gCtx.fillText('已掀开安全格：' + gMine.score + ' / ' + (MS_N * MS_N - MS_MINES) + '  |  状态：' + (gMine.status === 'playing' ? '排雷中' : gMine.status === 'won' ? '🏆 通关！' : '💥 踩雷了！'), areaX, 138);

      const bx = areaX + 118, by = 166, cell = 49;
      const numCol = { 1: '#60a5fa', 2: '#4ade80', 3: '#f87171', 4: '#a78bfa', 5: '#fb923c', 6: '#2dd4bf', 7: '#f472b6', 8: '#e2e8f0' };
      for (let i = 0; i < MS_N; i++) {
        gCtx.fillStyle = '#94a3b8'; gCtx.font = '700 13px sans-serif'; gCtx.textAlign = 'center';
        gCtx.fillText(String(i + 1), bx + i * cell + cell / 2, by - 8);
        gCtx.textAlign = 'right'; gCtx.fillText(String(i + 1), bx - 10, by + i * cell + cell / 2 + 5);
      }
      gCtx.textAlign = 'center'; gCtx.textBaseline = 'middle';
      for (let r = 0; r < MS_N; r++) for (let c = 0; c < MS_N; c++) {
        const x = bx + c * cell, y = by + r * cell;
        const opened = gMine.open[r][c];
        gCtx.fillStyle = opened ? (gMine.mines[r][c] ? '#dc2626' : '#0f1b33') : '#1e3257';
        gCtx.beginPath(); gCtx.roundRect(x + 2, y + 2, cell - 4, cell - 4, 8); gCtx.fill();
        gCtx.strokeStyle = opened ? 'rgba(148,163,184,.2)' : 'rgba(96,165,250,.38)'; gCtx.lineWidth = 1.2; gCtx.stroke();
        if (opened) {
          if (gMine.mines[r][c]) { gCtx.font = '24px sans-serif'; gCtx.fillText('💥', x + cell / 2, y + cell / 2 + 1); }
          else if (gMine.adj[r][c] > 0) { gCtx.fillStyle = numCol[gMine.adj[r][c]] || '#fff'; gCtx.font = '800 22px sans-serif'; gCtx.fillText(String(gMine.adj[r][c]), x + cell / 2, y + cell / 2 + 1); }
        } else if (gMine.flag[r][c]) {
          gCtx.font = '20px sans-serif'; gCtx.fillText('🚩', x + cell / 2, y + cell / 2 + 1);
        }
      }
      gCtx.textAlign = 'left'; gCtx.textBaseline = 'alphabetic';
    }
  }

  function syncGameStateToServer() {
    if (ws?.readyState !== WebSocket.OPEN) return;
    try { ws.send(JSON.stringify({ type: 'game_state', ...buildGameStatePayload() })); } catch {}
  }

  function executeAiPlayAction(val) {
    const clean = String(val || '').trim();
    if (/^restart$/i.test(clean)) {
      restartCurrentGame();
      return;
    }
    if (activeGame === '2048') move2048(clean);
    else if (activeGame === 'gomoku') placeGomoku(clean, 1, '小鲸鲸');
    else actMinesweeper(clean);
  }

  function restartCurrentGame() {
    if (activeGame === '2048') init2048();
    else if (activeGame === 'gomoku') initGomoku();
    else initMinesweeper();
    renderBuiltinGame();
    syncGameStateToServer();
  }

  function switchBuiltinGame(g) {
    activeGame = g;
    document.querySelectorAll('.gmBtn').forEach((b) => b.classList.toggle('pillActive', b.dataset.game === g));
    $('btnViewerChallenge').style.display = g === 'gomoku' ? 'inline-block' : 'none';
    restartCurrentGame();
  }

  // 允许在五子棋点击棋盘替白子落子测试
  gCanvas.addEventListener('click', (e) => {
    if (activeGame !== 'gomoku' || gGomoku.status !== 'playing') return;
    const rect = gCanvas.getBoundingClientRect();
    const px = (e.clientX - rect.left) * (gCanvas.width / rect.width);
    const py = (e.clientY - rect.top) * (gCanvas.height / rect.height);
    const bx = 72 + 110, by = 152, step = 33;
    const c = Math.round((px - bx) / step), r = Math.round((py - by) / step);
    if (r >= 0 && r < 15 && c >= 0 && c < 15 && gGomoku.board[r][c] === 0 && gGomoku.turn === 'white') {
      placeGomoku(COLS[c] + (r + 1), 2, '现场棋手');
    }
  });

  document.querySelectorAll('.gmBtn').forEach((b) => b.addEventListener('click', () => switchBuiltinGame(b.dataset.game)));
  $('btnGameRestart').addEventListener('click', restartCurrentGame);
  $('btnViewerChallenge').addEventListener('click', () => {
    gomokuViewerChallenge = !gomokuViewerChallenge;
    $('btnViewerChallenge').textContent = '💬 弹幕挑战:' + (gomokuViewerChallenge ? '开' : '关');
    $('btnViewerChallenge').classList.toggle('okBtn', gomokuViewerChallenge);
    syncGameStateToServer();
    toast(gomokuViewerChallenge ? '💬 已开启五子棋弹幕挑战！水友发坐标如 H8 即可落白子对战小鲸鲸' : '🤖 已切回电脑棋手对战');
  });

  init2048();
  renderBuiltinGame();

  // =========================================================================
  // 舞台四大内容源切换（自玩游戏 / 本地视频自控 / 共享电脑画面 / 纯杂谈）
  // =========================================================================
  function updateControlStatusUi() {
    const dot = $('ctrlDot'), txt = $('ctrlStatusText'), badge = $('pilotBadge'), info = $('ctrlInfoText');
    $('pilotKillRow').style.display = pilotConnected ? 'flex' : 'none';
    $('fmvCard').style.display = sourceMode === 'fmv' ? 'flex' : 'none';
    const winTag = pilotInfo?.windowFound && pilotInfo?.windowTitle
      ? (' · 已锁窗口「' + pilotInfo.windowTitle.slice(0, 12) + '」' + (pilotInfo.windowBounds ? ('(' + pilotInfo.windowBounds.w + '×' + pilotInfo.windowBounds.h + ')') : ''))
      : '';
    if (sourceMode === 'builtin_game') {
      dot.className = 'dot ok';
      txt.textContent = '🎮 小鲸鲸自玩: ' + activeGame.toUpperCase();
      badge.textContent = '内置自玩中'; badge.style.color = '#86efac';
      info.innerHTML = '当前为 <b>内置自玩游戏</b>：小鲸鲸亲自操作盘面并高能解说，无需任何人代点！';
    } else if (sourceMode === 'fmv') {
      if (pilotConnected) {
        dot.className = pilotEnabled ? 'dot ok' : 'dot warn';
        txt.textContent = pilotEnabled ? ('🕵️ 影游双脑接管' + (pilotInfo?.windowFound ? '·锁窗' : '')) : '⏸️ 影游操控已暂停';
        badge.textContent = pilotEnabled ? '快反+主播之手就绪' : '操控已暂停'; badge.style.color = pilotEnabled ? '#86efac' : '#fcd34d';
        info.innerHTML = '已开启 <b>互动影游双脑模式</b>' + winTag + '：说话中也能并行抢点倒计时选项、QTE 与坏结局重选！';
      } else {
        dot.className = screenStream ? 'dot warn' : 'dot';
        txt.textContent = screenStream ? '🕵️ 影游演练(未连鼠标)' : '🕵️ 请共享游戏窗口';
        badge.textContent = '等待主播之手'; badge.style.color = '#fcd34d';
        info.innerHTML = '请共享任意 Steam 剧情/互动影游窗口（如《人狼村之谜》《隐形守护者》），并在 Windows PowerShell 运行「🎬 操控/OBS」里的 <b>主播之手命令</b> 即可自适应键位并自动推进！';
      }
    } else if (sourceMode === 'local_video') {
      dot.className = 'dot ok';
      txt.textContent = '🎬 主播自控视频';
      badge.textContent = '视频遥控就绪'; badge.style.color = '#93c5fd';
      info.innerHTML = '当前为 <b>本地视频自控</b>：小鲸鲸可自己按暂停/播放/倒回重看名场面/调倍速，并同步听台词吐槽！';
    } else if (sourceMode === 'screen') {
      if (pilotConnected) {
        dot.className = pilotEnabled ? 'dot ok' : 'dot warn';
        txt.textContent = pilotEnabled ? '🖐️ 主播之手已接管' : '⏸️ 主播之手已暂停';
        badge.textContent = pilotEnabled ? '主播之手在线' : '操控已暂停'; badge.style.color = pilotEnabled ? '#86efac' : '#fcd34d';
        info.innerHTML = '已连接本机 <b>主播之手</b>' + winTag + '：小鲸鲸可亲手控制电脑里的 B 站播放器与桌面游戏！';
      } else {
        dot.className = screenStream ? 'dot ok' : 'dot warn';
        txt.textContent = screenStream ? '🖥️ 450ms高速盯屏' : '🖥️ 请选择共享画面';
        badge.textContent = '高速盯屏'; badge.style.color = '#93c5fd';
        info.innerHTML = '已共享电脑画面（450ms 高速盯屏）。如需让小鲸鲸亲手控制电脑 B 站或游戏，去「🎬 操控/OBS」启动 <b>主播之手</b>！';
      }
    } else {
      dot.className = 'dot ok';
      txt.textContent = '💬 弹幕杂谈电台';
      badge.textContent = '电台主控'; badge.style.color = '#c4b5fd';
      info.innerHTML = '纯杂谈电台模式：小鲸鲸主导话题、互动玩梗、接受弹幕点歌。';
    }
  }

  function setSourceMode(mode) {
    sourceMode = mode;
    document.querySelectorAll('.srcBtn').forEach((b) => b.classList.remove('pillActive'));
    const btnMap = { builtin_game: 'btnSrcGame', fmv: 'btnSrcFmv', local_video: 'btnSrcVideo', screen: 'btnSrcScreen', chat: 'btnSrcChat' };
    $(btnMap[mode])?.classList.add('pillActive');

    const isVidSource = mode === 'screen' || mode === 'fmv';
    $('gameStageWrap').classList.toggle('active', mode === 'builtin_game');
    $('studioBackdrop').classList.toggle('hidden', mode !== 'chat' && !(isVidSource && !screenStream) && !(mode === 'local_video' && !localVideoUrl));
    $('screenVideo').classList.toggle('active', (isVidSource && Boolean(screenStream)) || (mode === 'local_video' && Boolean(localVideoUrl)));

    if (mode === 'builtin_game') {
      selectSceneBtn('game');
      renderBuiltinGame();
      syncGameStateToServer();
    } else if (mode === 'fmv') {
      if ($('inpTitle').value.includes('2048')) $('inpTitle').value = '小鲸鲸实况剧情影游 · 边推边聊！';
      selectSceneBtn('fmv');
    } else if (mode === 'local_video') {
      selectSceneBtn('watch');
    } else if (mode === 'chat') {
      selectSceneBtn('chat');
    }
    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'source_mode', mode }));
    }
    updateControlStatusUi();
  }

  function selectSceneBtn(sc) {
    document.querySelectorAll('.sceneBtn').forEach((x) => x.classList.toggle('pillActive', x.dataset.scene === sc));
    pushConfigUpdate();
  }

  $('btnSrcGame').addEventListener('click', () => {
    stopScreenShare(false);
    setSourceMode('builtin_game');
  });
  $('btnSrcFmv').addEventListener('click', () => {
    setSourceMode('fmv');
    if (!screenStream) toggleScreenShare('fmv');
  });
  $('btnSrcVideo').addEventListener('click', () => {
    $('inpLocalVideo').click();
  });
  $('btnSrcScreen').addEventListener('click', () => {
    setSourceMode('screen');
    if (!screenStream) toggleScreenShare('screen');
  });
  $('btnSrcChat').addEventListener('click', () => {
    stopScreenShare(false);
    stopLocalVideo();
    setSourceMode('chat');
  });
  $('chkFmvReflex').addEventListener('change', () => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'fmv_toggle_reflex', enabled: $('chkFmvReflex').checked }));
  });
  $('btnClearFmvMem').addEventListener('click', () => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'fmv_clear_memory' }));
    $('fmvLedgerBox').textContent = '剧情推理账本已清空，准备开启新章节！';
  });

  // =========================================================================
  // 本地视频导入 + 小鲸鲸亲手遥控（暂停 / 播放 / 倒回 / 快进 / 倍速）
  // =========================================================================
  function stopLocalVideo() {
    if (videoStateTimer) { clearInterval(videoStateTimer); videoStateTimer = null; }
    if (localVideoAudioNode) { try { localVideoAudioNode.proc.disconnect(); localVideoAudioNode.silentGain.disconnect(); } catch {} localVideoAudioNode = null; }
    if (localVideoUrl) { URL.revokeObjectURL(localVideoUrl); localVideoUrl = ''; }
    localVideoTitle = '';
    const vid = $('screenVideo');
    if (!screenStream) { vid.pause(); vid.removeAttribute('src'); vid.load(); }
  }

  $('inpLocalVideo').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    stopScreenShare(false);
    stopLocalVideo();
    localVideoUrl = URL.createObjectURL(file);
    localVideoTitle = file.name.replace(/\\.[^.]+$/, '');
    const vid = $('screenVideo');
    vid.srcObject = null;
    vid.src = localVideoUrl;
    vid.muted = false;
    vid.controls = true;
    $('inpTitle').value = '小鲸鲸审判《' + localVideoTitle.slice(0, 18) + '》！';
    setSourceMode('local_video');
    await vid.play().catch(() => {});

    // 捕获本地视频音轨送入通道 2 后台听译台词 + 本地录制混音
    try {
      const capStream = vid.captureStream ? vid.captureStream() : (vid.mozCaptureStream ? vid.mozCaptureStream() : null);
      if (capStream && capStream.getAudioTracks().length) {
        ensureCaptureCtx();
        const aStream = new MediaStream(capStream.getAudioTracks());
        const src = captureCtx.createMediaStreamSource(aStream);
        const proc = captureCtx.createScriptProcessor(4096, 1, 1);
        const silentGain = captureCtx.createGain();
        silentGain.gain.value = 0;
        proc.onaudioprocess = (ev) => {
          if (!isLive || sourceMode !== 'local_video') return;
          sendTaggedPcm(2, downsampleToPcm16k(ev.inputBuffer.getChannelData(0), captureCtx.sampleRate));
        };
        src.connect(proc); proc.connect(silentGain); silentGain.connect(captureCtx.destination);
        localVideoAudioNode = { src, proc, silentGain };
        ensurePlayAudio();
        try { recScreenSource = playCtx.createMediaStreamSource(aStream); recScreenSource.connect(recAudioDest); } catch {}
      }
    } catch {}

    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'screen_surface', surface: 'browser' }));
    startFastFrameSampler();
    videoStateTimer = setInterval(pushVideoState, 1200);
    pushVideoState();
    toast('🎬 已导入视频《' + localVideoTitle + '》，开播后小鲸鲸将亲手遥控暂停/倒回锐评！');
    e.target.value = '';
  });

  function pushVideoState() {
    if (sourceMode !== 'local_video' || ws?.readyState !== WebSocket.OPEN) return;
    const vid = $('screenVideo');
    try {
      ws.send(JSON.stringify({
        type: 'video_state',
        title: localVideoTitle,
        playing: !vid.paused && !vid.ended,
        currentTime: Number(vid.currentTime || 0),
        duration: Number(vid.duration || 0),
        playbackRate: Number(vid.playbackRate || 1),
      }));
    } catch {}
  }

  function executeLocalVideoCtrl(cmd) {
    if (sourceMode !== 'local_video') return;
    const vid = $('screenVideo');
    const act = cmd.action;
    let label = '';
    if (act === 'pause') { vid.pause(); label = '⏸️ 小鲸鲸按了暂停，准备细扒细节！'; }
    else if (act === 'play') { vid.play().catch(() => {}); label = '▶️ 小鲸鲸点击继续播放'; }
    else if (act === 'back') { vid.currentTime = Math.max(0, vid.currentTime - 5); label = '⏪ 小鲸鲸倒回 5 秒重看名场面！'; }
    else if (act === 'forward') { vid.currentTime = Math.min(vid.duration || 9999, vid.currentTime + 8); label = '⏩ 小鲸鲸快进 8 秒跳过前戏'; }
    else if (act === 'seek') { vid.currentTime = Math.max(0, Math.min(vid.duration || 9999, Number(cmd.sec || 0))); label = '🎯 小鲸鲸拖动进度条到 ' + Math.round(vid.currentTime) + 's'; }
    else if (act === 'speed') { vid.playbackRate = Number(cmd.rate || 1); label = '⚡ 小鲸鲸切换 ' + vid.playbackRate + 'x 倍速'; }
    if (label) {
      flashAiAction(label);
      appendConsoleLog('🎬 遥控', '小鲸鲸', label, 'act');
    }
    pushVideoState();
  }

  // =========================================================================
  // 主播浮窗拖拽 + 外观同步
  // =========================================================================
  const avatarBox = $('avatarBox');
  const stageBox = $('stageBox');
  function applyAvatarBoxSize() {
    avatarBox.style.width = l2dSizePct + '%';
    avatarBox.style.height = Math.min(92, Math.round(l2dSizePct * 2.08)) + '%';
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
    dragging = true; avatarDragMoved = false;
    const sr = stageBox.getBoundingClientRect(), br = avatarBox.getBoundingClientRect();
    dragStartX = e.clientX; dragStartY = e.clientY;
    boxStartLeft = br.left - sr.left; boxStartTop = br.top - sr.top;
    avatarBox.style.right = 'auto'; avatarBox.style.bottom = 'auto';
    avatarBox.style.left = (boxStartLeft / sr.width * 100).toFixed(2) + '%';
    avatarBox.style.top = (boxStartTop / sr.height * 100).toFixed(2) + '%';
    avatarBox.classList.add('dragging');
    avatarBox.setPointerCapture(e.pointerId);
  });
  avatarBox.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const dx = e.clientX - dragStartX, dy = e.clientY - dragStartY;
    if (Math.hypot(dx, dy) > 4) avatarDragMoved = true;
    const sr = stageBox.getBoundingClientRect(), br = avatarBox.getBoundingClientRect();
    avatarBox.style.left = (Math.max(-br.width * 0.25, Math.min(sr.width - br.width * 0.75, boxStartLeft + dx)) / sr.width * 100).toFixed(2) + '%';
    avatarBox.style.top = (Math.max(-br.height * 0.15, Math.min(sr.height - br.height * 0.75, boxStartTop + dy)) / sr.height * 100).toFixed(2) + '%';
  });
  const endDrag = () => { dragging = false; avatarBox.classList.remove('dragging'); };
  avatarBox.addEventListener('pointerup', endDrag);
  avatarBox.addEventListener('pointercancel', endDrag);
  window.addEventListener('resize', resizePixiToBox);
  new ResizeObserver(() => resizePixiToBox()).observe(avatarBox);

  function currentAvatarConfig() { return { style: l2dStyle, flipX: l2dFlipX, zoom: l2dZoom }; }
  function currentHudConfig() { return { showBadge: $('chkHudBadge').checked, showSubtitles: $('chkHudSub').checked, showDanmaku: $('chkHudDm').checked }; }
  function syncConfigsToMirrors() {
    const avatarConfig = currentAvatarConfig(), hudConfig = currentHudConfig();
    applyHudConfig(hudConfig);
    bc?.postMessage({ type: 'avatar_config', avatarConfig });
    bc?.postMessage({ type: 'hud_config', hudConfig });
    bc?.postMessage({ type: 'live_state', live: isLive, title: $('inpTitle').value.trim(), scene: getSelectedScene() });
    if (ws?.readyState === WebSocket.OPEN) { try { ws.send(JSON.stringify({ type: 'mirror_sync', avatarConfig, hudConfig })); } catch {} }
  }
  syncManualCueToMirrors = function (emotion, action) {
    bc?.postMessage({ type: 'clause_cue', emotion, action });
    if (ws?.readyState === WebSocket.OPEN) { try { ws.send(JSON.stringify({ type: 'mirror_sync', manualCue: { emotion, action } })); } catch {} }
  };
  if (bc) bc.onmessage = (e) => { if (e.data?.type === 'overlay_hello') syncConfigsToMirrors(); };

  // 右侧栏绑定
  document.querySelectorAll('.sideTab').forEach((btn) => btn.addEventListener('click', () => {
    document.querySelectorAll('.sideTab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.pane').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active'); $(btn.dataset.pane).classList.add('active');
  }));
  function getSelectedScene() { return document.querySelector('.sceneBtn.pillActive')?.dataset.scene || 'game'; }
  function getSelectedPace() { return document.querySelector('.paceBtn.pillActive')?.dataset.pace || 'normal'; }
  function pushConfigUpdate() {
    const payload = {
      type: 'update_config',
      title: $('inpTitle').value.trim() || '小鲸鲸的 AI 虚拟主播直播间',
      scene: getSelectedScene(), pace: getSelectedPace(),
      topicHint: $('inpTopicHint').value.trim(),
      micEnabled: $('chkMic').checked, commentaryEnabled: $('chkAutoComment').checked,
    };
    updateBadgeLiveState(isLive, payload.title, payload.scene);
    bc?.postMessage({ type: 'live_state', live: isLive, title: payload.title, scene: payload.scene });
    if (ws?.readyState === WebSocket.OPEN) { try { ws.send(JSON.stringify(payload)); } catch {} }
  }
  document.querySelectorAll('.sceneBtn').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.sceneBtn').forEach((x) => x.classList.remove('pillActive')); b.classList.add('pillActive'); pushConfigUpdate();
  }));
  document.querySelectorAll('.paceBtn').forEach((b) => b.addEventListener('click', () => {
    document.querySelectorAll('.paceBtn').forEach((x) => x.classList.remove('pillActive')); b.classList.add('pillActive'); pushConfigUpdate();
  }));
  $('inpTitle').addEventListener('change', pushConfigUpdate);
  $('inpTopicHint').addEventListener('change', pushConfigUpdate);
  $('chkAutoComment').addEventListener('change', pushConfigUpdate);
  $('chkPreviewAudio').addEventListener('change', () => { if (sourceMode === 'screen' || sourceMode === 'fmv') $('screenVideo').muted = !$('chkPreviewAudio').checked; });

  $('btnPilotToggle').addEventListener('click', () => {
    pilotEnabled = !pilotEnabled;
    $('btnPilotToggle').textContent = pilotEnabled ? '🛑 紧急暂停电脑键鼠操控' : '▶️ 恢复主播键鼠操控';
    $('btnPilotToggle').className = pilotEnabled ? 'sm dangerBtn' : 'sm okBtn';
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'pilot_toggle', enabled: pilotEnabled }));
    updateControlStatusUi();
  });

  $('chkMic').addEventListener('change', async () => {
    if ($('chkMic').checked) {
      try { await startMicCapture(); toast('🎤 已开启麦克风插话'); }
      catch (err) { $('chkMic').checked = false; toast('麦克风开启失败: ' + (err?.message || err)); }
    } else { stopMicCapture(); toast('🎙️ 已切回纯单人主播模式'); }
    pushConfigUpdate();
  });

  document.querySelectorAll('.styleBtn').forEach((b) => b.addEventListener('click', () => {
    l2dStyle = b.dataset.style; localStorage.setItem('pet_live_style', l2dStyle);
    document.querySelectorAll('.styleBtn').forEach((x) => x.classList.toggle('pillActive', x === b));
    layoutLive2dModel(0); syncConfigsToMirrors();
  }));
  $('btnFlipX').addEventListener('click', () => { l2dFlipX = !l2dFlipX; localStorage.setItem('pet_live_flipx', l2dFlipX ? '1' : '0'); layoutLive2dModel(0); syncConfigsToMirrors(); });
  $('btnResetPos').addEventListener('click', () => { avatarBox.style.left = 'auto'; avatarBox.style.top = 'auto'; avatarBox.style.right = '1%'; avatarBox.style.bottom = '0'; });
  $('rngSize').addEventListener('input', () => { l2dSizePct = Number($('rngSize').value); localStorage.setItem('pet_live_size', String(l2dSizePct)); applyAvatarBoxSize(); });
  $('rngZoom').addEventListener('input', () => { l2dZoom = Number($('rngZoom').value); localStorage.setItem('pet_live_zoom', l2dZoom.toFixed(2)); $('valZoom').textContent = l2dZoom.toFixed(2); layoutLive2dModel(0); syncConfigsToMirrors(); });
  document.querySelectorAll('.cueBtn').forEach((b) => b.addEventListener('click', () => { triggerEmotion(b.dataset.emo, 4200); triggerAction(b.dataset.act); syncManualCueToMirrors(b.dataset.emo, b.dataset.act); }));
  ['chkHudBadge', 'chkHudSub', 'chkHudDm'].forEach((id) => $(id).addEventListener('change', syncConfigsToMirrors));

  // ── 高速 450ms 画面帧差采样 + 音频采集 ──
  function downsampleToPcm16k(float32, inputRate) {
    const ratio = inputRate / 16000;
    const outLen = Math.max(1, Math.floor(float32.length / ratio));
    const pcm = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const s = Math.max(-1, Math.min(1, float32[Math.min(float32.length - 1, Math.floor(i * ratio))]));
      pcm[i] = s < 0 ? s * 32768 : s * 32767;
    }
    return pcm;
  }
  function sendTaggedPcm(ch, int16Arr) {
    if (!ws || ws.readyState !== WebSocket.OPEN || !isLive || !int16Arr.length) return;
    const out = new Uint8Array(1 + int16Arr.byteLength);
    out[0] = ch;
    out.set(new Uint8Array(int16Arr.buffer, int16Arr.byteOffset, int16Arr.byteLength), 1);
    try { ws.send(out); } catch {}
  }
  function ensureCaptureCtx() {
    if (!captureCtx) captureCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (captureCtx.state === 'suspended') captureCtx.resume().catch(() => {});
  }
  async function startMicCapture() {
    if (micStream) return;
    micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
    ensureCaptureCtx();
    const src = captureCtx.createMediaStreamSource(micStream);
    const proc = captureCtx.createScriptProcessor(4096, 1, 1);
    const silentGain = captureCtx.createGain(); silentGain.gain.value = 0;
    proc.onaudioprocess = (e) => { if ($('chkMic').checked && isLive) sendTaggedPcm(1, downsampleToPcm16k(e.inputBuffer.getChannelData(0), captureCtx.sampleRate)); };
    src.connect(proc); proc.connect(silentGain); silentGain.connect(captureCtx.destination);
    micAudioNode = { src, proc, silentGain };
    if (playCtx && recAudioDest) { try { recMicSource = playCtx.createMediaStreamSource(micStream); recMicSource.connect(recAudioDest); } catch {} }
  }
  function stopMicCapture() {
    if (micAudioNode) { try { micAudioNode.src.disconnect(); micAudioNode.proc.disconnect(); micAudioNode.silentGain.disconnect(); } catch {} micAudioNode = null; }
    if (recMicSource) { try { recMicSource.disconnect(); } catch {} recMicSource = null; }
    if (micStream) { micStream.getTracks().forEach((t) => t.stop()); micStream = null; }
  }

  const diffCanvas = document.createElement('canvas'); diffCanvas.width = 16; diffCanvas.height = 9;
  const diffCtx = diffCanvas.getContext('2d', { willReadFrequently: true });
  const snapCanvas = document.createElement('canvas'); const snapCtx = snapCanvas.getContext('2d');

  function startFastFrameSampler() {
    if (frameSamplerTimer) clearInterval(frameSamplerTimer);
    prevLumaGrid = null; lastFrameSentAt = 0;
    frameSamplerTimer = setInterval(() => captureAndSendScreenFrame(false), 450);
    setTimeout(() => captureAndSendScreenFrame(true), 250);
  }

  function drawInvisibleAiGrid(ctx, cw, ch) {
    // 只画在发给 AI 大脑的离屏 JPEG 上（观众画面、OBS 与录屏 100% 干净无网格！）
    ctx.save();
    ctx.lineWidth = 1;
    ctx.font = 'bold 11px monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 1; i <= 9; i++) {
      const f = i / 10;
      const x = Math.round(cw * f) + 0.5;
      const y = Math.round(ch * f) + 0.5;
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.36)';
      ctx.setLineDash([4, 4]);
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, ch); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(cw, y); ctx.stroke();
      ctx.setLineDash([]);
      const lbl = f.toFixed(1);
      // 刻度文字正居中压在对应虚线上，配半透明深底防误读偏移
      const drawBadge = (bx, by) => {
        ctx.fillStyle = 'rgba(2, 6, 23, 0.72)';
        ctx.fillRect(bx - 12, by - 6, 24, 12);
        ctx.fillStyle = 'rgba(125, 211, 252, 0.96)';
        ctx.fillText(lbl, bx, by);
      };
      drawBadge(x, 8);
      drawBadge(x, ch - 8);
      drawBadge(14, y);
      drawBadge(cw - 14, y);
    }
    ctx.restore();
  }

  function captureAndSendScreenFrame(force = false) {
    if (!isLive || !ws || ws.readyState !== WebSocket.OPEN) return;
    if (sourceMode !== 'screen' && sourceMode !== 'fmv' && sourceMode !== 'local_video') return;
    const vid = $('screenVideo');
    if (vid.readyState < 2 || !vid.videoWidth || !vid.videoHeight) return;
    diffCtx.drawImage(vid, 0, 0, 16, 9);
    const px = diffCtx.getImageData(0, 0, 16, 9).data;
    const luma = new Uint8Array(144);
    for (let i = 0; i < 144; i++) luma[i] = Math.round(px[i * 4] * 0.299 + px[i * 4 + 1] * 0.587 + px[i * 4 + 2] * 0.114);
    let changeScore = 1;
    if (prevLumaGrid) {
      let diff = 0;
      for (let i = 0; i < 144; i++) diff += Math.abs(luma[i] - prevLumaGrid[i]);
      changeScore = Math.min(1, diff / (144 * 255));
    }
    const now = Date.now();
    const minDiff = sourceMode === 'fmv' ? 0.018 : 0.032;
    const maxGap = sourceMode === 'fmv' ? 2200 : 4200;
    if (!force && changeScore < minDiff && now - lastFrameSentAt < maxGap) return;
    prevLumaGrid = luma; lastFrameSentAt = now;
    const scale = Math.min(1, 960 / vid.videoWidth);
    const cw = Math.max(320, Math.round(vid.videoWidth * scale));
    const ch = Math.max(180, Math.round(vid.videoHeight * scale));
    if (snapCanvas.width !== cw || snapCanvas.height !== ch) { snapCanvas.width = cw; snapCanvas.height = ch; }
    snapCtx.drawImage(vid, 0, 0, cw, ch);
    if (sourceMode === 'fmv') drawInvisibleAiGrid(snapCtx, cw, ch);
    const b64 = snapCanvas.toDataURL('image/jpeg', sourceMode === 'fmv' ? 0.78 : 0.74).split(',')[1] || '';
    if (!b64) return;
    try {
      ws.send(JSON.stringify({
        type: 'frame', data: b64, width: cw, height: ch,
        changeScore: Number(changeScore.toFixed(4)),
        label: sourceMode === 'fmv' ? '互动影游实时画面(带10x10坐标标尺)' : (sourceMode === 'local_video' ? ('舞台视频《' + localVideoTitle + '》') : '直播共享电脑画面'),
        force,
      }));
    } catch {}
  }

  async function toggleScreenShare(targetMode = 'screen') {
    if (screenStream) { stopScreenShare(true); return; }
    try {
      stopLocalVideo();
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } },
        audio: true,
      });
      screenStream = stream;
      const vid = $('screenVideo');
      vid.controls = false;
      vid.removeAttribute('src');
      vid.srcObject = stream;
      vid.muted = !$('chkPreviewAudio').checked;
      await vid.play().catch(() => {});
      const vTrack = stream.getVideoTracks()[0];
      const surface = vTrack?.getSettings?.().displaySurface || 'unknown';
      vTrack.onended = () => stopScreenShare(true);
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'screen_surface', surface }));

      const aTracks = stream.getAudioTracks();
      if (aTracks.length > 0) {
        ensureCaptureCtx();
        const aStream = new MediaStream([aTracks[0]]);
        const src = captureCtx.createMediaStreamSource(aStream);
        const proc = captureCtx.createScriptProcessor(4096, 1, 1);
        const silentGain = captureCtx.createGain(); silentGain.gain.value = 0;
        proc.onaudioprocess = (e) => { if (isLive && (sourceMode === 'screen' || sourceMode === 'fmv')) sendTaggedPcm(2, downsampleToPcm16k(e.inputBuffer.getChannelData(0), captureCtx.sampleRate)); };
        src.connect(proc); proc.connect(silentGain); silentGain.connect(captureCtx.destination);
        screenAudioNode = { src, proc, silentGain };
        ensurePlayAudio();
        try { recScreenSource = playCtx.createMediaStreamSource(aStream); recScreenSource.connect(recAudioDest); } catch {}
      }
      setSourceMode(targetMode === 'fmv' ? 'fmv' : 'screen');
      startFastFrameSampler();
      toast(targetMode === 'fmv'
        ? '🕵️ 已进入互动影游双脑模式（带隐形坐标网格 + 450ms 快反扫描）！'
        : (aTracks.length ? '🖥️ 电脑画面 + 独立音轨已共享（450ms 高速盯屏）' : '🖥️ 电脑画面已共享'));
    } catch (err) {
      if (err?.name !== 'NotAllowedError') toast('共享画面失败: ' + (err?.message || err));
    }
  }

  function stopScreenShare(notify = true) {
    if (frameSamplerTimer && sourceMode !== 'local_video') { clearInterval(frameSamplerTimer); frameSamplerTimer = null; }
    if (screenAudioNode) { try { screenAudioNode.src.disconnect(); screenAudioNode.proc.disconnect(); screenAudioNode.silentGain.disconnect(); } catch {} screenAudioNode = null; }
    if (recScreenSource && (sourceMode === 'screen' || sourceMode === 'fmv')) { try { recScreenSource.disconnect(); } catch {} recScreenSource = null; }
    if (screenStream) { screenStream.getTracks().forEach((t) => t.stop()); screenStream = null; }
    if (sourceMode === 'screen' || sourceMode === 'fmv') {
      const vid = $('screenVideo'); vid.srcObject = null; vid.classList.remove('active');
      $('studioBackdrop').classList.remove('hidden');
      updateControlStatusUi();
    }
    if (notify && ws?.readyState === WebSocket.OPEN) { try { ws.send(JSON.stringify({ type: 'screen_stopped' })); } catch {} }
  }

  // ── 本地一键合成实况录像（自动兼容内置游戏 / 本地视频 / 共享画面） ──
  let mediaRecorder = null, recChunks = [], recRaf = 0, recCanvas = null, recCtx = null, recStartAt = 0, recTickTimer = null;
  function drawCompositeFrame() {
    if (!mediaRecorder || mediaRecorder.state !== 'recording') return;
    const W = recCanvas.width, H = recCanvas.height;
    const grad = recCtx.createLinearGradient(0, 0, W, H);
    grad.addColorStop(0, '#081022'); grad.addColorStop(1, '#0c1730');
    recCtx.fillStyle = grad; recCtx.fillRect(0, 0, W, H);

    if (sourceMode === 'builtin_game') {
      try { recCtx.drawImage(gCanvas, 0, 0, W, H); } catch {}
    } else if (sourceMode === 'screen' || sourceMode === 'fmv' || sourceMode === 'local_video') {
      const vid = $('screenVideo');
      if (vid.readyState >= 2 && vid.videoWidth > 0) {
        const s = Math.min(W / vid.videoWidth, H / vid.videoHeight);
        const dw = vid.videoWidth * s, dh = vid.videoHeight * s;
        recCtx.drawImage(vid, (W - dw) / 2, (H - dh) / 2, dw, dh);
      }
    }

    const sr = stageBox.getBoundingClientRect(), ar = avatarBox.getBoundingClientRect(), l2d = $('l2dCanvas');
    if (sr.width > 0 && sr.height > 0 && l2d.width > 0) {
      try {
        recCtx.drawImage(l2d, ((ar.left - sr.left) / sr.width) * W, ((ar.top - sr.top) / sr.height) * H, (ar.width / sr.width) * W, (ar.height / sr.height) * H);
      } catch {}
    }

    if ($('chkHudBadge').checked) {
      recCtx.save();
      recCtx.fillStyle = 'rgba(7,12,24,0.74)'; recCtx.beginPath(); recCtx.roundRect(18, 18, 380, 34, 17); recCtx.fill();
      recCtx.fillStyle = isLive ? '#ff4769' : '#94a3b8'; recCtx.beginPath(); recCtx.arc(36, 35, 5, 0, Math.PI * 2); recCtx.fill();
      recCtx.fillStyle = '#f8fafc'; recCtx.font = 'bold 15px -apple-system,PingFang SC,sans-serif';
      recCtx.fillText((isLive ? 'LIVE  ' : 'REC  ') + ($('inpTitle').value.trim() || '小鲸鲸直播间').slice(0, 22), 48, 40);
      recCtx.restore();
    }
    if ($('chkHudDm').checked && activeStageDanmaku.length) {
      recCtx.save(); recCtx.font = '600 15px -apple-system,PingFang SC,sans-serif';
      let y = H - 96;
      for (let i = activeStageDanmaku.length - 1; i >= 0; i--) {
        const d = activeStageDanmaku[i], txt = d.label.slice(0, 32);
        const tw = Math.min(460, recCtx.measureText(txt).width + 24);
        recCtx.fillStyle = d.kind === 'gift' ? 'rgba(217,119,6,0.82)' : d.kind === 'sc' ? 'rgba(219,39,119,0.84)' : 'rgba(9,14,27,0.72)';
        recCtx.beginPath(); recCtx.roundRect(18, y - 26, tw, 30, 12); recCtx.fill();
        recCtx.fillStyle = '#fff'; recCtx.fillText(txt, 30, y - 6); y -= 36;
      }
      recCtx.restore();
    }
    if ($('chkHudSub').checked && currentSubtitleText) {
      recCtx.save(); recCtx.font = 'bold 21px -apple-system,PingFang SC,sans-serif';
      const txt = currentSubtitleText.slice(0, 42);
      const tw = Math.min(W - 80, recCtx.measureText(txt).width + 38);
      const bx = (W - tw) / 2, by = H - 56;
      recCtx.fillStyle = 'rgba(7,11,22,0.84)'; recCtx.beginPath(); recCtx.roundRect(bx, by, tw, 40, 14); recCtx.fill();
      recCtx.fillStyle = '#fff'; recCtx.textAlign = 'center'; recCtx.fillText(txt, W / 2, by + 27);
      recCtx.restore();
    }
    recRaf = requestAnimationFrame(drawCompositeFrame);
  }

  function toggleRecording() {
    if (mediaRecorder && mediaRecorder.state === 'recording') { mediaRecorder.stop(); return; }
    ensurePlayAudio();
    recCanvas = document.createElement('canvas'); recCanvas.width = 1280; recCanvas.height = 720; recCtx = recCanvas.getContext('2d');
    const vidStream = recCanvas.captureStream(30);
    const tracks = [...vidStream.getVideoTracks(), ...(recAudioDest?.stream?.getAudioTracks() || [])];
    const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus') ? 'video/webm;codecs=vp9,opus' : 'video/webm';
    recChunks = [];
    mediaRecorder = new MediaRecorder(new MediaStream(tracks), { mimeType: mime, videoBitsPerSecond: 4500000 });
    mediaRecorder.ondataavailable = (e) => { if (e.data?.size > 0) recChunks.push(e.data); };
    mediaRecorder.onstop = () => {
      cancelAnimationFrame(recRaf); clearInterval(recTickTimer); $('btnRecord').innerHTML = '⏺️ 录实况';
      const blob = new Blob(recChunks, { type: mime }), url = URL.createObjectURL(blob), a = document.createElement('a');
      a.href = url; a.download = 'xiaojingjing-live-' + new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12) + '.webm'; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 15000);
      toast('🎬 实况录像已下载到本地！');
    };
    mediaRecorder.start(1000); recStartAt = Date.now(); recRaf = requestAnimationFrame(drawCompositeFrame);
    recTickTimer = setInterval(() => {
      const s = Math.floor((Date.now() - recStartAt) / 1000);
      $('btnRecord').innerHTML = '<span class="recDot"></span>停录 ' + String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
    }, 500);
    $('btnRecord').innerHTML = '<span class="recDot"></span>停录 00:00';
    toast('⏺️ 已开始本地合成录制');
  }
  $('btnRecord').addEventListener('click', toggleRecording);

  // OBS 绿幕窗 & 透明源 URL & 纯净全屏
  function openObsGreenPopup(withHud = true) {
    const w = window.open('/live?mode=overlay&bg=green&hud=' + (withHud ? '1' : '0'), 'dsh_vtuber_obs_green', 'width=640,height=720,menubar=no,toolbar=no,location=no,status=no');
    if (!w) toast('浏览器拦截了弹窗，请允许本站点弹出窗口');
    else setTimeout(syncConfigsToMirrors, 900);
  }
  $('btnPopupObs').addEventListener('click', () => openObsGreenPopup(true));
  $('btnPopupGreen').addEventListener('click', () => openObsGreenPopup(true));
  $('btnPopupGreenPure').addEventListener('click', () => openObsGreenPopup(false));

  function renderObsUrl() {
    $('obsUrlBox').textContent = location.origin + '/live?mode=overlay&bg=transparent&hud=1&ot=' + encodeURIComponent(cachedOverlayToken || '');
  }
  $('btnCopyObsUrl').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('obsUrlBox').textContent); toast('📋 已复制 OBS 透明源 URL'); } catch { toast('复制失败'); }
  });
  $('btnCopyPilotCmd').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText($('pilotCmdBox').textContent); toast('📋 已复制主播之手启动命令'); } catch { toast('复制失败'); }
  });
  $('btnRotateObsTok').addEventListener('click', async () => {
    const r = await fetch('/api/live/overlay-token/rotate', { method: 'POST' }).then((x) => x.json()).catch(() => null);
    if (r?.ok && r.overlayToken) { cachedOverlayToken = r.overlayToken; renderObsUrl(); toast('🔄 OBS 只读 Token 已刷新'); }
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

  // ── WebSocket /ws/live ──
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
    $('roomStatusText').textContent = connected && info ? ('弹幕 #' + info.roomId) : (st?.state === 'connecting' ? '连接弹幕中…' : '弹幕未连接');
    $('roomMetaPill').textContent = connected && info ? ((info.uname || '直播间') + ' · #' + info.roomId) : '未连接';
    $('btnDisconnectRoom').style.display = connected ? 'inline-block' : 'none';
    if (st?.stats) updateStatsHud(st.stats);
  }

  function showPilotClickRipple(x, y) {
    const el = $('pilotRipple');
    el.classList.remove('pop');
    el.style.left = (x * 100).toFixed(1) + '%';
    el.style.top = (y * 100).toFixed(1) + '%';
    el.style.opacity = '1';
    el.style.transform = 'translate(-50%,-50%) scale(.4)';
    requestAnimationFrame(() => el.classList.add('pop'));
  }

  function renderFmvLedger(mem) {
    if (!mem) return;
    const lines = [];
    if (mem.controls?.verifiedAdvance) lines.push('✅ 翻页键：' + mem.controls.verifiedAdvance);
    if (mem.controls?.badAdvanceKeys?.length) lines.push('⛔ 禁用误触：' + mem.controls.badAdvanceKeys.map((b) => b.key + '(' + b.reason + ')').join('；'));
    if (mem.controls?.keyMapNotes?.length) lines.push('📘 键位：' + mem.controls.keyMapNotes.slice(-2).join('；'));
    if (mem.recentChoices?.length) lines.push('🎯 抉择：' + mem.recentChoices.slice(-4).map((c) => '「' + c.label + '」').join(' → '));
    if (mem.deadEnds?.length) lines.push('💀 死局：' + mem.deadEnds.slice(-3).map((d) => d.note).join('；'));
    if (mem.plotBeats?.length) lines.push('📖 剧情：' + mem.plotBeats.slice(-4).map((p) => p.text).join(' → '));
    $('fmvLedgerBox').textContent = lines.length ? lines.join(' | ') : '等待剧情推进与自适应键位记录…';
  }

  function connectStudioWs() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(proto + '//' + location.host + '/ws/live');
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      syncConfigsToMirrors();
      ws.send(JSON.stringify({ type: 'source_mode', mode: sourceMode }));
      if (sourceMode === 'builtin_game') syncGameStateToServer();
    };
    ws.onmessage = (e) => {
      if (e.data instanceof ArrayBuffer) { enqueuePcm24k(e.data); return; }
      let m; try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === 'hello') {
        if (m.overlayToken) { cachedOverlayToken = m.overlayToken; renderObsUrl(); }
        if (m.room?.roomInfo) { $('inpRoomId').value = String(m.room.roomInfo.roomId); updateRoomUi({ state: m.room.connected ? 'connected' : 'disconnected', ...m.room }); }
        if (m.pilot) { pilotConnected = Boolean(m.pilot.connected); pilotEnabled = m.pilot.enabled !== false; pilotInfo = m.pilot.info || null; updateControlStatusUi(); }
        if (m.live) setLiveUi(true);
      } else if (m.type === 'started') {
        setLiveUi(true);
        if (sourceMode === 'builtin_game') syncGameStateToServer();
        else if (sourceMode === 'screen' || sourceMode === 'fmv' || sourceMode === 'local_video') setTimeout(() => captureAndSendScreenFrame(true), 250);
        toast('🔴 已开播！小鲸鲸已接管舞台自主控场');
      } else if (m.type === 'stopped') {
        setLiveUi(false); toast('⏹️ 已结束本场直播');
      } else if (m.type === 'error') {
        toast('⚠️ ' + (m.error || '发生错误'), 4000);
      } else if (m.type === 'clear_audio') {
        clearPlaybackAudio();
      } else if (m.type === 'snap_now') {
        captureAndSendScreenFrame(true);
      } else if (m.type === 'play_action') {
        executeAiPlayAction(m.value);
      } else if (m.type === 'viewer_game_move') {
        if (activeGame === 'gomoku' && gomokuViewerChallenge && gGomoku.turn === 'white') {
          placeGomoku(m.coord, 2, m.uname || '水友');
        }
      } else if (m.type === 'video_ctrl') {
        executeLocalVideoCtrl(m);
      } else if (m.type === 'pilot_status') {
        pilotConnected = Boolean(m.connected);
        pilotEnabled = m.enabled !== false;
        pilotInfo = m.info || null;
        updateControlStatusUi();
        if (pilotConnected) toast('🖐️ 主播之手已连接' + (pilotInfo?.windowFound ? ('并锁定窗口「' + pilotInfo.windowTitle + '」') : '！'));
      } else if (m.type === 'fmv_memory') {
        renderFmvLedger(m.memory);
      } else if (m.type === 'fmv_decision' && m.decision) {
        const d = m.decision;
        const coordStr = Number.isFinite(d.x) ? (' (' + Math.round(d.x * 100) + '%,' + Math.round(d.y * 100) + '%)') : '';
        const tag = d.kind === 'dead_end' ? '💀 死局重选'
          : (d.kind === 'qte' ? '⚡ QTE救场'
          : (d.kind === 'dismiss_menu' ? '🔙 关闭菜单'
          : (d.kind === 'vn_next' ? '⏭️ 翻页继续'
          : (d.kind === 'advance' ? '▶️ 进入剧情' : '🎯 影游选分支'))));
        const msgText = tag + '：「' + d.label + '」' + coordStr + (m.executed ? '' : (' [' + (m.skipReason || '未点击') + ']'));
        flashAiAction(msgText);
        appendConsoleLog(tag, '小鲸鲸快反(' + (d.ms || 0) + 'ms)', '「' + d.label + '」' + (d.reason ? (' — ' + d.reason) : ''), 'act');
        if (Number.isFinite(d.x) && Number.isFinite(d.y)) showPilotClickRipple(d.x, d.y);
        if (m.memory) renderFmvLedger(m.memory);
      } else if (m.type === 'pilot_action') {
        const desc = m.skipped ? ('⛔ 未执行(' + m.reason + ')') : ('🖐️ 主播操作：' + m.action + (m.key ? ' [' + m.key + ']' : '') + (m.x !== undefined ? (' (' + Math.round(m.x * 100) + '%,' + Math.round(m.y * 100) + '%)') : ''));
        flashAiAction(desc);
        appendConsoleLog('🖐️ 操控', '小鲸鲸', desc, 'act');
        if (!m.skipped && m.action === 'click' && Number.isFinite(m.x) && Number.isFinite(m.y)) showPilotClickRipple(m.x, m.y);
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
        if (!m.streaming) appendConsoleLog('🐳 主播', '小鲸鲸', m.text, 'ai');
      } else if (m.type === 'screen_caption') {
        const cap = $('hudScreenCap');
        cap.textContent = '🎧 台词：' + String(m.text || '').slice(0, 48);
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
        updateStatsHud(m.stats); bc?.postMessage({ type: 'stats', stats: m.stats });
      } else if (m.type === 'danmaku' && m.event) {
        const ev = m.event;
        if (!ev.blocked) {
          appendStageDanmaku(ev);
          bc?.postMessage({ type: 'danmaku', event: ev });
          if (['gift', 'sc', 'guard'].includes(ev.kind)) { triggerEmotion('excited', 4800); triggerAction('cheer'); }
        }
        if (ev.kind === 'danmaku') appendConsoleLog(ev.blocked ? '🛡️ 拦截' : (ev.mock ? '🧪 模拟' : '💬 弹幕'), ev.uname, ev.text + (ev.blocked ? ' [' + (ev.flags || []).join(',') + ']' : ''), ev.blocked ? 'blocked' : '');
        else if (ev.kind === 'gift') appendConsoleLog('🎁 礼物', ev.uname, '送出 ' + ev.giftName + ' ×' + ev.num, 'gift');
        else if (ev.kind === 'sc') appendConsoleLog('💎 SC ¥' + ev.price, ev.uname, ev.text, ev.blocked ? 'blocked' : 'sc');
        else if (ev.kind === 'guard') appendConsoleLog('⚓ 舰长', ev.uname, '开通了 ' + ev.guardName, 'gift');
        else if (ev.kind === 'enter' || ev.kind === 'follow') appendConsoleLog(ev.kind === 'follow' ? '⭐ 关注' : '👋 进房', ev.uname, ev.kind === 'follow' ? '关注了直播间' : '进入直播间');
      }
    };
    ws.onclose = () => { if (isLive) setLiveUi(false); setTimeout(connectStudioWs, 2200); };
  }

  $('btnToggleLive').addEventListener('click', () => {
    ensurePlayAudio();
    if (!ws || ws.readyState !== WebSocket.OPEN) { toast('正在连接演播台，请稍候…'); return; }
    if (isLive) { ws.send(JSON.stringify({ type: 'stop' })); return; }
    if (sourceMode === 'builtin_game') syncGameStateToServer();
    ws.send(JSON.stringify({
      type: 'start',
      sourceMode,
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
    if (sourceMode === 'builtin_game') syncGameStateToServer();
    else captureAndSendScreenFrame(true);
    ws.send(JSON.stringify({ type: 'trigger_commentary' }));
    toast('⚡ 已触发主播立刻高能推进！');
  });

  function sendDirectorCue() {
    const text = $('inpCue').value.trim();
    if (!text) return;
    if (!isLive || ws?.readyState !== WebSocket.OPEN) { toast('请先点「开始直播」再发耳返'); return; }
    ws.send(JSON.stringify({ type: 'director_cue', text, withScreen: sourceMode === 'screen' || sourceMode === 'fmv' || sourceMode === 'local_video' }));
    appendConsoleLog('🎧 耳返', '导播', text);
    $('inpCue').value = '';
  }
  $('btnSendCue').addEventListener('click', sendDirectorCue);
  $('inpCue').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendDirectorCue(); });

  $('btnConnectRoom').addEventListener('click', () => {
    const rid = $('inpRoomId').value.replace(/[^\\d]/g, '').trim();
    if (!rid) { toast('请先输入数字直播间号'); return; }
    ws?.send(JSON.stringify({ type: 'connect_room', roomId: rid }));
  });
  $('btnDisconnectRoom').addEventListener('click', () => ws?.send(JSON.stringify({ type: 'disconnect_room' })));
  $('btnClearLog').addEventListener('click', () => { $('dmLog').innerHTML = ''; });

  function sendMockDanmaku() {
    const text = $('inpMockDm').value.trim();
    if (!text) return;
    ws?.send(JSON.stringify({ type: 'mock_danmaku', kind: 'danmaku', uname: '热心水友', text }));
    $('inpMockDm').value = '';
  }
  $('btnMockDm').addEventListener('click', sendMockDanmaku);
  $('inpMockDm').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendMockDanmaku(); });
  $('btnMockGift').addEventListener('click', () => ws?.send(JSON.stringify({ type: 'mock_danmaku', kind: 'gift', uname: '鲸鱼头号粉', giftName: '小花花', num: 10, yuan: 1 })));
  $('btnMockSc').addEventListener('click', () => ws?.send(JSON.stringify({ type: 'mock_danmaku', kind: 'sc', uname: '老板大气', price: 30, text: '小鲸鲸这波能翻盘吗？赢了给你刷舰长！' })));
  $('btnMockGuard').addEventListener('click', () => ws?.send(JSON.stringify({ type: 'mock_danmaku', kind: 'guard', uname: '深海大航海', guardName: '舰长' })));

  async function bootstrapStudio() {
    const me = await fetch('/auth/me').then((r) => r.json()).catch(() => null);
    if (!me?.ok) { $('loginMask').classList.add('show'); return; }
    $('loginMask').classList.remove('show');
    initLive2d().catch((e) => toast('Live2D 加载失败: ' + (e?.message || e), 4500));
    connectStudioWs();

    const [st, tokRes, gTokRes] = await Promise.all([
      fetch('/api/live/status').then((r) => r.json()).catch(() => null),
      fetch('/api/live/overlay-token').then((r) => r.json()).catch(() => null),
      fetch('/api/game/token').then((r) => r.json()).catch(() => null),
    ]);
    if (st?.ok) {
      const own = st.ownRoom || {};
      const banner = $('ownRoomBanner');
      if (own.hasRoom && own.roomId) {
        banner.className = 'noticeBox ok';
        banner.innerHTML = '✅ 已检测到小鲸鲸 B 站直播间 <b>#' + own.roomId + '</b>（' + (own.liveStatus === 1 ? '直播中' : '未开播') + '）<div style="margin-top:6px"><button id="btnQuickOwnRoom" class="sm primary">一键接入我的直播间弹幕</button></div>';
        if (!$('inpRoomId').value) $('inpRoomId').value = String(own.roomId);
        $('btnQuickOwnRoom')?.addEventListener('click', () => { $('inpRoomId').value = String(own.roomId); ws?.send(JSON.stringify({ type: 'connect_room', roomId: String(own.roomId) })); });
      } else {
        banner.className = 'noticeBox warn';
        banner.innerHTML = '📢 检测到当前 B 站账号尚未开通直播间。前往 <a href="https://link.bilibili.com/p/center/index#/my-room/start-live" target="_blank" rel="noopener">B 站直播中心 ↗</a> 完成实名开播即可获取房间号与 OBS 推流码；<b>现在也可直接输入任意房间号或用下方模拟弹幕演练！</b>';
      }
      if (st.pilot) { pilotConnected = Boolean(st.pilot.connected); pilotEnabled = st.pilot.enabled !== false; updateControlStatusUi(); }
    }
    if (tokRes?.overlayToken) { cachedOverlayToken = tokRes.overlayToken; renderObsUrl(); }
    const gTok = gTokRes?.token || '<你的GameToken>';
    const renderPilotCmd = () => {
      const kw = ($('inpPilotWindow')?.value || '').trim();
      const winArg = kw ? (' --window "' + kw.replace(/"/g, '') + '"') : '';
      $('pilotCmdBox').textContent = 'node pet-live-pilot.mjs --portal ' + location.origin + ' --token ' + gTok + winArg + ' --allow-click --insecure';
    };
    renderPilotCmd();
    $('inpPilotWindow')?.addEventListener('input', renderPilotCmd);
  }

  $('btnLogin').addEventListener('click', async () => {
    $('loginErr').textContent = '';
    const r = await fetch('/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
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
