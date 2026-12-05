/**
 * qq-call-adapter.mjs — QQ 原生语音通话接入适配器与守护服务（ESM）
 *
 * 职责边界（与 call-engine.mjs 彻底解耦）：
 *   1. 确保 snowluma 容器内 PulseAudio 虚拟声卡（qq_spk / ai_mic）在线
 *   2. 轮询 X11 检测好友语音来电窗口（360x640），通过双层白名单校验（仅好友、拒绝群通话与陌生人）
 *   3. 模拟真人延迟 1.5–2.8s 点击接听，桥接 parec(qq_spk.monitor) 与 pacat(ai_mic_sink)
 *   4. 打断时瞬杀重拉 pacat 立即清缓冲；通话结束或主动挂断时清理并将摘要写回 qq-bridge
 *   5. 提供本地状态接口 http://127.0.0.1:3300/health
 */

import fs from 'node:fs';
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { RealtimeCallEngine } from './call-engine.mjs';
import { fetchCityWeather } from './weather-solar.mjs';
import { lookupMeme } from './surf-kb.mjs';
import { serperGoogleSearch } from './reverse-image.mjs';
import { ScreenVisionEngine } from './screen-vision-engine.mjs';
import { attachScreenWebEndpoint } from './screen-web-endpoint.mjs';
import { attachVideoWebEndpoint } from './video-web-endpoint.mjs';
import { attachLiveWebEndpoint } from './live-web-endpoint.mjs';
import { QQScreenShareAdapter } from './qq-screen-adapter.mjs';

const execFileAsync = promisify(execFile);

const BRIDGE_CONFIG_PATH = process.env.QQ_BRIDGE_CONFIG || '/opt/qq-bridge/config.json';
const CONSOLE_TOKEN_PATH = '/opt/qq-bridge/state/console-token';
const DASHSCOPE_KEY_PATH = '/opt/qq-tts/apikey.txt';
const CONTAINER_NAME = process.env.SNOWLUMA_CONTAINER || 'snowluma';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...args) => console.log(new Date().toISOString().slice(11, 19), ...args);

function loadConfig() {
  const raw = JSON.parse(fs.readFileSync(BRIDGE_CONFIG_PATH, 'utf8'));
  const call = raw.call || {};
  return {
    raw,
    enabled: call.enabled !== false,
    whitelist: Array.isArray(call.whitelist) ? call.whitelist.map(String).filter(Boolean) : [],
    allowGroupCall: call.allowGroupCall === true,
    softReminderMin: Number(call.softReminderMin ?? 60),
    dailyLimitMin: Number(call.dailyLimitMin ?? 180),
    silenceAskSec: Number(call.silenceAskSec ?? 120),
    silenceHangupSec: Number(call.silenceHangupSec ?? 150),
    port: Number(call.port ?? 3300),
    bridgeBase: `http://127.0.0.1:${Number(raw.consolePort || raw.console?.port || 3100)}`,
    defaultCity: String(raw.life?.weatherCity || '').trim(),
    dshBaseUrl: raw.dsh?.baseUrl || 'http://127.0.0.1:3080',
    dshAuthToken: raw.dsh?.authToken || '',
    onebotHttp: String(raw.snowluma?.httpUrl || `http://127.0.0.1:${Number(raw.snowluma?.httpPort || 3000)}`).replace(/\/+$/, ''),
    onebotToken: raw.snowluma?.accessToken || raw.snowluma?.token || ''
  };
}

function readConsoleToken() {
  try { return fs.readFileSync(CONSOLE_TOKEN_PATH, 'utf8').trim(); } catch { return ''; }
}

function readDashscopeKey() {
  try { return fs.readFileSync(DASHSCOPE_KEY_PATH, 'utf8').trim(); } catch { return ''; }
}

async function dockerExec(cmd, timeoutMs = 8000) {
  const { stdout } = await execFileAsync('docker', ['exec', CONTAINER_NAME, 'sh', '-c', cmd], {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024
  });
  return stdout;
}

async function ensurePulseAudio() {
  try {
    const out = await dockerExec('su -s /bin/sh node -c "export HOME=/app XDG_RUNTIME_DIR=/tmp/runtime-1000; pactl info 2>/dev/null | grep -E \'Default Sink|Default Source\'"');
    if (out.includes('qq_spk') && out.includes('ai_mic')) return true;
  } catch {}
  log('[call-adapter] 正在拉起容器内 PulseAudio 虚拟声卡...');
  await dockerExec('su -s /bin/sh node -c "export HOME=/app XDG_RUNTIME_DIR=/tmp/runtime-1000; pulseaudio --check 2>/dev/null || pulseaudio --daemonize=yes --exit-idle-time=-1 --disallow-exit -n -F /etc/pulse/qq-call.pa --log-target=file:/tmp/pulseaudio.log"');
  await sleep(800);
  return true;
}

async function fetchFriendWhitelistMap(cfg) {
  const map = new Map(); // uin -> { uin, names: Set<string> }
  for (const uin of cfg.whitelist) {
    map.set(uin, { uin, names: new Set([uin]) });
  }
  // 1) 从 SnowLuma OneBot 获取好友列表（昵称 + 备注）
  try {
    const headers = { 'content-type': 'application/json' };
    if (cfg.onebotToken) headers.authorization = `Bearer ${cfg.onebotToken}`;
    const res = await fetch(`${cfg.onebotHttp}/get_friend_list`, {
      method: 'POST',
      headers,
      body: '{}',
      signal: AbortSignal.timeout(5000)
    });
    const j = await res.json().catch(() => null);
    const list = Array.isArray(j?.data) ? j.data : [];
    for (const f of list) {
      const u = String(f.user_id || f.uin || '');
      if (!map.has(u)) continue;
      if (f.remark) map.get(u).names.add(String(f.remark).trim());
      if (f.nickname) map.get(u).names.add(String(f.nickname).trim());
    }
  } catch {}
  // 2) 从 qq-bridge state/social-v2.json 补充真实昵称（过滤通用占位词）
  const IGNORE_NAMES = new Set(['管理员', '私聊', '群聊', '我', '对方', '用户', '自己', 'unknown']);
  try {
    const st = JSON.parse(fs.readFileSync('/opt/qq-bridge/state/social-v2.json', 'utf8'));
    for (const u of cfg.whitelist) {
      const conv = st?.conversations?.[`private:${u}`];
      if (!conv) continue;
      for (const m of (conv.recentMessages || conv.messages || []).slice(-10)) {
        const s = String(m.sender || '').trim();
        if (String(m.userId || '') === u && s && !IGNORE_NAMES.has(s)) map.get(u).names.add(s);
      }
      for (const k of Object.keys(conv.memberImpressions || {})) {
        const s = String(k || '').trim();
        if (s && !IGNORE_NAMES.has(s)) map.get(u).names.add(s);
      }
    }
  } catch {}
  return map;
}

/**
 * 扫描 X11 是否存在可见（IsViewable）的 QQ 语音/视频来电与通话窗口
 * 不依赖固定标题（LinuxQQ 来电窗标题常为「语音通话 / 视频通话 / 音视频通话」而非「QQ」）与固定尺寸，
 * 通过 WM_CLASS ("qq" "QQ") + 可见性检测，排除 960x640 主窗口、极小托盘窗与屏幕共享窗
 */
