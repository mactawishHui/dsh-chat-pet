/**
 * video-call-ui.mjs — 手机优先全屏 3D VRM 实时视频通话页面模板（ESM）
 *
 * 特性：
 *   - 100% 自托管 Three.js + @pixiv/three-vrm（走 pet-portal /vendor/ 与 /avatars/，国内 4G/5G 零 CDN 失败）
 *   - 手机竖屏全屏 FaceTime/微信视频风布局，支持 iOS/Android「添加到主屏幕」PWA 无地址栏全屏体验
 *   - 60fps WebGL 实时渲染 DeepSeek-chan.vrm（或任意上传的 .vrm）：
 *     · 自动识别头部骨骼高度构图、自然放臂站姿（告别 T-pose）、呼吸起伏与弹簧物理（头发/丝带/鲸鱼尾）
 *     · 实时 24kHz 音频频段共振峰分析驱动 5 档元音口型 (aa/ih/ou/ee/oh)，<25ms 同步，打断 0ms 瞬闭嘴
 *     · 支持 [EMO:happy/laugh/shy/surprised/thinking/annoyed/sad/gentle] 与 [ACT:wave/nod/shake/lean_in/tilt]
 *     · 说话时智能采用 detail_happy_eye 等眼部微表情，避免“微笑嘴”锁死口型
 *   - 硬件回声消除（AEC）16kHz 麦克风推流 + 前后置摄像头翻转 + 开口瞬抓关键帧 + 日夜氛围背景 + 一键换装 .vrm
 */

