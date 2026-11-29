/**
 * video-web-endpoint.mjs — Endpoint B：手机/电脑网页端实时 3D 视频通话服务端（ESM）
 *
 * 架构职责（与 qq-call.service 共用 127.0.0.1:3300，零新增常驻进程）：
 *   1. WebSocket /ws/video 全双工音视频会话：
 *      - 上行二进制帧：浏览器麦克风 16kHz/16bit 单声道 PCM（已开浏览器硬件 AEC） -> RealtimeCallEngine
 *      - 上行 JSON frame：前置/后置摄像头关键帧 JPEG -> 独立纯内存 ScreenVisionEngine（绝不落盘）
 *      - 下行二进制帧：小鲸鲸原声 24kHz/16bit 单声道 PCM -> 浏览器播放并实时共振峰驱动 3D VRM 5 档口型
 *      - 下行 JSON 事件：clear_audio（0ms 瞬间打断闭嘴）/ state（listening·thinking·speaking·idle）/
 *        emotion & action 标签 / user_text / ai_text / snap_now（开口瞬抓镜头）
 *   2. 复用完整 RealtimeCallEngine（原声 TTS、0ms 梗库、查天气/查梗/联网/点歌/游戏旁路、双向记忆写回）
 *   3. 托管 VRM 模型列表与热上传接口（/api/video/avatars），校验 GLB 魔数，支持一键换装任意 .vrm
 */

import fs from 'node:fs';
import path from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';
import { RealtimeCallEngine } from './call-engine.mjs';
import { ScreenVisionEngine } from './screen-vision-engine.mjs';

const AVATARS_DIR = process.env.PET_AVATARS_DIR || '/opt/qq-bridge/assets/avatars';
const LIVE2D_DIR = process.env.PET_LIVE2D_DIR || '/opt/qq-bridge/assets/live2d';
const MAX_VRM_BYTES = 60 * 1024 * 1024; // 60 MB 上限

function listLive2dModels() {
  try {
    fs.mkdirSync(LIVE2D_DIR, { recursive: true });
    const out = [];
    for (const dir of fs.readdirSync(LIVE2D_DIR)) {
      if (dir.startsWith('.')) continue;
      const full = path.join(LIVE2D_DIR, dir);
      if (!fs.statSync(full).isDirectory()) continue;
      const files = fs.readdirSync(full);
      const modelJson = files.find((f) => f.endsWith('.model3.json'));
      if (modelJson) {
        const label = /deepseek|dafeiyu|whale/i.test(dir)
          ? 'DeepSeek-chan · 大肥鱼'
          : (/mao/i.test(dir) ? 'Mao (魔法小猫)' : dir);
        out.push({
          name: dir,
          label,
          url: `/live2d/${encodeURIComponent(dir)}/${encodeURIComponent(modelJson)}`,
        });
      }
    }
    const rank = (n) => (/deepseek|dafeiyu|whale/i.test(n) ? 0 : (/mao/i.test(n) ? 1 : 2));
    return out.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function safeAvatarFilename(raw) {
  const base = path.basename(String(raw || 'avatar.vrm')).replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]/g, '_');
  const name = base.toLowerCase().endsWith('.vrm') ? base : `${base}.vrm`;
  return name.slice(0, 80);
}

function listAvatars() {
  try {
    fs.mkdirSync(AVATARS_DIR, { recursive: true });
    return fs.readdirSync(AVATARS_DIR)
      .filter((f) => f.toLowerCase().endsWith('.vrm') && !f.startsWith('.'))
      .map((f) => {
        const st = fs.statSync(path.join(AVATARS_DIR, f));
        return {
          name: f,
          url: `/avatars/${encodeURIComponent(f)}`,
          sizeMb: Number((st.size / (1024 * 1024)).toFixed(2)),
          updatedAt: st.mtime.toISOString(),
        };
      })
      .sort((a, b) => {
        // 默认优先排 DeepSeek-chan 系列在前
        const aDef = /deepseek/i.test(a.name) ? 0 : 1;
        const bDef = /deepseek/i.test(b.name) ? 0 : 1;
        if (aDef !== bDef) return aDef - bDef;
        return b.updatedAt.localeCompare(a.updatedAt);
      });
  } catch {
    return [];
  }
}

