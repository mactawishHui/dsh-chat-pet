/**
 * bili-client.mjs — B 站官方接口与 biliup 投稿封装（ESM，零第三方依赖）
 *
 * 凭据安全原则：
 *   - 仅从本机受保护文件读取 Cookie（默认 /opt/qq-bridge/state/bili-cookies.json，建议 chmod 600）；
 *   - 绝不存储明文手机号或密码，统一推荐通过 `biliup -u <cookiePath> login` 扫码登录获取；
 *   - 所有对外返回状态均脱敏，绝不回传 SESSDATA / bili_jct / access_token 原文。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const DEFAULT_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

// Bilibili TV 端官方公开扫码登录签名参数（与 biliup-rs 一致，仅用于生成官方扫码二维码与换取 0600 Cookie）
const TV_APPKEY = '4409e2ce8ffd12b8';
const TV_APPSEC = '59b43e04ad6965f34319062b478f83dd';

function signAppParams(params) {
  const qs = Object.keys(params)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(params[k]))}`)
    .join('&');
  return `${qs}&sign=${md5Hex(qs + TV_APPSEC)}`;
}

// Bilibili 官方 WBI mixin key 置换表
const WBI_MIXIN_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35,
  27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4,
  22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

function md5Hex(str) {
  return crypto.createHash('md5').update(String(str)).digest('hex');
}

function getMixinKey(orig) {
  return WBI_MIXIN_TAB.map((n) => orig[n] || '').join('').slice(0, 32);
}

/**
 * 将简介文本与点歌观众列表（[{ name, uid }]）构建为 B 站官方 desc_v2 富文本结构，
 * 以便新视频简介里对点歌人实现真正可点击的蓝色 @ 艾特并触发系统「@我的」通知。
 */
export function buildBiliDescV2(desc = '', mentions = []) {
  const text = String(desc || '');
  const cleanMentions = (Array.isArray(mentions) ? mentions : [])
    .map((m) => ({
      name: String(m?.name || '').replace(/^@+/, '').trim(),
      uid: String(m?.uid || '').trim(),
    }))
    .filter((m) => m.name && /^\d+$/.test(m.uid));
  if (!text || !cleanMentions.length) return null;

  // 查找文本中所有匹配的 "@昵称"（或裸昵称），按出现顺序拆分为 type=1 普通文本 + type=2 艾特节点
  const hits = [];
  for (const m of cleanMentions) {
    const withAt = `@${m.name}`;
    let pos = text.indexOf(withAt);
    let len = withAt.length;
    if (pos < 0) {
      pos = text.indexOf(m.name);
      len = m.name.length;
    }
    if (pos >= 0) hits.push({ start: pos, end: pos + len, name: m.name, uid: m.uid });
  }
  if (!hits.length) return null;
  hits.sort((a, b) => a.start - b.start);

  const nodes = [];
  let cursor = 0;
  for (const h of hits) {
    if (h.start < cursor) continue;
    if (h.start > cursor) {
      nodes.push({ raw_text: text.slice(cursor, h.start), type: 1, biz_id: '' });
    }
    nodes.push({ raw_text: h.name, type: 2, biz_id: String(h.uid) });
    cursor = h.end;
  }
  if (cursor < text.length) {
    nodes.push({ raw_text: text.slice(cursor), type: 1, biz_id: '' });
  }
  return nodes;
}

function resolveBiliupBin(explicit = '') {
  if (explicit && fs.existsSync(explicit)) return explicit;
  const home = process.env.HOME || '';
  const candidates = [
    process.env.BILIUP_BIN || '',
    '/usr/local/bin/biliup',
    '/opt/biliup/biliup',
    path.join(home, '.local/bin/biliup'),
    'biliup',
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === 'biliup' || fs.existsSync(c)) return c;
  }
  return 'biliup';
}

