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
    <label style="font-size:12px;color:var(--muted);display:flex;align-items:center;gap:6px">
      <input id="chkCaptions" type="checkbox" checked /> 显示实时字幕
    </label>
    <button id="btnTestWave" class="chipBtn">👋 挥手测试</button>
    <button id="btnTestSmile" class="chipBtn">😊 开心测试</button>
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
stageWrap.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(28, window.innerWidth / window.innerHeight, 0.1, 20);
camera.position.set(0, 1.42, 1.08);
camera.lookAt(0, 1.36, 0);

// 柔和二次元棚拍三点布光
const keyLight = new THREE.DirectionalLight(0xfff6ee, 1.35);
keyLight.position.set(1.2, 2.2, 2.4);
scene.add(keyLight);
const rimLight = new THREE.DirectionalLight(0x88c8ff, 0.72);
rimLight.position.set(-1.5, 1.8, -1.5);
scene.add(rimLight);
const hemiLight = new THREE.HemisphereLight(0xeef6ff, 0x3b4866, 0.85);
scene.add(hemiLight);

let currentVrm = null;
let vrmHeadY = 1.42;
let availableExps = new Set();
const lookTarget = new THREE.Object3D();
lookTarget.position.set(0, 1.42, 2.0);
scene.add(lookTarget);

// 角色情感、动作与音频口型状态
const avatarState = {
  mode: 'idle',          // idle | listening | thinking | speaking
  emotion: 'neutral',    // neutral | happy | laugh | shy | surprised | thinking | annoyed | sad | gentle
  emotionUntil: 0,
  action: '',            // wave | nod | shake | lean_in | tilt
  actionStart: 0,
  actionDur: 0,
  blinkNextAt: performance.now() + 2600,
  blinkPhase: 0,         // 0=open
  mouth: { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 },
  expWeights: { happy: 0, angry: 0, sad: 0, relaxed: 0, surprised: 0, detail_happy_eye: 0 },
};

function triggerEmotion(emo, durMs = 6500) {
  if (!emo) return;
  avatarState.emotion = emo;
  avatarState.emotionUntil = performance.now() + durMs;
}
function triggerAction(act) {
  if (!act) return;
  avatarState.action = act;
  avatarState.actionStart = performance.now();
  avatarState.actionDur = act === 'wave' ? 2400 : (act === 'lean_in' ? 2800 : 1400);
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
        if (typeof VRMUtils.removeUnnecessaryVertices === 'function') VRMUtils.removeUnnecessaryVertices(gltf.scene);
        if (typeof VRMUtils.combineSkeletons === 'function') VRMUtils.combineSkeletons(gltf.scene);
        else if (typeof VRMUtils.removeUnnecessaryJoints === 'function') VRMUtils.removeUnnecessaryJoints(gltf.scene);
        VRMUtils.rotateVRM0(vrm);
        vrm.scene.traverse((obj) => { obj.frustumCulled = false; });
        scene.add(vrm.scene);
        currentVrm = vrm;
        if (vrm.lookAt) vrm.lookAt.target = lookTarget;

        availableExps = new Set();
        try {
          for (const ex of vrm.expressionManager?.expressions || []) {
            availableExps.add(ex.expressionName);
          }
        } catch {}

        // 按真实头部骨骼世界坐标自动构图（适配任何身高的 .vrm，支持手机竖屏 & 电脑横屏）
        vrm.update(0.016);
        const headNode = vrm.humanoid?.getNormalizedBoneNode('head');
        const hp = new THREE.Vector3(0, 1.42, 0);
        if (headNode) headNode.getWorldPosition(hp);
        vrmHeadY = hp.y;
        updateCameraFraming();
        triggerAction('wave');
        triggerEmotion('happy', 3200);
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

function updateCameraFraming() {
  const aspect = window.innerWidth / window.innerHeight;
  camera.aspect = aspect;
  // 手机竖屏略微拉远一点显露半身与挥手，电脑横屏近景亲切构图
  const dist = aspect < 0.72 ? 1.18 : 0.96;
  const targetY = vrmHeadY - (aspect < 0.72 ? 0.14 : 0.09);
  camera.position.set(0, vrmHeadY - 0.03, dist);
  camera.lookAt(0, targetY, 0);
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', () => {
  renderer.setSize(window.innerWidth, window.innerHeight);
  updateCameraFraming();
});