export function attachVideoWebEndpoint(httpServer, {
  getConfig,
  getToken,
  isQqCallBusy = () => false,
  getContext,
  onSummary,
  onSidecarTask,
  getGameStatus,
  dashscopeKeyFile = '/opt/qq-tts/apikey.txt',
  log = console.log,
}) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });
  let activeSession = null; // { ws, engine, vision, callerId, callerName, startedAt }

  const checkAuth = (req, urlObj) => {
    const expected = String(getToken?.() || '').trim();
    if (!expected) return true;
    const provided = String(
      urlObj.searchParams.get('token') ||
      req.headers['x-console-token'] ||
      req.headers['x-screen-token'] ||
      ''
    ).trim();
    return provided === expected;
  };

  const sendJsonWs = (ws, obj) => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify(obj)); } catch {}
    }
  };

  async function teardownActive(reason = 'client_closed') {
    const cur = activeSession;
    if (!cur) return;
    activeSession = null;
    try { cur.vision?.clear('video_call_ended'); } catch {}
    if (cur.engine) {
      try { await cur.engine.stop(reason); } catch {}
    }
  }

  // 挂载 /ws/video upgrade（与其他 upgrade 监听器和平共存）
  httpServer.on('upgrade', (req, socket, head) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    if (urlObj.pathname !== '/ws/video') return;
    if (!checkAuth(req, urlObj)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    log('[video-call] 📹 浏览器视频通话 WS 已连接');
    sendJsonWs(ws, { type: 'hello', avatars: listAvatars(), qqCallBusy: Boolean(isQqCallBusy()) });

    ws.on('message', async (data, isBinary) => {
      // 1. 二进制帧：浏览器麦克风 16kHz PCM16 单声道音频
      if (isBinary) {
        if (activeSession?.ws === ws && activeSession.engine?.active) {
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
          if (buf.length >= 2) activeSession.engine.pushPcm16k(buf);
        }
        return;
      }

      let msg;
      try { msg = JSON.parse(String(data || '')); } catch { return; }
      const type = String(msg?.type || '');

      if (type === 'ping') {
        sendJsonWs(ws, { type: 'pong', ts: Date.now() });
        return;
      }

      if (type === 'start') {
        if (isQqCallBusy()) {
          sendJsonWs(ws, { type: 'error', error: '当前正在进行 QQ 原生通话，请先挂断后再开网页视频通话' });
          return;
        }
        if (activeSession) {
          await teardownActive('replaced_by_new_video_call');
        }

        const cfg = getConfig();
        const callerId = String(msg.callerId || cfg.raw?.ownerQQ || cfg.whitelist?.[0] || 'owner');
        const callerName = String(msg.callerName || '主人').trim() || '主人';
        const vision = new ScreenVisionEngine({
          mode: msg.proactive === false ? 'on_demand' : 'watch_along',
          maxHistory: 3,
          maxFrameAgeMs: 40000,
          watchCooldownMs: 16000,
          watchChangeThresh: 0.08,
          log,
          onRequestFreshFrame: () => sendJsonWs(ws, { type: 'snap_now' }),
        });

        const engine = new RealtimeCallEngine({
          callerId,
          callerName,
          dashscopeKeyFile,
          dshBaseUrl: cfg.dshBaseUrl,
          dshAuthToken: cfg.dshAuthToken,
          softReminderMin: cfg.softReminderMin,
          dailyLimitMin: cfg.dailyLimitMin,
          silenceAskSec: cfg.silenceAskSec,
          silenceHangupSec: cfg.silenceHangupSec,
          defaultCity: cfg.defaultCity,
          screenEngine: vision,
          isVideoCall: true,
          getGameStatus,
          log,
          onAudioOut: (pcm24kBuf) => {
            if (ws.readyState === WebSocket.OPEN && pcm24kBuf?.length) {
              try { ws.send(pcm24kBuf, { binary: true }); } catch {}
            }
          },
          onClearOut: () => {
            sendJsonWs(ws, { type: 'clear_audio' });
          },
          onStateChange: (state, detail = {}) => {
            sendJsonWs(ws, { type: 'state', state, ...detail });
          },
          onClauseCue: (cue) => {
            sendJsonWs(ws, { type: 'clause_cue', ...cue });
          },
          onUserTranscript: (text) => {
            sendJsonWs(ws, { type: 'user_text', text });
          },
          onAiTranscript: (text, meta = {}) => {
            sendJsonWs(ws, { type: 'ai_text', text, emotion: meta.emotion || '', action: meta.action || '' });
          },
          onHangupRequest: async (reason) => {
            sendJsonWs(ws, { type: 'hangup', reason });
            await teardownActive(reason);
          },
          getContext: async (qq) => (getContext ? await getContext(qq) : {}),
          onSummary: async (report) => {
            if (onSummary) await onSummary(report);
          },
          onSidecarTask: async (task) => {
            if (!onSidecarTask) return '';
            return await onSidecarTask(task, { uin: callerId, callerName, engine });
          },
        });

        vision.onWatchCandidate = (cand) => {
          engine.handleWatchAlongCandidate(cand).catch(() => {});
        };
        activeSession = { ws, engine, vision, callerId, callerName, startedAt: Date.now() };
        sendJsonWs(ws, { type: 'started', callerId, callerName });
        log(`[video-call] 📹 已接通网页 3D 视频通话 caller=${callerName}(${callerId})`);
        try {
          await engine.start();
        } catch (err) {
          log(`[video-call] 启动引擎失败: ${err?.message ?? err}`);
          sendJsonWs(ws, { type: 'error', error: String(err?.message ?? err) });
          await teardownActive('start_error');
        }
        return;
      }

      if (type === 'frame') {
        if (activeSession?.ws !== ws || !activeSession.vision) return;
        const b64 = String(msg.data || '');
        if (!b64 || b64.length > 900 * 1024) return;
        const jpeg = Buffer.from(b64, 'base64');
        activeSession.vision.pushFrame(jpeg, {
          source: 'web-camera',
          label: String(msg.label || '对方手机镜头'),
          width: Number(msg.width || 0),
          height: Number(msg.height || 0),
          changeScore: Number(msg.changeScore || 0),
          force: Boolean(msg.force),
        });
        return;
      }

      if (type === 'camera_state') {
        if (activeSession?.ws === ws && !msg.enabled) {
          activeSession.vision?.clear('camera_off');
        }
        return;
      }

      if (type === 'set_proactive') {
        if (activeSession?.ws === ws && activeSession.vision) {
          activeSession.vision.setMode(msg.enabled ? 'watch_along' : 'on_demand', 'video_ui_toggle');
        }
        return;
      }

      if (type === 'text_chat') {
        if (activeSession?.ws === ws && activeSession.engine?.active) {
          const txt = String(msg.text || '').trim();
          if (txt) activeSession.engine.askFromScreenText(txt).catch(() => {});
        }
        return;
      }

      if (type === 'stop') {
        if (activeSession?.ws === ws) {
          log('[video-call] 📹 用户挂断网页视频通话');
          await teardownActive('user_hangup');
          sendJsonWs(ws, { type: 'stopped' });
        }
      }
    });

    const onClose = () => {
      if (activeSession?.ws === ws) {
        log('[video-call] 📹 浏览器连接断开，自动清理视频通话会话');
        teardownActive('ws_closed').catch(() => {});
      }
    };
    ws.on('close', onClose);
    ws.on('error', onClose);
  });

  // 返回 HTTP 路由处理函数供 qq-call-adapter.mjs 挂载
  const handleVideoHttp = async function handleVideoHttp(req, res) {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const p = urlObj.pathname;
    if (!p.startsWith('/api/video/')) return false;

    if (!checkAuth(req, urlObj)) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
      return true;
    }

    if (req.method === 'GET' && p === '/api/video/status') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true,
        active: Boolean(activeSession),
        callerName: activeSession?.callerName || null,
        uptimeSec: activeSession ? Math.round((Date.now() - activeSession.startedAt) / 1000) : 0,
        avatars: listAvatars(),
      }));
      return true;
    }

    if (req.method === 'GET' && p === '/api/video/avatars') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, avatars: listAvatars(), live2d: listLive2dModels() }));
      return true;
    }

    if (req.method === 'POST' && p === '/api/video/avatars/upload') {
      const rawName = decodeURIComponent(String(req.headers['x-avatar-filename'] || urlObj.searchParams.get('name') || 'custom.vrm'));
      const filename = safeAvatarFilename(rawName);
      const chunks = [];
      let total = 0;
      for await (const c of req) {
        total += c.length;
        if (total > MAX_VRM_BYTES) {
          res.writeHead(413, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'VRM 文件不能超过 60 MB' }));
          return true;
        }
        chunks.push(c);
      }
      const buf = Buffer.concat(chunks);
      // 校验 GLB/VRM 二进制魔数 "glTF"
      if (buf.length < 100 || buf.toString('ascii', 0, 4) !== 'glTF') {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: '文件不是合法的 .vrm (GLB) 3D 模型' }));
        return true;
      }
      fs.mkdirSync(AVATARS_DIR, { recursive: true });
      const targetPath = path.join(AVATARS_DIR, filename);
      const tmp = `${targetPath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, targetPath);
      try { fs.rmSync(`${targetPath}.gz`, { force: true }); } catch {}
      log(`[video-call] 👗 已上传自定义 VRM 模型: ${filename} (${(buf.length / 1024 / 1024).toFixed(2)} MB)`);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, filename, url: `/avatars/${encodeURIComponent(filename)}`, avatars: listAvatars() }));
      return true;
    }

    return false;
  };
  handleVideoHttp.getStatus = () => ({
    active: Boolean(activeSession),
    callerName: activeSession?.callerName || null,
    uptimeSec: activeSession ? Math.round((Date.now() - activeSession.startedAt) / 1000) : 0,
  });
  handleVideoHttp.getActiveEngine = () => activeSession?.engine || null;
  return handleVideoHttp;
}