export function renderVideoCallHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
<meta name="apple-mobile-web-app-title" content="小鲸鲸视频" />
<meta name="theme-color" content="#0b1020" />
<link rel="manifest" href="/manifest-video.json" />
<title>小鲸鲸 · 实时视频通话 (Live2D / 3D)</title>
<script src="/vendor/live2d/live2dcubismcore.min.js"></script>
<script src="/vendor/live2d/pixi.min.js"></script>
<script src="/vendor/live2d/cubism4.min.js"></script>
<script type="importmap">
{
  "imports": {
    "three": "/vendor/three/build/three.module.js",
    "three/addons/": "/vendor/three/examples/jsm/",
    "@pixiv/three-vrm": "/vendor/three-vrm/lib/three-vrm.module.min.js"
  }
}
</script>
<style>
  :root {
    --glass: rgba(16, 23, 38, 0.56);
    --glass-line: rgba(255, 255, 255, 0.16);
    --text: #f3f7ff;
    --muted: rgba(226, 236, 255, 0.72);
    --accent: #52a8ff;
    --ok: #38d37c;
    --danger: #ff4d5a;
  }
  * { box-sizing: border-box; -webkit-tap-highlight-color: transparent; user-select: none; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100dvh; overflow: hidden;
    background: #0b1020; color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI", sans-serif;
  }

  /* 动态氛围背景层 */
  #bgLayer {
    position: fixed; inset: 0; z-index: 0; transition: background 0.8s ease;
  }
  #bgLayer.theme-day {
    background: radial-gradient(circle at 25% 18%, #6cb8ff 0%, #3a6fa8 42%, #1d3557 100%);
  }
  #bgLayer.theme-sunset {
    background: radial-gradient(circle at 75% 22%, #ff9b6a 0%, #7d4e7a 46%, #1f223d 100%);
  }
  #bgLayer.theme-night {
    background: radial-gradient(circle at 30% 18%, #283f6e 0%, #151f38 48%, #090d1a 100%);
  }
  #bgLayer.theme-ocean {
    background: radial-gradient(circle at 50% 15%, #1e6b9c 0%, #0e3559 48%, #061428 100%);
  }
  /* 柔和光斑 */
  .bokeh {
    position: fixed; inset: 0; z-index: 1; pointer-events: none; opacity: 0.45;
    background-image:
      radial-gradient(circle at 18% 28%, rgba(255,255,255,0.22) 0, transparent 22%),
      radial-gradient(circle at 82% 20%, rgba(120,200,255,0.24) 0, transparent 26%),
      radial-gradient(circle at 70% 72%, rgba(255,190,150,0.16) 0, transparent 28%);
  }

  /* 全屏 Live2D / 3D VRM 渲染画布 */
  #stageWrap { position: fixed; inset: 0; z-index: 2; }
  #stageWrap canvas { position: absolute; inset: 0; width: 100% !important; height: 100% !important; display: block; }
  .topBtns { display: flex; gap: 6px; align-items: center; }
  .modeToggleBtn {
    display: inline-flex; align-items: center; gap: 4px; cursor: pointer;
    background: rgba(24, 52, 92, 0.62); border: 1px solid rgba(98, 178, 255, 0.45); color: #dceeff;
    backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
    padding: 5px 11px; border-radius: 999px; font-size: 12px; font-weight: 500;
  }

  /* 顶部状态栏 */
  .topBar {
    position: fixed; top: 0; left: 0; right: 0; z-index: 10;
    padding: calc(env(safe-area-inset-top, 12px) + 10px) 16px 10px;
    display: flex; align-items: flex-start; justify-content: space-between; gap: 10px;
    pointer-events: none;
  }
  .topLeft { display: flex; flex-direction: column; gap: 6px; pointer-events: auto; }
  .statusPill {
    display: inline-flex; align-items: center; gap: 7px;
    background: var(--glass); border: 1px solid var(--glass-line);
    backdrop-filter: blur(16px); -webkit-backdrop-filter: blur(16px);
    padding: 7px 13px; border-radius: 999px; font-size: 13px; font-weight: 500;
  }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: #8c9bb8; flex-shrink: 0; }
  .dot.live { background: var(--ok); box-shadow: 0 0 10px var(--ok); }
  .dot.listen { background: #52a8ff; box-shadow: 0 0 10px #52a8ff; }
  .dot.think { background: #f6c343; box-shadow: 0 0 10px #f6c343; }
  .backBtn {
    display: inline-flex; align-items: center; gap: 4px; width: fit-content;
    background: rgba(12,18,30,0.45); border: 1px solid var(--glass-line); color: var(--muted);
    backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
    padding: 5px 11px; border-radius: 999px; font-size: 12px; text-decoration: none;
  }

  /* 右上角用户前置摄像头画中画 PiP */
  .pipWrap {
    pointer-events: auto;
    width: 98px; height: 142px; border-radius: 16px; overflow: hidden;
    background: rgba(10, 14, 24, 0.72); border: 1.5px solid rgba(255,255,255,0.24);
    box-shadow: 0 10px 28px rgba(0,0,0,0.45); position: relative; flex-shrink: 0;
    transition: opacity 0.2s, transform 0.2s;
  }
  @media (min-width: 768px) {
    .pipWrap { width: 144px; height: 196px; }
  }
  .pipWrap video {
    width: 100%; height: 100%; object-fit: cover; display: block;
  }
  .pipWrap video.mirror { transform: scaleX(-1); }
  .pipOff {
    position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center;
    gap: 4px; font-size: 11px; color: var(--muted); text-align: center; padding: 6px;
  }
  .pipBadge {
    position: absolute; bottom: 5px; left: 5px; right: 5px; text-align: center;
    font-size: 10px; padding: 2px 5px; border-radius: 999px;
    background: rgba(0,0,0,0.48); color: #dce8ff; pointer-events: none;
  }

  /* 字幕区（底部按钮上方） */
  .captionWrap {
    position: fixed; left: 16px; right: 16px;
    bottom: calc(env(safe-area-inset-bottom, 12px) + 106px);
    z-index: 9; display: flex; flex-direction: column; align-items: center; gap: 6px;
    pointer-events: none;
  }
  .captionBubble {
    max-width: min(92vw, 480px);
    background: rgba(10, 15, 28, 0.62); border: 1px solid rgba(255,255,255,0.14);
    backdrop-filter: blur(14px); -webkit-backdrop-filter: blur(14px);
    padding: 8px 14px; border-radius: 16px; font-size: 14px; line-height: 1.45;
    text-align: center; color: #fff; opacity: 0; transform: translateY(6px);
    transition: opacity 0.22s, transform 0.22s;
  }
  .captionBubble.show { opacity: 1; transform: translateY(0); }
  .captionBubble.me { font-size: 12px; color: #b8d3ff; background: rgba(20, 42, 76, 0.56); padding: 5px 11px; }

  /* 底部 FaceTime 风格控制坞 */
  .dockWrap {
    position: fixed; left: 0; right: 0; bottom: 0; z-index: 12;
    padding: 12px 16px calc(env(safe-area-inset-bottom, 12px) + 16px);
    display: flex; justify-content: center; pointer-events: none;
  }
  .dock {
    pointer-events: auto;
    display: flex; align-items: center; justify-content: center; gap: 14px;
    background: var(--glass); border: 1px solid var(--glass-line);
    backdrop-filter: blur(20px); -webkit-backdrop-filter: blur(20px);
    padding: 10px 18px; border-radius: 999px;
    box-shadow: 0 14px 36px rgba(0,0,0,0.45);
  }
  .ctlBtn {
    width: 48px; height: 48px; border-radius: 50%; border: 1px solid rgba(255,255,255,0.16);
    background: rgba(255,255,255,0.12); color: #fff; font-size: 20px;
    display: flex; align-items: center; justify-content: center; cursor: pointer;
    transition: transform 0.12s, background 0.18s;
  }
  .ctlBtn:active { transform: scale(0.92); }
  .ctlBtn.off { background: rgba(255,255,255,0.04); color: rgba(255,255,255,0.45); border-color: rgba(255,255,255,0.08); }
  .ctlBtn.active { background: rgba(82,168,255,0.34); border-color: rgba(82,168,255,0.7); }
  .ctlBtn.callStart {
    width: 58px; height: 58px; background: linear-gradient(135deg, #2ecc71, #1fa65a);
    border: none; font-size: 24px; box-shadow: 0 6px 20px rgba(46,204,113,0.45);
  }
  .ctlBtn.callEnd {
    width: 58px; height: 58px; background: linear-gradient(135deg, #ff5460, #d92b3a);
    border: none; font-size: 24px; box-shadow: 0 6px 20px rgba(255,77,90,0.45);
  }

  /* 首次加载遮罩 / 开播引导 */
  .overlayMask {
    position: fixed; inset: 0; z-index: 20;
    background: rgba(7, 11, 22, 0.72); backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px);
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    padding: 24px; text-align: center; gap: 14px; transition: opacity 0.3s;
  }
  .overlayMask.hidden { opacity: 0; pointer-events: none; }
  .loadRing {
    width: 44px; height: 44px; border-radius: 50%;
    border: 3px solid rgba(255,255,255,0.16); border-top-color: var(--accent);
    animation: spin 0.9s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }
  .bigStartBtn {
    background: linear-gradient(135deg, #34d399, #10b981); color: #fff; border: none;
    padding: 15px 34px; border-radius: 999px; font-size: 17px; font-weight: 600;
    box-shadow: 0 10px 28px rgba(16,185,129,0.42); cursor: pointer;
  }
  .bigStartBtn:active { transform: scale(0.96); }
  .subHint { font-size: 13px; color: var(--muted); max-width: 310px; line-height: 1.55; }

  /* 抽屉设置面板（换背景、换 VRM 模型、文字插话） */
  .sheet {
    position: fixed; left: 12px; right: 12px;
    bottom: calc(env(safe-area-inset-bottom, 12px) + 92px);
    max-width: 440px; margin: 0 auto; z-index: 15;
    background: rgba(14, 20, 34, 0.88); border: 1px solid var(--glass-line);
    backdrop-filter: blur(22px); -webkit-backdrop-filter: blur(22px);
    border-radius: 22px; padding: 16px; display: none; flex-direction: column; gap: 12px;
    box-shadow: 0 20px 50px rgba(0,0,0,0.55);
  }
  .sheet.open { display: flex; }
  .sheet h3 { margin: 0; font-size: 14px; display: flex; justify-content: space-between; align-items: center; }
  .sheetRow { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
  .chipBtn {
    background: rgba(255,255,255,0.1); border: 1px solid rgba(255,255,255,0.16); color: #eef5ff;
    padding: 6px 12px; border-radius: 999px; font-size: 12px; cursor: pointer;
  }
  .chipBtn.active { background: rgba(82,168,255,0.35); border-color: #52a8ff; }
  .sheet input[type=text], .sheet select {
    flex: 1; background: rgba(6,10,18,0.8); color: #fff; border: 1px solid rgba(255,255,255,0.18);
    border-radius: 12px; padding: 9px 12px; font-size: 14px; outline: none;
  }
  .toast {
    position: fixed; top: calc(env(safe-area-inset-top, 12px) + 56px); left: 50%; transform: translateX(-50%);
    z-index: 30; background: rgba(18, 28, 46, 0.92); border: 1px solid rgba(82,168,255,0.65);
    color: #fff; padding: 8px 14px; border-radius: 12px; font-size: 13px;
    opacity: 0; pointer-events: none; transition: opacity 0.2s; max-width: 88vw; text-align: center;
  }
  .toast.show { opacity: 1; }
</style>
</head>
<body>
<div id="bgLayer" class="theme-night"></div>
<div class="bokeh"></div>
<div id="stageWrap">
  <canvas id="l2dCanvas"></canvas>
</div>
<div id="toast" class="toast"></div>

<div class="topBar">
  <div class="topLeft">
    <div class="statusPill">
      <span id="statusDot" class="dot"></span>
      <span id="statusText">准备形象中…</span>
    </div>
    <div class="topBtns">
      <a class="backBtn" href="/">← 管理台</a>
      <button id="btnModeSwitch" class="modeToggleBtn" type="button">🎨 Live2D · 切3D</button>
    </div>
  </div>
  <div id="pipWrap" class="pipWrap">
    <video id="localVid" class="mirror" autoplay muted playsinline></video>
    <div id="pipOff" class="pipOff"><span>📷</span><span>摄像头未开</span></div>
    <div id="pipBadge" class="pipBadge">我</div>
  </div>
</div>

<div class="captionWrap">
  <div id="meCap" class="captionBubble me"></div>
  <div id="aiCap" class="captionBubble"></div>
</div>

<!-- 抽屉面板：引擎切换 / 背景 / 换模型 / 文字输入 -->
<div id="sheet" class="sheet">
  <h3><span>🎨 画面与形象设置</span><button id="btnCloseSheet" class="chipBtn">收起</button></h3>
  <div class="sheetRow">
    <span style="font-size:12px;color:var(--muted)">渲染模式：</span>
    <button id="btnEngL2d" class="chipBtn active" type="button">🎨 2D Live2D (零穿模)</button>
    <button id="btnEngVrm" class="chipBtn" type="button">🧊 3D VRM</button>
  </div>
  <div class="sheetRow">
    <span style="font-size:12px;color:var(--muted)">氛围背景：</span>
    <button class="chipBtn bgBtn" data-bg="day">☀️ 暖阳</button>
    <button class="chipBtn bgBtn" data-bg="sunset">🌇 黄昏</button>
    <button class="chipBtn bgBtn" data-bg="night">🌙 夜晚</button>
    <button class="chipBtn bgBtn" data-bg="ocean">🐳 深海</button>
  </div>
  <div class="sheetRow" id="l2dPickerRow">
    <span style="font-size:12px;color:var(--muted)">Live2D 形象：</span>
    <select id="l2dSel" style="min-width:165px"></select>
  </div>
  <div class="sheetRow" id="l2dStyleRow">
    <span style="font-size:12px;color:var(--muted)">少女体型/穿搭：</span>
    <button class="chipBtn l2dStyleBtn active" data-style="girl_long" type="button">🌸 少女长裙</button>
    <button class="chipBtn l2dStyleBtn" data-style="girl_short" type="button">🎀 少女短裙</button>
    <button class="chipBtn l2dStyleBtn" data-style="chibi" type="button">🧸 Q版萌妹</button>
  </div>
  <div class="sheetRow" id="vrmPickerRow">
    <span style="font-size:12px;color:var(--muted)">3D 模型：</span>
    <select id="avatarSel" style="min-width:140px"></select>
    <label class="chipBtn" style="cursor:pointer">⬆️ 上传 .vrm<input id="vrmFileInput" type="file" accept=".vrm" style="display:none" /></label>
  </div>
  <div class="sheetRow">
    <span style="font-size:12px;color:var(--muted)">镜头远近：</span>
    <input id="zoomRange" type="range" min="-0.35" max="0.70" step="0.02" value="0" style="flex:1;accent-color:var(--accent)" />
    <button id="btnZoomReset" class="chipBtn">复位</button>
  </div>
  <div class="sheetRow">
    <label style="font-size:12px;color:var(--muted);display:flex;align-items:center;gap:6px">
      <input id="chkProactive" type="checkbox" checked /> 看到新画面主动搭话
    </label>
    <label style="font-size:12px;color:var(--muted);display:flex;align-items:center;gap:6px">
      <input id="chkCaptions" type="checkbox" checked /> 实时字幕
    </label>
  </div>
  <div class="sheetRow">
    <button id="btnTestWave" class="chipBtn">👋 挥手</button>
    <button id="btnTestWink" class="chipBtn">😉 眨眼星眼</button>
    <button id="btnTestShrug" class="chipBtn">😒 无语</button>
    <button id="btnTestThink" class="chipBtn">🤔 思考</button>
    <button id="btnTestCry" class="chipBtn">😢 委屈哭</button>
    <button id="btnTestAngry" class="chipBtn">😠 鼓嘴生气</button>
    <button id="btnTestWaveBoth" class="chipBtn">✨ 开心欢呼</button>
  </div>
  <div class="sheetRow">
    <input id="txtChatInput" type="text" placeholder="不方便出声时也可以打字发给她…" />
    <button id="btnSendTxt" class="chipBtn active">发送</button>
  </div>
</div>

<!-- 底部控制坞 -->
<div class="dockWrap">
  <div class="dock">
    <button id="btnMic" class="ctlBtn" title="麦克风静音/取消静音">🎙️</button>
    <button id="btnFlip" class="ctlBtn" title="切换前置/后置摄像头">🔄</button>
    <button id="btnCall" class="ctlBtn callStart" title="开始/挂断视频通话">📹</button>
    <button id="btnCam" class="ctlBtn" title="开启/关闭摄像头">📷</button>
    <button id="btnSheet" class="ctlBtn" title="背景、换模型与字幕">⚙️</button>
  </div>
</div>

<!-- 启动加载 / 登录引导遮罩 -->
<div id="overlayMask" class="overlayMask">
  <div id="loadRing" class="loadRing"></div>
  <div id="overlayTitle" style="font-size:18px;font-weight:600">正在唤醒小鲸鲸…</div>
  <div id="overlaySub" class="subHint">Live2D 二次元形象 · 零穿模 · 60fps 实时对口型与自主微表情</div>
  <button id="btnBigStart" class="bigStartBtn" style="display:none">📹 接通视频通话</button>
  <a id="btnGoLogin" href="/?next=/video" class="bigStartBtn" style="display:none;text-decoration:none;background:#3b82f6">先去登录管理台</a>
</div>

<canvas id="camCapCanvas" style="display:none"></canvas>
<canvas id="camDiffCanvas" width="16" height="9" style="display:none"></canvas>

<script type="module">
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import {
  VRMLoaderPlugin,
  VRMUtils,
  VRMSpringBoneCollider,
  VRMSpringBoneColliderShapeSphere,
} from '@pixiv/three-vrm';

const $ = (id) => document.getElementById(id);
let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

// ── 按北京时间自动选日夜背景 ──
function pickBeijingTheme() {
  const h = (new Date().getUTCHours() + 8) % 24;
  if (h >= 7 && h < 17) return 'day';
  if (h >= 17 && h < 20) return 'sunset';
  return 'night';
}
function setBgTheme(name) {
  $('bgLayer').className = 'theme-' + name;
  document.querySelectorAll('.bgBtn').forEach(b => b.classList.toggle('active', b.dataset.bg === name));
}
setBgTheme(pickBeijingTheme());
document.querySelectorAll('.bgBtn').forEach(b => b.onclick = () => setBgTheme(b.dataset.bg));

// ── Three.js + @pixiv/three-vrm 60fps 3D 渲染与实时表情/动作引擎 ──
const stageWrap = $('stageWrap');
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.NoToneMapping;
stageWrap.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(32, window.innerWidth / window.innerHeight, 0.1, 20);
camera.position.set(0, 1.43, 1.86);
camera.lookAt(0, 1.29, 0);

// 明亮柔和的二次元棚拍布光（贴近官方无阴影明快画风，彻底消除鼻尖暗影与发灰感）
const ambientLight = new THREE.AmbientLight(0xffffff, 1.15);
scene.add(ambientLight);
const frontLight = new THREE.DirectionalLight(0xfffaf5, 0.55);
frontLight.position.set(0.0, 0.25, 3.0);
scene.add(frontLight);
const rimLight = new THREE.DirectionalLight(0xaad8ff, 0.35);
rimLight.position.set(-1.0, 1.4, -2.0);
scene.add(rimLight);

let renderMode = localStorage.getItem('pet_video_mode') || 'live2d'; // live2d | vrm
let cachedAvatars = [];
let cachedLive2d = [];
let pixiApp = null;
let live2dModel = null;
let live2dLoadedUrl = '';
let l2dProfile = 'mao'; // 'deepseek' | 'mao'
let l2dStyle = localStorage.getItem('pet_video_l2d_style') || 'girl_long'; // girl_long | girl_short | chibi
let l2dReturnTimer = null;
let l2dPokeParity = 0;
let l2dBaseWidth = 1000;
let l2dBaseHeight = 1000;
const l2dSmooth = {
  eyeLOpen: 1, eyeROpen: 1, eyeLSmile: 0, eyeRSmile: 0, eyeLForm: 0, eyeRForm: 0,
  eyeSquintL: 0, eyeSquintR: 0,
  eyeBallX: 0, eyeBallY: 0, eyeBallForm: 0, eyeEffect: 0, cheek: 0.25, cheekPuff: 0,
  browLY: 0, browRY: 0, browLAngle: 0, browRAngle: 0, browLForm: 0, browRForm: 0, browInnerUp: 0,
  mouthUp: 0.35, mouthDown: 0, mouthAngry: 0, mouthAngryLine: 0,
  mouthOpenY: 0, mouthForm: 0.25, mouthSmileL: 0.25, mouthSmileR: 0.25,
  mouthPucker: 0, mouthFunnel: 0, mouthWiden: 0, mouthX: 0, silence: 1,
  a: 0, i: 0, u: 0, e: 0, o: 0,
  angleX: 0, angleY: 0, angleZ: 0, bodyX: 0, bodyY: 0, bodyZ: 0, shL: 0, shR: 0, leanInput: 0,
  clothes1: -1, clothes2: 0.4, clothes3: 1,
  key1: 0, key2: 0, key3: 0, key4: 0, key5: 0, key6: 0, key7: 0, key8: 0, key9: 0, key13: 0
};

function syncL2dStyleButtons() {
  document.querySelectorAll('.l2dStyleBtn').forEach((b) => {
    b.classList.toggle('active', b.dataset.style === l2dStyle);
  });
}

function layoutLive2dModel(extraZoom = 0) {
  if (!live2dModel || !pixiApp) return;
  const w = window.innerWidth, h = window.innerHeight;
  const isPortrait = w / h < 0.75;
  const isDs = l2dProfile === 'deepseek';
  const isChibi = isDs && l2dStyle === 'chibi';
  let baseScale, anchorY, posY;
  if (isChibi) {
    baseScale = isPortrait
      ? Math.min((w / l2dBaseWidth) * 4.35, (h / l2dBaseHeight) * 3.15)
      : Math.min((w / l2dBaseWidth) * 2.55, (h / l2dBaseHeight) * 3.10);
    anchorY = 0.24;
    posY = h * (isPortrait ? 0.49 : 0.50);
  } else if (isDs) {
    // 少女体型（Clothes2=0.4）略拉近景别，让脸上眉眼微表情与对口型在手机上清晰可见
    baseScale = isPortrait
      ? Math.min((w / l2dBaseWidth) * 2.58, (h / l2dBaseHeight) * 1.86)
      : Math.min((w / l2dBaseWidth) * 1.48, (h / l2dBaseHeight) * 1.82);
    anchorY = 0.33;
    posY = h * (isPortrait ? 0.52 : 0.54);
  } else {
    baseScale = isPortrait
      ? Math.min((w / l2dBaseWidth) * 2.15, (h / l2dBaseHeight) * 1.56)
      : Math.min((w / l2dBaseWidth) * 1.25, (h / l2dBaseHeight) * 1.62);
    anchorY = 0.42;
    posY = h * (isPortrait ? 0.53 : 0.58);
  }
  const zoomMul = Math.max(0.62, Math.min(1.55, 1 - (camZoomCur + extraZoom) * 0.62));
  live2dModel.scale.set(baseScale * zoomMul);
  live2dModel.anchor.set(0.5, anchorY);
  live2dModel.position.set(w * 0.5, posY);
}

function triggerLive2dMotionForAction(act) {
  if (!live2dModel || renderMode !== 'live2d') return;
  if (l2dProfile === 'deepseek') {
    // deepseek_chan "" 组索引：0=举手, 1=放下手, 2=竖手指, 3=收回手指, 4=狗尾草, 5=收回狗尾草
    const pairMap = {
      wave: [0, 1, 2500], wave_left: [0, 1, 2500], wave_both: [0, 1, 2700], cheer: [0, 1, 2600],
      peace: [2, 3, 2600], think_chin: [2, 3, 2800], shrug: [2, 3, 2300],
      giggle: [4, 5, 2800]
    };
    const pair = pairMap[act];
    if (pair) {
      if (l2dReturnTimer) { clearTimeout(l2dReturnTimer); l2dReturnTimer = null; }
      try { live2dModel.motion('', pair[0]); } catch {}
      l2dReturnTimer = setTimeout(() => {
        l2dReturnTimer = null;
        if (live2dModel && renderMode === 'live2d' && l2dProfile === 'deepseek') {
          try { live2dModel.motion('', pair[1]); } catch {}
        }
      }, pair[2]);
    }
    return;
  }
  // mao_pro "" 组索引：0=mtn_02(俏皮挥棒), 1=mtn_03(开心跃动), 2=mtn_04(害羞轻晃), 3=special_01(爱心魔法), 4=special_02(治愈星光), 5=special_03(惊喜小兔)
  const map = {
    wave: 0, wave_left: 0, wave_both: 1, peace: 3, cheer: 3, giggle: 1,
    excited: 4, shy: 2, cry: 2, flinch: 5, shrug: 0, hands_hips: 0, think_chin: 2
  };
  if (act in map) {
    try { live2dModel.motion('', map[act]); } catch {}
  }
}

async function loadLive2dAvatar(url) {
  if (!window.PIXI?.live2d?.Live2DModel) throw new Error('Live2D 引擎未加载');
  const isDsHint = /deepseek|dafeiyu|whale/i.test(url);
  $('statusText').textContent = isDsHint ? '加载 DeepSeek-chan Live2D 中…' : '加载 Live2D 二次元形象中…';
  if (isDsHint && !$('overlayMask').classList.contains('hidden')) {
    $('overlaySub').textContent = '正在加载 DeepSeek-chan (大肥鱼) 少女版 Live2D 模型（首次加载约需几秒，后续自动缓存秒开）…';
  }
  if (!pixiApp) {
    pixiApp = new window.PIXI.Application({
      view: $('l2dCanvas'),
      width: window.innerWidth,
      height: window.innerHeight,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
      autoDensity: true,
      backgroundAlpha: 0,
      antialias: true,
    });
    // 点击人物不同部位触发可爱互动反应（摸头脸红/＞＜、点身爱心眼举手、戳裙尾鼓腮/屑屑眼）
    $('l2dCanvas').addEventListener('pointerdown', (e) => {
      if (renderMode !== 'live2d' || !live2dModel) return;
      const rect = $('l2dCanvas').getBoundingClientRect();
      const ry = (e.clientY - rect.top) / Math.max(1, rect.height);
      l2dPokeParity = (l2dPokeParity + 1) % 2;
      if (ry < 0.42) {
        triggerEmotion(l2dPokeParity ? 'shy' : 'laugh', 3200);
        triggerLive2dMotionForAction('shy');
      } else if (ry < 0.72) {
        triggerEmotion(l2dPokeParity ? 'excited' : 'wink', 3400);
        triggerLive2dMotionForAction(l2dPokeParity ? 'wave' : 'peace');
      } else {
        triggerEmotion(l2dPokeParity ? 'pout' : 'sus', 3200);
      }
    });
  }
  if (live2dModel && live2dLoadedUrl === url) {
    syncEngineVisibility();
    layoutLive2dModel(0);
    return live2dModel;
  }
  if (l2dReturnTimer) { clearTimeout(l2dReturnTimer); l2dReturnTimer = null; }
  if (live2dModel) {
    pixiApp.stage.removeChild(live2dModel);
    try { live2dModel.destroy(); } catch {}
    live2dModel = null;
  }
  const model = await window.PIXI.live2d.Live2DModel.from(url, { autoInteract: false });
  l2dBaseWidth = model.width || 1000;
  l2dBaseHeight = model.height || 1000;

  // 自动识别 DeepSeek-chan (大肥鱼) 509 参数高精模型 vs Mao 通用模型
  const cmRaw = model.internalModel?.coreModel?._model;
  const paramIds = new Set(cmRaw?.parameters?.ids || []);
  l2dProfile = (paramIds.has('key4') && paramIds.has('key8')) ? 'deepseek' : 'mao';

  // 自动修复 Cubism 5.0 黑底叠加 ScreenColor 鼻影等遮罩层在 pixi-live2d-display 0.4.0 中发黑的问题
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
  live2dLoadedUrl = url;
  syncEngineVisibility();
  syncL2dStyleButtons();
  layoutLive2dModel(0);

  // 每帧在 Cubism 渲染前注入：50fps PCM 精准对口型 + 15 档细腻眉眼微表情 + 物理输入双写活人感律动
  model.internalModel.on('beforeModelUpdate', () => {
    if (renderMode !== 'live2d' || !live2dModel) return;
    const c = model.internalModel.coreModel;
    const dt = 0.016;
    const t = clock.elapsedTime;
    const nowMs = performance.now();
    const lip = sampleLipSyncWeights();

    if (nowMs >= avatarState.saccadeNextAt) {
      avatarState.saccadeX = (Math.random() - 0.5) * 0.52;
      avatarState.saccadeY = (Math.random() - 0.5) * 0.28;
      avatarState.saccadeNextAt = nowMs + 1300 + Math.random() * 2200;
    }
    if (avatarState.emotion !== 'neutral' && nowMs > avatarState.emotionUntil) {
      avatarState.emotion = 'neutral';
    }
    const emo = avatarState.emotion;
    const isDs = l2dProfile === 'deepseek';

    // 自然日常微表情周期呼吸（即使 neutral 也有微微扬眉、轻笑眼、侧头律动，不僵硬面瘫）
    const microSmile = 0.28 + 0.14 * Math.sin(t * 0.85);
    const microBrow = 0.12 * Math.sin(t * 1.15);

    // 1. 目标情绪参数（15 档细腻眉眼/嘴角/鼓脸/眼神自然微表情变化 + 专属二次元情绪）
    const tgt = {
      eyeLOpen: 1.0, eyeROpen: 1.0, eyeLSmile: microSmile, eyeRSmile: microSmile, eyeLForm: 0, eyeRForm: 0,
      eyeSquintL: 0.06, eyeSquintR: 0.06,
      eyeBallX: avatarState.saccadeX, eyeBallY: avatarState.saccadeY, eyeBallForm: 0, eyeEffect: 0, cheek: 0.28, cheekPuff: 0,
      browLY: microBrow, browRY: microBrow, browLAngle: 0, browRAngle: 0, browLForm: 0, browRForm: 0, browInnerUp: 0,
      mouthUp: 0.42, mouthDown: 0, mouthAngry: 0, mouthAngryLine: 0,
      mouthForm: 0.35, mouthSmileL: 0.38, mouthSmileR: 0.38, mouthPucker: 0, mouthX: 0,
      angleX: Math.sin(t * 0.65) * 9, angleY: Math.sin(t * 1.05) * 4.5, angleZ: Math.cos(t * 0.72) * 6,
      bodyX: Math.sin(t * 0.55) * 5, bodyY: Math.sin(t * 1.7) * 2.5, bodyZ: Math.cos(t * 0.62) * 4,
      shL: 0, shR: 0, leanInput: 0,
      clothes1: l2dStyle === 'girl_short' ? 0 : -1,
      clothes2: l2dStyle === 'chibi' ? 1.0 : 0.4,
      clothes3: 1.0, // 默认始终穿胸口保守白衬衫
      key1: 0, key2: 0, key3: 0, key4: 0, key5: 0, key6: 0, key7: 0.24, key8: 0, key9: 0, key13: 0
    };

    if (emo === 'happy') {
      tgt.eyeLSmile = 0.88; tgt.eyeRSmile = 0.88; tgt.eyeSquintL = 0.32; tgt.eyeSquintR = 0.32;
      tgt.eyeEffect = 0.45; tgt.cheek = 0.55; tgt.key7 = 0.50; tgt.key9 = 0.45;
      tgt.mouthUp = 0.95; tgt.mouthForm = 0.92; tgt.mouthSmileL = 0.95; tgt.mouthSmileR = 0.95;
      tgt.browLY = 0.58; tgt.browRY = 0.58; tgt.browLAngle = 0.25; tgt.browRAngle = 0.25;
      tgt.angleZ += 7; tgt.angleY += 4;
    } else if (emo === 'curious') {
      // 细腻“好奇/反问”微表情：单侧扬眉 + 歪头 + 微微眯眼 + 嘴角轻扬 + 眼神微偏（日常聊天最活人！）
      tgt.eyeLSmile = 0.38; tgt.eyeRSmile = 0.25; tgt.eyeSquintL = 0.30; tgt.eyeSquintR = 0.08;
      tgt.browLY = 0.78; tgt.browRY = -0.22; tgt.browLAngle = 0.45; tgt.browRAngle = -0.35;
      tgt.mouthUp = 0.55; tgt.mouthForm = 0.45; tgt.mouthSmileL = 0.75; tgt.mouthSmileR = 0.30; tgt.mouthX = 0.28;
      tgt.eyeBallX = 0.42; tgt.eyeBallY = 0.22; tgt.key7 = 0.36;
      tgt.angleX = 12; tgt.angleY = 5; tgt.angleZ = 14; tgt.bodyZ = 6;
    } else if (emo === 'laugh') {
      tgt.eyeLOpen = isDs ? 1.0 : 0.05; tgt.eyeROpen = isDs ? 1.0 : 0.05;
      tgt.eyeLSmile = 1.0; tgt.eyeRSmile = 1.0; tgt.cheek = 0.78; tgt.mouthUp = 1.0;
      tgt.mouthForm = 1.0; tgt.mouthSmileL = 1.0; tgt.mouthSmileR = 1.0;
      tgt.browLY = 0.65; tgt.browRY = 0.65; tgt.key5 = 1.0; tgt.key7 = 0.80;
      tgt.angleY += 7; tgt.bodyY += Math.sin(t * 9) * 3.5;
    } else if (emo === 'wink') {
      tgt.eyeLOpen = 0.0; tgt.eyeLSmile = 1.0; tgt.eyeROpen = 1.15; tgt.eyeRSmile = 0.85;
      tgt.eyeSquintR = 0.28; tgt.eyeEffect = 1.0; tgt.cheek = 0.78; tgt.mouthUp = 1.0;
      tgt.mouthForm = 1.0; tgt.mouthSmileL = 1.0; tgt.mouthSmileR = 1.0;
      tgt.browLY = 0.45; tgt.browRY = 0.72; tgt.key7 = 0.75; tgt.key9 = 1.0;
      tgt.angleZ = -14; tgt.angleX = 11;
    } else if (emo === 'excited') {
      tgt.eyeLOpen = 1.22; tgt.eyeROpen = 1.22; tgt.eyeLSmile = 0.92; tgt.eyeRSmile = 0.92;
      tgt.eyeEffect = 1.0; tgt.cheek = 0.70; tgt.mouthUp = 1.0;
      tgt.mouthForm = 1.0; tgt.mouthSmileL = 1.0; tgt.mouthSmileR = 1.0;
      tgt.browLY = 0.82; tgt.browRY = 0.82; tgt.key4 = 1.0; tgt.key7 = 0.75;
      tgt.angleY += 6; tgt.bodyY += Math.abs(Math.sin(t * 6.5)) * 5;
    } else if (emo === 'smirk') {
      // 调侃坏笑：单边挑眉 + 半眯眼 + 不对称撇嘴笑 + 侧头挑衅（无需极端贴图就很有戏！）
      tgt.eyeROpen = 0.76; tgt.eyeLOpen = 1.08; tgt.eyeSquintR = 0.55; tgt.eyeSquintL = 0.22;
      tgt.browLY = 0.72; tgt.browRY = -0.35; tgt.browLAngle = 0.35; tgt.browRAngle = -0.75;
      tgt.mouthUp = 0.9; tgt.mouthSmileL = 0.95; tgt.mouthSmileR = 0.05; tgt.mouthForm = 0.45; tgt.mouthX = 0.45;
      tgt.key7 = 0.40; tgt.key9 = 0.55; tgt.eyeBallX = -0.45;
      tgt.angleX = 14; tgt.angleZ = -11; tgt.bodyZ = -5;
    } else if (emo === 'sus') {
      tgt.eyeLOpen = isDs ? 1.0 : 0.42; tgt.eyeROpen = isDs ? 1.0 : 0.42;
      tgt.eyeSquintL = 0.65; tgt.eyeSquintR = 0.65;
      tgt.browLY = -0.55; tgt.browRY = -0.55; tgt.browLAngle = -0.65; tgt.browRAngle = -0.65;
      tgt.mouthUp = -0.5; tgt.mouthAngry = 0.7; tgt.mouthForm = -0.55; tgt.mouthSmileL = 0; tgt.mouthSmileR = 0; tgt.mouthX = -0.35;
      tgt.key6 = 1.0; tgt.eyeBallX = 0.55; tgt.angleX = -10; tgt.angleZ = 12;
    } else if (emo === 'sad') {
      tgt.eyeLOpen = 0.62; tgt.eyeROpen = 0.62; tgt.eyeLForm = 0.85; tgt.eyeRForm = 0.85;
      tgt.browLY = -0.35; tgt.browRY = -0.35;
      tgt.browLAngle = -1.0; tgt.browRAngle = -1.0; tgt.browLForm = -1.0; tgt.browRForm = -1.0; tgt.browInnerUp = 1.0;
      tgt.mouthUp = -1.0; tgt.mouthDown = 1.0; tgt.mouthForm = -1.0; tgt.mouthSmileL = 0; tgt.mouthSmileR = 0;
      tgt.cheek = 0.62; tgt.key2 = 1.0; tgt.key7 = 0.65;
      tgt.angleY = -13 + Math.sin(t * 7.5) * 1.8; tgt.angleZ = 12;
    } else if (emo === 'pout') {
      // 超明显鼓脸傲娇：鼓腮 CheeckPuff + 撅嘴 + 蹙眉 + 红脸 + 别过头！
      tgt.eyeLForm = 1.0; tgt.eyeRForm = 1.0; tgt.eyeSquintL = 0.25; tgt.eyeSquintR = 0.25;
      tgt.browLAngle = -0.9; tgt.browRAngle = -0.9; tgt.browLY = -0.6; tgt.browRY = -0.6;
      tgt.mouthUp = -1.0; tgt.mouthAngry = 1.0; tgt.mouthAngryLine = 1.0;
      tgt.mouthForm = -0.85; tgt.mouthPucker = 1.0; tgt.mouthSmileL = 0; tgt.mouthSmileR = 0;
      tgt.cheek = 0.92; tgt.cheekPuff = 1.0; tgt.key7 = 0.88;
      tgt.eyeBallX = 0.58; tgt.angleX = -17; tgt.angleY = -6; tgt.angleZ = 12; tgt.bodyZ = 6;
    } else if (emo === 'annoyed') {
      tgt.eyeLForm = 1.0; tgt.eyeRForm = 1.0; tgt.eyeSquintL = 0.55; tgt.eyeSquintR = 0.55;
      tgt.browLAngle = -1.0; tgt.browRAngle = -1.0; tgt.browLY = -0.85; tgt.browRY = -0.85;
      tgt.mouthUp = -1.0; tgt.mouthAngry = 0.95; tgt.mouthAngryLine = 0.9;
      tgt.mouthForm = -1.0; tgt.mouthSmileL = 0; tgt.mouthSmileR = 0;
      tgt.key1 = 1.0; tgt.angleY = -8; tgt.angleZ = -7; tgt.bodyZ = -6;
    } else if (emo === 'surprised') {
      tgt.eyeLOpen = 1.42; tgt.eyeROpen = 1.42; tgt.eyeBallForm = -1.0;
      tgt.browLY = 1.0; tgt.browRY = 1.0; tgt.browLForm = 1.0; tgt.browRForm = 1.0; tgt.browInnerUp = 0.6;
      tgt.mouthDown = 0.55; tgt.mouthForm = -0.2; tgt.key3 = 0.0; tgt.key13 = 0.88;
      tgt.eyeBallX = 0; tgt.eyeBallY = 0; tgt.angleY = 12; tgt.bodyY = 4;
    } else if (emo === 'shy') {
      tgt.cheek = 1.0; tgt.key7 = 1.0; tgt.eyeLSmile = 0.55; tgt.eyeRSmile = 0.55;
      tgt.browLAngle = -0.65; tgt.browRAngle = -0.65; tgt.browLForm = -0.6; tgt.browRForm = -0.6; tgt.browInnerUp = 0.72;
      tgt.eyeBallX = -0.58; tgt.eyeBallY = -0.45; tgt.mouthUp = 0.6; tgt.mouthForm = 0.45; tgt.mouthSmileL = 0.5; tgt.mouthSmileR = 0.5;
      tgt.angleY = -9; tgt.angleZ = 13; tgt.angleX = -10;
    } else if (emo === 'thinking') {
      tgt.eyeBallX = 0.58; tgt.eyeBallY = 0.55; tgt.browLY = 0.65; tgt.browRY = -0.15; tgt.browRAngle = -0.45;
      tgt.mouthX = -0.35; tgt.mouthPucker = 0.35; tgt.key8 = 1.0;
      tgt.angleX = 14; tgt.angleY = 8; tgt.angleZ = -11;
    } else if (emo === 'sleepy') {
      tgt.eyeLOpen = 0.40; tgt.eyeROpen = 0.40; tgt.browLY = -0.35; tgt.browRY = -0.35; tgt.browInnerUp = 0.4;
      tgt.angleY = -11 + Math.sin(t * 1.1) * 4; tgt.angleZ = 12 + Math.cos(t * 0.8) * 4;
    } else if (emo === 'gentle') {
      tgt.eyeLSmile = 0.78; tgt.eyeRSmile = 0.78; tgt.eyeSquintL = 0.25; tgt.eyeSquintR = 0.25;
      tgt.browLY = 0.35; tgt.browRY = 0.35; tgt.browInnerUp = 0.35;
      tgt.cheek = 0.52; tgt.key7 = 0.48;
      tgt.mouthUp = 0.85; tgt.mouthForm = 0.82; tgt.mouthSmileL = 0.85; tgt.mouthSmileR = 0.85;
      tgt.angleZ = 10; tgt.angleY = -3;
    }

    // 思考回复期间自动在 DeepSeek-chan 头顶亮起专属“加载中”光圈！
    if (isDs && avatarState.mode === 'thinking') {
      tgt.key8 = 1.0;
      tgt.eyeBallX = 0.45;
      tgt.eyeBallY = 0.45;
      tgt.browLY = Math.max(tgt.browLY, 0.45);
      tgt.angleZ = -9;
    }

    // 2. 说话 / 倾听 / 触发动作动态头身与眉眼叠加
    if (lip.speakingNow) {
      tgt.angleY += Math.sin(t * 5.2) * 6.5 * lip.energy;
      tgt.angleZ += Math.cos(t * 2.5) * 6.0 * lip.energy;
      tgt.angleX += Math.sin(t * 1.9) * 5.5 * lip.energy;
      tgt.bodyZ += Math.sin(t * 2.1) * 4.5 * lip.energy;
      tgt.browLY += lip.energy * 0.42;
      tgt.browRY += lip.energy * 0.42;
      tgt.eyeSquintL = Math.min(1, tgt.eyeSquintL + lip.energy * 0.16);
      tgt.eyeSquintR = Math.min(1, tgt.eyeSquintR + lip.energy * 0.16);
    } else if (avatarState.mode === 'listening') {
      tgt.angleZ += 10; tgt.angleY += Math.max(0, Math.sin(t * 2.2)) * 5;
      tgt.eyeLSmile = Math.max(tgt.eyeLSmile, 0.55); tgt.eyeRSmile = Math.max(tgt.eyeRSmile, 0.55);
      tgt.browLY += 0.28; tgt.browRY += 0.28;
      tgt.mouthUp = Math.max(tgt.mouthUp, 0.58);
      tgt.mouthSmileL = Math.max(tgt.mouthSmileL, 0.62);
      tgt.mouthSmileR = Math.max(tgt.mouthSmileR, 0.62);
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
        else if (act === 'shrug') { tgt.shL = 0.9 * env; tgt.shR = 0.9 * env; tgt.angleZ += 15 * env; }
        else if (act === 'flinch') { tgt.angleY += 14 * env; tgt.key13 = Math.max(tgt.key13, env); extraZoom = 0.14 * env; }
        else if (act === 'lean_in') { tgt.angleY -= 5 * env; tgt.leanInput = -24 * env; extraZoom = -0.12 * env; }
        else if (act === 'wave' || act === 'wave_left' || act === 'wave_both') {
          tgt.bodyZ += Math.sin(p * Math.PI * 6) * 7 * env;
        }
      }
    }

    // 自然眨眼（单眼 wink / 大笑 / 特殊眼切换时不冲突）
    let blinkMul = 1;
    const specialEyes = isDs && (tgt.key3 > 0.5 || tgt.key4 > 0.5 || tgt.key5 > 0.5 || tgt.key6 > 0.5);
    if (emo !== 'wink' && emo !== 'laugh' && !specialEyes) {
      if (nowMs >= avatarState.blinkNextAt) {
        const bp = (nowMs - avatarState.blinkNextAt) / 150;
        if (bp <= 1) blinkMul = 1 - Math.sin(bp * Math.PI);
        else avatarState.blinkNextAt = nowMs + 2200 + Math.random() * 3200;
      }
    }

    // 3. 5 档元音 + VBridger 精准对口型目标（说话时强制 ParamSilence=0 并驱动 JawOpen + 漏斗/宽窄）
    const kExp = dt * 9.5;
    const kLip = dt * (lip.speakingNow ? 30 : 18);
    const mouthFree = Math.max(0, 1 - lip.energy * 2.8);
    const lipT = {
      a: lip.speakingNow ? Math.min(1, lip.aa * 1.18) : (emo === 'laugh' ? 0.58 : (emo === 'wink' ? 0.42 : (emo === 'excited' ? 0.65 : 0))),
      i: lip.speakingNow ? Math.min(1, lip.ih * 1.15) : 0,
      u: lip.speakingNow ? Math.min(1, lip.ou * 1.15) : (emo === 'sad' ? 0.22 : (emo === 'pout' ? 0.15 : 0)),
      e: lip.speakingNow ? Math.min(1, lip.ee * 1.15) : 0,
      o: lip.speakingNow ? Math.min(1, lip.oh * 1.18) : (emo === 'surprised' ? 0.82 : 0),
    };
    const openTarget = lip.speakingNow
      ? Math.min(1.0, Math.max(lip.aa * 1.12, lip.oh * 0.96, lip.ee * 0.85, lip.ih * 0.64, lip.ou * 0.72, lip.energy * 0.92))
      : (emo === 'laugh' ? 0.58 : (emo === 'excited' ? 0.68 : (emo === 'wink' ? 0.44 : (emo === 'surprised' ? 0.74 : (emo === 'sad' ? 0.22 : 0)))));
    const funnelTarget = lip.speakingNow
      ? Math.min(1.0, (lip.oh * 0.95 + lip.ou * 1.05))
      : (emo === 'surprised' ? 0.65 : 0);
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
    set('ParamA', l2dSmooth.a);
    set('ParamI', l2dSmooth.i);
    set('ParamU', l2dSmooth.u);
    set('ParamE', l2dSmooth.e);
    set('ParamO', l2dSmooth.o);
    set('ParamAngleX', l2dSmooth.angleX);
    set('ParamAngleY', l2dSmooth.angleY);
    set('ParamAngleZ', l2dSmooth.angleZ);
    set('ParamBodyAngleX', l2dSmooth.bodyX);
    set('ParamBodyAngleY', l2dSmooth.bodyY);
    set('ParamBodyAngleZ', l2dSmooth.bodyZ);
    set('ParamBreath', 0.5 + Math.sin(t * 2.1) * 0.5);

    if (isDs) {
      // 1. 保守少女体型 + 胸口遮盖白衬衫 + 长/短裙平滑切换
      set('Clothes1', l2dSmooth.clothes1);
      set('Clothes2', l2dSmooth.clothes2);
      set('Clothes3', l2dSmooth.clothes3);
      // 2. 双写物理输入参数（Angle/Position/BrowSmoothing）让头发、鲸鱼耳、长裙、尾巴真实随动！
      set('AngleX', l2dSmooth.angleX);
      set('AngleY', l2dSmooth.angleY);
      set('AngleZ', l2dSmooth.angleZ);
      set('PositionX', l2dSmooth.angleX * 0.65);
      set('PositionY', l2dSmooth.angleY * 0.55);
      set('PositionZ', l2dSmooth.angleZ * 0.72);
      set('ParamBrowLAngleSmoothing', l2dSmooth.browLAngle);
      set('ParamBrowRAngleSmoothing', l2dSmooth.browRAngle);
      // 3. 细腻眉眼/鼓脸/嘴角微表情
      set('EyeSmile', (l2dSmooth.eyeLSmile + l2dSmooth.eyeRSmile) * 0.5);
      set('LEyeSquint', l2dSmooth.eyeSquintL);
      set('REyeSquint', l2dSmooth.eyeSquintR);
      set('BrowInnerUp', l2dSmooth.browInnerUp);
      set('CheeckPuff', l2dSmooth.cheekPuff * mouthFree);
      // 4. VBridger 完整对口型（必须将 ParamSilence 归 0 且同步驱动 JawOpen + MouthOpenY + Funnel/Widen！）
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
      // 5. 专属原画情绪图层
      set('key1', l2dSmooth.key1);
      set('key2', l2dSmooth.key2);
      set('key3', l2dSmooth.key3);
      set('key4', l2dSmooth.key4);
      set('key5', l2dSmooth.key5);
      set('key6', l2dSmooth.key6);
      set('key7', l2dSmooth.key7);
      set('key8', l2dSmooth.key8);
      set('key9', l2dSmooth.key9);
      set('key13', l2dSmooth.key13);
    } else {
      set('ParamEyeLSmile', l2dSmooth.eyeLSmile);
      set('ParamEyeRSmile', l2dSmooth.eyeRSmile);
      set('ParamEyeLForm', l2dSmooth.eyeLForm);
      set('ParamEyeRForm', l2dSmooth.eyeRForm);
      set('ParamEyeBallForm', l2dSmooth.eyeBallForm);
      set('ParamEyeEffect', l2dSmooth.eyeEffect);
      set('ParamCheek', l2dSmooth.cheek);
      set('ParamBrowLForm', l2dSmooth.browLForm);
      set('ParamBrowRForm', l2dSmooth.browRForm);
      set('ParamMouthUp', l2dSmooth.mouthUp * (0.35 + 0.65 * mouthFree));
      set('ParamMouthDown', l2dSmooth.mouthDown * mouthFree);
      set('ParamMouthAngry', l2dSmooth.mouthAngry * mouthFree);
      set('ParamMouthAngryLine', l2dSmooth.mouthAngryLine * mouthFree);
      set('ParamLeftShoulderUp', l2dSmooth.shL);
      set('ParamRightShoulderUp', l2dSmooth.shR);
    }

    camZoomCur = lerp(camZoomCur, camZoomTarget, dt * 5);
    layoutLive2dModel(extraZoom);
  });

  triggerEmotion('wink', 3200);
  triggerLive2dMotionForAction('wave');
  return model;
}

function syncEngineVisibility() {
  const isL2d = renderMode === 'live2d';
  $('l2dCanvas').style.display = isL2d ? 'block' : 'none';
  renderer.domElement.style.display = isL2d ? 'none' : 'block';
  $('btnEngL2d').classList.toggle('active', isL2d);
  $('btnEngVrm').classList.toggle('active', !isL2d);
  $('l2dPickerRow').style.display = isL2d && cachedLive2d.length ? 'flex' : 'none';
  $('l2dStyleRow').style.display = isL2d && l2dProfile === 'deepseek' ? 'flex' : 'none';
  $('vrmPickerRow').style.display = isL2d ? 'none' : 'flex';
  $('btnModeSwitch').textContent = isL2d ? '🎨 Live2D · 切3D' : '🧊 3D VRM · 切2D';
}

async function switchRenderMode(nextMode) {
  renderMode = nextMode === 'vrm' ? 'vrm' : 'live2d';
  localStorage.setItem('pet_video_mode', renderMode);
  syncEngineVisibility();
  if (renderMode === 'live2d') {
    const chosenL2d = $('l2dSel')?.value || cachedLive2d[0]?.url || '/live2d/deepseek_chan/deepseek_chan.model3.json';
    await loadLive2dAvatar(chosenL2d);
    if (!inCall) setStatus('', 'Live2D 形象就绪 · 点击开始视频');
  } else {
    const saved = localStorage.getItem('pet_video_avatar');
    const chosen = cachedAvatars.find(a => a.url === saved)?.url || cachedAvatars[0]?.url;
    if (chosen && !currentVrm) await loadVrmAvatar(chosen);
    if (!inCall) setStatus('', '3D 形象就绪 · 点击开始视频');
  }
}

let currentVrm = null;
let vrmHeadY = 1.47;
let baseHipsPos = new THREE.Vector3(0, 0.705, 0);
let availableExps = new Set();
let hasDetailExps = false;
let extraHairColliders = [];
let whaleTailBones = [];
let camZoomTarget = 0; // 正值=退远，负值=拉近（支持语音控制/滑块/双指捏合）
let camZoomCur = 0;
const lookTarget = new THREE.Object3D();
lookTarget.position.set(0, 1.47, 2.0);
scene.add(lookTarget);

// 14 种细腻情绪 × 16 种全身手势 × 眼神微扫视 × 站姿切换状态机
const avatarState = {
  mode: 'idle',          // idle | listening | thinking | speaking
  emotion: 'neutral',    // neutral | happy | laugh | wink | smirk | sus | sad | pout | annoyed | surprised | shy | thinking | sleepy | gentle | excited
  emotionUntil: 0,
  action: '',            // wave | wave_left | wave_both | nod | shake | tilt | shrug | hands_hips | think_chin | giggle | peace | cry | flinch | lean_in | step_back | cheer
  actionStart: 0,
  actionDur: 0,
  stanceIdx: 0,
  stanceNextAt: performance.now() + 9000,
  saccadeX: 0,
  saccadeY: 0,
  saccadeCurX: 0,
  saccadeCurY: 0,
  saccadeNextAt: performance.now() + 1800,
  blinkNextAt: performance.now() + 2200,
  mouth: { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 },
  expWeights: {
    happy: 0, angry: 0, sad: 0, relaxed: 0, surprised: 0,
    detail_brow_happy: 0, detail_brow_sad: 0, detail_brow_angry: 0, detail_brow_relaxed: 0, detail_brow_surprised: 0,
    detail_happy_eye: 0, detail_sad_eye: 0, detail_angry_eye: 0, detail_relaxed_eye: 0, detail_surprised_eye: 0,
    detail_happy_mouth: 0, detail_sad_mouth: 0, detail_angry_mouth: 0, detail_relaxed_mouth: 0, detail_surprised_mouth: 0,
    detail_blink: 0, detail_blink_L: 0, detail_blink_R: 0
  },
};

function triggerEmotion(emo, durMs = 7500) {
  if (!emo) return;
  avatarState.emotion = emo;
  avatarState.emotionUntil = performance.now() + durMs;
}
function triggerAction(act) {
  if (!act) return;
  if (act === 'step_back') {
    camZoomTarget = Math.min(0.70, Math.max(0.24, camZoomTarget + 0.30));
    if ($('zoomRange')) $('zoomRange').value = camZoomTarget.toFixed(2);
  } else if (act === 'lean_in') {
    camZoomTarget = Math.max(-0.35, camZoomTarget - 0.18);
    if ($('zoomRange')) $('zoomRange').value = camZoomTarget.toFixed(2);
  }
  avatarState.action = act;
  avatarState.actionStart = performance.now();
  const durs = {
    cry: 6200, hands_hips: 5200, think_chin: 4600, peace: 3800,
    shrug: 3200, giggle: 3200, wave: 3000, wave_left: 3000, wave_both: 3200,
    cheer: 3000, flinch: 2200, lean_in: 3000, step_back: 2000, tilt: 2600,
    nod: 1700, shake: 1800
  };
  avatarState.actionDur = durs[act] || 2200;
  triggerLive2dMotionForAction(act);
}

/**
 * 动态增强胸口/领口/双臂防穿模碰撞体，大幅缓解前刘海与侧发穿透衣服/肩膀问题
 */
function upgradeHairColliders(vrm) {
  extraHairColliders = [];
  const sbm = vrm.springBoneManager;
  if (!sbm) return;
  const rawChest = vrm.humanoid?.getRawBoneNode('chest');
  const rawLUA = vrm.humanoid?.getRawBoneNode('leftUpperArm');
  const rawRUA = vrm.humanoid?.getRawBoneNode('rightUpperArm');

  const addCol = (parent, ox, oy, oz, r) => {
    if (!parent) return;
    const shape = new VRMSpringBoneColliderShapeSphere({ offset: new THREE.Vector3(ox, oy, oz), radius: r });
    const col = new VRMSpringBoneCollider(shape);
    parent.add(col);
    col.updateWorldMatrix(true, false);
    extraHairColliders.push(col);
  };
  // 贴合人体比例的柔和碰撞球（避免过大导致前发束硬折弯，同时防止手臂与胸口大幅穿模）
  addCol(rawChest, 0.0, 0.08, -0.048, 0.082);
  addCol(rawLUA, 0.0, 0.08, 0.0, 0.056);
  addCol(rawRUA, 0.0, 0.08, 0.0, 0.056);

  vrm.update(0.016);
  const headPos = new THREE.Vector3();
  vrm.humanoid?.getRawBoneNode('head')?.getWorldPosition(headPos);
  const wp = new THREE.Vector3();
  const extraGroup = { colliders: extraHairColliders };
  for (const joint of sbm.joints) {
    const nm = (joint.bone?.name || '').toLowerCase();
    if (nm.includes('hair')) {
      joint.colliderGroups.push(extraGroup);
      joint.settings.hitRadius = Math.max(joint.settings.hitRadius || 0.005, 0.012);
      joint.bone.getWorldPosition(wp);
      // 前垂发束仅加极柔和前飘重力，顺滑垂落不打折
      if (wp.z > headPos.z - 0.01 && wp.y < headPos.y + 0.04) {
        joint.settings.gravityDir.set(0, -0.96, 0.28).normalize();
        joint.settings.gravityPower = Math.max(joint.settings.gravityPower || 0.08, 0.11);
      }
    }
  }
}

const loader = new GLTFLoader();
loader.register((parser) => new VRMLoaderPlugin(parser));

async function loadVrmAvatar(url) {
  $('statusText').textContent = '加载 3D 形象中…';
  return new Promise((resolve, reject) => {
    loader.load(
      url,
      (gltf) => {
        if (currentVrm) {
          scene.remove(currentVrm.scene);
          VRMUtils.deepDispose(currentVrm.scene);
          currentVrm = null;
        }
        const vrm = gltf.userData.vrm;
        VRMUtils.rotateVRM0(vrm);
        whaleTailBones = [];
        vrm.scene.traverse((obj) => {
          obj.frustumCulled = false;
          if (/whale_tail_0[123]$/i.test(obj.name || '')) whaleTailBones.push(obj);
          if (obj.isMesh) {
            const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
            for (const m of mats) {
              if (m && m.isMToonMaterial) {
                const isMouth = /mouth|teeth|tongue|lip/i.test(m.name || '');
                if (!isMouth) {
                  m.shadingShiftFactor = -0.68;
                  m.shadingToonyFactor = 0.25;
                  if (m.shadeColorFactor) m.shadeColorFactor.setRGB(0.88, 0.85, 0.90);
                  m.giEqualizationFactor = 0.92;
                  m.needsUpdate = true;
                }
              }
            }
          }
        });
        scene.add(vrm.scene);
        currentVrm = vrm;
        upgradeHairColliders(vrm);

        availableExps = new Set();
        try {
          for (const ex of vrm.expressionManager?.expressions || []) {
            if (ex.expressionName) availableExps.add(ex.expressionName);
          }
        } catch {}
        hasDetailExps = availableExps.has('detail_happy_eye') && availableExps.has('detail_brow_happy');

        const hipsNode = vrm.humanoid?.getNormalizedBoneNode('hips');
        if (hipsNode) baseHipsPos.copy(hipsNode.position);

        // 预热 20 帧让头发物理先自然贴合胸口碰撞体
        for (let i = 0; i < 20; i++) {
          for (const c of extraHairColliders) c.updateWorldMatrix(true, false);
          vrm.update(0.016);
        }
        const headNode = vrm.humanoid?.getNormalizedBoneNode('head');
        const hp = new THREE.Vector3(0, 1.47, 0);
        if (headNode) headNode.getWorldPosition(hp);
        vrmHeadY = hp.y;
        updateCameraFraming(0);
        triggerAction('wave');
        triggerEmotion('wink', 3400);
        resolve(vrm);
      },
      (prog) => {
        if (prog.total > 0) {
          const pct = Math.min(99, Math.round((prog.loaded / prog.total) * 100));
          $('overlaySub').textContent = '正在加载 3D 形象 ' + pct + '%（首次加载完自动缓存）';
        }
      },
      (err) => reject(err)
    );
  });
}

function updateCameraFraming(extraZ = 0) {
  const aspect = window.innerWidth / window.innerHeight;
  camera.aspect = aspect;
  const baseDist = aspect < 0.72 ? 1.88 : 1.54;
  const dist = Math.max(1.08, Math.min(2.75, baseDist + camZoomCur + extraZ));
  const targetY = vrmHeadY - (aspect < 0.72 ? 0.17 : 0.14);
  camera.position.set(0, vrmHeadY - 0.04, dist);
  camera.lookAt(0, targetY, 0);
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', () => {
  renderer.setSize(window.innerWidth, window.innerHeight);
  updateCameraFraming(0);
  if (pixiApp) {
    pixiApp.renderer.resize(window.innerWidth, window.innerHeight);
    layoutLive2dModel(0);
  }
});
// 支持滚轮 / 双指捏合微调镜头远近
stageWrap.addEventListener('wheel', (e) => {
  e.preventDefault();
  camZoomTarget = Math.max(-0.35, Math.min(0.70, camZoomTarget + Math.sign(e.deltaY) * 0.06));
  if ($('zoomRange')) $('zoomRange').value = camZoomTarget.toFixed(2);
}, { passive: false });
let pinchStartDist = 0, pinchStartZoom = 0;
stageWrap.addEventListener('touchstart', (e) => {
  if (e.touches.length === 2) {
    pinchStartDist = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
    pinchStartZoom = camZoomTarget;
  }
}, { passive: true });
stageWrap.addEventListener('touchmove', (e) => {
  if (e.touches.length === 2 && pinchStartDist > 0) {
    const d = Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
    camZoomTarget = Math.max(-0.35, Math.min(0.70, pinchStartZoom + (pinchStartDist - d) / 260));
    if ($('zoomRange')) $('zoomRange').value = camZoomTarget.toFixed(2);
  }
}, { passive: true });

// ── 实时 24kHz PCM 播放引擎 + 样本级 50fps PCM 包络 & 频域双保险 5 档共振峰对口型 ──
let playCtx = null;
let playAnalyser = null;
let playFreqBins = null;
let playTimeBins = null;
let nextPlayTime = 0;
const activeAudioSources = new Set();
let scheduledLipFrames = []; // [{ t0, t1, aa, oh, ou, ih, ee, energy }] — 100% 免疫 iOS Safari/蓝牙 AnalyserNode 静默问题

function ensurePlayAudio() {
  if (!playCtx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    try {
      playCtx = new AC({ sampleRate: 24000 });
    } catch {
      playCtx = new AC();
    }
    playAnalyser = playCtx.createAnalyser();
    playAnalyser.fftSize = 256;
    playAnalyser.smoothingTimeConstant = 0.35;
    playAnalyser.connect(playCtx.destination);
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

  // 逐 20ms (480 样本 @24kHz) 预计算样本级 RMS + 1 阶低通/高通共振峰比例 + 过零率，与 playCtx.currentTime 严丝合缝同步！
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
      lp += 0.22 * (s - lp); // ~850Hz 一阶低通：分离 A/O/U 低频能量与 I/E/S 中高频能量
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
    const zcr = zc / n; // 24kHz 下元音通常 0.02~0.16，I/S 齿音 >0.16
    const roundness = Math.max(0, Math.min(1, (lowR - 0.58) * 3.1 - zcr * 1.4));
    const spread = Math.max(0, Math.min(1, (highR - 0.34) * 2.2 + Math.max(0, zcr - 0.09) * 2.6));
    scheduledLipFrames.push({
      t0,
      t1,
      aa: Math.min(1, gain * (0.62 + (1 - roundness) * 0.38)),
      oh: Math.min(0.92, gain * roundness * 1.15),
      ou: Math.min(0.85, gain * Math.max(0, roundness - 0.28) * 1.35),
      ih: Math.min(0.85, gain * spread * 1.05),
      ee: Math.min(0.82, gain * Math.max(0, 1 - Math.abs(lowR - 0.65) * 2.6) * 0.85),
      energy: gain,
    });
  }
  if (scheduledLipFrames.length > 800) {
    scheduledLipFrames = scheduledLipFrames.slice(-600);
  }

  activeAudioSources.add(src);
  src.onended = () => activeAudioSources.delete(src);
}

function sampleLipSyncWeights() {
  const zero = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0, energy: 0, speakingNow: false };
  if (!playCtx || activeAudioSources.size === 0 || playCtx.state !== 'running') return zero;

  // 通道 A：直接查表当前 playCtx.currentTime 对应的 50fps 精准 PCM 音节包络（iOS Safari / 蓝牙 100% 可靠）
  const nowT = playCtx.currentTime;
  while (scheduledLipFrames.length && scheduledLipFrames[0].t1 < nowT - 0.04) {
    scheduledLipFrames.shift();
  }
  let pcm = null;
  for (let i = 0; i < scheduledLipFrames.length; i++) {
    const f = scheduledLipFrames[i];
    if (nowT >= f.t0 - 0.015 && nowT <= f.t1 + 0.015) {
      pcm = f;
      break;
    }
    if (f.t0 > nowT + 0.03) break;
  }

  // 通道 B：AnalyserNode 频域共振峰精调（若当前浏览器有实时频谱输出则融合提升元音细腻度）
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
    const avg = (hzStart, hzEnd) => {
      const s = hzToBin(hzStart);
      const e = Math.max(s, hzToBin(hzEnd));
      let sum = 0;
      for (let i = s; i <= e; i++) sum += playFreqBins[i];
      return sum / ((e - s + 1) * 255);
    };
    const low = avg(190, 680);
    const mid = avg(720, 2100);
    const high = avg(2150, 4800);
    const freqEnergy = low * 0.52 + mid * 0.36 + high * 0.12;
    const energy = Math.max(rms * 3.4, freqEnergy * 1.45);
    if (energy >= 0.026) {
      const gain = Math.min(1, (energy - 0.020) * 2.45);
      const lowRatio = low / (low + mid + high + 0.001);
      const highRatio = (mid * 0.5 + high) / (low + mid + high + 0.001);
      ana = {
        aa: Math.min(0.98, gain * (0.60 + mid * 1.15)),
        oh: Math.min(0.85, gain * Math.max(0, lowRatio - 0.28) * 2.0),
        ou: Math.min(0.75, gain * Math.max(0, lowRatio - 0.42) * 2.1),
        ih: Math.min(0.75, gain * Math.max(0, highRatio - 0.32) * 1.8),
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

// ── 60fps 全身活人感程序化骨骼、眼神扫视、手指姿态、手势节拍与 14 档表情引擎 ──
const clock = new THREE.Clock();
function lerp(a, b, t) { return a + (b - a) * Math.min(1, t); }
function lerpVec3(bone, target, k) {
  if (!bone) return;
  bone.rotation.x = lerp(bone.rotation.x, target[0], k);
  bone.rotation.y = lerp(bone.rotation.y, target[1], k);
  bone.rotation.z = lerp(bone.rotation.z, target[2], k);
}
function applyHandShape(hum, side, shape, k) {
  const s = side === 'left' ? -1 : 1;
  const fingers = ['Index', 'Middle', 'Ring', 'Little'];
  for (const f of fingers) {
    let curl = 0.30; // relaxed natural curve
    if (shape === 'open') curl = 0.04;
    else if (shape === 'fist') curl = 1.15;
    else if (shape === 'peace') curl = (f === 'Index' || f === 'Middle') ? 0.0 : 1.25;
    for (const seg of ['Proximal', 'Intermediate', 'Distal']) {
      const b = hum?.getNormalizedBoneNode(side + f + seg);
      if (b) b.rotation.z = lerp(b.rotation.z, s * curl, k);
    }
  }
  const thumb = hum?.getNormalizedBoneNode(side + 'ThumbProximal');
  if (thumb) thumb.rotation.y = lerp(thumb.rotation.y, shape === 'peace' || shape === 'fist' ? -s * 0.55 : -s * 0.12, k);
}

// 4 套自然放松的日常待机站姿（每隔 8~12 秒柔和切换，彻底告别军人立正僵硬感）
const IDLE_STANCES = [
  { // 0: 轻屈肘放松站姿
    hipsY: -0.05, hipsZ: 0.025, hipsXPos: 0.015,
    lUA: [0.09, -0.22, -1.16], rUA: [0.09, 0.22, 1.16],
    lLA: [0.0, -0.52, -0.22], rLA: [0.0, 0.52, 0.22],
  },
  { // 1: 双手自然轻叠在身前（乖巧倾听感）
    hipsY: 0.04, hipsZ: -0.02, hipsXPos: -0.012,
    lUA: [0.16, -0.42, -1.06], rUA: [0.16, 0.42, 1.06],
    lLA: [0.05, -0.96, -0.45], rLA: [0.05, 0.96, 0.45],
  },
  { // 2: 微微侧身、单手轻搭腰侧（俏皮松弛感）
    hipsY: -0.09, hipsZ: 0.035, hipsXPos: 0.02,
    lUA: [0.08, -0.18, -1.18], rUA: [0.06, -0.06, 0.88],
    lLA: [0.0, -0.45, -0.18], rLA: [0.12, 1.05, 1.10],
  },
  { // 3: 微微右倾、左手微抬待命
    hipsY: 0.08, hipsZ: -0.03, hipsXPos: -0.018,
    lUA: [0.14, -0.34, -1.08], rUA: [0.09, 0.20, 1.18],
    lLA: [0.04, -0.78, -0.32], rLA: [0.0, 0.48, 0.20],
  },
];

const pendingCueTimers = new Set();
function clearPendingCueTimers() {
  for (const id of pendingCueTimers) clearTimeout(id);
  pendingCueTimers.clear();
}

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(0.05, clock.getDelta());
  const t = clock.elapsedTime;
  const nowMs = performance.now();

  if (renderMode === 'vrm' && currentVrm) {
    const hum = currentVrm.humanoid;
    const exp = currentVrm.expressionManager;

    // 1. 先采样时域+频域双模口型能量
    const lip = sampleLipSyncWeights();

    // 2. 定期柔和切换自然重心站姿与真人眼神微扫视 (Micro-saccades)
    if (nowMs >= avatarState.stanceNextAt) {
      avatarState.stanceIdx = (avatarState.stanceIdx + 1 + Math.floor(Math.random() * 2)) % IDLE_STANCES.length;
      avatarState.stanceNextAt = nowMs + 8500 + Math.random() * 5500;
    }
    if (nowMs >= avatarState.saccadeNextAt) {
      avatarState.saccadeX = (Math.random() - 0.5) * 0.08;
      avatarState.saccadeY = (Math.random() - 0.5) * 0.16;
      avatarState.saccadeNextAt = nowMs + 1300 + Math.random() * 2300;
    }

    const st = IDLE_STANCES[avatarState.stanceIdx];
    const breath = Math.sin(t * 2.05);
    const sway = Math.sin(t * 0.68);
    const sway2 = Math.cos(t * 0.44);

    const bn = (k) => hum?.getNormalizedBoneNode(k);
    const hips = bn('hips'), spine = bn('spine'), chest = bn('chest') || bn('upperChest');
    const neck = bn('neck'), head = bn('head');
    const lSh = bn('leftShoulder'), rSh = bn('rightShoulder');
    const lUA = bn('leftUpperArm'), rUA = bn('rightUpperArm');
    const lLA = bn('leftLowerArm'), rLA = bn('rightLowerArm');
    const lHand = bn('leftHand'), rHand = bn('rightHand');
    const lEye = bn('leftEye'), rEye = bn('rightEye');

    if (avatarState.emotion !== 'neutral' && nowMs > avatarState.emotionUntil) {
      avatarState.emotion = 'neutral';
    }
    const emo = avatarState.emotion;

    // 重心、躯干、肩膀、双臂默认自然姿态（含情绪基调耦合）
    let targetHips = [0, st.hipsY + sway2 * 0.035, st.hipsZ + sway * 0.018];
    let targetHipsPosX = baseHipsPos.x + st.hipsXPos + sway * 0.008;
    let targetHipsPosY = baseHipsPos.y + breath * 0.004;
    let targetSpine = [breath * 0.018, -st.hipsY * 0.45, -st.hipsZ * 0.5 + sway * 0.016];
    let targetChest = [breath * 0.024, 0, sway2 * 0.012];
    let targetLSh = [0, 0, breath * 0.02];
    let targetRSh = [0, 0, -breath * 0.02];

    let targetLUA = [...st.lUA];
    let targetRUA = [...st.rUA];
    let targetLLA = [...st.lLA];
    let targetRLA = [...st.rLA];
    let targetLHand = [0, 0, 0];
    let targetRHand = [0, 0, 0];
    let leftHandShape = 'relaxed';
    let rightHandShape = 'relaxed';

    let headX = Math.sin(t * 1.05) * 0.026;
    let headY = Math.sin(t * 0.55) * 0.055;
    let headZ = Math.cos(t * 0.82) * 0.038;
    let extraCamZ = 0;

    // 情绪基调联动头部与视线（不用点单也会带出鲜明神态！）
    let eyeTargetX = avatarState.saccadeX;
    let eyeTargetY = avatarState.saccadeY;
    if (emo === 'thinking') {
      headZ -= 0.09; headY += 0.14; headX -= 0.07;
      eyeTargetX = -0.10; eyeTargetY = 0.22;
    } else if (emo === 'shy') {
      headZ += 0.11; headY -= 0.14; headX += 0.08;
      eyeTargetX = 0.10; eyeTargetY = -0.22;
    } else if (emo === 'pout') {
      headZ -= 0.08; headY -= 0.18; headX += 0.04;
      eyeTargetX = 0.03; eyeTargetY = 0.22;
    } else if (emo === 'smirk') {
      headZ -= 0.08; headY += 0.10; headX -= 0.04;
      eyeTargetX = 0.02; eyeTargetY = -0.18;
    } else if (emo === 'sus') {
      headZ += 0.12; headY -= 0.08; headX += 0.03;
      eyeTargetX = 0.0; eyeTargetY = 0.18;
    } else if (emo === 'sleepy') {
      headZ += 0.10 + Math.sin(t * 0.9) * 0.04;
      headX += 0.09 + Math.sin(t * 1.2) * 0.035;
      eyeTargetX = 0.08;
    } else if (emo === 'laugh' || emo === 'excited') {
      headX -= 0.05;
      targetChest[0] += Math.sin(t * 8.5) * 0.025;
      targetHipsPosY += Math.abs(Math.sin(t * 4.5)) * 0.009;
    } else if (emo === 'annoyed') {
      headX += 0.08; headZ -= 0.06;
      targetSpine[0] += 0.05;
    } else if (emo === 'sad') {
      headX += 0.12; headZ += 0.08;
      targetSpine[0] += 0.06;
    } else if (emo === 'surprised') {
      headX -= 0.07;
      eyeTargetX = 0; eyeTargetY = 0;
    }

    // 边说边自然比划手势（说话节拍感：告别只有嘴动全身定格的伪人感！）
    if (lip.speakingNow) {
      const beat1 = Math.sin(t * 3.8);
      const beat2 = Math.cos(t * 2.5);
      headX += Math.sin(t * 5.0) * 0.055 * lip.energy;
      headZ += beat2 * 0.048 * lip.energy;
      headY += Math.sin(t * 1.9) * 0.05;
      targetChest[2] += beat2 * 0.025 * lip.energy;
      // 自然抬小臂做说话手势强调
      targetRUA[0] += 0.10 * lip.energy;
      targetRUA[1] += 0.25 * lip.energy;
      targetRUA[2] -= 0.14 * lip.energy;
      targetRLA[2] -= (0.28 + Math.max(0, beat1) * 0.36) * lip.energy;
      targetRHand[2] += beat1 * 0.22 * lip.energy;
      targetLUA[1] -= 0.16 * lip.energy;
      targetLLA[2] += (0.16 + Math.max(0, -beat1) * 0.26) * lip.energy;
    } else if (avatarState.mode === 'listening') {
      headZ += 0.10;
      headX += 0.03 + Math.max(0, Math.sin(t * 2.2)) * 0.04;
    } else if (avatarState.mode === 'thinking') {
      headZ -= 0.09; headY += 0.14; headX -= 0.06;
      eyeTargetX = -0.09; eyeTargetY = 0.20;
    }

    // 3. 16 种全身大幅度、9:19 竖屏清晰入镜的招牌动作
    if (avatarState.action) {
      const p = (nowMs - avatarState.actionStart) / Math.max(1, avatarState.actionDur);
      if (p >= 1) {
        avatarState.action = '';
      } else {
        const env = Math.sin(p * Math.PI);
        const w = Math.min(1, p * 5.2, (1 - p) * 4.2);
        const act = avatarState.action;

        if (act === 'wave') {
          targetRUA = [lerp(st.rUA[0], 0.18, w), lerp(st.rUA[1], 1.12, w), lerp(st.rUA[2], 0.54, w)];
          targetRLA = [0, lerp(st.rLA[1], 0.38, w), lerp(st.rLA[2], -1.82 + Math.sin(p * Math.PI * 8) * 0.32, w)];
          targetRHand = [0.22 * w, 0.35 * w, (-0.18 + Math.sin(p * Math.PI * 8) * 0.28) * w];
          rightHandShape = 'open';
          headZ -= 0.12 * w; headY += 0.08 * w;
        } else if (act === 'wave_left') {
          // 左臂内收拉进手机竖屏框内挥手（|x| <= 0.18，100% 可见！）
          targetLUA = [lerp(st.lUA[0], 0.18, w), lerp(st.lUA[1], -1.24, w), lerp(st.lUA[2], -0.60, w)];
          targetLLA = [0, lerp(st.lLA[1], -0.42, w), lerp(st.lLA[2], 1.82 - Math.sin(p * Math.PI * 8) * 0.32, w)];
          targetLHand = [0.22 * w, -0.35 * w, (0.18 - Math.sin(p * Math.PI * 8) * 0.28) * w];
          leftHandShape = 'open';
          headZ += 0.12 * w; headY -= 0.08 * w;
        } else if (act === 'wave_both') {
          targetRUA = [lerp(st.rUA[0], 0.18, w), lerp(st.rUA[1], 1.18, w), lerp(st.rUA[2], 0.56, w)];
          targetRLA = [0, lerp(st.rLA[1], 0.40, w), lerp(st.rLA[2], -1.84 + Math.sin(p * Math.PI * 8) * 0.30, w)];
          targetLUA = [lerp(st.lUA[0], 0.18, w), lerp(st.lUA[1], -1.24, w), lerp(st.lUA[2], -0.58, w)];
          targetLLA = [0, lerp(st.lLA[1], -0.40, w), lerp(st.lLA[2], 1.84 - Math.sin(p * Math.PI * 8) * 0.30, w)];
          leftHandShape = 'open'; rightHandShape = 'open';
          targetHipsPosY += Math.abs(Math.sin(p * Math.PI * 4)) * 0.014 * w;
          headZ += Math.sin(p * Math.PI * 4) * 0.10 * w;
        } else if (act === 'peace') {
          // 招牌眨眼比耶（已在真机截图实测超可爱！）
          targetHips[1] -= 0.08 * w; targetHips[2] += 0.04 * w;
          targetRUA = [lerp(st.rUA[0], 0.18, w), lerp(st.rUA[1], 1.10, w), lerp(st.rUA[2], 0.52, w)];
          targetRLA = [0, lerp(st.rLA[1], 0.40, w), lerp(st.rLA[2], -1.86, w)];
          targetRHand = [0.15 * w, 0.45 * w, -0.08 * w];
          rightHandShape = 'peace';
          headZ -= 0.15 * w; headY += 0.09 * w; headX -= 0.04 * w;
        } else if (act === 'shrug') {
          // 无奈摊手耸肩（双肘微贴身侧，双掌外翻，竖屏全入镜！）
          targetLSh[2] += 0.22 * w; targetRSh[2] -= 0.22 * w;
          targetLUA = [lerp(st.lUA[0], 0.15, w), lerp(st.lUA[1], -0.82, w), lerp(st.lUA[2], -0.96, w)];
          targetRUA = [lerp(st.rUA[0], 0.15, w), lerp(st.rUA[1], 0.82, w), lerp(st.rUA[2], 0.96, w)];
          targetLLA = [0, lerp(st.lLA[1], -0.55, w), lerp(st.lLA[2], 1.18, w)];
          targetRLA = [0, lerp(st.rLA[1], 0.55, w), lerp(st.rLA[2], -1.18, w)];
          targetLHand = [-0.45 * w, 0.25 * w, 0.35 * w];
          targetRHand = [-0.45 * w, -0.25 * w, -0.35 * w];
          leftHandShape = 'open'; rightHandShape = 'open';
          headZ += 0.18 * w; headX += 0.04 * w;
        } else if (act === 'hands_hips') {
          // 傲娇/生气双手叉腰
          targetSpine[0] += 0.08 * w;
          targetHips[2] += 0.04 * w;
          targetLUA = [lerp(st.lUA[0], 0.05, w), lerp(st.lUA[1], 0.14, w), lerp(st.lUA[2], -0.78, w)];
          targetRUA = [lerp(st.rUA[0], 0.05, w), lerp(st.rUA[1], -0.14, w), lerp(st.rUA[2], 0.78, w)];
          targetLLA = [0.15 * w, lerp(st.lLA[1], -1.25, w), lerp(st.lLA[2], -1.35, w)];
          targetRLA = [0.15 * w, lerp(st.rLA[1], 1.25, w), lerp(st.rLA[2], 1.35, w)];
          leftHandShape = 'fist'; rightHandShape = 'fist';
          headX += 0.09 * w; headZ -= 0.08 * w;
        } else if (act === 'think_chin') {
          // 托腮思考
          targetHips[1] += 0.09 * w;
          targetRUA = [lerp(st.rUA[0], 0.28, w), lerp(st.rUA[1], 1.16, w), lerp(st.rUA[2], 0.82, w)];
          targetRLA = [0.15 * w, lerp(st.rLA[1], 0.65, w), lerp(st.rLA[2], -2.02, w)];
          targetRHand = [0.2 * w, 0.4 * w, 0.2 * w];
          headX -= 0.08 * w; headY += 0.16 * w; headZ -= 0.12 * w;
        } else if (act === 'giggle') {
          // 开心捂嘴/捂脸笑 + 轻快耸肩
          targetRUA = [lerp(st.rUA[0], 0.24, w), lerp(st.rUA[1], 1.22, w), lerp(st.rUA[2], 0.78, w)];
          targetRLA = [0.1 * w, lerp(st.rLA[1], 0.58, w), lerp(st.rLA[2], -2.05, w)];
          targetRHand = [0.15 * w, 0.45 * w, 0.15 * w];
          targetLSh[2] += Math.sin(t * 10) * 0.04 * w;
          targetRSh[2] -= Math.sin(t * 10) * 0.04 * w;
          headZ -= 0.10 * w; headX += Math.sin(t * 9) * 0.03 * w;
        } else if (act === 'cry') {
          // 委屈低头、双手抬到脸颊搓眼睛、肩膀轻微抽泣
          targetSpine[0] += 0.10 * w;
          targetLSh[2] += (0.10 + Math.sin(t * 7.5) * 0.03) * w;
          targetRSh[2] -= (0.10 + Math.sin(t * 7.5) * 0.03) * w;
          headX += (0.16 + Math.sin(t * 7.5) * 0.022) * w;
          headZ += 0.11 * w;
          targetLUA = [lerp(st.lUA[0], 0.26, w), lerp(st.lUA[1], -1.16, w), lerp(st.lUA[2], -0.78, w)];
          targetRUA = [lerp(st.rUA[0], 0.26, w), lerp(st.rUA[1], 1.16, w), lerp(st.rUA[2], 0.78, w)];
          targetLLA = [0.1 * w, lerp(st.lLA[1], -0.58, w), lerp(st.lLA[2], 1.98 + Math.sin(t * 6) * 0.08, w)];
          targetRLA = [0.1 * w, lerp(st.rLA[1], 0.58, w), lerp(st.rLA[2], -1.98 - Math.sin(t * 6) * 0.08, w)];
          leftHandShape = 'fist'; rightHandShape = 'fist';
        } else if (act === 'flinch') {
          // 吓一跳/愣住后仰 + 双手胸前微挡
          targetSpine[0] -= 0.12 * w;
          targetLSh[2] += 0.18 * w; targetRSh[2] -= 0.18 * w;
          targetLUA = [lerp(st.lUA[0], 0.20, w), lerp(st.lUA[1], -0.95, w), lerp(st.lUA[2], -0.82, w)];
          targetRUA = [lerp(st.rUA[0], 0.20, w), lerp(st.rUA[1], 0.95, w), lerp(st.rUA[2], 0.82, w)];
          targetLLA = [0, lerp(st.lLA[1], -0.45, w), lerp(st.lLA[2], 1.55, w)];
          targetRLA = [0, lerp(st.rLA[1], 0.45, w), lerp(st.rLA[2], -1.55, w)];
          leftHandShape = 'open'; rightHandShape = 'open';
          extraCamZ = 0.09 * w;
          headX -= 0.08 * w;
        } else if (act === 'cheer') {
          // 兴奋双手举拳欢呼
          const bounce = Math.abs(Math.sin(p * Math.PI * 5));
          targetHipsPosY += bounce * 0.018 * w;
          targetLUA = [lerp(st.lUA[0], 0.18, w), lerp(st.lUA[1], -1.16, w), lerp(st.lUA[2], -0.48 - bounce * 0.12, w)];
          targetRUA = [lerp(st.rUA[0], 0.18, w), lerp(st.rUA[1], 1.16, w), lerp(st.rUA[2], 0.48 + bounce * 0.12, w)];
          targetLLA = [0, lerp(st.lLA[1], -0.42, w), lerp(st.lLA[2], 1.75, w)];
          targetRLA = [0, lerp(st.rLA[1], 0.42, w), lerp(st.rLA[2], -1.75, w)];
          leftHandShape = 'fist'; rightHandShape = 'fist';
          headX -= 0.07 * w;
        } else if (act === 'nod') {
          headX += Math.sin(p * Math.PI * 4) * 0.24 * env;
        } else if (act === 'shake') {
          headY += Math.sin(p * Math.PI * 4) * 0.30 * env;
        } else if (act === 'tilt') {
          headZ += 0.22 * w;
        } else if (act === 'lean_in') {
          targetSpine[0] += 0.15 * w;
          headX -= 0.08 * w;
          extraCamZ = -0.10 * w;
        } else if (act === 'step_back') {
          targetSpine[2] += Math.sin(p * Math.PI * 2) * 0.05;
          headX += 0.04 * env;
        }
      }
    }

    // 平滑插值写入全部 53 根骨骼
    const kBody = dt * 6.5;
    const kArm = dt * 9.5;
    if (hips) {
      lerpVec3(hips, targetHips, kBody);
      hips.position.x = lerp(hips.position.x, targetHipsPosX, kBody);
      hips.position.y = lerp(hips.position.y, targetHipsPosY, kBody);
    }
    lerpVec3(spine, targetSpine, kBody);
    lerpVec3(chest, targetChest, kBody);
    lerpVec3(lSh, targetLSh, kArm);
    lerpVec3(rSh, targetRSh, kArm);
    lerpVec3(lUA, targetLUA, kArm);
    lerpVec3(rUA, targetRUA, kArm);
    lerpVec3(lLA, targetLLA, dt * 11);
    lerpVec3(rLA, targetRLA, dt * 11);
    lerpVec3(lHand, targetLHand, dt * 12);
    lerpVec3(rHand, targetRHand, dt * 12);
    applyHandShape(hum, 'left', leftHandShape, dt * 12);
    applyHandShape(hum, 'right', rightHandShape, dt * 12);

    lerpVec3(neck, [headX * 0.45, headY * 0.45, headZ * 0.35], dt * 8);
    lerpVec3(head, [headX, headY, headZ], dt * 9.5);

    // 真人眼神微扫视（直接驱动 eye.L / eye.R 骨骼，彻底破除死盯镜头的伪人感！）
    avatarState.saccadeCurX = lerp(avatarState.saccadeCurX, eyeTargetX, dt * 14);
    avatarState.saccadeCurY = lerp(avatarState.saccadeCurY, eyeTargetY, dt * 14);
    if (lEye) { lEye.rotation.x = avatarState.saccadeCurX; lEye.rotation.y = avatarState.saccadeCurY; }
    if (rEye) { rEye.rotation.x = avatarState.saccadeCurX; rEye.rotation.y = avatarState.saccadeCurY; }

    // 蓝色鲸鱼尾巴随情绪轻快摇摆
    if (whaleTailBones.length) {
      const tailSpeed = (emo === 'happy' || emo === 'laugh' || emo === 'wink' || emo === 'excited') ? 5.2 : (emo === 'sad' || emo === 'sleepy' ? 1.0 : 2.3);
      const tailAmp = (emo === 'happy' || emo === 'laugh' || emo === 'wink' || emo === 'excited') ? 0.12 : (emo === 'sad' || emo === 'sleepy' ? 0.02 : 0.05);
      whaleTailBones.forEach((tb, idx) => {
        tb.rotation.z += Math.sin(t * tailSpeed - idx * 0.7) * tailAmp * dt * 8;
      });
    }

    // 镜头平滑缩放（支持“再近点/离远点”累进控制）
    camZoomCur = lerp(camZoomCur, camZoomTarget, dt * 4.8);
    updateCameraFraming(extraCamZ);

    // 4. 实时 5 档音频共振峰口型
    const lipSpeed = lip.speakingNow ? 26 : 16;
    const mouthTargets = {
      aa: lip.speakingNow ? lip.aa : (emo === 'laugh' ? 0.62 : (emo === 'excited' ? 0.42 : 0)),
      ih: lip.ih,
      ou: lip.speakingNow ? lip.ou : (emo === 'pout' ? 0.38 : (emo === 'sad' ? 0.16 : 0)),
      ee: lip.ee,
      oh: lip.speakingNow ? lip.oh : (emo === 'surprised' ? 0.78 : 0),
    };
    for (const k of ['aa', 'ih', 'ou', 'ee', 'oh']) {
      avatarState.mouth[k] = lerp(avatarState.mouth[k], mouthTargets[k], dt * lipSpeed);
      if (exp && availableExps.has(k)) exp.setValue(k, avatarState.mouth[k]);
    }

    // 5. 14 种饱满到位的情绪表情（过驱 1.15~1.35 + 非对称眨眼/坏笑/半眯眼，100% 不阻断口型）
    const mouthFree = Math.max(0, 1 - lip.energy * 3.2);
    const wantExp = {};
    for (const k of Object.keys(avatarState.expWeights)) wantExp[k] = 0;

    if (hasDetailExps) {
      if (emo === 'laugh') {
        wantExp.detail_brow_happy = 1.25; wantExp.detail_happy_eye = 1.30; wantExp.detail_blink = 0.42;
        wantExp.detail_happy_mouth = 1.10 * mouthFree;
      } else if (emo === 'happy') {
        wantExp.detail_brow_happy = 1.15; wantExp.detail_happy_eye = 1.12;
        wantExp.detail_happy_mouth = 1.15 * mouthFree;
      } else if (emo === 'wink') {
        wantExp.detail_blink_L = 1.0; wantExp.detail_happy_eye = 0.95; wantExp.detail_brow_happy = 1.15;
        wantExp.detail_happy_mouth = 1.22 * mouthFree;
      } else if (emo === 'smirk') {
        wantExp.detail_blink_R = 0.34; wantExp.detail_brow_angry = 0.40; wantExp.detail_brow_happy = 0.72;
        wantExp.detail_happy_mouth = 1.10 * mouthFree;
      } else if (emo === 'sus') {
        wantExp.detail_blink = 0.48; wantExp.detail_brow_angry = 0.45; wantExp.detail_brow_relaxed = 0.55;
        wantExp.detail_angry_mouth = 0.72 * mouthFree;
      } else if (emo === 'sad') {
        wantExp.detail_brow_sad = 1.35; wantExp.detail_sad_eye = 1.30; wantExp.detail_blink = 0.42;
        wantExp.detail_sad_mouth = 1.30 * mouthFree;
      } else if (emo === 'pout') {
        wantExp.detail_brow_angry = 0.80; wantExp.detail_sad_eye = 0.55;
        wantExp.detail_angry_mouth = 1.15 * mouthFree;
      } else if (emo === 'annoyed') {
        wantExp.detail_brow_angry = 1.35; wantExp.detail_angry_eye = 1.30;
        wantExp.detail_angry_mouth = 1.25 * mouthFree;
      } else if (emo === 'surprised') {
        wantExp.detail_brow_surprised = 1.35; wantExp.detail_surprised_eye = 1.35;
        wantExp.detail_surprised_mouth = 0.70 * mouthFree;
      } else if (emo === 'shy') {
        wantExp.detail_brow_sad = 0.45; wantExp.detail_relaxed_eye = 1.05; wantExp.detail_blink = 0.26;
        wantExp.detail_happy_mouth = 0.85 * mouthFree;
      } else if (emo === 'thinking') {
        wantExp.detail_brow_sad = 0.38; wantExp.detail_blink_R = 0.26;
        wantExp.detail_relaxed_mouth = 0.85 * mouthFree;
      } else if (emo === 'sleepy') {
        wantExp.detail_blink = 0.58; wantExp.detail_brow_relaxed = 1.10; wantExp.detail_relaxed_eye = 1.05;
        wantExp.detail_relaxed_mouth = 0.75 * mouthFree;
      } else if (emo === 'gentle') {
        wantExp.detail_brow_relaxed = 0.95; wantExp.detail_happy_eye = 0.75; wantExp.detail_relaxed_eye = 0.55;
        wantExp.detail_happy_mouth = 0.92 * mouthFree;
      } else if (emo === 'excited') {
        wantExp.detail_brow_surprised = 0.65; wantExp.detail_brow_happy = 1.15; wantExp.detail_happy_eye = 1.15;
        wantExp.detail_happy_mouth = 1.15 * mouthFree;
      } else {
        // 默认自然亲和底座 + 说话节奏扬眉，拒绝蜡像面瘫
        wantExp.detail_brow_happy = 0.25 + (lip.speakingNow ? lip.energy * 0.32 : 0);
        wantExp.detail_happy_mouth = (avatarState.mode === 'listening' ? 0.58 : 0.42) * mouthFree;
      }
    } else {
      const cap = lip.speakingNow ? 0.42 : 0.95;
      if (emo === 'happy' || emo === 'laugh' || emo === 'wink' || emo === 'excited') wantExp.happy = cap;
      else if (emo === 'sad' || emo === 'pout') wantExp.sad = cap;
      else if (emo === 'annoyed' || emo === 'sus') wantExp.angry = cap;
      else if (emo === 'surprised') wantExp.surprised = cap;
      else if (emo === 'shy' || emo === 'gentle' || emo === 'sleepy') wantExp.relaxed = cap;
    }

    for (const k of Object.keys(wantExp)) {
      avatarState.expWeights[k] = lerp(avatarState.expWeights[k], wantExp[k], dt * 8.5);
      if (exp && availableExps.has(k)) exp.setValue(k, avatarState.expWeights[k]);
    }

    // 6. 自然眨眼（单眼 wink 或重度眯眼时不冲突）
    let blinkVal = 0;
    const eyeBusy = avatarState.expWeights.detail_blink_L > 0.35 || avatarState.expWeights.detail_blink > 0.50 || avatarState.expWeights.happy > 0.65;
    if (!eyeBusy) {
      if (nowMs >= avatarState.blinkNextAt) {
        const bp = (nowMs - avatarState.blinkNextAt) / 160;
        if (bp <= 1) {
          blinkVal = Math.sin(bp * Math.PI);
        } else {
          avatarState.blinkNextAt = nowMs + 2100 + Math.random() * 3100;
        }
      }
    }
    if (exp && availableExps.has('blink')) exp.setValue('blink', blinkVal);

    // 同步动态碰撞体世界矩阵后再步进头发/裙摆/鲸鱼尾弹簧物理
    for (const c of extraHairColliders) c.updateWorldMatrix(true, false);
    currentVrm.update(dt);
    renderer.render(scene, camera);
  }
}
animate();

// ── 麦克风 16kHz PCM + 摄像头关键帧 + 全双工视频通话 WS ──
let ws = null;
let inCall = false;
let micMuted = false;
let camEnabled = true;
let facingMode = 'user'; // user | environment
let mediaStream = null;
let micCtx = null;
let micProc = null;
let camTimer = null;
let callStartAt = 0;
let callClockTimer = null;
let prevLumaGrid = null;
let lastFrameSentAt = 0;
let capBusy = false;

function setStatus(dotClass, text) {
  $('statusDot').className = 'dot ' + dotClass;
  $('statusText').textContent = text;
}

function showCaption(who, text) {
  if (!$('chkCaptions').checked || !text) return;
  const el = who === 'me' ? $('meCap') : $('aiCap');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), who === 'me' ? 4500 : 7500);
}

// 线性重采样至 16kHz Int16LE PCM
function downsampleToInt16(floatBuf, inRate, outRate = 16000) {
  if (inRate === outRate) {
    const out = new Int16Array(floatBuf.length);
    for (let i = 0; i < floatBuf.length; i++) {
      const s = Math.max(-1, Math.min(1, floatBuf[i]));
      out[i] = s < 0 ? s * 32768 : s * 32767;
    }
    return out.buffer;
  }
  const ratio = inRate / outRate;
  const newLen = Math.floor(floatBuf.length / ratio);
  const out = new Int16Array(newLen);
  for (let i = 0; i < newLen; i++) {
    const idx = i * ratio;
    const i0 = Math.floor(idx);
    const i1 = Math.min(floatBuf.length - 1, i0 + 1);
    const frac = idx - i0;
    const s = Math.max(-1, Math.min(1, floatBuf[i0] * (1 - frac) + floatBuf[i1] * frac));
    out[i] = s < 0 ? s * 32768 : s * 32767;
  }
  return out.buffer;
}

function captureCameraFrame(force = false) {
  if (!inCall || !camEnabled || !ws || ws.readyState !== 1 || capBusy) return;
  const vid = $('localVid');
  if (!vid.videoWidth || !vid.videoHeight) return;
  capBusy = true;
  try {
    const diffC = $('camDiffCanvas');
    const diffCtx = diffC.getContext('2d', { willReadFrequently: true });
    diffCtx.drawImage(vid, 0, 0, 16, 9);
    const px = diffCtx.getImageData(0, 0, 16, 9).data;
    const grid = [];
    let diff = 0;
    for (let i = 0; i < px.length; i += 4) {
      const l = (px[i] * 0.299 + px[i + 1] * 0.587 + px[i + 2] * 0.114) / 255;
      grid.push(l);
      if (prevLumaGrid) diff += Math.abs(l - prevLumaGrid[grid.length - 1]);
    }
    if (prevLumaGrid) diff /= grid.length;
    const now = Date.now();
    if (!force && prevLumaGrid && diff < 0.045 && now - lastFrameSentAt < 10000) return;
    prevLumaGrid = grid;
    lastFrameSentAt = now;

    const maxW = 640;
    const scale = Math.min(1, maxW / vid.videoWidth);
    const w = Math.round(vid.videoWidth * scale);
    const h = Math.round(vid.videoHeight * scale);
    const capC = $('camCapCanvas');
    capC.width = w; capC.height = h;
    capC.getContext('2d').drawImage(vid, 0, 0, w, h);
    const dataUrl = capC.toDataURL('image/jpeg', 0.65);
    const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    ws.send(JSON.stringify({
      type: 'frame',
      data: b64,
      width: w,
      height: h,
      changeScore: Number(diff.toFixed(3)),
      force: Boolean(force),
      label: facingMode === 'user' ? '对方前置自拍镜头' : '对方后置实景镜头',
    }));
  } finally {
    capBusy = false;
  }
}

async function openLocalMedia() {
  stopLocalMedia();
  const constraints = {
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    video: camEnabled ? { facingMode, width: { ideal: 640 }, height: { ideal: 480 } } : false,
  };
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (err) {
    if (camEnabled) {
      toast('摄像头不可用，自动降级为纯语音+3D画面');
      camEnabled = false;
      updateControlIcons();
      mediaStream = await navigator.mediaDevices.getUserMedia({ audio: constraints.audio, video: false });
    } else {
      throw err;
    }
  }
  const vid = $('localVid');
  if (camEnabled && mediaStream.getVideoTracks().length) {
    vid.srcObject = mediaStream;
    vid.classList.toggle('mirror', facingMode === 'user');
    $('pipOff').style.display = 'none';
  } else {
    vid.srcObject = null;
    $('pipOff').style.display = 'flex';
  }

  // 麦克风 16kHz PCM 推流
  const AC = window.AudioContext || window.webkitAudioContext;
  micCtx = new AC();
  if (micCtx.state === 'suspended') await micCtx.resume();
  const srcNode = micCtx.createMediaStreamSource(mediaStream);
  micProc = micCtx.createScriptProcessor(2048, 1, 1);
  micProc.onaudioprocess = (ev) => {
    if (!inCall || micMuted || !ws || ws.readyState !== 1) return;
    if (ws.bufferedAmount > 64 * 1024) return;
    const pcm16 = downsampleToInt16(ev.inputBuffer.getChannelData(0), micCtx.sampleRate, 16000);
    ws.send(pcm16);
  };
  const silentGain = micCtx.createGain();
  silentGain.gain.value = 0;
  srcNode.connect(micProc);
  micProc.connect(silentGain);
  silentGain.connect(micCtx.destination);

  camTimer = setInterval(() => captureCameraFrame(false), 1400);
}

function stopLocalMedia() {
  if (camTimer) { clearInterval(camTimer); camTimer = null; }
  if (micProc) { try { micProc.disconnect(); } catch {} micProc = null; }
  if (micCtx) { try { micCtx.close(); } catch {} micCtx = null; }
  if (mediaStream) {
    for (const tr of mediaStream.getTracks()) tr.stop();
    mediaStream = null;
  }
  $('localVid').srcObject = null;
  $('pipOff').style.display = 'flex';
  prevLumaGrid = null;
}

function updateControlIcons() {
  $('btnMic').classList.toggle('off', micMuted);
  $('btnMic').textContent = micMuted ? '🔇' : '🎙️';
  $('btnCam').classList.toggle('off', !camEnabled);
  $('btnCam').textContent = camEnabled ? '📷' : '🚫';
  $('btnCall').className = 'ctlBtn ' + (inCall ? 'callEnd' : 'callStart');
  $('btnCall').textContent = inCall ? '📞' : '📹';
}

function formatDur(sec) {
  const m = String(Math.floor(sec / 60)).padStart(2, '0');
  const s = String(sec % 60).padStart(2, '0');
  return m + ':' + s;
}

async function startVideoCall() {
  if (inCall) return;
  ensurePlayAudio();
  $('overlayMask').classList.add('hidden');
  setStatus('think', '正在请求麦克风与镜头…');
  try {
    await openLocalMedia();
  } catch (err) {
    toast('需要麦克风权限才能通话：' + err.message);
    setStatus('', '未开启通话');
    return;
  }

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(proto + '//' + location.host + '/ws/video');
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    inCall = true;
    callStartAt = Date.now();
    updateControlIcons();
    setStatus('live', '接通中…');
    ws.send(JSON.stringify({ type: 'start', cameraOn: camEnabled, proactive: $('chkProactive').checked }));
    setTimeout(() => captureCameraFrame(true), 600);
    callClockTimer = setInterval(() => {
      if (!inCall) return;
      if (avatarState.mode === 'idle') {
        setStatus('live', '视频通话 ' + formatDur(Math.floor((Date.now() - callStartAt) / 1000)));
      }
    }, 1000);
  };

  ws.onmessage = (ev) => {
    if (ev.data instanceof ArrayBuffer) {
      enqueuePcm24k(ev.data);
      return;
    }
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'clear_audio') {
      clearPendingCueTimers();
      clearPlaybackAudio();
      avatarState.mode = 'listening';
      return;
    }
    if (msg.type === 'clause_cue') {
      const waitMs = Math.max(0, Math.min(8000, Number(msg.delayMs) || 0));
      const tid = setTimeout(() => {
        pendingCueTimers.delete(tid);
        if (!inCall) return;
        if (msg.emotion) triggerEmotion(msg.emotion, 6500);
        if (msg.action) triggerAction(msg.action);
      }, waitMs);
      pendingCueTimers.add(tid);
      return;
    }
    if (msg.type === 'snap_now') {
      captureCameraFrame(true);
      return;
    }
    if (msg.type === 'state') {
      if (msg.state === 'listening') {
        avatarState.mode = 'listening';
        setStatus('listen', '正在听你说…');
      } else if (msg.state === 'thinking') {
        avatarState.mode = 'thinking';
        setStatus('think', '思考中…');
      } else if (msg.state === 'speaking') {
        clearPendingCueTimers();
        avatarState.mode = 'speaking';
        if (msg.emotion) triggerEmotion(msg.emotion, 7500);
        if (msg.action) triggerAction(msg.action);
        setStatus('live', '视频通话 ' + formatDur(Math.floor((Date.now() - callStartAt) / 1000)));
      } else if (msg.state === 'idle') {
        avatarState.mode = 'idle';
      } else if (msg.state === 'interrupted') {
        clearPendingCueTimers();
        clearPlaybackAudio();
        avatarState.mode = 'listening';
      }
      return;
    }
    if (msg.type === 'user_text') showCaption('me', msg.text);
    if (msg.type === 'ai_text') showCaption('ai', msg.text);
    if (msg.type === 'error') {
      toast(msg.error || '视频通话异常');
      endVideoCall(false);
    }
    if (msg.type === 'hangup') {
      toast('小鲸鲸已挂断通话');
      endVideoCall(false);
    }
  };

  ws.onclose = () => {
    if (inCall) endVideoCall(false);
  };
  ws.onerror = () => {
    toast('视频连接中断');
  };
}

function endVideoCall(notifyServer = true) {
  inCall = false;
  avatarState.mode = 'idle';
  clearPendingCueTimers();
  if (callClockTimer) { clearInterval(callClockTimer); callClockTimer = null; }
  clearPlaybackAudio();
  stopLocalMedia();
  if (ws) {
    if (notifyServer && ws.readyState === 1) {
      try { ws.send(JSON.stringify({ type: 'stop' })); } catch {}
    }
    try { ws.close(); } catch {}
    ws = null;
  }
  updateControlIcons();
  setStatus('', '通话已结束 · 点击底部绿色按钮重拨');
}

// ── 按钮绑定 ──
$('btnBigStart').onclick = startVideoCall;
$('btnCall').onclick = () => inCall ? endVideoCall(true) : startVideoCall();
$('btnMic').onclick = () => { micMuted = !micMuted; updateControlIcons(); toast(micMuted ? '已静音麦克风' : '已开启麦克风'); };
$('btnCam').onclick = async () => {
  camEnabled = !camEnabled;
  updateControlIcons();
  if (inCall) {
    if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'camera_state', enabled: camEnabled }));
    await openLocalMedia().catch(() => {});
  }
  toast(camEnabled ? '已打开摄像头' : '已关闭摄像头（仅语音看她）');
};
$('btnFlip').onclick = async () => {
  facingMode = facingMode === 'user' ? 'environment' : 'user';
  if (inCall && camEnabled) {
    await openLocalMedia().catch(() => {});
    setTimeout(() => captureCameraFrame(true), 400);
  }
  toast(facingMode === 'user' ? '已切回前置自拍镜头' : '已切换后置实景镜头');
};
$('btnSheet').onclick = () => $('sheet').classList.toggle('open');
$('btnCloseSheet').onclick = () => $('sheet').classList.remove('open');
$('btnModeSwitch').onclick = () => switchRenderMode(renderMode === 'live2d' ? 'vrm' : 'live2d').catch(e => toast('切换失败：' + e.message));
$('btnEngL2d').onclick = () => switchRenderMode('live2d').catch(e => toast('切换失败：' + e.message));
$('btnEngVrm').onclick = () => switchRenderMode('vrm').catch(e => toast('切换失败：' + e.message));
$('chkProactive').onchange = () => {
  const on = $('chkProactive').checked;
  if (inCall && ws?.readyState === 1) ws.send(JSON.stringify({ type: 'set_proactive', enabled: on }));
  toast(on ? '已开启：看到新画面会自动搭话' : '已关闭主动搭话（仅你开口时回应）');
};
$('btnTestWave').onclick = () => { triggerAction('wave'); triggerEmotion('happy', 3600); };
$('btnTestWink').onclick = () => { triggerEmotion('wink', 4200); triggerAction('peace'); };
$('btnTestShrug').onclick = () => { triggerEmotion('sus', 4000); triggerAction('shrug'); };
$('btnTestThink').onclick = () => { triggerEmotion('thinking', 4600); triggerAction('think_chin'); };
$('btnTestCry').onclick = () => { triggerEmotion('sad', 6200); triggerAction('cry'); };
$('btnTestAngry').onclick = () => { triggerEmotion('pout', 5200); triggerAction('hands_hips'); };
$('btnTestWaveBoth').onclick = () => { triggerEmotion('excited', 3800); triggerAction('wave_both'); };
$('zoomRange').oninput = () => { camZoomTarget = Number($('zoomRange').value) || 0; };
$('btnZoomReset').onclick = () => { camZoomTarget = 0; $('zoomRange').value = '0'; };
$('btnSendTxt').onclick = () => {
  const txt = $('txtChatInput').value.trim();
  if (!txt) return;
  if (!inCall || !ws || ws.readyState !== 1) return toast('请先接通视频通话');
  $('txtChatInput').value = '';
  showCaption('me', txt);
  ws.send(JSON.stringify({ type: 'text_chat', text: txt }));
};
$('txtChatInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnSendTxt').click(); });

