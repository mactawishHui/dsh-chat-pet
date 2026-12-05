/**
 * bili-live-danmaku.mjs — B 站直播间官方实时弹幕 WebSocket 客户端与房间探测（ESM）
 *
 * 核心能力：
 *   1. 自动探测当前 B 站登录态（/opt/qq-bridge/state/bili-cookies.json）绑定的直播间号（仅脱敏输出，绝不泄漏 Cookie/SESSDATA）
 *   2. 支持连接任意 B 站直播间（支持短号自动解析真实长房间号）
 *   3. 严格按最新 B 站直播协议：WBI 签名拉取 getDanmuInfo + 自动补齐 buvid3 + uid 鉴权包 + 30s 心跳 + Brotli/Zlib 嵌套子包解包 + 断线指数退避重连
 *   4. 内置 bili-firewall.mjs 入站防注入/广告/隐私探针过滤，高危弹幕只记日志、绝不喂给主播语音大脑
 */

import fs from 'node:fs';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { WebSocket } from 'ws';
import { inspectStrangerInput } from './bili-firewall.mjs';

const DEFAULT_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const DEFAULT_COOKIE_FILE = process.env.BILI_COOKIE_FILE || '/opt/qq-bridge/state/bili-cookies.json';

const WBI_MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

function md5Hex(str) {
  return crypto.createHash('md5').update(String(str)).digest('hex');
}

function readBiliCookieMap(cookieFile = DEFAULT_COOKIE_FILE) {
  if (!cookieFile || !fs.existsSync(cookieFile)) {
    return { exists: false, map: {}, header: '', mid: '', hasSess: false };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(cookieFile, 'utf8'));
    const map = {};
    if (Array.isArray(raw?.cookie_info?.cookies)) {
      for (const c of raw.cookie_info.cookies) {
        if (c?.name && c?.value !== undefined) map[String(c.name)] = String(c.value);
      }
    } else if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        if (typeof v === 'string' || typeof v === 'number') map[k] = String(v);
      }
    }
    const header = Object.entries(map).map(([k, v]) => `${k}=${v}`).join('; ');
    return {
      exists: true,
      map,
      header,
      mid: String(map.DedeUserID || ''),
      buvid3: String(map.buvid3 || ''),
      hasSess: Boolean(map.SESSDATA && map.bili_jct),
    };
  } catch {
    return { exists: true, broken: true, map: {}, header: '', mid: '', buvid3: '', hasSess: false };
  }
}

let wbiCache = { mixinKey: '', expiresAt: 0 };
let buvidCache = { buvid3: '', expiresAt: 0 };

async function biliFetchJson(url, { cookieHeader = '', referer = 'https://live.bilibili.com/', timeoutMs = 12000 } = {}) {
  const headers = {
    'user-agent': DEFAULT_UA,
    referer,
    origin: 'https://live.bilibili.com',
  };
  if (cookieHeader) headers.cookie = cookieHeader;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) throw new Error(`Bilibili HTTP ${res.status}: ${text.slice(0, 140)}`);
  if (!json) throw new Error(`Bilibili 响应非 JSON: ${text.slice(0, 140)}`);
  return json;
}

async function ensureBuvid3(cookieInfo) {
  if (cookieInfo?.buvid3) return cookieInfo.buvid3;
  if (buvidCache.buvid3 && Date.now() < buvidCache.expiresAt) return buvidCache.buvid3;
  try {
    const spi = await biliFetchJson('https://api.bilibili.com/x/frontend/finger/spi', {
      cookieHeader: cookieInfo?.header || '',
      referer: 'https://www.bilibili.com/',
    });
    const b3 = String(spi?.data?.b_3 || '').trim();
    if (b3) {
      buvidCache = { buvid3: b3, expiresAt: Date.now() + 6 * 3600 * 1000 };
      return b3;
    }
  } catch {}
  const fallback = `${crypto.randomUUID().toUpperCase()}infoc`;
  buvidCache = { buvid3: fallback, expiresAt: Date.now() + 3600 * 1000 };
  return fallback;
}

