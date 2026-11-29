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
<title>小鲸鲸 · 3D 实时视频通话</title>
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

  /* 全屏 3D VRM 渲染画布 */
  #stageWrap { position: fixed; inset: 0; z-index: 2; }
  #stageWrap canvas { width: 100% !important; height: 100% !important; display: block; }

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
<div id="stageWrap"></div>
<div id="toast" class="toast"></div>

<div class="topBar">
  <div class="topLeft">
    <div class="statusPill">
      <span id="statusDot" class="dot"></span>
      <span id="statusText">准备 3D 形象中…</span>
    </div>
    <a class="backBtn" href="/">← 返回管理台</a>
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

<!-- 抽屉面板：背景 / 换模型 / 文字输入 -->
<div id="sheet" class="sheet">
  <h3><span>🎨 画面与 3D 形象设置</span><button id="btnCloseSheet" class="chipBtn">收起</button></h3>
  <div class="sheetRow">
    <span style="font-size:12px;color:var(--muted)">氛围背景：</span>
    <button class="chipBtn bgBtn" data-bg="day">☀️ 暖阳</button>
    <button class="chipBtn bgBtn" data-bg="sunset">🌇 黄昏</button>
    <button class="chipBtn bgBtn" data-bg="night">🌙 夜晚</button>
    <button class="chipBtn bgBtn" data-bg="ocean">🐳 深海</button>
  </div>
  <div class="sheetRow">
    <span style="font-size:12px;color:var(--muted)">3D 形象：</span>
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
      <input id="chkCaptions" type="checkbox" checked /> 实时字幕
    </label>
    <button id="btnTestWave" class="chipBtn">👋 挥手</button>
    <button id="btnTestSmile" class="chipBtn">😄 大笑</button>
    <button id="btnTestCry" class="chipBtn">😢 委屈哭</button>
    <button id="btnTestSurprised" class="chipBtn">😲 惊讶</button>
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
  <div id="overlayTitle" style="font-size:18px;font-weight:600">正在唤醒小鲸鲸的 3D 形象…</div>
  <div id="overlaySub" class="subHint">首次加载约 4.4 MB（已启用本地永久缓存，下次打开秒进）</div>
  <button id="btnBigStart" class="bigStartBtn" style="display:none">📹 接通视频通话</button>
  <a id="btnGoLogin" href="/?next=/video" class="bigStartBtn" style="display:none;text-decoration:none;background:#3b82f6">先去登录管理台</a>
</div>

<canvas id="camCapCanvas" style="display:none"></canvas>
<canvas id="camDiffCanvas" width="16" height="9" style="display:none"></canvas>

<script type="module">
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';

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

let currentVrm = null;
let vrmHeadY = 1.47;
let availableExps = new Set();
let hasDetailExps = false;
let camZoomTarget = 0; // 正值=退远，负值=拉近（可语音控制/滑块/双指缩放）
let camZoomCur = 0;
const lookTarget = new THREE.Object3D();
lookTarget.position.set(0, 1.47, 2.0);
scene.add(lookTarget);

// 角色情感、动作与音频口型状态
const avatarState = {
  mode: 'idle',          // idle | listening | thinking | speaking
  emotion: 'neutral',    // neutral | happy | laugh | shy | surprised | thinking | annoyed | sad | gentle
  emotionUntil: 0,
  action: '',            // wave | nod | shake | lean_in | step_back | tilt | cry
  actionStart: 0,
  actionDur: 0,
  blinkNextAt: performance.now() + 2400,
  mouth: { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 },
  expWeights: {
    happy: 0, angry: 0, sad: 0, relaxed: 0, surprised: 0,
    detail_brow_happy: 0, detail_brow_sad: 0, detail_brow_angry: 0, detail_brow_relaxed: 0, detail_brow_surprised: 0,
    detail_happy_eye: 0, detail_sad_eye: 0, detail_angry_eye: 0, detail_relaxed_eye: 0, detail_surprised_eye: 0,
    detail_happy_mouth: 0, detail_sad_mouth: 0, detail_angry_mouth: 0, detail_relaxed_mouth: 0, detail_surprised_mouth: 0,
    detail_blink: 0
  },
};