async function findCallWindow() {
  try {
    const out = await dockerExec(`
      export LC_ALL=C.UTF-8
      DISPLAY=:1 xwininfo -root -tree 2>/dev/null | grep '("qq" "QQ")' | while read -r line; do
        wid=$(printf '%s' "$line" | awk '{print $1}')
        if DISPLAY=:1 xwininfo -id "$wid" 2>/dev/null | grep -q 'Map State: IsViewable'; then
          printf '%s\\n' "$line"
        fi
      done
    `);
    const lines = out.trim().split('\n').map((l) => l.trim()).filter(Boolean);
    const candidates = [];
    for (const line of lines) {
      const m = line.match(/^(0x[0-9a-fA-F]+)\s+(?:"([^"]*)"|\(has no name\)):\s+\([^)]*\)\s+(\d+)x(\d+)([+-]\d+)([+-]\d+)\s+([+-]\d+)([+-]\d+)/);
      if (!m) continue;
      const wid = m[1];
      const title = m[2] || '';
      const w = Number(m[3]);
      const h = Number(m[4]);
      const x = Math.max(0, Number(m[7]));
      const y = Math.max(0, Number(m[8]));
      // 排除 QQ 主窗口（960x640）、极小托盘/辅助窗、屏幕共享邀请小浮窗（350x160）和屏幕共享大窗
      if (w === 960 && h === 640 && title === 'QQ') continue;
      if (w < 260 || h < 240) continue;
      if (/屏幕共享|共享屏幕|screen/i.test(title)) continue;
      candidates.push({ wid, title, w, h, x, y });
    }
    if (!candidates.length) return null;
    // 优先选标题含“通话/语音/视频”的窗口，其次选非 960x640 的最新弹出窗
    candidates.sort((a, b) => {
      const score = (c) => (/通话|语音|视频|call|av/i.test(c.title) ? 2 : 0) + (c.w <= 820 && c.h <= 760 ? 1 : 0);
      return score(b) - score(a);
    });
    return candidates[0];
  } catch {
    return null;
  }
}

/**
 * 通过实时帧 RGB 像素质心精准定位 QQ 来电/通话窗口内的：
 *   - 绿色接听圆钮 (accept) — 兼容正常亮度与弹窗遮罩变暗态
 *   - 红色挂断/拒接圆钮 (reject) — 兼容正常亮度与弹窗遮罩变暗态
 *   - 中部弹窗蓝色「我知道了」按钮 (ok)
 * 彻底摆脱 360x640 与 720x640/800x600 窗口尺寸差异导致的硬编码坐标偏差
 */
async function detectCallButtons(win) {
  const w = Number(win?.w) || 360;
  const h = Number(win?.h) || 640;
  const x0 = Math.max(0, Number(win?.x) || 0);
  const y0 = Math.max(0, Number(win?.y) || 0);
  try {
    const { stdout } = await execFileAsync('docker', [
      'exec', CONTAINER_NAME, 'ffmpeg',
      '-loglevel', 'error',
      '-f', 'x11grab',
      '-video_size', `${w}x${h}`,
      '-i', `:1+${x0},${y0}`,
      '-frames:v', '1',
      '-f', 'rawvideo',
      '-pix_fmt', 'rgb24',
      'pipe:1'
    ], { encoding: 'buffer', timeout: 5000, maxBuffer: w * h * 3 + 65536 });
    if (!Buffer.isBuffer(stdout) || stdout.length < w * h * 3) return {};

    let gSumX = 0, gSumY = 0, gCnt = 0;
    let rSumX = 0, rSumY = 0, rCnt = 0;
    let bSumX = 0, bSumY = 0, bCnt = 0;

    const botStart = Math.floor(h * 0.58);
    const midStart = Math.floor(h * 0.25);
    const midEnd = Math.floor(h * 0.78);
    const midXStart = Math.floor(w * 0.16);
    const midXEnd = Math.floor(w * 0.88);

    for (let y = midStart; y < h; y += 2) {
      const rowOff = y * w * 3;
      for (let x = 0; x < w; x += 2) {
        const idx = rowOff + x * 3;
        const r = stdout[idx];
        const g = stdout[idx + 1];
        const b = stdout[idx + 2];
        if (y >= botStart) {
          if (g >= 85 && g - r >= 40 && g - b >= 22) {
            gSumX += x; gSumY += y; gCnt++;
          } else if (r >= 105 && r - g >= 55 && r - b >= 45) {
            rSumX += x; rSumY += y; rCnt++;
          }
        }
        if (y <= midEnd && x >= midXStart && x <= midXEnd) {
          if (b >= 185 && b - r >= 75 && g >= 95 && g <= 195) {
            bSumX += x; bSumY += y; bCnt++;
          }
        }
      }
    }
    return {
      accept: gCnt >= 25 ? { x: x0 + Math.round(gSumX / gCnt), y: y0 + Math.round(gSumY / gCnt), pixels: gCnt } : null,
      reject: rCnt >= 25 ? { x: x0 + Math.round(rSumX / rCnt), y: y0 + Math.round(rSumY / rCnt), pixels: rCnt } : null,
      ok: bCnt >= 25 ? { x: x0 + Math.round(bSumX / bCnt), y: y0 + Math.round(bSumY / bCnt), pixels: bCnt } : null,
    };
  } catch {
    return {};
  }
}

/**
 * 扫描 X11 是否存在 350x160 的 QQ 屏幕共享邀请弹窗（「XX正邀请你加入屏幕共享」）
 */
async function findScreenInviteWindow() {
  try {
    const out = await dockerExec('DISPLAY=:1 xwininfo -root -tree 2>/dev/null | grep -E "350x160\\+0\\+0" | grep \'"QQ"\' | head -n 1');
    const line = out.trim();
    if (!line) return null;
    const wid = line.split(/\s+/)[0];
    const m = line.match(/\+(\d+)\+(\d+)$/);
    return {
      wid,
      x: m ? Number(m[1]) : 785,
      y: m ? Number(m[2]) : 450
    };
  } catch {
    return null;
  }
}

/**
 * 截取 350x160 屏幕共享邀请弹窗并用快速多模态模型校验：是否单聊屏幕共享邀请 + 邀请人昵称
 */
async function inspectScreenInviteCard(win) {
  const key = readDashscopeKey();
  if (!key) return null;
  const imgPath = '/tmp/share_verify.png';
  await dockerExec(`ffmpeg -y -loglevel error -f x11grab -video_size 350x160 -i :1+${win.x},${win.y} -vframes 1 ${imgPath}`);
  const b64 = (await dockerExec(`base64 -w 0 ${imgPath}; rm -f ${imgPath}`)).trim();
  if (!b64) return null;

  const res = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'qwen3-omni-flash',
      temperature: 0,
      max_tokens: 180,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } },
            {
              type: 'text',
              text: '这是 QQ 弹窗截图。请严格只输出 JSON 对象：{"isScreenInvite": 布尔值(是否显示“正邀请你加入屏幕共享”且有“拒绝”和蓝色“加入”按钮), "isGroupCall": 布尔值(是否为多人/群屏幕共享), "callerName": "左侧头像旁显示的邀请人昵称文字（原样照抄，看不到留空）"}。只输出 JSON。'
            }
          ]
        }
      ]
    }),
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) return null;
  const data = await res.json();
  let raw = String(data?.choices?.[0]?.message?.content || '').trim();
  raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const s = raw.indexOf('{');
  const e = raw.lastIndexOf('}');
  if (s >= 0 && e > s) raw = raw.slice(s, e + 1);
  try { return JSON.parse(raw); } catch { return null; }
}