async function getWbiMixinKey(cookieHeader = '') {
  if (wbiCache.mixinKey && Date.now() < wbiCache.expiresAt) return wbiCache.mixinKey;
  const nav = await biliFetchJson('https://api.bilibili.com/x/web-interface/nav', {
    cookieHeader,
    referer: 'https://www.bilibili.com/',
  });
  const imgUrl = nav?.data?.wbi_img?.img_url || '';
  const subUrl = nav?.data?.wbi_img?.sub_url || '';
  const imgKey = imgUrl.split('/').pop()?.split('.')[0] || '';
  const subKey = subUrl.split('/').pop()?.split('.')[0] || '';
  if (!imgKey || !subKey) throw new Error('无法获取 B 站 WBI 签名密钥');
  const raw = imgKey + subKey;
  const mixinKey = WBI_MIXIN_TAB.map((n) => raw[n] || '').join('').slice(0, 32);
  wbiCache = { mixinKey, expiresAt: Date.now() + 25 * 60 * 1000 };
  return mixinKey;
}

async function signWbiQuery(params = {}, cookieHeader = '') {
  const mixinKey = await getWbiMixinKey(cookieHeader);
  const wts = Math.floor(Date.now() / 1000);
  const merged = { ...params, wts };
  const cleanRe = /[!'()*]/g;
  const qs = Object.keys(merged)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(merged[k]).replace(cleanRe, ''))}`)
    .join('&');
  return `${qs}&w_rid=${md5Hex(qs + mixinKey)}`;
}

/**
 * 探测当前已登录 B 站账号是否已开通直播间（脱敏返回，绝不暴露凭据）
 */
export async function lookupOwnLiveRoom(cookieFile = DEFAULT_COOKIE_FILE) {
  const c = readBiliCookieMap(cookieFile);
  if (!c.exists || !c.hasSess || !c.mid) {
    return {
      ok: true,
      loggedIn: false,
      hasRoom: false,
      roomId: 0,
      liveStatus: 0,
      title: '',
      activateUrl: 'https://link.bilibili.com/p/center/index#/my-room/start-live',
    };
  }
  try {
    const j = await biliFetchJson(
      `https://api.live.bilibili.com/room/v1/Room/getRoomInfoOld?mid=${encodeURIComponent(c.mid)}`,
      { cookieHeader: c.header }
    );
    const d = j?.data || {};
    const roomId = Number(d.roomid || 0);
    const hasRoom = Number(d.roomStatus) === 1 && roomId > 0;
    return {
      ok: true,
      loggedIn: true,
      hasRoom,
      roomId,
      liveStatus: Number(d.liveStatus || 0),
      title: String(d.title || ''),
      url: hasRoom ? `https://live.bilibili.com/${roomId}` : '',
      activateUrl: 'https://link.bilibili.com/p/center/index#/my-room/start-live',
    };
  } catch (err) {
    return {
      ok: false,
      loggedIn: true,
      hasRoom: false,
      roomId: 0,
      error: String(err?.message ?? err),
      activateUrl: 'https://link.bilibili.com/p/center/index#/my-room/start-live',
    };
  }
}

/**
 * 解析任意短号/长号 B 站直播间信息
 */