// ── 加载 Live2D / 3D VRM 模型列表并按默认引擎启动 ──
async function refreshAvatarsAndBoot() {
  try {
    const me = await fetch('/auth/me', { credentials: 'same-origin' });
    if (me.status === 401) {
      $('loadRing').style.display = 'none';
      $('overlayTitle').textContent = '请先登录管理台';
      $('overlaySub').textContent = '登录一次后手机浏览器会自动记住登录态，下次打开即直接视频通话';
      $('btnGoLogin').style.display = 'inline-block';
      return;
    }
    const r = await fetch('/api/video/avatars', { credentials: 'same-origin' });
    const d = await r.json();
    cachedAvatars = Array.isArray(d.avatars) ? d.avatars : [];
    cachedLive2d = Array.isArray(d.live2d) ? d.live2d : [];
    const sel = $('avatarSel');
    sel.innerHTML = cachedAvatars.map(a => '<option value="' + a.url + '">' + a.name + ' (' + a.sizeMb + 'MB)</option>').join('');
    const saved = localStorage.getItem('pet_video_avatar');
    const chosenVrm = cachedAvatars.find(a => a.url === saved)?.url || cachedAvatars[0]?.url;
    if (chosenVrm) sel.value = chosenVrm;

    const l2dSel = $('l2dSel');
    l2dSel.innerHTML = cachedLive2d.map(m => '<option value="' + m.url + '">' + (m.label || m.name) + '</option>').join('');
    const savedL2d = localStorage.getItem('pet_video_l2d');
    const chosenL2d = cachedLive2d.find(m => m.url === savedL2d)?.url || cachedLive2d[0]?.url;
    if (chosenL2d) l2dSel.value = chosenL2d;

    if (!cachedLive2d.length && chosenVrm) renderMode = 'vrm';
    syncEngineVisibility();

    if (renderMode === 'live2d' && chosenL2d) {
      await loadLive2dAvatar(chosenL2d);
      $('loadRing').style.display = 'none';
      $('overlayTitle').textContent = '小鲸鲸已就绪 🐳';
      $('overlaySub').textContent = l2dProfile === 'deepseek'
        ? 'DeepSeek-chan (大肥鱼) 60fps 零穿模 Live2D · 自主表情动作 · 看到新画面会主动搭话'
        : 'Live2D 二次元 60fps 零穿模 · 自主表情动作 · 看到新画面会主动搭话（左上角可一键切 3D）';
      $('btnBigStart').style.display = 'inline-block';
      setStatus('', 'Live2D 形象就绪 · 点击开始视频');
    } else if (chosenVrm) {
      await loadVrmAvatar(chosenVrm);
      $('loadRing').style.display = 'none';
      $('overlayTitle').textContent = '小鲸鲸已就绪 🐳';
      $('overlaySub').textContent = '60fps 实时对口型 · 零推理费用 · 支持随时打断与前置/后置镜头切换';
      $('btnBigStart').style.display = 'inline-block';
      setStatus('', '3D 形象就绪 · 点击开始视频');
    } else {
      $('loadRing').style.display = 'none';
      $('overlayTitle').textContent = '未找到可用形象模型';
      $('overlaySub').textContent = '请点右下角 ⚙️ 上传 .vrm 或配置 Live2D 模型';
      $('btnBigStart').style.display = 'inline-block';
    }
  } catch (err) {
    $('loadRing').style.display = 'none';
    $('overlayTitle').textContent = '加载失败';
    $('overlaySub').textContent = String(err?.message || err);
  }
}