function triggerEmotion(emo, durMs = 7000) {
  if (!emo) return;
  avatarState.emotion = emo;
  avatarState.emotionUntil = performance.now() + durMs;
}
function triggerAction(act) {
  if (!act) return;
  if (act === 'step_back') {
    camZoomTarget = Math.min(0.65, Math.max(0.28, camZoomTarget + 0.34));
    if ($('zoomRange')) $('zoomRange').value = camZoomTarget.toFixed(2);
  }
  avatarState.action = act;
  avatarState.actionStart = performance.now();
  avatarState.actionDur = act === 'cry' ? 5600 : (act === 'wave' ? 2800 : (act === 'lean_in' ? 3200 : (act === 'step_back' ? 1800 : 1700)));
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
        vrm.scene.traverse((obj) => {
          obj.frustumCulled = false;
          if (obj.isMesh) {
            const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
            for (const m of mats) {
              if (m && m.isMToonMaterial) {
                // 保留嘴唇/口腔原有粉红色，柔化脸部与身体 MToon 暗面阴影以彻底消除硬鼻影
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
        if (vrm.lookAt) vrm.lookAt.target = lookTarget;

        availableExps = new Set();
        try {
          for (const ex of vrm.expressionManager?.expressions || []) {
            if (ex.expressionName) availableExps.add(ex.expressionName);
          }
        } catch {}
        hasDetailExps = availableExps.has('detail_happy_eye') && availableExps.has('detail_brow_happy');

        // 按真实头部骨骼世界坐标自动构图（默认舒适半身景，露出头饰、双肩、手臂动作与鲸鱼尾）
        vrm.update(0.016);
        const headNode = vrm.humanoid?.getNormalizedBoneNode('head');
        const hp = new THREE.Vector3(0, 1.47, 0);
        if (headNode) headNode.getWorldPosition(hp);
        vrmHeadY = hp.y;
        updateCameraFraming(0);
        triggerAction('wave');
        triggerEmotion('happy', 3600);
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

// ── 实时 24kHz PCM 播放引擎 + 时域/频域双模 5 档共振峰口型分析 ──
let playCtx = null;
let playAnalyser = null;
let playFreqBins = null;
let playTimeBins = null;
let nextPlayTime = 0;
const activeAudioSources = new Set();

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
  src.start(nextPlayTime);
  nextPlayTime += buf.duration;

  activeAudioSources.add(src);
  src.onended = () => activeAudioSources.delete(src);
}

function sampleLipSyncWeights() {
  const isPlaying = playCtx && playAnalyser && activeAudioSources.size > 0 && playCtx.state === 'running';
  if (!isPlaying) return { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0, energy: 0, speakingNow: false };

  // 1. 时域 RMS 确保每个轻重音节都不漏张嘴
  playAnalyser.getByteTimeDomainData(playTimeBins);
  let sumSq = 0;
  for (let i = 0; i < playTimeBins.length; i++) {
    const v = (playTimeBins[i] - 128) / 128;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / playTimeBins.length);

  // 2. 频域共振峰区分 5 档元音口型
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
  const low = avg(190, 680);    // 元音主能量 A/O/U
  const mid = avg(720, 2100);   // E/A/I 共振峰
  const high = avg(2150, 4800); // I/S/齿音
  const freqEnergy = low * 0.52 + mid * 0.36 + high * 0.12;
  const energy = Math.max(rms * 3.2, freqEnergy * 1.35);

  if (energy < 0.032) return { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0, energy: 0, speakingNow: false };
  const gain = Math.min(1, (energy - 0.025) * 2.25);
  const lowRatio = low / (low + mid + high + 0.001);
  const highRatio = (mid * 0.5 + high) / (low + mid + high + 0.001);

  return {
    aa: Math.min(0.95, gain * (0.58 + mid * 1.15)),
    oh: Math.min(0.75, gain * Math.max(0, lowRatio - 0.30) * 1.9),
    ou: Math.min(0.65, gain * Math.max(0, lowRatio - 0.45) * 2.0),
    ih: Math.min(0.65, gain * Math.max(0, highRatio - 0.34) * 1.7),
    ee: Math.min(0.58, gain * Math.max(0, mid - low * 0.55) * 1.6),
    energy: Math.min(1, gain),
    speakingNow: true,
  };
}

// ── 60fps 主渲染与活人程序化骨骼动画循环 ──
const clock = new THREE.Clock();
function lerp(a, b, t) { return a + (b - a) * Math.min(1, t); }

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(0.05, clock.getDelta());
  const t = clock.elapsedTime;
  const nowMs = performance.now();

  if (currentVrm) {
    const hum = currentVrm.humanoid;
    const exp = currentVrm.expressionManager;

    // 1. 先采样口型能量（用于驱动说话微点头、眉毛强调与嘴型解耦）
    const lip = sampleLipSyncWeights();

    // 2. 自然放松站姿 + 呼吸起伏 + 轻微摇曳
    const breath = Math.sin(t * 2.1);
    const sway = Math.sin(t * 0.72);
    const spine = hum?.getNormalizedBoneNode('spine');
    const chest = hum?.getNormalizedBoneNode('chest') || hum?.getNormalizedBoneNode('upperChest');
    const neck = hum?.getNormalizedBoneNode('neck');
    const head = hum?.getNormalizedBoneNode('head');
    const lUA = hum?.getNormalizedBoneNode('leftUpperArm');
    const rUA = hum?.getNormalizedBoneNode('rightUpperArm');
    const lLA = hum?.getNormalizedBoneNode('leftLowerArm');
    const rLA = hum?.getNormalizedBoneNode('rightLowerArm');
    const rHand = hum?.getNormalizedBoneNode('rightHand');

    let targetSpineX = breath * 0.015;
    let targetSpineZ = sway * 0.022;
    let targetLUA = [0.05, -0.06, -1.24 - breath * 0.02];
    let targetRUA = [0.05, 0.06, 1.24 + breath * 0.02];
    let targetLLA = [0, -0.22, -0.12];
    let targetRLA = [0, 0.22, 0.12];
    let targetRHand = [0, 0, 0];

    let headX = Math.sin(t * 1.1) * 0.025;
    let headY = Math.sin(t * 0.58) * 0.05;
    let headZ = Math.cos(t * 0.85) * 0.032;
    let extraCamZ = 0;

    // 说话时随语流自然微点头与微歪头（告别僵硬站桩）
    if (lip.speakingNow) {
      headX += Math.sin(t * 5.2) * 0.045 * lip.energy;
      headZ += Math.sin(t * 2.3) * 0.035 * lip.energy;
      headY += Math.cos(t * 1.7) * 0.035;
    } else if (avatarState.mode === 'listening') {
      headZ += 0.09; // 歪头专注倾听
      headX += 0.03 + Math.max(0, Math.sin(t * 2.4)) * 0.035;
    } else if (avatarState.mode === 'thinking') {
      headZ -= 0.08;
      headY += 0.14;
      headX -= 0.06;
    }

    // 3. 触发式动作动画 ([ACT:wave/nod/shake/lean_in/step_back/tilt/cry])
    if (avatarState.action) {
      const p = (nowMs - avatarState.actionStart) / Math.max(1, avatarState.actionDur);
      if (p >= 1) {
        avatarState.action = '';
      } else {
        const env = Math.sin(p * Math.PI); // 0 -> 1 -> 0
        const holdEnv = Math.min(1, p * 5, (1 - p) * 4); // 快进慢出保持
        if (avatarState.action === 'wave') {
          // 右臂向前内收并举到脸颊旁挥手，在 9:19 手机竖屏里 100% 清晰可见！
          const w = holdEnv;
          targetRUA = [lerp(0.05, 0.18, w), lerp(0.06, 1.06, w), lerp(1.24, 0.52, w)];
          targetRLA = [0, lerp(0.22, 0.36, w), lerp(0.12, -1.78 + Math.sin(p * Math.PI * 8) * 0.30, w)];
          targetRHand = [0.25 * w, 0.35 * w, (-0.2 + Math.sin(p * Math.PI * 8) * 0.25) * w];
          headZ -= 0.11 * w;
          headY += 0.07 * w;
        } else if (avatarState.action === 'cry') {
          const w = holdEnv;
          targetSpineX += 0.08 * w;
          headX += (0.14 + Math.sin(t * 7.5) * 0.018) * w;
          headZ += 0.10 * w;
          targetLUA = [0.15 * w + 0.05 * (1 - w), lerp(-0.06, -0.46, w), lerp(-1.24, -1.04, w)];
          targetRUA = [0.15 * w + 0.05 * (1 - w), lerp(0.06, 0.46, w), lerp(1.24, 1.04, w)];
          targetLLA = [0, lerp(-0.22, -0.85, w), lerp(-0.12, -0.35, w)];
          targetRLA = [0, lerp(0.22, 0.85, w), lerp(0.12, 0.35, w)];
        } else if (avatarState.action === 'nod') {
          headX += Math.sin(p * Math.PI * 4) * 0.22 * env;
        } else if (avatarState.action === 'shake') {
          headY += Math.sin(p * Math.PI * 4) * 0.28 * env;
        } else if (avatarState.action === 'tilt') {
          headZ += 0.22 * holdEnv;
        } else if (avatarState.action === 'lean_in') {
          targetSpineX += 0.13 * holdEnv;
          headX -= 0.06 * holdEnv;
          extraCamZ = -0.24 * holdEnv;
        } else if (avatarState.action === 'step_back') {
          targetSpineZ += Math.sin(p * Math.PI * 2) * 0.04;
          headX += 0.04 * env;
        }
      }
    }

    if (spine) {
      spine.rotation.x = lerp(spine.rotation.x, targetSpineX, dt * 7);
      spine.rotation.z = lerp(spine.rotation.z, targetSpineZ, dt * 7);
    }
    if (chest) chest.rotation.x = breath * 0.022;
    if (lUA) {
      lUA.rotation.x = lerp(lUA.rotation.x, targetLUA[0], dt * 9);
      lUA.rotation.y = lerp(lUA.rotation.y, targetLUA[1], dt * 9);
      lUA.rotation.z = lerp(lUA.rotation.z, targetLUA[2], dt * 9);
    }
    if (rUA) {
      rUA.rotation.x = lerp(rUA.rotation.x, targetRUA[0], dt * 9);
      rUA.rotation.y = lerp(rUA.rotation.y, targetRUA[1], dt * 9);
      rUA.rotation.z = lerp(rUA.rotation.z, targetRUA[2], dt * 9);
    }
    if (lLA) {
      lLA.rotation.x = lerp(lLA.rotation.x, targetLLA[0], dt * 10);
      lLA.rotation.y = lerp(lLA.rotation.y, targetLLA[1], dt * 10);
      lLA.rotation.z = lerp(lLA.rotation.z, targetLLA[2], dt * 10);
    }
    if (rLA) {
      rLA.rotation.x = lerp(rLA.rotation.x, targetRLA[0], dt * 10);
      rLA.rotation.y = lerp(rLA.rotation.y, targetRLA[1], dt * 10);
      rLA.rotation.z = lerp(rLA.rotation.z, targetRLA[2], dt * 10);
    }
    if (rHand) {
      rHand.rotation.x = lerp(rHand.rotation.x, targetRHand[0], dt * 12);
      rHand.rotation.y = lerp(rHand.rotation.y, targetRHand[1], dt * 12);
      rHand.rotation.z = lerp(rHand.rotation.z, targetRHand[2], dt * 12);
    }
    if (neck) {
      neck.rotation.x = lerp(neck.rotation.x, headX * 0.45, dt * 8);
      neck.rotation.y = lerp(neck.rotation.y, headY * 0.45, dt * 8);
      neck.rotation.z = lerp(neck.rotation.z, headZ * 0.35, dt * 8);
    }
    if (head) {
      head.rotation.x = lerp(head.rotation.x, headX, dt * 9);
      head.rotation.y = lerp(head.rotation.y, headY, dt * 9);
      head.rotation.z = lerp(head.rotation.z, headZ, dt * 9);
    }

    // 镜头平滑跟随（支持语音“退后/凑近”与手势缩放）
    camZoomCur = lerp(camZoomCur, camZoomTarget, dt * 5);
    updateCameraFraming(extraCamZ);

    // 4. 实时 5 档音频共振峰口型（完全不被表情 overrideMouth 阻断）
    const lipSpeed = lip.speakingNow ? 26 : 16;
    const isCryingIdle = (avatarState.emotion === 'sad' || avatarState.action === 'cry') && !lip.speakingNow;
    const isSurprisedIdle = avatarState.emotion === 'surprised' && !lip.speakingNow;
    const isLaughIdle = avatarState.emotion === 'laugh' && !lip.speakingNow;
    const mouthTargets = {
      aa: lip.speakingNow ? lip.aa : (isLaughIdle ? 0.55 : 0),
      ih: lip.ih,
      ou: lip.speakingNow ? lip.ou : (isCryingIdle ? 0.14 : 0),
      ee: lip.ee,
      oh: lip.speakingNow ? lip.oh : (isSurprisedIdle ? 0.68 : 0),
    };
    for (const k of ['aa', 'ih', 'ou', 'ee', 'oh']) {
      avatarState.mouth[k] = lerp(avatarState.mouth[k], mouthTargets[k], dt * lipSpeed);
      if (exp && availableExps.has(k)) exp.setValue(k, avatarState.mouth[k]);
    }

    // 5. 情绪表情平滑混合（DeepSeek-chan 优先使用 detail_* 解耦眼/眉/嘴，彻底保留 100% 口型同步）
    if (avatarState.emotion !== 'neutral' && nowMs > avatarState.emotionUntil) {
      avatarState.emotion = 'neutral';
    }
    const emo = avatarState.emotion;
    const mouthFree = Math.max(0, 1 - lip.energy * 3.2); // 开口时让位给元音口型，停顿时恢复情绪嘴型
    const wantExp = {};
    for (const k of Object.keys(avatarState.expWeights)) wantExp[k] = 0;

    if (hasDetailExps) {
      if (emo === 'laugh') {
        wantExp.detail_brow_happy = 1.0;
        wantExp.detail_happy_eye = 1.0;
        wantExp.detail_happy_mouth = 0.85 * mouthFree;
      } else if (emo === 'happy') {
        wantExp.detail_brow_happy = 0.85;
        wantExp.detail_happy_eye = 0.82;
        wantExp.detail_happy_mouth = 0.90 * mouthFree;
      } else if (emo === 'sad') {
        wantExp.detail_brow_sad = 1.0;
        wantExp.detail_sad_eye = 1.0;
        wantExp.detail_sad_mouth = 1.0 * mouthFree;
        wantExp.detail_blink = 0.34;
      } else if (emo === 'annoyed') {
        wantExp.detail_brow_angry = 1.0;
        wantExp.detail_angry_eye = 0.9;
        wantExp.detail_angry_mouth = 0.85 * mouthFree;
      } else if (emo === 'surprised') {
        wantExp.detail_brow_surprised = 1.0;
        wantExp.detail_surprised_eye = 1.0;
        wantExp.detail_surprised_mouth = 0.55 * mouthFree;
      } else if (emo === 'shy' || emo === 'gentle') {
        wantExp.detail_brow_relaxed = 0.85;
        wantExp.detail_relaxed_eye = 0.78;
        wantExp.detail_happy_mouth = 0.65 * mouthFree;
      } else {
        // 默认自然亲和微笑底座 + 说话轻扬眉，绝不死板面瘫
        wantExp.detail_brow_happy = 0.22 + (lip.speakingNow ? lip.energy * 0.25 : 0);
        wantExp.detail_happy_mouth = (avatarState.mode === 'listening' ? 0.52 : 0.38) * mouthFree;
      }
    } else {
      // 通用其他 .vrm 模型回退预设表情（说话时限幅 0.42 防 overrideMouth 锁死口型）
      const cap = lip.speakingNow ? 0.42 : 0.92;
      if (emo === 'happy' || emo === 'laugh') wantExp.happy = cap;
      else if (emo === 'sad') wantExp.sad = cap;
      else if (emo === 'annoyed') wantExp.angry = cap;
      else if (emo === 'surprised') wantExp.surprised = cap;
      else if (emo === 'shy' || emo === 'gentle') wantExp.relaxed = cap;
    }

    for (const k of Object.keys(wantExp)) {
      avatarState.expWeights[k] = lerp(avatarState.expWeights[k], wantExp[k], dt * 7);
      if (exp && availableExps.has(k)) exp.setValue(k, avatarState.expWeights[k]);
    }

    // 6. 自然眨眼（闭眼笑/哭泣半眯时自动叠加平滑不穿帮）
    let blinkVal = 0;
    const eyeSquint = avatarState.expWeights.happy + avatarState.expWeights.detail_happy_eye * 0.6;
    if (eyeSquint < 0.75) {
      if (nowMs >= avatarState.blinkNextAt) {
        const bp = (nowMs - avatarState.blinkNextAt) / 165;
        if (bp <= 1) {
          blinkVal = Math.sin(bp * Math.PI);
        } else {
          avatarState.blinkNextAt = nowMs + 2200 + Math.random() * 3200;
        }
      }
    }
    if (exp && availableExps.has('blink')) exp.setValue('blink', blinkVal);

    currentVrm.update(dt);
  }
  renderer.render(scene, camera);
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
    ws.send(JSON.stringify({ type: 'start', cameraOn: camEnabled }));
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
      clearPlaybackAudio();
      avatarState.mode = 'listening';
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
        avatarState.mode = 'speaking';
        if (msg.emotion) triggerEmotion(msg.emotion, 7000);
        if (msg.action) triggerAction(msg.action);
        setStatus('live', '视频通话 ' + formatDur(Math.floor((Date.now() - callStartAt) / 1000)));
      } else if (msg.state === 'idle') {
        avatarState.mode = 'idle';
      } else if (msg.state === 'interrupted') {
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
$('btnTestWave').onclick = () => { triggerAction('wave'); triggerEmotion('happy', 3600); };
$('btnTestSmile').onclick = () => { triggerEmotion('laugh', 4200); triggerAction('nod'); };
$('btnTestCry').onclick = () => { triggerEmotion('sad', 5600); triggerAction('cry'); };
$('btnTestSurprised').onclick = () => { triggerEmotion('surprised', 3600); triggerAction('tilt'); };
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

// ── 加载模型列表 + 支持上传自定义 .vrm ──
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
    const list = Array.isArray(d.avatars) ? d.avatars : [];
    const sel = $('avatarSel');
    sel.innerHTML = list.map(a => '<option value="' + a.url + '">' + a.name + ' (' + a.sizeMb + 'MB)</option>').join('');
    const saved = localStorage.getItem('pet_video_avatar');
    const chosen = list.find(a => a.url === saved)?.url || list[0]?.url;
    if (chosen) {
      sel.value = chosen;
      await loadVrmAvatar(chosen);
      $('loadRing').style.display = 'none';
      $('overlayTitle').textContent = '小鲸鲸已就绪 🐳';
      $('overlaySub').textContent = '60fps 实时 3D 对口型 · 零推理费用 · 支持随时打断与前置/后置镜头切换';
      $('btnBigStart').style.display = 'inline-block';
      setStatus('', '3D 形象就绪 · 点击开始视频');
    } else {
      $('loadRing').style.display = 'none';
      $('overlayTitle').textContent = '未找到 .vrm 3D 模型';
      $('overlaySub').textContent = '请点右下角 ⚙️ 上传一个 .vrm 角色模型';
      $('btnBigStart').style.display = 'inline-block';
    }
  } catch (err) {
    $('loadRing').style.display = 'none';
    $('overlayTitle').textContent = '加载失败';
    $('overlaySub').textContent = String(err?.message || err);
  }
}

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