export async function resolveLiveRoom(rawRoomId, cookieFile = DEFAULT_COOKIE_FILE) {
  const cleanId = String(rawRoomId || '').replace(/[^\d]/g, '').trim();
  if (!cleanId || !/^\d{1,12}$/.test(cleanId)) {
    throw new Error('请输入有效的数字 B 站直播间号');
  }
  const c = readBiliCookieMap(cookieFile);
  const initRes = await biliFetchJson(
    `https://api.live.bilibili.com/room/v1/Room/room_init?id=${cleanId}`,
    { cookieHeader: c.header }
  );
  if (initRes?.code !== 0 || !initRes?.data?.room_id) {
    throw new Error(initRes?.message || `未找到直播间 ${cleanId}`);
  }
  const realRoomId = Number(initRes.data.room_id);
  const shortId = Number(initRes.data.short_id || 0);
  const anchorUid = Number(initRes.data.uid || 0);
  let title = '';
  let areaName = '';
  let online = 0;
  let liveStatus = Number(initRes.data.live_status || 0);
  let uname = '';
  try {
    const infoRes = await biliFetchJson(
      `https://api.live.bilibili.com/room/v1/Room/get_info?room_id=${realRoomId}`,
      { cookieHeader: c.header }
    );
    const d = infoRes?.data || {};
    title = String(d.title || '');
    areaName = [d.parent_area_name, d.area_name].filter(Boolean).join(' · ');
    online = Number(d.online || 0);
    liveStatus = Number(d.live_status ?? liveStatus);
  } catch {}
  try {
    if (anchorUid > 0) {
      const anchorRes = await biliFetchJson(
        `https://api.live.bilibili.com/live_user/v1/Master/info?uid=${anchorUid}`,
        { cookieHeader: c.header }
      );
      uname = String(anchorRes?.data?.info?.uname || '');
    }
  } catch {}
  return {
    ok: true,
    roomId: realRoomId,
    shortId,
    anchorUid,
    uname,
    title,
    areaName,
    online,
    liveStatus,
    url: `https://live.bilibili.com/${realRoomId}`,
  };
}

// ── B 站直播二进制协议封包与递归解包 ──

const HEADER_LEN = 16;

export function packLivePacket(op, body, ver = 1, seq = 1) {
  const payload = Buffer.isBuffer(body)
    ? body
    : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  const buf = Buffer.allocUnsafe(HEADER_LEN + payload.length);
  buf.writeUInt32BE(HEADER_LEN + payload.length, 0);
  buf.writeUInt16BE(HEADER_LEN, 4);
  buf.writeUInt16BE(ver, 6);
  buf.writeUInt32BE(op, 8);
  buf.writeUInt32BE(seq, 12);
  payload.copy(buf, HEADER_LEN);
  return buf;
}

export function unpackLivePackets(buf, out = []) {
  if (!Buffer.isBuffer(buf) || buf.length < HEADER_LEN) return out;
  let offset = 0;
  while (offset + HEADER_LEN <= buf.length) {
    const packetLen = buf.readUInt32BE(offset);
    const headerLen = buf.readUInt16BE(offset + 4);
    const ver = buf.readUInt16BE(offset + 6);
    const op = buf.readUInt32BE(offset + 8);
    const seq = buf.readUInt32BE(offset + 12);
    if (packetLen < headerLen || headerLen < HEADER_LEN || offset + packetLen > buf.length) break;
    const body = buf.subarray(offset + headerLen, offset + packetLen);
    offset += packetLen;

    if (op === 5) {
      if (ver === 3) {
        try {
          const decompressed = zlib.brotliDecompressSync(body);
          unpackLivePackets(decompressed, out);
        } catch {}
      } else if (ver === 2) {
        try {
          const decompressed = zlib.inflateSync(body);
          unpackLivePackets(decompressed, out);
        } catch {}
      } else {
        try {
          out.push({ op, ver, seq, data: JSON.parse(body.toString('utf8')) });
        } catch {}
      }
    } else if (op === 3) {
      const popularity = body.length >= 4 ? body.readUInt32BE(0) : 0;
      out.push({ op, ver, seq, popularity });
    } else if (op === 8) {
      let data = {};
      try { data = JSON.parse(body.toString('utf8')); } catch {}
      out.push({ op, ver, seq, data });
    }
  }
  return out;
}