function runCmd(bin, args, { timeoutMs = 600000, onLine = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch {}
      reject(new Error(`${path.basename(bin)} 执行超时 (${Math.round(timeoutMs / 1000)}s)`));
    }, timeoutMs);

    const feed = (chunk, isErr) => {
      const s = chunk.toString();
      if (isErr) stderr += s;
      else stdout += s;
      if (onLine) {
        for (const ln of s.split(/\r?\n/)) {
          if (ln.trim()) onLine(ln);
        }
      }
    };
    child.stdout.on('data', (d) => feed(d, false));
    child.stderr.on('data', (d) => feed(d, true));
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${path.basename(bin)} exited ${code}: ${(stderr || stdout).trim().slice(-400)}`));
    });
  });
}

export class BiliClient {
  constructor({
    cookieFile = process.env.BILI_COOKIE_FILE || '/opt/qq-bridge/state/bili-cookies.json',
    biliupBin = '',
    log = console.error,
  } = {}) {
    this.cookieFile = cookieFile;
    this.biliupBin = resolveBiliupBin(biliupBin);
    this.log = log;
    this._wbiCache = { mixinKey: '', expiresAt: 0 };
  }

  /** 解析 biliup cookies.json 或扁平键值 JSON，绝不对外暴露原始凭据。 */
  readCookies() {
    if (!this.cookieFile || !fs.existsSync(this.cookieFile)) {
      return { exists: false, map: {}, header: '', csrf: '', mid: '' };
    }
    try {
      const raw = JSON.parse(fs.readFileSync(this.cookieFile, 'utf8'));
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
        csrf: map.bili_jct || '',
        mid: map.DedeUserID || '',
        hasSess: Boolean(map.SESSDATA && map.bili_jct),
        hasToken: Boolean(raw?.token_info?.access_token),
      };
    } catch {
      return { exists: true, broken: true, map: {}, header: '', csrf: '', mid: '', hasSess: false };
    }
  }

  getCookieSummary() {
    const c = this.readCookies();
    let mtime = null;
    try { if (c.exists) mtime = fs.statSync(this.cookieFile).mtime.toISOString(); } catch {}
    return {
      cookieFile: this.cookieFile,
      exists: c.exists,
      broken: Boolean(c.broken),
      hasSess: Boolean(c.hasSess),
      hasToken: Boolean(c.hasToken),
      mid: c.mid || '',
      updatedAt: mtime,
      biliupBin: this.biliupBin,
    };
  }

  async _fetchJson(url, { method = 'GET', body = null, headers = {}, timeoutMs = 15000 } = {}) {
    const c = this.readCookies();
    if (!c.hasSess) throw new Error('未检测到有效的 B 站登录凭据（请先运行 biliup login 扫码登录）');
    const h = {
      'user-agent': DEFAULT_UA,
      referer: 'https://www.bilibili.com/',
      origin: 'https://www.bilibili.com',
      cookie: c.header,
      ...headers,
    };
    const res = await fetch(url, {
      method,
      headers: h,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!res.ok) throw new Error(`Bilibili HTTP ${res.status}: ${text.slice(0, 160)}`);
    if (!json) throw new Error(`Bilibili 响应非 JSON: ${text.slice(0, 160)}`);
    return json;
  }

  async _getWbiMixinKey() {
    if (this._wbiCache.mixinKey && Date.now() < this._wbiCache.expiresAt) {
      return this._wbiCache.mixinKey;
    }
    const nav = await this._fetchJson('https://api.bilibili.com/x/web-interface/nav');
    const imgUrl = nav?.data?.wbi_img?.img_url || '';
    const subUrl = nav?.data?.wbi_img?.sub_url || '';
    const imgKey = imgUrl.split('/').pop()?.split('.')[0] || '';
    const subKey = subUrl.split('/').pop()?.split('.')[0] || '';
    if (!imgKey || !subKey) throw new Error('无法获取 B 站 WBI 签名密钥');
    const mixinKey = getMixinKey(imgKey + subKey);
    this._wbiCache = { mixinKey, expiresAt: Date.now() + 25 * 60 * 1000 };
    return mixinKey;
  }

  async _signWbi(params = {}) {
    const mixinKey = await this._getWbiMixinKey();
    const wts = Math.floor(Date.now() / 1000);
    const merged = { ...params, wts };
    const cleanRe = /[!'()*]/g;
    const qs = Object.keys(merged)
      .sort()
      .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(merged[k]).replace(cleanRe, ''))}`)
      .join('&');
    const wRid = md5Hex(qs + mixinKey);
    return `${qs}&w_rid=${wRid}`;
  }

  /** 查询当前已登录 B 站账号的基本信息与粉丝数 */
  async getAccountProfile() {
    const nav = await this._fetchJson('https://api.bilibili.com/x/web-interface/nav');
    if (nav.code !== 0 || !nav.data?.isLogin) {
      return { loggedIn: false, message: nav.message || '未登录或 Cookie 已过期' };
    }
    const d = nav.data;
    const mid = String(d.mid || '');
    let follower = 0;
    let following = 0;
    let sign = '';
    try {
      const stat = await this._fetchJson(`https://api.bilibili.com/x/relation/stat?vmid=${mid}`);
      follower = Number(stat?.data?.follower) || 0;
      following = Number(stat?.data?.following) || 0;
    } catch {}
    try {
      const card = await this._fetchJson(`https://api.bilibili.com/x/web-interface/card?mid=${mid}`);
      sign = String(card?.data?.card?.sign || '');
    } catch {}
    return {
      loggedIn: true,
      mid,
      uname: String(d.uname || ''),
      face: String(d.face || ''),
      level: Number(d.level_info?.current_level) || 0,
      follower,
      following,
      sign,
    };
  }

  /** 更新当前已登录账号的 B 站公开简介（上限 70 字） */
  async updateAccountBio(userSign = '') {
    const c = this.readCookies();
    if (!c.csrf) throw new Error('缺少 bili_jct (CSRF Token)');
    const clean = String(userSign || '').trim().slice(0, 70);
    const form = new URLSearchParams({
      user_sign: clean,
      jsonp: 'jsonp',
      csrf: c.csrf,
    });
    const res = await this._fetchJson('https://api.bilibili.com/x/member/web/sign/update', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        referer: 'https://account.bilibili.com/account/setting',
        origin: 'https://account.bilibili.com',
      },
      body: form.toString(),
    });
    if (res.code !== 0) throw new Error(res.message || `更新简介失败(${res.code})`);
    return { ok: true, sign: clean };
  }

  /** 申请 B 站官方 TV 扫码登录二维码（与 biliup-cli cookies.json 格式 100% 兼容） */
  async startTvQrLogin() {
    const body = signAppParams({
      appkey: TV_APPKEY,
      local_id: '0',
      ts: Math.floor(Date.now() / 1000),
    });
    const res = await fetch('https://passport.bilibili.com/x/passport-tv-login/qrcode/auth_code', {
      method: 'POST',
      headers: {
        'user-agent': DEFAULT_UA,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body,
      signal: AbortSignal.timeout(15000),
    });
    const json = await res.json();
    if (json.code !== 0 || !json.data?.url || !json.data?.auth_code) {
      throw new Error(json.message || `申请扫码登录失败(${json.code})`);
    }
    return {
      url: String(json.data.url),
      authCode: String(json.data.auth_code),
      createdAt: Date.now(),
    };
  }

  /** 轮询 B 站官方 TV 扫码结果；确认登录后自动以 0600 权限写入 cookieFile（biliup 兼容格式） */
  async pollTvQrLogin(authCode) {
    const body = signAppParams({
      appkey: TV_APPKEY,
      auth_code: String(authCode || ''),
      local_id: '0',
      ts: Math.floor(Date.now() / 1000),
    });
    const res = await fetch('https://passport.bilibili.com/x/passport-tv-login/qrcode/poll', {
      method: 'POST',
      headers: {
        'user-agent': DEFAULT_UA,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body,
      signal: AbortSignal.timeout(15000),
    });
    const json = await res.json();
    // 86039: 未确认 / 86090: 已扫码待确认 / 86038: 二维码过期 / 0: 成功
    if (json.code === 86039) return { status: 'waiting', message: '等待手机 B 站 App 扫码' };
    if (json.code === 86090) return { status: 'scanned', message: '已扫码，请在手机上点击确认登录' };
    if (json.code === 86038) return { status: 'expired', message: '二维码已过期，请重新生成' };
    if (json.code !== 0 || !json.data?.cookie_info) {
      return { status: 'error', code: json.code, message: json.message || `扫码状态异常(${json.code})` };
    }
    const payload = {
      cookie_info: json.data.cookie_info,
      sso: json.data.sso || [
        'https://passport.bilibili.com/api/v2/sso',
        'https://passport.biligame.com/api/v2/sso',
        'https://passport.bigfunapp.cn/api/v2/sso',
      ],
      token_info: json.data.token_info || {},
      platform: 'BiliTV',
    };
    fs.mkdirSync(path.dirname(path.resolve(this.cookieFile)), { recursive: true });
    const tmp = `${this.cookieFile}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, this.cookieFile);
    try { fs.chmodSync(this.cookieFile, 0o600); } catch {}
    const mid = String(json.data.mid || json.data.token_info?.mid || '');
    return { status: 'success', mid, message: '登录成功，凭据已安全保存(0600)' };
  }

  /** 调用 biliup 刷新并校验登录态 */
  async renewLogin() {
    if (!fs.existsSync(this.cookieFile)) {
      throw new Error(`Cookie 文件不存在: ${this.cookieFile}`);
    }
    const { stdout, stderr } = await runCmd(this.biliupBin, ['-u', this.cookieFile, 'renew'], { timeoutMs: 45000 });
    return { ok: true, output: (stdout + '\n' + stderr).trim().slice(-400) };
  }

  /** 通过 biliup-cli 投稿视频（支持 16:9 封面、分区、标签、简介、动态、定时发布 dtime 与透明 AI 声明扩展字段） */
  async uploadVideo({
    video,
    cover = '',
    title,
    desc = '',
    descV2 = null,
    dynamic = '',
    tags = [],
    tid = 31,
    copyright = 1,
    isAiGenerated = true,
    dtime = 0,
    submit = 'client',
    line = '',
    onProgress = null,
  }) {
    if (!fs.existsSync(this.cookieFile)) {
      throw new Error(`未找到 B 站登录凭据 ${this.cookieFile}，请先扫码登录`);
    }
    if (!video || !fs.existsSync(video)) {
      throw new Error(`视频文件不存在: ${video}`);
    }
    const cleanTitle = String(title || '').trim().slice(0, 80);
    if (!cleanTitle) throw new Error('视频标题不能为空');

    const dtimeSec = Math.floor(Number(dtime) || 0);
    if (dtimeSec > 0) {
      const minAllowed = Math.floor(Date.now() / 1000) + 4 * 3600 + 180;
      if (dtimeSec < minAllowed) {
        throw new Error(`定时发布时间 dtime=${dtimeSec} 距离当前不足 4 小时 3 分钟（B 站硬性要求 >4 小时）`);
      }
    }

    const tagStr = (Array.isArray(tags) ? tags : String(tags || '').split(/[,，]/))
      .map((t) => String(t || '').trim())
      .filter(Boolean)
      .slice(0, 10)
      .join(',');

    const args = [
      '-u', this.cookieFile,
      'upload',
      '--submit', submit,
      '--copyright', String(copyright),
      '--tid', String(tid),
      '--title', cleanTitle,
      '--desc', String(desc || '').slice(0, 1800),
      '--tag', tagStr || '翻唱,小鲸鲸',
    ];
    if (dtimeSec > 0) args.push('--dtime', String(dtimeSec));
    if (line) args.push('--line', line);
    if (cover && fs.existsSync(cover)) args.push('--cover', cover);
    if (dynamic) args.push('--dynamic', String(dynamic).slice(0, 230));
    if (isAiGenerated) {
      // B 站创作者声明扩展字段（desc_v2 仅在投稿后兜底尝试，避免低粉账号因 desc_v2 type=2 触发 21010 拦截投稿）
      args.push('--extra-fields', JSON.stringify({ is_ai_generated: 1 }));
    }
    args.push(video);

    this.log(`[bili-client] ⬆️ 开始投稿《${cleanTitle}》(${path.basename(video)})${dtimeSec > 0 ? ` [定时发布 dtime=${dtimeSec}]` : ''}…`);
    const { stdout, stderr } = await runCmd(this.biliupBin, args, {
      timeoutMs: 1800000,
      onLine: (ln) => {
        if (onProgress) onProgress(ln);
      },
    });
    const combined = `${stdout}\n${stderr}`;
    const bvid = combined.match(/BV[0-9A-Za-z]{10}/)?.[0] || '';
    const aid = combined.match(/"aid"\s*:\s*(\d+)/)?.[1] || '';
    return {
      ok: true,
      bvid,
      aid: aid ? Number(aid) : 0,
      dtime: dtimeSec,
      output: combined.trim().slice(-600),
    };
  }

  /** 查询创作者中心稿件状态（区分已公开开放浏览 / 定时发布等待中 / 转码审核中 / 已被用户撤回删除） */
  async getCreatorArchiveStatus(bvid) {
    if (!bvid) return { status: 'unknown', code: -1 };
    // 1. 先查公开详情接口：若能公开访问且 owner 匹配，说明已经正式放出！
    try {
      const pub = await this.getVideoStats(bvid);
      if (pub?.aid > 0) {
        return { status: 'live', aid: pub.aid, ownerMid: pub.ownerMid, title: pub.title, stats: pub };
      }
    } catch {}
    // 2. 查创作者中心内部接口
    try {
      const view = await this._fetchJson(
        `https://member.bilibili.com/x/vupre/web/archive/view?bvid=${encodeURIComponent(bvid)}`,
        { headers: { referer: 'https://member.bilibili.com/', origin: 'https://member.bilibili.com' } }
      );
      if (view?.code === 0 && view?.data?.archive) {
        const arc = view.data.archive;
        const state = Number(arc.state);
        const stateDesc = String(arc.state_desc || '');
        const dtime = Number(arc.dtime) || 0;
        if (state === -100 || /删除/.test(stateDesc)) {
          return { status: 'cancelled', aid: Number(arc.aid) || 0, state, stateDesc };
        }
        if (state === 0 && (!dtime || dtime <= Math.floor(Date.now() / 1000))) {
          return { status: 'live', aid: Number(arc.aid) || 0, state, stateDesc, dtime };
        }
        if (dtime > Math.floor(Date.now() / 1000) || /定时/.test(stateDesc)) {
          return { status: 'scheduled', aid: Number(arc.aid) || 0, state, stateDesc, dtime };
        }
        return { status: 'auditing', aid: Number(arc.aid) || 0, state, stateDesc, dtime };
      }
      if (view?.code === 21001 || view?.code === -404 || view?.code === 21007) {
        return { status: 'cancelled', code: view.code, message: view.message || '' };
      }
      return { status: 'unknown', code: view?.code ?? -1, message: view?.message || '' };
    } catch (e) {
      return { status: 'unknown', error: String(e?.message || e) };
    }
  }

  /** 通过 B 站官方 UPOS 分片接口上传视频文件，返回新 filename 与 biz_id */
  async _uploadToUpos(videoPath, { upcdn = 'tx', zone = 'cs', onProgress = null } = {}) {
    if (!videoPath || !fs.existsSync(videoPath)) {
      throw new Error(`视频文件不存在: ${videoPath}`);
    }
    const stat = fs.statSync(videoPath);
    const fileName = path.basename(videoPath);
    const fileSize = stat.size;
    if (fileSize < 1024) throw new Error(`视频文件过小(${fileSize}B)`);

    const preParams = new URLSearchParams({
      name: fileName,
      size: String(fileSize),
      r: 'upos',
      profile: 'ugcupos/bup',
      ssl: '0',
      version: '2.14.0.0',
      build: '2140000',
      upcdn,
      zone,
      probe_version: '20250923',
    });
    const pre = await this._fetchJson(`https://member.bilibili.com/preupload?${preParams.toString()}`, {
      headers: { referer: 'https://member.bilibili.com/', origin: 'https://member.bilibili.com' },
      timeoutMs: 20000,
    });
    if (!pre?.upos_uri || !pre?.auth || !pre?.endpoint) {
      throw new Error(`B 站 preupload 失败: ${JSON.stringify(pre).slice(0, 240)}`);
    }

    const cleanEndpoint = String(pre.endpoint).replace(/^\/\//, '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const uposPath = String(pre.upos_uri).replace(/^upos:\/\//, '').replace(/^\/+/, '');
    const baseUposUrl = `https://${cleanEndpoint}/${uposPath}`;
    const newFilename = path.basename(uposPath).replace(/\.[^.]+$/, '');
    const chunkSize = Number(pre.chunk_size) || 10 * 1024 * 1024;
    const bizId = pre.biz_id;
    const uposHeaders = {
      'x-upos-auth': String(pre.auth),
      'user-agent': DEFAULT_UA,
      referer: 'https://member.bilibili.com/',
      origin: 'https://member.bilibili.com',
    };

    const initRes = await fetch(`${baseUposUrl}?uploads&output=json`, {
      method: 'POST',
      headers: uposHeaders,
      signal: AbortSignal.timeout(30000),
    });
    const initJson = await initRes.json();
    if (!initJson?.upload_id) {
      throw new Error(`UPOS 初始化分片失败: ${JSON.stringify(initJson).slice(0, 200)}`);
    }
    const uploadId = String(initJson.upload_id);
    const totalChunks = Math.ceil(fileSize / chunkSize);
    const parts = [];
    const fd = fs.openSync(videoPath, 'r');
    try {
      for (let i = 0; i < totalChunks; i += 1) {
        const start = i * chunkSize;
        const len = Math.min(chunkSize, fileSize - start);
        const end = start + len;
        const buf = Buffer.allocUnsafe(len);
        fs.readSync(fd, buf, 0, len, start);
        const qs = new URLSearchParams({
          partNumber: String(i + 1),
          uploadId,
          chunk: String(i),
          chunks: String(totalChunks),
          size: String(len),
          start: String(start),
          end: String(end),
          total: String(fileSize),
        });
        const putRes = await fetch(`${baseUposUrl}?${qs.toString()}`, {
          method: 'PUT',
          headers: {
            ...uposHeaders,
            'content-type': 'application/octet-stream',
            'content-length': String(len),
          },
          body: buf,
          signal: AbortSignal.timeout(180000),
        });
        if (!putRes.ok) {
          const errTxt = await putRes.text().catch(() => '');
          throw new Error(`UPOS 分片 ${i + 1}/${totalChunks} 上传失败(${putRes.status}): ${errTxt.slice(0, 160)}`);
        }
        const etag = String(putRes.headers.get('etag') || 'etag').replace(/"/g, '') || 'etag';
        parts.push({ partNumber: i + 1, eTag: etag });
        if (onProgress) onProgress(`chunk ${i + 1}/${totalChunks}`);
      }
    } finally {
      fs.closeSync(fd);
    }

    const finQs = new URLSearchParams({
      output: 'json',
      name: fileName,
      profile: 'ugcupos/bup',
      uploadId,
      biz_id: String(bizId || ''),
    });
    const finRes = await fetch(`${baseUposUrl}?${finQs.toString()}`, {
      method: 'POST',
      headers: { ...uposHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ parts }),
      signal: AbortSignal.timeout(60000),
    });
    const finJson = await finRes.json();
    if (finJson?.OK !== 1) {
      throw new Error(`UPOS 合片确认失败: ${JSON.stringify(finJson).slice(0, 240)}`);
    }
    return { filename: newFilename, bizId, uposUri: String(pre.upos_uri), totalChunks };
  }

  /** 原地替换自有稿件 P1 视频源（保留 BV 号、播放、评论与置顶首评，仅更新视频流并触发重新转码审核） */
  async replaceVideo({ bvid, video, partIndex = 0, onProgress = null }) {
    const c = this.readCookies();
    if (!c.hasSess || !c.csrf) throw new Error('缺少有效的 B 站登录凭据或 csrf');
    if (!bvid) throw new Error('缺少 bvid');
    if (!video || !fs.existsSync(video)) throw new Error(`视频文件不存在: ${video}`);

    const view = await this._fetchJson(
      `https://member.bilibili.com/x/vupre/web/archive/view?bvid=${encodeURIComponent(bvid)}`,
      { headers: { referer: 'https://member.bilibili.com/', origin: 'https://member.bilibili.com' } }
    );
    if (view?.code !== 0 || !view?.data?.archive || !Array.isArray(view?.data?.videos) || !view.data.videos.length) {
      throw new Error(`拉取稿件 ${bvid} 详情失败: ${view?.message || view?.code}`);
    }
    const arc = view.data.archive;
    const oldVideos = view.data.videos;
    if (partIndex < 0 || partIndex >= oldVideos.length) {
      throw new Error(`分P索引越界: partIndex=${partIndex}, total=${oldVideos.length}`);
    }
    const targetOld = oldVideos[partIndex];

    this.log(`[bili-client] ⬆️ 开始为 ${bvid} (aid=${arc.aid}) 上传替换视频源 (${path.basename(video)})…`);
    const up = await this._uploadToUpos(video, { onProgress });
    this.log(`[bili-client] ✅ UPOS 上传完成: filename=${up.filename} (旧=${targetOld.filename}, chunks=${up.totalChunks})`);

    const buildPayload = (keepOldCid) => ({
      aid: Number(arc.aid),
      copyright: Number(arc.copyright) || 1,
      title: String(arc.title || ''),
      tid: Number(arc.tid) || 31,
      tag: String(arc.tag || ''),
      desc: String(arc.desc || ''),
      desc_format_id: Number(arc.desc_format_id) || 0,
      dynamic: String(arc.dynamic || ''),
      cover: String(arc.cover || ''),
      source: String(arc.source || ''),
      no_reprint: Number(arc.no_reprint) || 0,
      dtime: Number(arc.dtime) || 0,
      interactive: Number(arc.interactive) || 0,
      mission_id: Number(arc.mission_id) || 0,
      is_360: arc.is_360 ?? -1,
      recreate: arc.recreate?.switch ?? -1,
      videos: oldVideos.map((v, idx) => {
        if (idx === partIndex) {
          const item = {
            filename: up.filename,
            title: String(v.title || path.basename(video, path.extname(video))),
            desc: String(v.desc || ''),
          };
          if (keepOldCid && v.cid) item.cid = Number(v.cid);
          return item;
        }
        return {
          filename: String(v.filename),
          title: String(v.title || ''),
          desc: String(v.desc || ''),
          ...(v.cid ? { cid: Number(v.cid) } : {}),
        };
      }),
      csrf: c.csrf,
    });

    const submitEdit = async (keepOldCid) => this._fetchJson(
      `https://member.bilibili.com/x/vu/web/edit?t=${Date.now()}&csrf=${encodeURIComponent(c.csrf)}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          referer: `https://member.bilibili.com/platform/upload/video/frame?type=edit&version=new&bvid=${encodeURIComponent(bvid)}`,
          origin: 'https://member.bilibili.com',
        },
        body: JSON.stringify(buildPayload(keepOldCid)),
        timeoutMs: 30000,
      }
    );

    // 优先携带原 cid 原地换源（保留弹幕池与分P标识）；若接口要求分配新 cid 则自动无 cid 回退提交
    let editRes = await submitEdit(true);
    let keptCid = true;
    if (editRes?.code !== 0) {
      this.log(`[bili-client] 携带旧 cid 换源返回 code=${editRes?.code} (${editRes?.message || ''})，改用新 cid 原地替换…`);
      editRes = await submitEdit(false);
      keptCid = false;
    }
    if (editRes?.code !== 0) {
      throw new Error(`替换视频提交失败(${editRes?.code}): ${editRes?.message || JSON.stringify(editRes).slice(0, 200)}`);
    }
    return {
      ok: true,
      bvid: String(arc.bvid || bvid),
      aid: Number(arc.aid),
      oldFilename: String(targetOld.filename || ''),
      newFilename: up.filename,
      keptCid,
      data: editRes.data || {},
    };
  }

  /** 更新自有稿件简介与 desc_v2（支持真 @ 艾特点歌用户，不动视频流与 cid） */
  async updateVideoDesc({ bvid, desc = '', descV2 = null }) {
    const c = this.readCookies();
    if (!c.hasSess || !c.csrf) throw new Error('缺少有效的 B 站登录凭据或 csrf');
    if (!bvid) throw new Error('缺少 bvid');

    const view = await this._fetchJson(
      `https://member.bilibili.com/x/vupre/web/archive/view?bvid=${encodeURIComponent(bvid)}`,
      { headers: { referer: 'https://member.bilibili.com/', origin: 'https://member.bilibili.com' } }
    );
    if (view?.code !== 0 || !view?.data?.archive || !Array.isArray(view?.data?.videos) || !view.data.videos.length) {
      throw new Error(`拉取稿件 ${bvid} 详情失败: ${view?.message || view?.code}`);
    }
    const arc = view.data.archive;
    const oldVideos = view.data.videos;
    const finalDesc = String(desc || arc.desc || '').slice(0, 1800);
    const payload = {
      aid: Number(arc.aid),
      copyright: Number(arc.copyright) || 1,
      title: String(arc.title || ''),
      tid: Number(arc.tid) || 31,
      tag: String(arc.tag || ''),
      desc: finalDesc,
      desc_format_id: Array.isArray(descV2) && descV2.length ? 9999 : (Number(arc.desc_format_id) || 0),
      ...(Array.isArray(descV2) && descV2.length ? { desc_v2: descV2 } : {}),
      dynamic: String(arc.dynamic || ''),
      cover: String(arc.cover || ''),
      source: String(arc.source || ''),
      no_reprint: Number(arc.no_reprint) || 0,
      dtime: Number(arc.dtime) || 0,
      interactive: Number(arc.interactive) || 0,
      mission_id: Number(arc.mission_id) || 0,
      is_360: arc.is_360 ?? -1,
      recreate: arc.recreate?.switch ?? -1,
      videos: oldVideos.map((v) => ({
        filename: String(v.filename),
        title: String(v.title || ''),
        desc: String(v.desc || ''),
        ...(v.cid ? { cid: Number(v.cid) } : {}),
      })),
      csrf: c.csrf,
    };

    const editRes = await this._fetchJson(
      `https://member.bilibili.com/x/vu/web/edit?t=${Date.now()}&csrf=${encodeURIComponent(c.csrf)}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json; charset=utf-8',
          referer: `https://member.bilibili.com/platform/upload/video/frame?type=edit&version=new&bvid=${encodeURIComponent(bvid)}`,
          origin: 'https://member.bilibili.com',
        },
        body: JSON.stringify(payload),
        timeoutMs: 30000,
      }
    );
    if (editRes?.code !== 0) {
      throw new Error(`更新稿件简介失败(${editRes?.code}): ${editRes?.message || JSON.stringify(editRes).slice(0, 200)}`);
    }
    return { ok: true, bvid: String(arc.bvid || bvid), aid: Number(arc.aid), hasDescV2: Boolean(Array.isArray(descV2) && descV2.length) };
  }

  /** 拉取账号已发布的视频列表（优先 WBI 空间接口，失败回退 biliup list） */
  async listMyVideos({ pn = 1, ps = 20 } = {}) {
    const c = this.readCookies();
    if (!c.mid) {
      const prof = await this.getAccountProfile();
      if (!prof.loggedIn) throw new Error('未登录 B 站');
      c.mid = prof.mid;
    }
    try {
      const qs = await this._signWbi({ mid: c.mid, pn, ps, order: 'pubdate' });
      const data = await this._fetchJson(`https://api.bilibili.com/x/space/wbi/arc/search?${qs}`);
      if (data.code === 0 && Array.isArray(data?.data?.list?.vlist)) {
        return data.data.list.vlist.map((v) => ({
          bvid: v.bvid,
          aid: Number(v.aid) || 0,
          title: String(v.title || ''),
          pic: String(v.pic || ''),
          created: Number(v.created) || 0,
          length: String(v.length || ''),
          play: Number(v.play) || 0,
          comment: Number(v.comment) || 0,
        }));
      }
    } catch {}

    // 兜底：创作者中心接口
    const member = await this._fetchJson(`https://member.bilibili.com/x/web/archives?status=is_pubing,pubed,not_pubed&pn=${pn}&ps=${ps}`);
    const list = member?.data?.arc_audits || [];
    return list.map((item) => ({
      bvid: item?.Archive?.bvid || '',
      aid: Number(item?.Archive?.aid) || 0,
      title: String(item?.Archive?.title || ''),
      pic: String(item?.Archive?.cover || ''),
      created: Number(item?.Archive?.ptime) || 0,
      play: Number(item?.stat?.view) || 0,
      like: Number(item?.stat?.like) || 0,
      coin: Number(item?.stat?.coin) || 0,
      favorite: Number(item?.stat?.favorite) || 0,
      share: Number(item?.stat?.share) || 0,
      comment: Number(item?.stat?.reply) || 0,
      danmaku: Number(item?.stat?.danmaku) || 0,
      stateDesc: String(item?.Archive?.state_desc || ''),
    }));
  }

  /** 拉取单个视频的完整播放与互动数据（播放/点赞/投币/收藏/转发/评论/弹幕） */
  async getVideoStats(bvid) {
    const res = await this._fetchJson(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`);
    if (res.code !== 0 || !res.data) throw new Error(res.message || `获取 ${bvid} 数据失败`);
    const d = res.data;
    const s = d.stat || {};
    return {
      bvid: d.bvid,
      aid: Number(d.aid) || 0,
      ownerMid: String(d.owner?.mid || ''),
      title: String(d.title || ''),
      pubdate: Number(d.pubdate) || 0,
      duration: Number(d.duration) || 0,
      view: Number(s.view) || 0,
      like: Number(s.like) || 0,
      coin: Number(s.coin) || 0,
      favorite: Number(s.favorite) || 0,
      share: Number(s.share) || 0,
      reply: Number(s.reply) || 0,
      danmaku: Number(s.danmaku) || 0,
    };
  }

  /** 拉取指定自有视频（aid）的最新评论（含一级评论与楼中楼子回复） */
  async listVideoReplies(aid, { ps = 20 } = {}) {
    const res = await this._fetchJson(
      `https://api.bilibili.com/x/v2/reply/main?type=1&oid=${encodeURIComponent(aid)}&mode=2&ps=${Math.min(30, ps)}`
    );
    if (res.code !== 0) throw new Error(res.message || `读取评论失败(${res.code})`);
    const replies = Array.isArray(res?.data?.replies) ? res.data.replies : [];
    const normItem = (r, fallbackRoot = '') => {
      const rpid = String(r.rpid_str || r.rpid);
      const rawRoot = String(r.root_str || r.root || '');
      const root = (rawRoot && rawRoot !== '0') ? rawRoot : (fallbackRoot || rpid);
      return {
        rpid,
        root,
        parent: rpid,
        oid: Number(aid),
        mid: String(r.mid || ''),
        uname: String(r.member?.uname || '观众'),
        message: String(r.content?.message || '').trim(),
        ctime: Number(r.ctime) || 0,
        like: Number(r.like) || 0,
        rcount: Number(r.rcount) || 0,
        hasSubReplies: Number(r.rcount) > 0,
        subReplies: Array.isArray(r.replies) ? r.replies.map((sub) => normItem(sub, rpid)) : [],
      };
    };
    return replies.map((r) => normItem(r));
  }

  /** 仅允许回复自有视频评论（强制校验 allowedOids 归属白名单；本客户端不提供任何弹幕或第三方视频评论能力） */
  async replyComment({ oid, root, parent, message, allowedOids = null }) {
    if (allowedOids && !allowedOids.has(Number(oid))) {
      throw new Error(`安全红线拦截：oid=${oid} 不属于小鲸鲸自有稿件，严禁在他人视频下发评论或弹幕`);
    }
    const c = this.readCookies();
    if (!c.csrf) throw new Error('缺少 bili_jct (CSRF Token)');
    const safeRoot = (root && String(root) !== '0') ? String(root) : String(parent || '');
    const safeParent = (parent && String(parent) !== '0') ? String(parent) : safeRoot;
    const form = new URLSearchParams({
      oid: String(oid),
      type: '1',
      root: safeRoot,
      parent: safeParent,
      message: String(message || '').trim(),
      plat: '1',
      csrf: c.csrf,
    });
    const res = await this._fetchJson('https://api.bilibili.com/x/v2/reply/add', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    if (res.code !== 0) throw new Error(res.message || `回复评论失败(${res.code})`);
    return { ok: true, rpid: String(res?.data?.rpid_str || res?.data?.rpid || '') };
  }

  /**
   * 未登录匿名校验刚发布的评论/楼中楼回复是否「公开可见」（专门检测 B 站阿瓦隆吞评 / 仅自己可见 shadow-hide）：
   * - 严禁携带 Cookie（带 Cookie 时 B 站会对自己展示“仅自己可见”的评论，造成假阳性）；
   * - 楼中楼按时间正序分页，若子回复 >20 条会自动翻到最后一页核验目标 rpid。
   */
  async checkReplyPublicVisibility({ oid, root = '', rpid, waitMs = 4500 } = {}) {
    const targetRpid = String(rpid || '').trim();
    if (!oid || !targetRpid) return { checked: false, visible: null, reason: 'missing_oid_or_rpid' };
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
    const anonHeaders = {
      'user-agent': DEFAULT_UA,
      referer: `https://www.bilibili.com/video/av${oid}`,
      origin: 'https://www.bilibili.com',
    };
    const fetchAnonJson = async (url) => {
      const res = await fetch(url, { headers: anonHeaders, signal: AbortSignal.timeout(12000) });
      return res.json();
    };
    const hasTarget = (list) => Array.isArray(list) && list.some((x) => {
      const id = String(x?.rpid_str || x?.rpid || '');
      if (id === targetRpid) return true;
      return Array.isArray(x?.replies) && x.replies.some((sub) => String(sub?.rpid_str || sub?.rpid || '') === targetRpid);
    });

    const safeRoot = String(root || '').trim();
    if (safeRoot && safeRoot !== '0' && safeRoot !== targetRpid) {
      try {
        const j1 = await fetchAnonJson(
          `https://api.bilibili.com/x/v2/reply/reply?type=1&oid=${encodeURIComponent(oid)}&root=${encodeURIComponent(safeRoot)}&ps=20&pn=1`
        );
        if (j1?.code === 0) {
          if (hasTarget(j1?.data?.replies)) {
            return { checked: true, visible: true, status: 'public_visible', source: 'reply_reply_p1' };
          }
          const count = Number(j1?.data?.page?.count || 0);
          if (count > 20) {
            const lastPn = Math.ceil(count / 20);
            const jLast = await fetchAnonJson(
              `https://api.bilibili.com/x/v2/reply/reply?type=1&oid=${encodeURIComponent(oid)}&root=${encodeURIComponent(safeRoot)}&ps=20&pn=${lastPn}`
            );
            if (jLast?.code === 0) {
              const foundLast = hasTarget(jLast?.data?.replies);
              return {
                checked: true,
                visible: foundLast,
                status: foundLast ? 'public_visible' : 'shadow_hidden',
                source: `reply_reply_p${lastPn}`,
              };
            }
          }
          return { checked: true, visible: false, status: 'shadow_hidden', source: 'reply_reply_p1' };
        }
      } catch {}
    }

    // 兜底：未登录拉取主评论列表（兼容一级评论或 /reply/reply 临时限流）
    try {
      const jMain = await fetchAnonJson(
        `https://api.bilibili.com/x/v2/reply?type=1&oid=${encodeURIComponent(oid)}&pn=1&ps=20&sort=0`
      );
      if (jMain?.code === 0) {
        const found = hasTarget(jMain?.data?.replies) || hasTarget(jMain?.data?.hots);
        return {
          checked: true,
          visible: found,
          status: found ? 'public_visible' : 'shadow_hidden',
          source: 'reply_main_anon',
        };
      }
      return { checked: false, visible: null, reason: `anon_api_code_${jMain?.code ?? 'err'}` };
    } catch (e) {
      return { checked: false, visible: null, reason: String(e?.message || e) };
    }
  }

  /**
   * 观众反馈必达机制：回复自有视频评论 + 公开可见性校验，若发不出评论或发完被吞/仅自己可见，自动补发 B 站私信回应！
   * 保证每一条认真提建议/点歌的观众都能切实收到小鲸鲸的回应，而不是被阿瓦隆静默吞评。
   */
  async replyCommentWithDmFallback({
    oid,
    root,
    parent,
    message,
    receiverId = '',
    dmText = '',
    allowedOids = null,
    verifyWaitMs = 4500,
    fallbackIfUnverified = false,
  }) {
    const safeRoot = (root && String(root) !== '0') ? String(root) : String(parent || '');
    const myMid = String(this.readCookies().mid || '');
    const cleanReceiver = String(receiverId || '').trim();
    const canDm = /^\d+$/.test(cleanReceiver) && cleanReceiver !== myMid;

    let commentErr = '';
    let rpid = '';
    let vis = null;

    try {
      const posted = await this.replyComment({ oid, root, parent, message, allowedOids });
      rpid = String(posted?.rpid || '');
      vis = await this.checkReplyPublicVisibility({ oid, root: safeRoot, rpid, waitMs: verifyWaitMs });
      if (vis.checked && vis.visible === true) {
        this.log(`[bili-client] ✅ 评论回复已公开发布且匿名可见 (oid=${oid}, rpid=${rpid})`);
        return { ok: true, channel: 'comment', rpid, visible: true, dmFallback: false, visibility: vis };
      }
      if (!vis.checked && !fallbackIfUnverified) {
        this.log(`[bili-client] ℹ️ 评论已提交 rpid=${rpid}（匿名接口未完成复核: ${vis.reason || 'unknown'}）`);
        return { ok: true, channel: 'comment_unverified', rpid, visible: null, dmFallback: false, visibility: vis };
      }
      commentErr = vis.checked ? 'comment_shadow_hidden' : `comment_unverified:${vis.reason || 'unknown'}`;
      this.log(`[bili-client] ⚠️ 评论回复 rpid=${rpid} 公开不可见(${commentErr})，准备自动切私信回应 uid=${cleanReceiver || '无'}`);
    } catch (e) {
      commentErr = String(e?.message || e);
      this.log(`[bili-client] ⚠️ 评论回复发送失败(${commentErr})，准备自动切私信回应 uid=${cleanReceiver || '无'}`);
    }

    if (!canDm) {
      if (rpid) {
        return { ok: true, channel: 'comment_hidden_no_uid', rpid, visible: false, dmFallback: false, reason: commentErr, visibility: vis };
      }
      throw new Error(`评论回复失败且无可用私信 UID 兜底: ${commentErr}`);
    }

    const finalDm = String(dmText || message || '').trim();
    const dmRes = await this.sendDm({ receiverId: cleanReceiver, text: finalDm });
    this.log(`[bili-client] 💌 已自动切换私信送达 uid=${cleanReceiver} (msgKey=${dmRes.msgKey}, 触发原因=${commentErr})`);
    return {
      ok: true,
      channel: 'dm_fallback',
      rpid,
      visible: false,
      dmFallback: true,
      dmMsgKey: dmRes.msgKey,
      reason: commentErr,
      visibility: vis,
    };
  }

  /** 在自己的已发布视频下发布一级首评（强制校验 allowedOids 归属白名单，绝不允许触碰他人视频） */
  async postTopLevelComment({ oid, message, allowedOids = null }) {
    if (!allowedOids || !allowedOids.has(Number(oid))) {
      throw new Error(`安全红线拦截：oid=${oid} 不属于小鲸鲸自有稿件，严禁在他人视频下发评论或弹幕`);
    }
    const c = this.readCookies();
    if (!c.csrf) throw new Error('缺少 bili_jct (CSRF Token)');
    const form = new URLSearchParams({
      oid: String(oid),
      type: '1',
      message: String(message || '').trim(),
      plat: '1',
      csrf: c.csrf,
    });
    const res = await this._fetchJson('https://api.bilibili.com/x/v2/reply/add', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    if (res.code !== 0) throw new Error(res.message || `发布首评失败(${res.code})`);
    return { ok: true, rpid: String(res?.data?.rpid_str || res?.data?.rpid || '') };
  }

  /** 将自己在自有视频下发布的首评置顶（强制校验 allowedOids 归属白名单） */
  async pinComment({ oid, rpid, allowedOids = null }) {
    if (!allowedOids || !allowedOids.has(Number(oid))) {
      throw new Error(`安全红线拦截：oid=${oid} 不属于小鲸鲸自有稿件`);
    }
    const c = this.readCookies();
    if (!c.csrf || !rpid) throw new Error('缺少 csrf 或 rpid');
    const form = new URLSearchParams({
      oid: String(oid),
      type: '1',
      rpid: String(rpid),
      action: '1',
      csrf: c.csrf,
    });
    const res = await this._fetchJson('https://api.bilibili.com/x/v2/reply/top', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    if (res.code !== 0) throw new Error(res.message || `置顶首评失败(${res.code})`);
    return { ok: true };
  }

  /** 给自有视频下的观众评论点赞（UP 主红心赞，强制校验 allowedOids 归属白名单） */
  async likeComment({ oid, rpid, allowedOids = null }) {
    if (!allowedOids || !allowedOids.has(Number(oid))) {
      throw new Error(`安全红线拦截：oid=${oid} 不属于小鲸鲸自有稿件`);
    }
    const c = this.readCookies();
    if (!c.csrf || !rpid) throw new Error('缺少 csrf 或 rpid');
    const form = new URLSearchParams({
      oid: String(oid),
      type: '1',
      rpid: String(rpid),
      action: '1',
      csrf: c.csrf,
    });
    const res = await this._fetchJson('https://api.bilibili.com/x/v2/reply/action', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        referer: `https://www.bilibili.com/video/av${oid}`,
      },
      body: form.toString(),
    });
    if (res.code !== 0) throw new Error(res.message || `点赞评论失败(${res.code})`);
    return { ok: true, rpid: String(rpid) };
  }

  /**
   * 拉取待回复真人私信会话列表（仅被动响应对方主动发来的私信，绝不主动骚扰陌生人）
   * - 过滤官方系统卡片（system_msg_type !== 0 或 msg_type !== 1，防止对优惠券/粉丝通知回复报「非法参数」）
   * - 过滤其他 UP 主自动回复机器人（msg_source ∈ {8,9,10,11,16}）
   * - 兼容未读计数清零/未关注人一键加油场景：除 unread_count > 0 外，也捕获最近 recentHours 小时内对方最后发言且未回复的会话（由上层 seenKeys 去重）
   */
  async listDmSessions({ size = 15, recentHours = 24, includeRecentRead = true } = {}) {
    const res = await this._fetchJson(
      `https://api.vc.bilibili.com/session_svr/v1/session_svr/get_sessions?session_type=1&group_fold=1&unfollow_fold=0&sort_rule=2&size=${size}`
    );
    if (res.code !== 0) throw new Error(res.message || `拉取私信会话失败(${res.code})`);
    const list = Array.isArray(res?.data?.session_list) ? res.data.session_list : [];
    const myMid = String(this.readCookies().mid || '');
    const nowSec = Math.floor(Date.now() / 1000);
    const minTs = recentHours > 0 ? nowSec - recentHours * 3600 : 0;
    const AUTO_REPLY_SOURCES = new Set([8, 9, 10, 11, 16]);
    return list
      .filter((s) => {
        if (!(Number(s.talker_id) > 0)) return false;
        if (Number(s.system_msg_type || 0) !== 0) return false;
        if (Number(s.last_msg?.msg_type || 0) !== 1) return false;
        if (AUTO_REPLY_SOURCES.has(Number(s.last_msg?.msg_source || 0))) return false;
        const senderUid = String(s.last_msg?.sender_uid || '');
        if (!senderUid || (myMid && senderUid === myMid)) return false;
        const unread = Number(s.unread_count) || 0;
        const ts = Number(s.last_msg?.timestamp) || 0;
        const isRecent = includeRecentRead && minTs > 0 && ts >= minTs;
        return unread > 0 || isRecent;
      })
      .map((s) => {
        let preview = '';
        try {
          const parsed = JSON.parse(s.last_msg?.content || '{}');
          preview = String(parsed.content || parsed.title || '').trim();
        } catch {}
        return {
          talkerId: String(s.talker_id),
          unreadCount: Number(s.unread_count) || 0,
          isFollow: Number(s.is_follow) === 1,
          systemMsgType: Number(s.system_msg_type) || 0,
          msgType: Number(s.last_msg?.msg_type) || 1,
          msgSource: Number(s.last_msg?.msg_source) || 0,
          msgKey: String(s.last_msg?.msg_key || ''),
          msgSeqno: Number(s.last_msg?.msg_seqno) || 0,
          senderUid: String(s.last_msg?.sender_uid || ''),
          timestamp: Number(s.last_msg?.timestamp) || 0,
          text: preview,
        };
      });
  }

  /** 将已处理的私信会话标记已读，避免重复拉取 */
  async ackDmSession({ talkerId, ackSeqno }) {
    const c = this.readCookies();
    if (!c.csrf || !talkerId || !ackSeqno) return;
    const form = new URLSearchParams({
      talker_id: String(talkerId),
      session_type: '1',
      ack_seqno: String(ackSeqno),
      build: '0',
      mobi_app: 'web',
      csrf_token: c.csrf,
      csrf: c.csrf,
    });
    await this._fetchJson('https://api.vc.bilibili.com/session_svr/v1/session_svr/update_ack', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        referer: 'https://message.bilibili.com/',
        origin: 'https://message.bilibili.com',
      },
      body: form.toString(),
    }).catch(() => {});
  }

  /** 发送私信回复 */
  async sendDm({ receiverId, text }) {
    const c = this.readCookies();
    if (!c.csrf || !c.mid) throw new Error('缺少 B 站登录凭据');
    const devId = crypto.randomUUID().toUpperCase();
    const form = new URLSearchParams({
      'msg[sender_uid]': String(c.mid),
      'msg[receiver_id]': String(receiverId),
      'msg[receiver_type]': '1',
      'msg[msg_type]': '1',
      'msg[msg_status]': '0',
      'msg[content]': JSON.stringify({ content: String(text || '').trim() }),
      'msg[timestamp]': String(Math.floor(Date.now() / 1000)),
      'msg[new_face_version]': '0',
      'msg[dev_id]': devId,
      from_firework: '0',
      build: '0',
      mobi_app: 'web',
      csrf_token: c.csrf,
      csrf: c.csrf,
    });
    const res = await this._fetchJson('https://api.vc.bilibili.com/web_im/v1/web_im/send_msg', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        referer: 'https://message.bilibili.com/',
        origin: 'https://message.bilibili.com',
      },
      body: form.toString(),
    });
    if (res.code !== 0) throw new Error(res.message || `发送私信失败(${res.code})`);
    return { ok: true, msgKey: String(res?.data?.msg_key || '') };
  }

  /** 发布 B 站动态（支持 mentions=[{ name, uid }] 构建官方 type=2 蓝字真 @ 艾特并触发「@我的」提醒） */
  async publishDynamic({ text, mentions = [] }) {
    const c = this.readCookies();
    if (!c.csrf) throw new Error('缺少 bili_jct (CSRF Token)');
    const raw = String(text || '').trim();
    const cleanMentions = (Array.isArray(mentions) ? mentions : [])
      .map((m) => ({
        name: String(m?.name || '').replace(/^@+/, '').trim(),
        uid: String(m?.uid || '').trim(),
      }))
      .filter((m) => m.name && /^\d+$/.test(m.uid));

    let contents = [{ raw_text: raw, type: 1, biz_id: '' }];
    if (cleanMentions.length) {
      const hits = [];
      for (const m of cleanMentions) {
        const withAt = `@${m.name}`;
        let pos = raw.indexOf(withAt);
        let len = withAt.length;
        if (pos < 0) {
          pos = raw.indexOf(m.name);
          len = m.name.length;
        }
        if (pos >= 0) {
          // 若紧跟一个空格也一并并入 @ 节点（B 站动态 type=2 标准格式为 "@昵称 "）
          if (raw[pos + len] === ' ') len += 1;
          hits.push({ start: pos, end: pos + len, name: m.name, uid: m.uid });
        }
      }
      if (hits.length) {
        hits.sort((a, b) => a.start - b.start);
        contents = [];
        let cursor = 0;
        for (const h of hits) {
          if (h.start < cursor) continue;
          if (h.start > cursor) {
            contents.push({ raw_text: raw.slice(cursor, h.start), type: 1, biz_id: '' });
          }
          contents.push({ raw_text: `@${h.name} `, type: 2, biz_id: String(h.uid) });
          cursor = h.end;
        }
        if (cursor < raw.length) {
          contents.push({ raw_text: raw.slice(cursor), type: 1, biz_id: '' });
        }
      }
    }

    const payload = {
      dyn_req: {
        content: { contents },
        scene: 1,
        meta: { app_meta: { from: 'create.dynamic.web', mobi_app: 'web' } },
      },
    };
    const res = await this._fetchJson(
      `https://api.bilibili.com/x/dynamic/feed/create/dyn?csrf=${encodeURIComponent(c.csrf)}`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          referer: 'https://t.bilibili.com/',
          origin: 'https://t.bilibili.com',
        },
        body: JSON.stringify(payload),
      }
    );
    if (res.code !== 0) throw new Error(res.message || `发布动态失败(${res.code})`);
    return {
      ok: true,
      dynId: String(res?.data?.dyn_id_str || res?.data?.dyn_id || ''),
      mentionedCount: contents.filter((n) => n.type === 2).length,
    };
  }
}