/**
 * 截取来电窗口（兼容 360x640 语音与 720x640 / 800x600 视频）并用快速多模态模型校验
 */
async function inspectIncomingCallCard(win) {
  const key = readDashscopeKey();
  if (!key) return null;
  const w = Number(win?.w) || 360;
  const h = Number(win?.h) || 640;
  const imgPath = '/tmp/call_verify.png';
  const scaleFilter = w < 520 ? '-vf scale=720:-1:flags=lanczos' : '';
  await dockerExec(`ffmpeg -y -loglevel error -f x11grab -video_size ${w}x${h} -i :1+${win.x},${win.y} ${scaleFilter} -vframes 1 ${imgPath}`);
  const b64 = (await dockerExec(`base64 -w 0 ${imgPath}`)).trim();
  if (!b64) return null;

  const res = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'qwen3-omni-flash',
      temperature: 0,
      max_tokens: 180,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: `data:image/png;base64,${b64}` } },
            {
              type: 'text',
              text: '这是 QQ 来电界面截图。请严格只输出 JSON 对象：{"isIncoming": 布尔值(底部是否有绿色接听按钮), "isVideoCall": 布尔值(是否显示“视频通话”字样或摄像头图标), "isGroupCall": 布尔值(是否为多人/群通话邀请), "callerName": "头像下方显示的来电人昵称文字（原样照抄，看不到留空）", "hasErrorModal": 布尔值(是否有“异常提示/我知道了”白框弹窗)}。只输出 JSON。'
            }
          ]
        }
      ]
    }),
    signal: AbortSignal.timeout(10000)
  });
  if (!res.ok) return null;
  const data = await res.json();
  let raw = String(data?.choices?.[0]?.message?.content || '').trim();
  raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  const s = raw.indexOf('{');
  const e = raw.lastIndexOf('}');
  if (s >= 0 && e > s) raw = raw.slice(s, e + 1);
  try { return JSON.parse(raw); } catch { return null; }
}

function normalizeCallName(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\u200b-\u200d\ufeff·•.,_~\-()（）【】[\]'"`!?！？，。]/g, '')
    .trim();
}

function levenshteinDist(a, b) {
  const m = a.length;
  const n = b.length;
  if (!m) return n;
  if (!n) return m;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
      prev = tmp;
    }
  }
  return dp[n];
}

function matchCallerWhitelist(callerName, wlMap) {
  const clean = String(callerName || '').trim();
  const normClean = normalizeCallName(clean);
  if (!clean) return null;

  // 1. 精确 / 包含匹配（优先）
  for (const [uin, info] of wlMap.entries()) {
    for (const candidate of info.names) {
      if (!candidate) continue;
      const normCand = normalizeCallName(candidate);
      if (
        clean === candidate ||
        clean.includes(candidate) ||
        candidate.includes(clean) ||
        (normClean && normCand && (normClean === normCand || normClean.includes(normCand) || normCand.includes(normClean)))
      ) {
        return { uin, matchedName: candidate, fuzzyDist: 0 };
      }
    }
  }

  // 2. 形近字 OCR 容错匹配（如好友昵称因小字截屏被误识别 1 个形近字；接听后仍有 Layer-2 真实数字 UIN 硬复核兜底）
  if (normClean.length >= 3) {
    let best = null;
    for (const [uin, info] of wlMap.entries()) {
      for (const candidate of info.names) {
        if (!candidate || /^\d{5,15}$/.test(candidate)) continue;
        const normCand = normalizeCallName(candidate);
        const maxLen = Math.max(normClean.length, normCand.length);
        if (normCand.length < 3) continue;
        const maxAllowed = maxLen >= 6 ? 2 : 1;
        if (Math.abs(normClean.length - normCand.length) > maxAllowed) continue;
        const dist = levenshteinDist(normClean, normCand);
        if (dist <= maxAllowed) {
          const score = 1 - dist / maxLen;
          if (!best || score > best.score) {
            best = { uin, matchedName: candidate, fuzzyDist: dist, score };
          }
        }
      }
    }
    if (best) return { uin: best.uin, matchedName: best.matchedName, fuzzyDist: best.fuzzyDist };
  }
  return null;
}

/**
 * Layer-2 接听后硬核 UIN 复核：读 snowluma 近 12 秒日志里的 msgType=529/11 from=<UIN>
 */
async function checkPostAcceptUin(whitelist) {
  try {
    const { stdout } = await execFileAsync('docker', ['logs', '--since', '12s', CONTAINER_NAME], { timeout: 5000 });
    const matches = [...stdout.matchAll(/from=(\d+)\s+msgType=529\/11/g)];
    if (!matches.length) return { verified: false, uin: null };
    const uin = matches[matches.length - 1][1];
    return { verified: true, uin, allowed: whitelist.includes(uin) };
  } catch {
    return { verified: false, uin: null };
  }
}

class NativeQQCallDaemon {
  constructor() {
    this.state = 'idle'; // idle | ringing | in_call | cooldown
    this.currentCall = null;
    this.recentCalls = [];
    this.engine = null;
    this.parecProc = null;
    this.pacatProc = null;
    this.activeWin = null;
    this.ignoredWids = new Set();
    this.wlMap = new Map();
    this.lastWlRefresh = 0;
    this.screenEngine = new ScreenVisionEngine({ log });
    this.qqScreenAdapter = new QQScreenShareAdapter({
      screenEngine: this.screenEngine,
      containerName: CONTAINER_NAME,
      isPaused: () => Boolean(this.engine?._isActuallySpeakingNow()),
      log
    });
  }

  async start() {
    const cfg = loadConfig();
    await ensurePulseAudio();
    // 清理上次服务重启可能残留的孤儿 pacat/parec，并在宿主机侧提权 PulseAudio 调度优先级
    await dockerExec('pkill -9 -f "pacat.*ai_mic_sink|parec.*qq_spk" 2>/dev/null || true').catch(() => {});
    await execFileAsync('sh', ['-c', 'renice -n -10 $(pgrep -f "pulseaudio.*qq-call") 2>/dev/null || true']).catch(() => {});
    this.wlMap = await fetchFriendWhitelistMap(cfg);
    this.lastWlRefresh = Date.now();
    const wlDesc = [...this.wlMap.entries()].map(([u, v]) => `${u}(${[...v.names].join('/')})`).join(', ');
    log(`[call-adapter] 已启动 QQ 原生通话守护 | 白名单: ${wlDesc} | 群通话: ${cfg.allowGroupCall ? '开' : '关'} | 每日限额: ${cfg.dailyLimitMin}min`);

    this._startHttpServer(cfg.port, cfg);
    this._pollLoop();
  }