// ── 实时 24kHz PCM 播放引擎 + FFT 5 档共振峰口型分析 ──
let playCtx = null;
let playAnalyser = null;
let playFreqBins = null;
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
    playAnalyser.smoothingTimeConstant = 0.45;
    playAnalyser.connect(playCtx.destination);
    playFreqBins = new Uint8Array(playAnalyser.frequencyBinCount);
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
  if (!isPlaying) return { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0, speakingNow: false };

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
  const energy = low * 0.52 + mid * 0.36 + high * 0.12;

  if (energy < 0.035) return { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0, speakingNow: false };
  const gain = Math.min(1, (energy - 0.03) * 2.45);
  const lowRatio = low / (low + mid + high + 0.001);
  const highRatio = (mid * 0.5 + high) / (low + mid + high + 0.001);

  return {
    aa: Math.min(0.95, gain * (0.45 + mid * 1.4)),
    oh: Math.min(0.75, gain * Math.max(0, lowRatio - 0.34) * 1.9),
    ou: Math.min(0.65, gain * Math.max(0, lowRatio - 0.48) * 2.1),
    ih: Math.min(0.65, gain * Math.max(0, highRatio - 0.36) * 1.8),
    ee: Math.min(0.60, gain * Math.max(0, mid - low * 0.6) * 1.7),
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

    // 1. 自然放松站姿 + 呼吸起伏 + 轻微摇曳（彻底告别僵硬 T-pose）
    const breath = Math.sin(t * 2.15);
    const sway = Math.sin(t * 0.72);
    const spine = hum?.getNormalizedBoneNode('spine');
    const chest = hum?.getNormalizedBoneNode('chest') || hum?.getNormalizedBoneNode('upperChest');
    const neck = hum?.getNormalizedBoneNode('neck');
    const head = hum?.getNormalizedBoneNode('head');
    const lUA = hum?.getNormalizedBoneNode('leftUpperArm');
    const rUA = hum?.getNormalizedBoneNode('rightUpperArm');
    const lLA = hum?.getNormalizedBoneNode('leftLowerArm');
    const rLA = hum?.getNormalizedBoneNode('rightLowerArm');

    if (spine) {
      spine.rotation.z = sway * 0.022;
      spine.rotation.x = breath * 0.014;
    }
    if (chest) {
      chest.rotation.x = breath * 0.022;
    }

    // 默认放松双臂（VRM 1.0 面向 +Z：左臂 +X 向下需 -Z，右臂 -X 向下需 +Z）
    let targetLUAz = -1.16 - breath * 0.025;
    let targetRUAz = 1.16 + breath * 0.025;
    let targetRUAx = 0.04;
    let targetRLAz = 0.14;
    let targetRLAy = -0.24;
    let targetLLAz = -0.14;
    let targetLLAy = 0.24;

    let headX = Math.sin(t * 1.1) * 0.028;
    let headY = Math.sin(t * 0.58) * 0.045;
    let headZ = Math.cos(t * 0.85) * 0.025;
    let lookX = Math.sin(t * 0.45) * 0.08;
    let lookY = vrmHeadY + Math.cos(t * 0.6) * 0.03;

    // 倾听/思考姿态微调
    if (avatarState.mode === 'listening') {
      headZ += 0.07; // 微微歪头专注听你说话
      headX += 0.04 + Math.sin(t * 3.1) * 0.02;
    } else if (avatarState.mode === 'thinking') {
      headZ -= 0.06;
      headY += 0.11;
      headX -= 0.05;
      lookX = 0.35;
      lookY = vrmHeadY + 0.18;
    }

    // 2. 触发式动作动画 ([ACT:wave/nod/shake/lean_in/tilt])
    if (avatarState.action) {
      const p = (nowMs - avatarState.actionStart) / Math.max(1, avatarState.actionDur);
      if (p >= 1) {
        avatarState.action = '';
      } else {
        const env = Math.sin(p * Math.PI); // 0 -> 1 -> 0 平滑包络
        if (avatarState.action === 'wave') {
          targetRUAz = lerp(1.16, -0.35, Math.min(1, env * 1.6));
          targetRUAx = lerp(0.04, 0.32, env);
          targetRLAz = lerp(0.14, -0.65 + Math.sin(p * Math.PI * 6) * 0.32, env);
          targetRLAy = -0.35 * env;
          headZ -= 0.08 * env;
        } else if (avatarState.action === 'nod') {
          headX += Math.sin(p * Math.PI * 4) * 0.16 * env;
        } else if (avatarState.action === 'shake') {
          headY += Math.sin(p * Math.PI * 4) * 0.22 * env;
        } else if (avatarState.action === 'tilt') {
          headZ += 0.17 * env;
        } else if (avatarState.action === 'lean_in') {
          if (spine) spine.rotation.x += 0.12 * env;
          headX -= 0.06 * env;
        }
      }
    }

    if (lUA) lUA.rotation.z = lerp(lUA.rotation.z, targetLUAz, dt * 8);
    if (rUA) {
      rUA.rotation.z = lerp(rUA.rotation.z, targetRUAz, dt * 8);
      rUA.rotation.x = lerp(rUA.rotation.x, targetRUAx, dt * 8);
    }
    if (lLA) {
      lLA.rotation.z = lerp(lLA.rotation.z, targetLLAz, dt * 8);
      lLA.rotation.y = lerp(lLA.rotation.y, targetLLAy, dt * 8);
    }
    if (rLA) {
      rLA.rotation.z = lerp(rLA.rotation.z, targetRLAz, dt * 10);
      rLA.rotation.y = lerp(rLA.rotation.y, targetRLAy, dt * 8);
    }
    if (neck) {
      neck.rotation.x = lerp(neck.rotation.x, headX * 0.45, dt * 7);
      neck.rotation.y = lerp(neck.rotation.y, headY * 0.45, dt * 7);
    }
    if (head) {
      head.rotation.x = lerp(head.rotation.x, headX, dt * 8);
      head.rotation.y = lerp(head.rotation.y, headY, dt * 8);
      head.rotation.z = lerp(head.rotation.z, headZ, dt * 8);
    }
    lookTarget.position.x = lerp(lookTarget.position.x, lookX, dt * 5);
    lookTarget.position.y = lerp(lookTarget.position.y, lookY, dt * 5);

    // 3. 实时 5 档音频共振峰口型
    const lip = sampleLipSyncWeights();
    const lipSpeed = lip.speakingNow ? 22 : 16;
    for (const k of ['aa', 'ih', 'ou', 'ee', 'oh']) {
      avatarState.mouth[k] = lerp(avatarState.mouth[k], lip[k], dt * lipSpeed);
      if (exp && availableExps.has(k)) exp.setValue(k, avatarState.mouth[k]);
    }

    // 4. 情绪表情平滑混合（说话期间尽量用眼部笑防止和口型打架）
    if (avatarState.emotion !== 'neutral' && nowMs > avatarState.emotionUntil) {
      avatarState.emotion = 'neutral';
    }
    const emo = avatarState.emotion;
    const wantExp = { happy: 0, angry: 0, sad: 0, relaxed: 0, surprised: 0, detail_happy_eye: 0 };
    if (emo === 'happy' || emo === 'laugh') {
      if (lip.speakingNow && availableExps.has('detail_happy_eye')) {
        wantExp.detail_happy_eye = emo === 'laugh' ? 0.9 : 0.65;
        wantExp.happy = 0.25;
      } else {
        wantExp.happy = emo === 'laugh' ? 0.92 : 0.72;
      }
    } else if (emo === 'shy' || emo === 'gentle') {
      wantExp.relaxed = 0.68;
    } else if (emo === 'surprised') {
      wantExp.surprised = lip.speakingNow ? 0.45 : 0.85;
    } else if (emo === 'annoyed') {
      wantExp.angry = 0.55;
    } else if (emo === 'sad') {
      wantExp.sad = 0.65;
    }
    for (const k of Object.keys(wantExp)) {
      avatarState.expWeights[k] = lerp(avatarState.expWeights[k], wantExp[k], dt * 6);
      if (exp && availableExps.has(k)) exp.setValue(k, avatarState.expWeights[k]);
    }

    // 5. 自然眨眼（眯眼笑时自动让位）
    let blinkVal = 0;
    const eyeSquint = avatarState.expWeights.happy + avatarState.expWeights.detail_happy_eye;
    if (eyeSquint < 0.45) {
      if (nowMs >= avatarState.blinkNextAt) {
        const bp = (nowMs - avatarState.blinkNextAt) / 170;
        if (bp <= 1) {
          blinkVal = Math.sin(bp * Math.PI);
        } else {
          avatarState.blinkNextAt = nowMs + 2200 + Math.random() * 3400;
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
$('btnTestWave').onclick = () => { triggerAction('wave'); triggerEmotion('happy', 3000); };
$('btnTestSmile').onclick = () => { triggerEmotion('laugh', 3500); triggerAction('nod'); };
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