function normalizeLiveCmd(payload) {
  const cmdRaw = String(payload?.cmd || '');
  const cmd = cmdRaw.split(':')[0];
  const ts = Date.now();
  const id = `${ts}-${crypto.randomBytes(3).toString('hex')}`;

  if (cmd === 'DANMU_MSG') {
    const info = Array.isArray(payload?.info) ? payload.info : [];
    const text = String(info[1] || '').trim();
    const userArr = Array.isArray(info[2]) ? info[2] : [];
    const medalArr = Array.isArray(info[3]) ? info[3] : [];
    const uid = Number(userArr[0] || 0);
    const uname = String(userArr[1] || '观众').trim() || '观众';
    if (!text) return null;
    const check = inspectStrangerInput(text);
    return {
      kind: 'danmaku',
      id,
      uid,
      uname,
      text: check.sanitizedText || text.slice(0, 200),
      medal: String(medalArr[1] || ''),
      medalLevel: Number(medalArr[0] || 0),
      safe: check.safe,
      blocked: !check.safe,
      riskLevel: check.riskLevel,
      flags: check.flags,
      ts,
    };
  }

  if (cmd === 'SEND_GIFT') {
    const d = payload?.data || {};
    const uname = String(d.uname || '观众').trim();
    const giftName = String(d.giftName || d.gift_name || '礼物').trim();
    const num = Number(d.num || 1);
    const totalCoin = Number(d.total_coin || d.price * num || 0);
    const coinType = String(d.coin_type || 'silver');
    return {
      kind: 'gift',
      id,
      uid: Number(d.uid || 0),
      uname,
      giftName,
      num,
      coinType,
      isPaid: coinType === 'gold',
      yuan: coinType === 'gold' ? Number((totalCoin / 1000).toFixed(2)) : 0,
      ts,
    };
  }

  if (cmd === 'COMBO_SEND') {
    const d = payload?.data || {};
    return {
      kind: 'gift',
      id,
      uid: Number(d.uid || 0),
      uname: String(d.uname || '观众').trim(),
      giftName: String(d.gift_name || '连击礼物').trim(),
      num: Number(d.combo_num || d.batch_combo_num || 1),
      coinType: 'gold',
      isPaid: true,
      yuan: Number((Number(d.combo_total_coin || 0) / 1000).toFixed(2)),
      ts,
    };
  }

  if (cmd === 'SUPER_CHAT_MESSAGE') {
    const d = payload?.data || {};
    const uname = String(d.user_info?.uname || '观众').trim();
    const text = String(d.message || '').trim();
    const price = Number(d.price || 0);
    const check = inspectStrangerInput(text);
    return {
      kind: 'sc',
      id,
      uid: Number(d.uid || 0),
      uname,
      text: check.sanitizedText || text.slice(0, 240),
      price,
      safe: check.safe,
      blocked: !check.safe,
      riskLevel: check.riskLevel,
      flags: check.flags,
      ts,
    };
  }

  if (cmd === 'GUARD_BUY') {
    const d = payload?.data || {};
    return {
      kind: 'guard',
      id,
      uid: Number(d.uid || 0),
      uname: String(d.username || '舰长大人').trim(),
      guardName: String(d.gift_name || '舰长').trim(),
      num: Number(d.num || 1),
      yuan: Number((Number(d.price || 0) / 1000).toFixed(2)),
      ts,
    };
  }

  if (cmd === 'INTERACT_WORD') {
    const d = payload?.data || {};
    const msgType = Number(d.msg_type || 1);
    const uname = String(d.uname || '').trim();
    if (!uname || uname.includes('***')) return null;
    if (msgType === 2) {
      return { kind: 'follow', id, uid: Number(d.uid || 0), uname, ts };
    }
    return { kind: 'enter', id, uid: Number(d.uid || 0), uname, ts };
  }

  if (cmd === 'WATCHED_CHANGE') {
    return { kind: 'stats', watched: Number(payload?.data?.num || 0), ts };
  }
  if (cmd === 'ONLINE_RANK_COUNT') {
    return { kind: 'stats', online: Number(payload?.data?.count || 0), ts };
  }
  if (cmd === 'LIVE') {
    return { kind: 'room_live', liveStatus: 1, ts };
  }
  if (cmd === 'PREPARING') {
    return { kind: 'room_live', liveStatus: 0, ts };
  }
  return null;
}