  _startHttpServer(port, cfg) {
    let handleScreenHttp = null;
    let handleVideoHttp = null;
    let handleLiveHttp = null;
    const srv = http.createServer(async (req, res) => {
      try {
        const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
        if (urlObj.pathname === '/health' || urlObj.pathname === '/status') {
          let dailyUsedSec = 0;
          try {
            const st = JSON.parse(fs.readFileSync('/opt/qq-bridge/state/call-stats.json', 'utf8'));
            if (st?.day === new Date().toISOString().slice(0, 10)) dailyUsedSec = Number(st.usedSec) || 0;
          } catch {}
          const curCfg = loadConfig();
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({
            ok: true,
            state: this.state,
            whitelist: curCfg.whitelist,
            allowGroupCall: curCfg.allowGroupCall,
            dailyUsedSec,
            dailyLimitMin: curCfg.dailyLimitMin,
            currentCall: this.currentCall,
            recentCalls: this.recentCalls.slice(-10),
            screen: this.screenEngine.getStatus(),
            videoCall: handleVideoHttp?.getStatus ? handleVideoHttp.getStatus() : { active: false },
            liveStream: handleLiveHttp?.getStatus ? handleLiveHttp.getStatus() : { active: false }
          }, null, 2));
          return;
        }
        if (req.method === 'GET' && urlObj.pathname === '/api/screen/qq-probe') {
          const expected = readConsoleToken();
          const provided = String(urlObj.searchParams.get('token') || req.headers['x-screen-token'] || req.headers['x-console-token'] || '').trim();
          if (expected && provided !== expected) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
            return;
          }
          const info = await this.qqScreenAdapter.probe();
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, callState: this.state, activeWin: this.activeWin, ...info }, null, 2));
          return;
        }
        if (urlObj.pathname === '/api/call/whitelist') {
          const expected = readConsoleToken();
          const provided = String(urlObj.searchParams.get('token') || req.headers['x-screen-token'] || req.headers['x-console-token'] || '').trim();
          if (expected && provided !== expected) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
            return;
          }
          if (req.method === 'GET') {
            const curCfg = loadConfig();
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({
              ok: true,
              enabled: curCfg.enabled,
              whitelist: curCfg.whitelist,
              allowGroupCall: curCfg.allowGroupCall,
              dailyLimitMin: curCfg.dailyLimitMin,
              softReminderMin: curCfg.softReminderMin
            }));
            return;
          }
          if (req.method === 'POST') {
            const chunks = [];
            let size = 0;
            for await (const c of req) {
              size += c.length;
              if (size > 256 * 1024) {
                res.writeHead(413, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'payload too large' }));
                return;
              }
              chunks.push(c);
            }
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            const rawFile = JSON.parse(fs.readFileSync(BRIDGE_CONFIG_PATH, 'utf8'));
            const prevCall = rawFile.call && typeof rawFile.call === 'object' ? { ...rawFile.call } : {};
            if (Array.isArray(body.whitelist)) {
              const cleaned = [...new Set(
                body.whitelist.map((x) => String(x || '').trim()).filter((x) => /^\d{5,15}$/.test(x))
              )];
              prevCall.whitelist = cleaned;
            }
            if (typeof body.enabled === 'boolean') prevCall.enabled = body.enabled;
            if (typeof body.allowGroupCall === 'boolean') prevCall.allowGroupCall = body.allowGroupCall;
            rawFile.call = prevCall;
            const tmpPath = `${BRIDGE_CONFIG_PATH}.tmp.${process.pid}`;
            fs.writeFileSync(tmpPath, JSON.stringify(rawFile, null, 2) + '\n', 'utf8');
            fs.renameSync(tmpPath, BRIDGE_CONFIG_PATH);

            const nextCfg = loadConfig();
            this.wlMap = await fetchFriendWhitelistMap(nextCfg);
            this.lastWlRefresh = Date.now();
            log(`[call-adapter] 语音通话白名单已热更新: [${nextCfg.whitelist.join(', ')}] | 总开关: ${nextCfg.enabled ? '开' : '关'} | 群通话: ${nextCfg.allowGroupCall ? '开' : '关'}`);
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({
              ok: true,
              enabled: nextCfg.enabled,
              whitelist: nextCfg.whitelist,
              allowGroupCall: nextCfg.allowGroupCall,
              dailyLimitMin: nextCfg.dailyLimitMin
            }));
            return;
          }
        }
        if (req.method === 'POST' && urlObj.pathname === '/api/call/game-event') {
          const expected = readConsoleToken();
          const provided = String(urlObj.searchParams.get('token') || req.headers['x-console-token'] || '').trim();
          if (expected && provided !== expected) {
            res.writeHead(401, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
            return;
          }
          const chunks = [];
          for await (const c of req) chunks.push(c);
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
          const activeEng = (this.state === 'in_call' && this.engine)
            ? this.engine
            : (handleLiveHttp?.getActiveEngine?.() || handleVideoHttp?.getActiveEngine?.() || null);
          const spoken = activeEng
            ? await activeEng.handleGameEvent(body).catch(() => false)
            : false;
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: true, inCall: Boolean(activeEng), spoken: Boolean(spoken) }));
          return;
        }
        if (handleLiveHttp && await handleLiveHttp(req, res)) return;
        if (handleVideoHttp && await handleVideoHttp(req, res)) return;
        if (handleScreenHttp && await handleScreenHttp(req, res)) return;
        res.writeHead(404);
        res.end('not found');
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(err?.message ?? err) }));
      }
    });
    handleScreenHttp = attachScreenWebEndpoint(srv, {
      screenEngine: this.screenEngine,
      getCallEngine: () => this.engine,
      getCallState: () => this.state,
      getToken: () => readConsoleToken(),
      dashscopeKeyFile: DASHSCOPE_KEY_PATH,
      dshBaseUrl: cfg.dshBaseUrl,
      dshAuthToken: cfg.dshAuthToken,
      ttsUrl: String(cfg.raw.draw?.serviceUrl || 'http://127.0.0.1:3210'),
      log
    });
    handleVideoHttp = attachVideoWebEndpoint(srv, {
      getConfig: () => loadConfig(),
      getToken: () => readConsoleToken(),
      isQqCallBusy: () => this.state === 'in_call' || this.state === 'ringing' || Boolean(handleLiveHttp?.getStatus?.()?.active),
      getGameStatus: () => this._getGameStatus(loadConfig()),
      getContext: (qq) => this._getBridgeContext(loadConfig(), qq),
      onSummary: (report) => this._reportCallSummary(loadConfig(), report),
      onSidecarTask: (task, ctx) => this._runSidecarTask(task, {
        uin: ctx.uin,
        callerName: ctx.callerName,
        originEngine: ctx.engine,
        cfg: loadConfig(),
        isQqNative: false
      }),
      dashscopeKeyFile: DASHSCOPE_KEY_PATH,
      log
    });
    handleLiveHttp = attachLiveWebEndpoint(srv, {
      getConfig: () => loadConfig(),
      getToken: () => readConsoleToken(),
      isBusy: () => this.state === 'in_call' || this.state === 'ringing' || Boolean(handleVideoHttp?.getStatus?.()?.active),
      getGameStatus: () => this._getGameStatus(loadConfig()),
      onSidecarTask: (task, ctx) => this._runSidecarTask(task, {
        uin: ctx.uin,
        callerName: ctx.callerName,
        originEngine: ctx.engine,
        cfg: loadConfig(),
        isQqNative: false
      }),
      dashscopeKeyFile: DASHSCOPE_KEY_PATH,
      log
    });
    srv.listen(port, '127.0.0.1', () => {
      log(`[call-adapter] 状态、看屏、3D 视频通话与 VTuber 直播引擎监听 http://127.0.0.1:${port}/health | /screen | /ws/video | /ws/live`);
    });
  }

  async _isCallWindowAlive() {
    if (this.activeWin?.wid) {
      try {
        const out = await dockerExec(`DISPLAY=:1 xwininfo -id ${this.activeWin.wid} 2>/dev/null | grep -E "Map State: IsViewable|Width:" || true`);
        if (out.includes('IsViewable')) return true;
      } catch {}
    }
    const win = await findCallWindow();
    if (win) {
      this.activeWin = win;
      return true;
    }
    return false;
  }

  async _pollLoop() {
    while (true) {
      try {
        const cfg = loadConfig();
        if (!cfg.enabled) {
          await sleep(3000);
          continue;
        }
        if (Date.now() - this.lastWlRefresh > 5 * 60 * 1000) {
          this.wlMap = await fetchFriendWhitelistMap(cfg);
          this.lastWlRefresh = Date.now();
        }

        if (this.state === 'idle') {
          const win = await findCallWindow();
          if (win && !this.ignoredWids.has(win.wid)) {
            await this._handleIncomingCall(win, cfg);
          } else {
            const shareWin = await findScreenInviteWindow();
            if (shareWin && !this.ignoredWids.has(shareWin.wid)) {
              await this._handleScreenShareInvite(shareWin, cfg, { duringCall: false });
            } else if (!win && !shareWin && this.ignoredWids.size) {
              this.ignoredWids.clear();
            }
          }
          await sleep(450);
        } else if (this.state === 'in_call') {
          // 若通话中途对方发起了屏幕共享邀请（350x160 弹窗），通过白名单校验后自动点「加入」
          const shareInv = await findScreenInviteWindow();
          if (shareInv && !this.ignoredWids.has(shareInv.wid)) {
            await this._handleScreenShareInvite(shareInv, cfg, { duringCall: true });
          }
          const alive = await this._isCallWindowAlive();
          if (!alive) {
            log('[call-adapter] 检测到通话/共享窗口关闭（对方已挂断）');
            await this._teardownCall('remote_hangup');
          }
          await sleep(1000);
        } else {
          await sleep(500);
        }
      } catch (err) {
        log(`[call-adapter] 轮询异常: ${err?.message ?? err}`);
        await sleep(1500);
      }
    }
  }

  async _handleIncomingCall(win, cfg) {
    this.state = 'ringing';
    this.activeWin = win;
    const w = win.w || 360;
    const h = win.h || 640;
    log(`[call-adapter] 检测到 QQ 来电窗口 WID=${win.wid} title="${win.title || ''}" ${w}x${h}+${win.x}+${win.y}`);

    // 等弹窗稳定，若存在“异常提示/我知道了”白框则精准点掉（不误点接听）以露出来电人名字
    await sleep(1100);
    const initBtns = await detectCallButtons(win);
    const okX = initBtns.ok?.x ?? (win.x + Math.round(w * 0.80));
    const okY = initBtns.ok?.y ?? (win.y + Math.round(h * 0.584));
    if (initBtns.ok || w <= 400) {
      await dockerExec(`DISPLAY=:1 xdotool windowactivate --sync ${win.wid} 2>/dev/null || true; sleep 0.12; DISPLAY=:1 xdotool mousemove ${okX} ${okY} click 1`);
      await sleep(300);
    }

    // 确认窗口还在（防止响一声就挂了）
    const stillThere = await findCallWindow();
    if (!stillThere) {
      log('[call-adapter] 来电已提前取消');
      this.state = 'idle';
      return;
    }

    // Layer-1 接听前白名单与单聊校验
    let card = await inspectIncomingCallCard(stillThere);
    if (card?.hasErrorModal) {
      const modalBtns = await detectCallButtons(stillThere);
      const mx = modalBtns.ok?.x ?? (stillThere.x + Math.round((stillThere.w || 360) * 0.80));
      const my = modalBtns.ok?.y ?? (stillThere.y + Math.round((stillThere.h || 640) * 0.584));
      await dockerExec(`DISPLAY=:1 xdotool mousemove ${mx} ${my} click 1`);
      await sleep(280);
      card = await inspectIncomingCallCard(stillThere);
    }
    log(`[call-adapter] 来电卡片识别: ${JSON.stringify(card)}`);

    if (!card || !card.isIncoming) {
      log(`[call-adapter] 非来电响铃界面，忽略 WID=${win.wid} 直到窗口关闭`);
      this.ignoredWids.add(win.wid);
      this.state = 'idle';
      return;
    }
    const btns = await detectCallButtons(stillThere);
    if (card.isGroupCall && !cfg.allowGroupCall) {
      log(`[call-adapter] 拒绝群通话邀请（caller=${card.callerName}）`);
      await this._clickReject(stillThere, btns.reject);
      this.state = 'cooldown';
      await sleep(3000);
      this.state = 'idle';
      return;
    }

    const matched = matchCallerWhitelist(card.callerName, this.wlMap);
    if (!matched) {
      log(`[call-adapter] ⛔ 来电人「${card.callerName || '未知'}」不在白名单中，已拒接`);
      await this._clickReject(stillThere, btns.reject);
      this.state = 'cooldown';
      await sleep(3000);
      this.state = 'idle';
      return;
    }

    const isVideoCall = Boolean(card.isVideoCall || /视频/.test(stillThere.title || '') || (stillThere.w && stillThere.w >= 600));

    // 模拟真人接听节奏（额外随机延迟 400–1100ms）
    const extraDelay = 400 + Math.floor(Math.random() * 700);
    await sleep(extraDelay);

    const sw = stillThere.w || 360;
    const sh = stillThere.h || 640;
    const accX = btns.accept?.x ?? (stillThere.x + Math.round(sw * 0.317));
    const accY = btns.accept?.y ?? (stillThere.y + Math.round(sh * 0.794));
    log(`[call-adapter] ✅ 白名单命中 ${matched.uin} (${matched.matchedName}) [${isVideoCall ? 'QQ单向视频通话' : 'QQ语音通话'}]，点击接听 (${accX}, ${accY})${btns.accept ? ' [绿钮精确定位]' : ''}`);
    await dockerExec(`DISPLAY=:1 xdotool windowactivate --sync ${stillThere.wid} 2>/dev/null || true; sleep 0.1; DISPLAY=:1 xdotool mousemove ${accX} ${accY} click 1`);
    await sleep(1600);

    // 确认接通（窗口仍存在；视频来电若因容器无摄像头弹出“异常提示/我知道了”白框则精准点掉，保持小鲸鲸关镜只看对方）
    let activeWin = await findCallWindow();
    if (!activeWin && isVideoCall) {
      const probe = await this.qqScreenAdapter.probe();
      const bigWin = (probe.windows || [])
        .filter((item) => item.wid === stillThere.wid || (item.w >= 340 && item.h >= 500 && !(item.w === 960 && item.h === 640)))
        .sort((a, b) => (b.w * b.h) - (a.w * a.h))[0];
      if (bigWin) activeWin = { wid: bigWin.wid, x: bigWin.x, y: bigWin.y, w: bigWin.w, h: bigWin.h };
    }
    if (!activeWin) {
      log('[call-adapter] 点击接听后窗口消失，可能已超时');
      this.state = 'idle';
      return;
    }
    if (isVideoCall) {
      const postCard = await inspectIncomingCallCard(activeWin).catch(() => null);
      if (postCard?.hasErrorModal) {
        const postBtns = await detectCallButtons(activeWin);
        const postOkX = postBtns.ok?.x ?? (activeWin.x + Math.round((activeWin.w || 720) * 0.5));
        const postOkY = postBtns.ok?.y ?? (activeWin.y + Math.round((activeWin.h || 640) * 0.584));
        log(`[call-adapter] 视频通话接听后检测到无摄像头提示弹窗，自动点击「我知道了」(${postOkX}, ${postOkY})`);
        await dockerExec(`DISPLAY=:1 xdotool windowactivate --sync ${activeWin.wid} 2>/dev/null || true; sleep 0.1; DISPLAY=:1 xdotool mousemove ${postOkX} ${postOkY} click 1`).catch(() => {});
        await sleep(350);
      }
    }

    // 启动全双工音频管道与通话引擎
    this.state = 'in_call';
    this.activeWin = activeWin;
    this.currentCall = {
      uin: matched.uin,
      callerName: matched.matchedName,
      startedAt: new Date().toISOString(),
      mode: isVideoCall ? 'qq_video' : 'qq_voice'
    };

    // Layer-2 接听后 3 秒做 UIN 二次防伪复核
    setTimeout(async () => {
      if (this.state !== 'in_call') return;
      const check = await checkPostAcceptUin(cfg.whitelist);
      if (check.verified && !check.allowed) {
        log(`[call-adapter] ⛔ 二次 UIN 复核不通过 (from=${check.uin})，立即挂断！`);
        await this._clickHangupActive();
        await this._teardownCall('whitelist_post_reject');
      } else if (check.verified) {
        log(`[call-adapter] 🔒 二次 UIN 复核通过: from=${check.uin}`);
      }
    }, 3000).unref?.();

    await this._startEngineAndAudio(matched.uin, matched.matchedName, cfg, { captureVideoCall: isVideoCall });
  }

  /**
   * 处理 QQ 屏幕共享邀请弹窗（350x160：拒绝 +209,+124 / 蓝色加入 +295,+124）
   * 支持两种场景：1) 空闲直接点屏幕共享（同步拉起语音通话+实时看屏）；2) 语音通话中途升级屏幕共享
   */
  async _handleScreenShareInvite(win, cfg, { duringCall = false } = {}) {
    if (!duringCall) this.state = 'ringing';
    log(`[call-adapter] 检测到 QQ 屏幕共享邀请弹窗 WID=${win.wid} pos=+${win.x}+${win.y} (duringCall=${duringCall})`);
    await sleep(600);

    const card = await inspectScreenInviteCard(win);
    log(`[call-adapter] 屏幕共享邀请识别: ${JSON.stringify(card)}`);
    if (!card || !card.isScreenInvite) {
      this.ignoredWids.add(win.wid);
      if (!duringCall) this.state = 'idle';
      return;
    }

    const matched = matchCallerWhitelist(card.callerName, this.wlMap);
    const rejX = win.x + 209;
    const rejY = win.y + 124;
    const joinX = win.x + 295;
    const joinY = win.y + 124;

    if (card.isGroupCall && !cfg.allowGroupCall) {
      log(`[call-adapter] ⛔ 拒绝群屏幕共享邀请 (${card.callerName})`);
      await dockerExec(`DISPLAY=:1 xdotool windowactivate --sync ${win.wid} 2>/dev/null || true; sleep 0.1; DISPLAY=:1 xdotool mousemove ${rejX} ${rejY} click 1`).catch(() => {});
      this.ignoredWids.add(win.wid);
      if (!duringCall) { await sleep(1500); this.state = 'idle'; }
      return;
    }
    if (!matched) {
      log(`[call-adapter] ⛔ 拒绝非白名单屏幕共享邀请: callerName="${card.callerName}"`);
      await dockerExec(`DISPLAY=:1 xdotool windowactivate --sync ${win.wid} 2>/dev/null || true; sleep 0.1; DISPLAY=:1 xdotool mousemove ${rejX} ${rejY} click 1`).catch(() => {});
      this.ignoredWids.add(win.wid);
      if (!duringCall) { await sleep(1500); this.state = 'idle'; }
      return;
    }

    // 记录点击「加入」前的 QQ 窗口快照，用于精准锁定新弹出的共享画面窗口
    const beforeProbe = await this.qqScreenAdapter.probe();
    const beforeWids = new Set((beforeProbe.windows || []).map((w) => w.wid));

    const delayMs = duringCall ? 600 : (1100 + Math.floor(Math.random() * 700));
    log(`[call-adapter] ✅ 白名单屏幕共享验证通过: ${matched.matchedName} (${matched.uin})，${delayMs}ms 后点击「加入」`);
    await sleep(delayMs);

    await dockerExec(`DISPLAY=:1 xdotool windowactivate --sync ${win.wid} 2>/dev/null || true; sleep 0.12; DISPLAY=:1 xdotool mousemove ${joinX} ${joinY} click 1`);
    this.ignoredWids.add(win.wid);

    // 等「屏幕共享」查看器窗口变为真实可见 IsViewable（最多等 5 秒；注意 LinuxQQ 可能在点「加入」前就预创建了该 WID）
    let viewerWin = null;
    for (let i = 0; i < 10; i++) {
      await sleep(500);
      viewerWin = await this.qqScreenAdapter.findVisibleShareWindow();
      if (viewerWin) break;
      const afterProbe = await this.qqScreenAdapter.probe();
      const newly = (afterProbe.windows || [])
        .filter((w) => !beforeWids.has(w.wid) && w.wid !== win.wid && w.w >= 420 && w.h >= 300)
        .sort((a, b) => (b.w * b.h) - (a.w * a.h));
      if (newly.length && await this.qqScreenAdapter._isViewable(newly[0].wid)) {
        viewerWin = newly[0];
        break;
      }
    }
    log(`[call-adapter] 屏幕共享加入后锁定窗口: ${viewerWin ? `${viewerWin.wid} "${viewerWin.title}" ${viewerWin.w}x${viewerWin.h}+${viewerWin.x}+${viewerWin.y}` : '未检测到可见共享窗'}`);

    if (duringCall) {
      if (viewerWin) {
        this.activeWin = viewerWin;
        await this.qqScreenAdapter.start(viewerWin.wid, { forceShareWin: viewerWin }).catch(() => {});
      }
      return;
    }

    // 独立屏幕共享：直接进入全双工通话 + 实时看屏模式！
    this.state = 'in_call';
    this.activeWin = viewerWin || await findCallWindow();
    this.currentCall = {
      uin: matched.uin,
      callerName: matched.matchedName,
      startedAt: new Date().toISOString(),
      mode: 'screen_share'
    };
    await this._startEngineAndAudio(matched.uin, matched.matchedName, cfg, { forceShareWin: viewerWin });
  }

  async _clickReject(win, btnPos = null) {
    const w = win.w || 360;
    const h = win.h || 640;
    const rejX = btnPos?.x ?? (win.x + Math.round(w * 0.683));
    const rejY = btnPos?.y ?? (win.y + Math.round(h * 0.794));
    await dockerExec(`DISPLAY=:1 xdotool windowactivate --sync ${win.wid} 2>/dev/null || true; sleep 0.1; DISPLAY=:1 xdotool mousemove ${rejX} ${rejY} click 1`).catch(() => {});
  }

  async _clickHangupActive() {
    const win = this.activeWin || await findCallWindow();
    if (!win) return;
    if (this.currentCall?.mode === 'screen_share' || this.currentCall?.mode === 'qq_video' || (win.w && win.w > 450)) {
      const btns = await detectCallButtons(win).catch(() => ({}));
      if (btns.reject) {
        await dockerExec(`DISPLAY=:1 xdotool windowactivate --sync ${win.wid} 2>/dev/null || true; sleep 0.1; DISPLAY=:1 xdotool mousemove ${btns.reject.x} ${btns.reject.y} click 1`).catch(() => {});
        return;
      }
      await dockerExec(`DISPLAY=:1 xdotool windowclose ${win.wid} 2>/dev/null || true`).catch(() => {});
      return;
    }
    // 通话中底部 4 按钮：关闭麦克风 / 开启视频 / 屏幕共享 / 退出通话(+286, +508)
    const hangX = win.x + 286;
    const hangY = win.y + 508;
    await dockerExec(`DISPLAY=:1 xdotool windowactivate --sync ${win.wid} 2>/dev/null || true; sleep 0.1; DISPLAY=:1 xdotool mousemove ${hangX} ${hangY} click 1`).catch(() => {});
  }

  _spawnPacat() {
    if (this.pacatProc) {
      try { this.pacatProc.kill('SIGKILL'); } catch {}
      this.pacatProc = null;
    }
    const p = spawn('docker', [
      'exec', '-i', CONTAINER_NAME, 'su', '-s', '/bin/sh', 'node', '-c',
      'export HOME=/app XDG_RUNTIME_DIR=/tmp/runtime-1000; exec pacat -p -d ai_mic_sink --raw --format=s16le --rate=24000 --channels=1 --latency-msec=100 --process-time-msec=20 --volume=58000'
    ], { stdio: ['pipe', 'ignore', 'ignore'] });
    p.on('exit', () => {
      if (this.pacatProc === p) this.pacatProc = null;
    });
    this.pacatProc = p;
    return p;
  }

  _spawnParec() {
    if (this.parecProc) {
      try { this.parecProc.kill('SIGKILL'); } catch {}
      this.parecProc = null;
    }
    const p = spawn('docker', [
      'exec', CONTAINER_NAME, 'su', '-s', '/bin/sh', 'node', '-c',
      'export HOME=/app XDG_RUNTIME_DIR=/tmp/runtime-1000; exec parec -d qq_spk.monitor --format=s16le --rate=16000 --channels=1 --latency-msec=20'
    ], { stdio: ['ignore', 'pipe', 'ignore'] });
    p.stdout.on('data', (chunk) => {
      this.engine?.pushPcm16k(chunk);
    });
    p.on('exit', () => {
      if (this.parecProc === p) this.parecProc = null;
    });
    this.parecProc = p;
    return p;
  }

  async _getGameStatus(cfg) {
    try {
      const gameBase = `http://127.0.0.1:${Number(cfg.raw?.game?.port || 3350)}`;
      const token = readConsoleToken();
      const r = await fetch(`${gameBase}/api/game/status`, {
        headers: token ? { 'X-Console-Token': token } : {},
        signal: AbortSignal.timeout(800),
      });
      if (r.ok) return await r.json();
    } catch {}
    return null;
  }

  async _getBridgeContext(cfg, qq) {
    try {
      const token = readConsoleToken();
      const res = await fetch(`${cfg.bridgeBase}/api/call/context?qq=${encodeURIComponent(qq)}`, {
        headers: token ? { 'X-Console-Token': token } : {},
        signal: AbortSignal.timeout(5000)
      });
      if (res.ok) return await res.json();
    } catch (err) {
      log(`[call-adapter] 拉取 qq-bridge 上下文失败: ${err?.message ?? err}`);
    }
    return {};
  }

  async _reportCallSummary(cfg, report) {
    this.recentCalls.push({
      callerId: report.callerId,
      callerName: report.callerName,
      startedAt: report.startedAt,
      durationSec: report.durationSec,
      turns: report.turns,
      avgLatencyMs: report.avgLatencyMs,
      summary: report.summary
    });
    if (this.recentCalls.length > 20) this.recentCalls = this.recentCalls.slice(-20);
    try {
      const token = readConsoleToken();
      await fetch(`${cfg.bridgeBase}/api/call/summary`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { 'X-Console-Token': token } : {})
        },
        body: JSON.stringify(report),
        signal: AbortSignal.timeout(8000)
      });
    } catch (err) {
      log(`[call-adapter] 写回通话摘要到 qq-bridge 失败: ${err?.message ?? err}`);
    }
  }

  async _runSidecarTask(task, { uin, callerName, originEngine, cfg, isQqNative = true }) {
    if (task.kind === 'game' || task.kind === 'game_fast') {
      try {
        const gameBase = `http://127.0.0.1:${Number(cfg.raw?.game?.port || 3350)}`;
        const token = readConsoleToken();
        const r = await fetch(`${gameBase}/api/game/command`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(token ? { 'X-Console-Token': token } : {}),
          },
          body: JSON.stringify({
            from: callerName,
            text: task.query,
            via: task.kind === 'game_fast' ? 'voice_fast' : 'voice',
          }),
          signal: AbortSignal.timeout(8000),
        });
        const d = await r.json().catch(() => null);
        if (d?.needsVoiceReport && d?.reply) return d.reply;
        return '';
      } catch (err) {
        log(`[call-adapter] 游戏指令转发失败: ${err?.message ?? err}`);
        return '';
      }
    }
    if (task.kind === 'remember') {
      const token = readConsoleToken();
      const res = await fetch(`${cfg.bridgeBase}/api/call/note`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(token ? { 'X-Console-Token': token } : {})
        },
        body: JSON.stringify({ callerId: uin, callerName, text: task.query }),
        signal: AbortSignal.timeout(4000)
      });
      if (res.ok) return `已把「${task.query}」记进长期提醒事项，之后聊 QQ 也能记得`;
      return '';
    }
    if (task.kind === 'weather') {
      const w = await fetchCityWeather(task.city);
      return w?.summary || `暂时没查到${task.city}的实时天气`;
    }
    if (task.kind === 'meme') {
      const r = await lookupMeme(task.query, { allowLive: true, fetchImage: false, context: task.context || '', log });
      const top = r?.items?.[0];
      if (!top) return `没查到「${task.query}」的确切出处`;
      const rep = Array.isArray(top.replies) && top.replies.length ? `；常用接梗：${top.replies[0]}` : '';
      return `「${top.name}」：${top.meaning || top.origin || ''}${rep}`.slice(0, 200);
    }
    if (task.kind === 'web_search') {
      const hits = await serperGoogleSearch(task.query, { num: 3 });
      if (!Array.isArray(hits) || !hits.length) return `网上暂时没搜到「${task.query}」的明确结果`;
      return hits.slice(0, 2).map((h) => `${h.title}（${String(h.snippet || '').slice(0, 70)}）`).join('；');
    }
    if (task.kind === 'sing') {
      const targetUin = uin;
      const ttsSvc = String(cfg.raw?.sing?.serviceUrl || 'http://127.0.0.1:3210').replace(/\/+$/, '');
      const endpoint = task.isOriginal ? `${ttsSvc}/song` : `${ttsSvc}/cover`;
      const payload = task.isOriginal
        ? {
            lyrics: '[verse]\n晚风轻轻吹过窗台\n和你电话里聊着天发呆\n[chorus]\n今天也要开开心心呀\n跑调了也不许笑我啦',
            tags: 'chinese pop, cute sweet female vocal, light and fresh, acoustic guitar and ukulele, gentle, warm, 92bpm',
            duration: 46,
            mode: task.mode || 'bedroom_bgm',
            level: 'natural',
            framing: false,
          }
        : {
            song: task.song,
            artist: task.artist || '',
            bvid: task.bvid || '',
            mode: task.mode || 'bedroom_bgm',
            length: task.length || 'half',
            continueFromSec: task.continueFromSec ?? null,
            pitchChange: task.pitchChange !== undefined && task.pitchChange !== null ? Number(task.pitchChange) : null,
            level: 'natural',
            framing: false,
            useCache: true,
          };
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(780000),
      });
      const gen = await res.json().catch(() => ({}));
      if (!res.ok || !gen.ok || !gen.file) {
        const errMsg = String(gen?.error || `HTTP ${res.status}`).slice(0, 180);
        log(`[call-adapter] 唱歌接口返回失败 (${task.label}): ${errMsg}`);
        if (/唱到最后一句|没有后面/.test(errMsg)) return errMsg;
        if (/未找到|搜不到|暂无|歌名|找不到/.test(errMsg)) {
          return `刚搜了一圈没找着${task.song ? `《${task.song}》` : '这首歌'}的原唱伴奏，要不换一首？`;
        }
        return `刚准备${task.song ? `《${task.song}》` : '这首歌'}的时候云端处理卡壳超时了，这首我先欠着，要不你先点首我曲库里熟的歌`;
      }
      const stillInSameCall = isQqNative
        ? (this.state === 'in_call' && this.engine === originEngine)
        : Boolean(originEngine?.active);
      if (stillInSameCall) {
        return {
          type: 'audio',
          file: gen.file,
          cached: Boolean(gen.cached),
          durationSec: Number(gen.durationSec) || 0,
          songEndSec: Number(gen.songEndSec) || 0,
          totalDurSec: Number(gen.totalDurSec) || 0,
          hasMoreAfter: Boolean(gen.hasMoreAfter),
          pitchChange: Number.isFinite(gen.pitchChange) ? gen.pitchChange : null,
          bvid: gen.bvid || '',
          artist: gen.artist || '',
          label: task.label,
        };
      }
      if (task.seq && originEngine && task.seq !== originEngine._singSeq) {
        log(`[call-adapter] 电话已挂断，跳过已被覆盖的旧点歌 ${task.label} (seq=${task.seq}/${originEngine._singSeq})`);
        return '';
      }
      if (/^\d{5,15}$/.test(String(targetUin || ''))) {
        try {
          const token = readConsoleToken();
          const segs = Array.isArray(gen.segments) && gen.segments.length ? gen.segments : [gen.file];
          let allOk = true;
          for (let si = 0; si < segs.length; si++) {
            if (si > 0) await sleep(800);
            const sendRes = await fetch(`${cfg.bridgeBase}/api/send/voice`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                ...(token ? { 'X-Console-Token': token } : {}),
              },
              body: JSON.stringify({ target: `private:${targetUin}`, file: segs[si] }),
              signal: AbortSignal.timeout(30000),
            });
            if (!sendRes.ok) allOk = false;
          }
          log(`[call-adapter] 电话已挂断，已把刚录好的${task.label}转成 ${segs.length} 条 QQ 语音发给 ${targetUin} (ok=${allOk})`);
        } catch (err) {
          log(`[call-adapter] 挂断后转 QQ 语音失败: ${err?.message ?? err}`);
        }
      }
      return '';
    }
    return '';
  }

  async _startEngineAndAudio(uin, callerName, cfg, { forceShareWin = null, captureVideoCall = false } = {}) {
    this._spawnPacat();

    this.engine = new RealtimeCallEngine({
      callerId: uin,
      callerName,
      dashscopeKeyFile: DASHSCOPE_KEY_PATH,
      dshBaseUrl: cfg.dshBaseUrl,
      dshAuthToken: cfg.dshAuthToken,
      softReminderMin: cfg.softReminderMin,
      dailyLimitMin: cfg.dailyLimitMin,
      silenceAskSec: cfg.silenceAskSec,
      silenceHangupSec: cfg.silenceHangupSec,
      defaultCity: cfg.defaultCity,
      screenEngine: this.screenEngine,
      getGameStatus: () => this._getGameStatus(cfg),
      log,
      onSidecarTask: (task) => this._runSidecarTask(task, {
        uin,
        callerName,
        originEngine: this.engine,
        cfg,
        isQqNative: true
      }),
      onAudioOut: (pcm24kBuf) => {
        if (this.state !== 'in_call' || !pcm24kBuf?.length) return;
        const p = this.pacatProc || this._spawnPacat();
        if (p?.stdin?.writable) {
          try { p.stdin.write(pcm24kBuf); } catch {}
        }
      },
      onClearOut: () => {
        // 1x 节拍器保证了下游 pacat 缓冲永远 ≤ 40ms，不再重拉第二个 pacat（彻底根除双声轨重叠），
        // 直接往唯一 pacat 写入 40ms 静音平滑收尾即可！
        if (this.state === 'in_call' && this.pacatProc?.stdin?.writable) {
          try { this.pacatProc.stdin.write(Buffer.alloc(48 * 40)); } catch {}
        }
      },
      onHangupRequest: async (reason) => {
        log(`[call-adapter] 收到引擎主动挂断指令 (${reason})`);
        await this._clickHangupActive();
        await this._teardownCall(reason);
      },
      getContext: (qq) => this._getBridgeContext(cfg, qq),
      onSummary: (report) => this._reportCallSummary(cfg, report)
    });

    this._spawnParec();
    // 在宿主机 root 下把 QQ 软渲进程降权 (+15) 并把 PulseAudio / AudioService 提权 (-10)，确保视频软渲绝不抢占语音播放
    execFileAsync('sh', ['-c', 'renice -n -10 $(pgrep -f "pulseaudio.*qq-call|audio\\.mojom\\.AudioService") 2>/dev/null || true; renice -n 15 $(pgrep -f "/opt/QQ/qq --type=zygote --no-zygote-sandbox") 2>/dev/null || true']).catch(() => {});
    await this.qqScreenAdapter.start(this.activeWin?.wid || '', { forceShareWin, captureVideoCall }).catch(() => {});
    try {
      await this.engine.start();
    } catch (err) {
      log(`[call-adapter] 启动通话引擎失败: ${err?.message ?? err}`);
      await this._clickHangupActive();
      await this._teardownCall('engine_start_error');
    }
  }

  async _teardownCall(reason) {
    if (this.state !== 'in_call') return;
    this.state = 'cooldown';
    this.qqScreenAdapter.stop();
    if (this.parecProc) { try { this.parecProc.kill('SIGKILL'); } catch {} this.parecProc = null; }
    if (this.pacatProc) {
      try { this.pacatProc.stdin?.end(); } catch {}
      try { this.pacatProc.kill('SIGTERM'); } catch {}
      this.pacatProc = null;
    }
    await dockerExec('pkill -9 -f "pacat.*ai_mic_sink|parec.*qq_spk" 2>/dev/null || true').catch(() => {});
    const eng = this.engine;
    this.engine = null;
    this.currentCall = null;
    this.activeWin = null;
    if (eng) {
      await eng.stop(reason).catch(() => {});
    }
    await sleep(2500);
    this.state = 'idle';
  }
}

const daemon = new NativeQQCallDaemon();
daemon.start().catch((err) => {
  console.error('[call-adapter] fatal:', err);
  process.exit(1);
});