document.querySelectorAll('.l2dStyleBtn').forEach((btn) => {
  btn.onclick = () => {
    l2dStyle = btn.dataset.style || 'girl_long';
    localStorage.setItem('pet_video_l2d_style', l2dStyle);
    syncL2dStyleButtons();
    layoutLive2dModel(0);
    const names = { girl_long: '少女长裙 (保守版)', girl_short: '少女短裙', chibi: 'Q版萌妹' };
    toast('已切换：' + (names[l2dStyle] || l2dStyle));
  };
});

$('l2dSel').onchange = async () => {
  const url = $('l2dSel').value;
  localStorage.setItem('pet_video_l2d', url);
  toast('正在切换 Live2D 形象…');
  await loadLive2dAvatar(url).catch(e => toast('加载失败：' + e.message));
  toast('Live2D 形象已切换！');
};

$('avatarSel').onchange = async () => {
  const url = $('avatarSel').value;
  localStorage.setItem('pet_video_avatar', url);
  toast('正在切换 3D 形象…');
  await loadVrmAvatar(url).catch(e => toast('加载失败：' + e.message));
  toast('形象已切换！');
};

$('vrmFileInput').onchange = async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  toast('正在上传 ' + file.name + '…');
  try {
    const res = await fetch('/api/video/avatars/upload?name=' + encodeURIComponent(file.name), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-Avatar-Filename': encodeURIComponent(file.name), 'content-type': 'application/octet-stream' },
      body: file,
    });
    const d = await res.json();
    if (!res.ok || !d.ok) throw new Error(d.error || '上传失败');
    localStorage.setItem('pet_video_avatar', d.url);
    await refreshAvatarsAndBoot();
    toast('新形象已换上！');
  } catch (err) {
    toast('上传失败：' + err.message);
  } finally {
    e.target.value = '';
  }
};

updateControlIcons();
refreshAvatarsAndBoot();
</script>
</body>
</html>`;
}