export class BiliLiveDanmakuClient {
  constructor({
    roomId,
    cookieFile = DEFAULT_COOKIE_FILE,
    onEvent = () => {},
    onStatus = () => {},
    log = console.log,
  } = {}) {
    this.inputRoomId = roomId;
    this.cookieFile = cookieFile;
    this.onEvent = onEvent;
    this.onStatus = onStatus;
    this.log = log;

    this.roomInfo = null;
    this.ws = null;
    this.hbTimer = null;
    this.reconnectTimer = null;
    this.stopped = false;
    this.connected = false;
    this.reconnectAttempt = 0;
    this.stats = { popularity: 0, watched: 0, online: 0, danmakuCount: 0, giftCount: 0 };
    this._lastEnterEmitAt = 0;
  }

  async connect() {
    this.stopped = false;
    this.roomInfo = await resolveLiveRoom(this.inputRoomId, this.cookieFile);
    await this._openSocket();
    return this.roomInfo;
  }

  async _openSocket() {
    if (this.stopped || !this.roomInfo) return;
    this._clearTimers();
    const realRoomId = this.roomInfo.roomId;
    const c = readBiliCookieMap(this.cookieFile);
    const buvid3 = await ensureBuvid3(c);
    const cookieHeader = c.header
      ? (c.buvid3 ? c.header : `${c.header}; buvid3=${buvid3}`)
      : `buvid3=${buvid3}`;
    const qs = await signWbiQuery({ id: realRoomId, type: 0 }, cookieHeader);
    const danmuInfo = await biliFetchJson(
      `https://api.live.bilibili.com/xlive/web-room/v1/index/getDanmuInfo?${qs}`,
      { cookieHeader }
    );
    if (danmuInfo?.code !== 0 || !danmuInfo?.data?.token) {
      throw new Error(`getDanmuInfo 失败 (code=${danmuInfo?.code}): ${danmuInfo?.message || '未知错误'}`);
    }
    const token = String(danmuInfo.data.token);
    const hosts = Array.isArray(danmuInfo.data.host_list) && danmuInfo.data.host_list.length
      ? danmuInfo.data.host_list
      : [{ host: 'broadcastlv.chat.bilibili.com', wss_port: 443 }];
    const picked = hosts[this.reconnectAttempt % hosts.length];
    const wsUrl = `wss://${picked.host}:${picked.wss_port || 443}/sub`;

    this.log(`[bili-live] 📡 连接 B 站弹幕服务器: room=${realRoomId} (${this.roomInfo.uname || '主播'}) → ${wsUrl}`);
    this.onStatus({ state: 'connecting', roomInfo: this.roomInfo, stats: this.stats });

    await new Promise((resolve, reject) => {
      let settled = false;
      const ws = new WebSocket(wsUrl, {
        headers: {
          'User-Agent': DEFAULT_UA,
          Origin: 'https://live.bilibili.com',
        },
        handshakeTimeout: 10000,
      });
      this.ws = ws;

      const failOnce = (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      ws.on('open', () => {
        const authBody = {
          uid: c.mid ? Number(c.mid) : 0,
          roomid: realRoomId,
          protover: 3,
          buvid: buvid3,
          platform: 'web',
          type: 2,
          key: token,
        };
        ws.send(packLivePacket(7, authBody, 1, 1));
        this.hbTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            try { ws.send(packLivePacket(2, '[object Object]', 1, 1)); } catch {}
          }
        }, 30000);
        this.hbTimer.unref?.();
      });

      ws.on('message', (raw) => {
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        const pkts = unpackLivePackets(buf);
        for (const pkt of pkts) {
          if (pkt.op === 8) {
            const ok = Number(pkt.data?.code ?? 0) === 0;
            if (!ok) {
              failOnce(new Error(`弹幕服务器鉴权失败: ${JSON.stringify(pkt.data)}`));
              try { ws.close(); } catch {}
              return;
            }
            this.connected = true;
            this.reconnectAttempt = 0;
            this.log(`[bili-live] ✅ 已接入直播间 ${realRoomId} 实时弹幕流`);
            this.onStatus({ state: 'connected', roomInfo: this.roomInfo, stats: this.stats });
            try { ws.send(packLivePacket(2, '[object Object]', 1, 1)); } catch {}
            if (!settled) {
              settled = true;
              resolve(true);
            }
          } else if (pkt.op === 3) {
            if (pkt.popularity > 0) {
              this.stats.popularity = pkt.popularity;
              this.onEvent({ kind: 'stats', ...this.stats, ts: Date.now() });
            }
          } else if (pkt.op === 5 && pkt.data) {
            const ev = normalizeLiveCmd(pkt.data);
            if (!ev) continue;
            if (ev.kind === 'enter') {
              // 进房事件限流，防止大房间刷屏
              const now = Date.now();
              if (now - this._lastEnterEmitAt < 4500) continue;
              this._lastEnterEmitAt = now;
            }
            if (ev.kind === 'danmaku') this.stats.danmakuCount += 1;
            if (ev.kind === 'gift' || ev.kind === 'sc' || ev.kind === 'guard') this.stats.giftCount += 1;
            if (ev.kind === 'stats') {
              if (ev.watched) this.stats.watched = ev.watched;
              if (ev.online) this.stats.online = ev.online;
              this.onEvent({ kind: 'stats', ...this.stats, ts: ev.ts });
              continue;
            }
            if (ev.kind === 'room_live') {
              if (this.roomInfo) this.roomInfo.liveStatus = ev.liveStatus;
              this.onStatus({ state: 'connected', roomInfo: this.roomInfo, stats: this.stats });
            }
            this.onEvent(ev);
          }
        }
      });

      ws.on('error', (err) => {
        this.log(`[bili-live] ⚠️ 弹幕 WS 错误: ${err?.message ?? err}`);
        failOnce(err);
      });

      ws.on('close', (code) => {
        this._clearTimers();
        const wasConnected = this.connected;
        this.connected = false;
        if (this.ws === ws) this.ws = null;
        if (!settled) {
          failOnce(new Error(`弹幕连接提前关闭 (code=${code})`));
        }
        if (this.stopped) return;
        this.onStatus({ state: 'reconnecting', roomInfo: this.roomInfo, stats: this.stats });
        const delayMs = Math.min(15000, 2000 * Math.pow(2, Math.min(3, this.reconnectAttempt)));
        this.reconnectAttempt += 1;
        if (wasConnected) {
          this.log(`[bili-live] 🔄 直播间 ${realRoomId} 弹幕流断开 (code=${code})，${Math.round(delayMs / 1000)}s 后自动重连…`);
        }
        this.reconnectTimer = setTimeout(() => {
          this._openSocket().catch((err) => {
            this.log(`[bili-live] 重连失败: ${err?.message ?? err}`);
          });
        }, delayMs);
        this.reconnectTimer.unref?.();
      });
    });
  }

  _clearTimers() {
    if (this.hbTimer) { clearInterval(this.hbTimer); this.hbTimer = null; }
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
  }

  getStatus() {
    return {
      connected: this.connected,
      roomInfo: this.roomInfo,
      stats: { ...this.stats },
    };
  }

  stop() {
    this.stopped = true;
    this.connected = false;
    this._clearTimers();
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.onStatus({ state: 'disconnected', roomInfo: this.roomInfo, stats: this.stats });
  }
}
