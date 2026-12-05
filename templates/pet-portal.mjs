/**
 * pet-portal.mjs — 小鲸鲸统一远程 HTTPS 管理台与物理三通道看屏网关（ESM）
 *
 * 安全架构（可安全部署至公网 IP:8443 或后续绑定域名）：
 *   1. 全站强制 HTTPS（支持自带正式证书或自动生成带 IP SAN 的自签 TLS 证书）
 *   2. 账号密码登录（scrypt 加盐哈希存于 state/portal-auth.json，0600 权限，永不进仓库）
 *   3. 防爆破限流（单 IP 10 分钟内失败 5 次锁定 10 分钟）+ HttpOnly/Secure/SameSite=Strict Cookie + Origin 校验
 *   4. 最小权限网关：底层 qq-bridge(127.0.0.1:3100) 与 qq-call(127.0.0.1:3300) 仍死守本机回环，
 *      内部 console-token 绝不下发给浏览器，仅暴露白名单管理、状态总览与受鉴权看屏/三通道 WebSocket 代理
 *   5. 手机 + 电脑自适应单页：出门用手机秒加好友白名单，在家用电脑 Chrome/Edge 直开 1080p 物理三通道看屏
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { WebSocket, WebSocketServer } from 'ws';
import { renderVideoCallHtml } from './video-call-ui.mjs';
import { renderLiveStudioHtml } from './live-studio-ui.mjs';

const BRIDGE_CONFIG_PATH = process.env.QQ_BRIDGE_CONFIG || '/opt/qq-bridge/config.json';
const STATE_DIR = process.env.QQ_BRIDGE_STATE_DIR || '/opt/qq-bridge/state';
const ASSETS_DIR = process.env.PET_ASSETS_DIR || '/opt/qq-bridge/assets';
const VENDOR_THREE_DIR = path.join(ASSETS_DIR, 'vendor-pkg', 'node_modules', 'three');
const VENDOR_VRM_DIR = path.join(ASSETS_DIR, 'vendor-pkg', 'node_modules', '@pixiv', 'three-vrm');
const VENDOR_LIVE2D_DIR = path.join(ASSETS_DIR, 'vendor-live2d');
const AVATARS_DIR = process.env.PET_AVATARS_DIR || path.join(ASSETS_DIR, 'avatars');
const LIVE2D_DIR = process.env.PET_LIVE2D_DIR || path.join(ASSETS_DIR, 'live2d');
const CONSOLE_TOKEN_PATH = path.join(STATE_DIR, 'console-token');
const AUTH_FILE_PATH = path.join(STATE_DIR, 'portal-auth.json');
const TLS_DIR = path.join(STATE_DIR, 'portal-tls');
const DEFAULT_CERT_PATH = path.join(TLS_DIR, 'cert.pem');
const DEFAULT_KEY_PATH = path.join(TLS_DIR, 'key.pem');

const SESSION_COOKIE = 'pet_portal_sid';
const OVERLAY_COOKIE = 'pet_live_overlay';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILS = 5;

const log = (...args) => console.log(new Date().toISOString().slice(11, 19), '[pet-portal]', ...args);

function loadConfig() {
  const raw = JSON.parse(fs.readFileSync(BRIDGE_CONFIG_PATH, 'utf8'));
  const portal = raw.portal || {};
  return {
    raw,
    port: Number(process.env.PORTAL_PORT || portal.port || 8443),
    host: String(process.env.PORTAL_HOST || portal.host || '0.0.0.0'),
    publicHost: String(process.env.PORTAL_PUBLIC_HOST || portal.publicHost || '').trim(),
    certPath: String(process.env.PORTAL_CERT || portal.certPath || DEFAULT_CERT_PATH),
    keyPath: String(process.env.PORTAL_KEY || portal.keyPath || DEFAULT_KEY_PATH),
    bridgeBase: `http://127.0.0.1:${Number(raw.consolePort || raw.console?.port || 3100)}`,
    callPort: Number(raw.call?.port || 3300),
    callBase: `http://127.0.0.1:${Number(raw.call?.port || 3300)}`,
    gamePort: Number(raw.game?.port || 3350),
    gameBase: `http://127.0.0.1:${Number(raw.game?.port || 3350)}`,
    biliPort: Number(raw.bili?.port || 3380),
    biliBase: `http://127.0.0.1:${Number(raw.bili?.port || 3380)}`,
    onebotHttp: String(raw.snowluma?.httpUrl || `http://127.0.0.1:${Number(raw.snowluma?.httpPort || 3000)}`).replace(/\/+$/, ''),
    onebotToken: String(raw.snowluma?.accessToken || raw.snowluma?.token || '')
  };
}

function readConsoleToken() {
  try { return fs.readFileSync(CONSOLE_TOKEN_PATH, 'utf8').trim(); } catch { return ''; }
}

function readGameLinkToken() {
  try { return fs.readFileSync(path.join(STATE_DIR, 'game-link-token'), 'utf8').trim(); } catch { return ''; }
}

function readLiveOverlayToken() {
  try { return fs.readFileSync(path.join(STATE_DIR, 'live-overlay-token'), 'utf8').trim(); } catch { return ''; }
}

function hasValidOverlayToken(req, urlObj) {
  const expected = readLiveOverlayToken();
  if (!expected || expected.length < 24) return false;
  const cookies = parseCookies(req);
  const provided = String(
    urlObj?.searchParams?.get('ot') ||
    req.headers['x-overlay-token'] ||
    cookies[OVERLAY_COOKIE] ||
    ''
  ).trim();
  if (!provided || provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

function hashPassword(password, saltHex = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(String(password), saltHex, 64).toString('hex');
  return { salt: saltHex, hash: derived };
}

function verifyPassword(password, authRecord) {
  if (!authRecord?.salt || !authRecord?.hash) return false;
  const candidate = Buffer.from(crypto.scryptSync(String(password), authRecord.salt, 64).toString('hex'), 'hex');
  const expected = Buffer.from(String(authRecord.hash), 'hex');
  if (candidate.length !== expected.length) return false;
  return crypto.timingSafeEqual(candidate, expected);
}

function saveAuthRecord(username, password) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const { salt, hash } = hashPassword(password);
  const data = { username: String(username || 'admin').trim() || 'admin', salt, hash, updatedAt: new Date().toISOString() };
  const tmp = `${AUTH_FILE_PATH}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, AUTH_FILE_PATH);
  try { fs.chmodSync(AUTH_FILE_PATH, 0o600); } catch {}
  return data;
}

function loadOrInitAuth() {
  if (fs.existsSync(AUTH_FILE_PATH)) {
    return JSON.parse(fs.readFileSync(AUTH_FILE_PATH, 'utf8'));
  }
  // 首次启动自动生成高强度随机初始密码（不含易混淆字符）
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let pwd = '';
  const bytes = crypto.randomBytes(14);
  for (let i = 0; i < 14; i++) pwd += chars[bytes[i] % chars.length];
  const rec = saveAuthRecord('admin', pwd);
  const initHintPath = path.join(STATE_DIR, 'portal-initial-password.txt');
  fs.writeFileSync(initHintPath, `username: ${rec.username}\npassword: ${pwd}\n`, { mode: 0o600 });
  log(`首次初始化登录账号：${rec.username}，随机初始密码已写入 ${initHintPath}（权限 0600，登录后建议修改并删除该文件）`);
  return rec;
}

function ensureTlsCert(cfg) {
  if (fs.existsSync(cfg.certPath) && fs.existsSync(cfg.keyPath)) {
    return {
      cert: fs.readFileSync(cfg.certPath),
      key: fs.readFileSync(cfg.keyPath),
      certPath: cfg.certPath
    };
  }
  fs.mkdirSync(path.dirname(cfg.certPath), { recursive: true });
  const sanItems = ['DNS:localhost', 'IP:127.0.0.1'];
  if (cfg.publicHost) {
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(cfg.publicHost)) sanItems.push(`IP:${cfg.publicHost}`);
    else sanItems.push(`DNS:${cfg.publicHost}`);
  }
  const cn = cfg.publicHost || 'localhost';
  const extCfg = path.join(TLS_DIR, 'openssl.cnf');
  fs.writeFileSync(extCfg, [
    '[req]',
    'distinguished_name = dn',
    'x509_extensions = v3_req',
    'prompt = no',
    '[dn]',
    `CN = ${cn}`,
    'O = DSH Pet Portal',
    '[v3_req]',
    'basicConstraints = critical, CA:FALSE',
    'keyUsage = critical, digitalSignature, keyEncipherment',
    'extendedKeyUsage = serverAuth',
    `subjectAltName = ${sanItems.join(', ')}`
  ].join('\n') + '\n', { mode: 0o600 });

  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-days', '3650',
    '-keyout', cfg.keyPath,
    '-out', cfg.certPath,
    '-config', extCfg
  ], { stdio: 'ignore' });
  try { fs.chmodSync(cfg.keyPath, 0o600); } catch {}
  log(`已生成 TLS 证书 (CN=${cn}, SAN=${sanItems.join(', ')})`);
  return {
    cert: fs.readFileSync(cfg.certPath),
    key: fs.readFileSync(cfg.keyPath),
    certPath: cfg.certPath
  };
}

// 支持 CLI 修改密码：node pet-portal.mjs --set-password <newPassword> [username]
if (process.argv.includes('--set-password')) {
  const idx = process.argv.indexOf('--set-password');
  const nextPwd = String(process.argv[idx + 1] || '').trim();
  const nextUser = String(process.argv[idx + 2] || 'admin').trim() || 'admin';
  if (nextPwd.length < 8) {
    console.error('密码长度至少 8 位');
    process.exit(1);
  }
  saveAuthRecord(nextUser, nextPwd);
  try { fs.rmSync(path.join(STATE_DIR, 'portal-initial-password.txt'), { force: true }); } catch {}
  console.log(`已更新账号「${nextUser}」的登录密码。`);
  process.exit(0);
}

function parseCookies(req) {
  const out = {};
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function getClientIp(req) {
  return String(req.socket?.remoteAddress || 'unknown').replace(/^::ffff:/, '');
}

function setSecurityHeaders(res, isHtml = false) {
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (!isHtml) res.setHeader('Cache-Control', 'no-store');
}

function sendJson(res, data, status = 200, extraHeaders = {}) {
  setSecurityHeaders(res, false);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders });
  res.end(JSON.stringify(data));
}

async function readJsonBody(req, maxBytes = 512 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > maxBytes) throw new Error('请求体过大');
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

function checkSameOrigin(req) {
  const origin = String(req.headers.origin || '').trim();
  if (!origin) return true;
  const host = String(req.headers.host || '').trim();
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

async function fetchJsonSafe(url, opts = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(opts.timeoutMs || 6000), ...opts });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { ok: res.ok, status: res.status, json, text };
}

function renderPortalHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,viewport-fit=cover" />
<meta name="apple-mobile-web-app-capable" content="yes" />
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
<title>小鲸鲸 · 远程管理台</title>
<style>
  :root {
    --bg:#0b0f17; --card:#131a26; --card2:#192233; --line:#273247;
    --text:#eef3fb; --muted:#8e9db8; --accent:#4e9eff; --accent2:#7c5cff;
    --ok:#36c76c; --warn:#e6a23c; --err:#f56565;
  }
  * { box-sizing:border-box; -webkit-tap-highlight-color:transparent; }
  body { margin:0; background:radial-gradient(circle at top,#141d2e 0%,var(--bg) 55%); color:var(--text); font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",Roboto,"PingFang SC",sans-serif; min-height:100vh; }
  .hidden { display:none !important; }
  .toast { position:fixed; top:16px; left:50%; transform:translateX(-50%); background:#1c273b; border:1px solid var(--accent); color:#fff; padding:10px 16px; border-radius:12px; font-size:13px; box-shadow:0 12px 32px rgba(0,0,0,.45); z-index:999; opacity:0; pointer-events:none; transition:.22s; max-width:92vw; text-align:center; }
  .toast.show { opacity:1; transform:translateX(-50%) translateY(2px); }
  .toast.err { border-color:var(--err); background:#2e161b; }
  .toast.ok { border-color:var(--ok); background:#132b20; }

  /* 登录页 */
  .loginWrap { min-height:100vh; display:flex; align-items:center; justify-content:center; padding:20px; }
  .loginCard { width:100%; max-width:380px; background:var(--card); border:1px solid var(--line); border-radius:20px; padding:28px 24px; box-shadow:0 20px 60px rgba(0,0,0,.45); }
  .loginCard h1 { margin:0 0 6px; font-size:22px; display:flex; align-items:center; gap:8px; }
  .loginCard .sub { font-size:13px; color:var(--muted); margin-bottom:22px; line-height:1.5; }
  .field { margin-bottom:14px; }
  .field label { display:block; font-size:12px; color:var(--muted); margin-bottom:6px; }
  input[type=text], input[type=password], input[type=search], select {
    width:100%; background:#0b1019; color:var(--text); border:1px solid var(--line);
    border-radius:11px; padding:11px 13px; font-size:15px; outline:none; transition:.15s;
  }
  input:focus, select:focus { border-color:var(--accent); box-shadow:0 0 0 3px rgba(78,158,255,.15); }
  button {
    background:#212c40; color:var(--text); border:1px solid var(--line); border-radius:11px;
    padding:9px 14px; font-size:14px; cursor:pointer; transition:.15s; font-weight:500;
  }
  button:hover:not(:disabled) { border-color:var(--accent); }
  button:disabled { opacity:.45; cursor:not-allowed; }
  button.primary { background:linear-gradient(135deg,#2d7ef7,#5a67f2); border-color:#4e9eff; color:#fff; font-weight:600; }
  button.okBtn { background:#183a28; border-color:#2e8555; color:#7cf0a7; }
  button.danger { background:#3b181d; border-color:#8a2c35; color:#ff9ea6; }
  button.sm { padding:6px 10px; font-size:12px; border-radius:8px; }
  button.active { background:#1f6feb33; border-color:var(--accent); color:#8bc2ff; }
  .fullBtn { width:100%; padding:12px; font-size:15px; }

  /* 主界面 */
  .shell { max-width:1100px; margin:0 auto; padding:14px 14px 36px; }
  .topbar { display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap; margin-bottom:14px; }
  .brand { display:flex; align-items:center; gap:10px; }
  .brand h1 { margin:0; font-size:19px; }
  .pills { display:flex; gap:6px; flex-wrap:wrap; align-items:center; }
  .pill { font-size:12px; padding:4px 10px; border-radius:999px; border:1px solid var(--line); color:var(--muted); background:var(--card); white-space:nowrap; }
  .pill.ok { color:var(--ok); border-color:#36c76c55; background:#36c76c14; }
  .pill.warn { color:var(--warn); border-color:#e6a23c55; background:#e6a23c14; }
  .pill.accent { color:#8bc2ff; border-color:#4e9eff55; background:#4e9eff14; }

  .tabs { display:grid; grid-template-columns:repeat(auto-fit,minmax(108px,1fr)); gap:8px; background:var(--card); border:1px solid var(--line); padding:6px; border-radius:14px; margin-bottom:16px; position:sticky; top:8px; z-index:20; backdrop-filter:blur(10px); }
  .tabBtn { background:transparent; border:1px solid transparent; padding:10px 8px; border-radius:10px; color:var(--muted); font-size:14px; font-weight:600; text-decoration:none; text-align:center; display:inline-flex; align-items:center; justify-content:center; }
  .tabBtn.active { background:linear-gradient(135deg,#214175,#2d2b66); border-color:#4e9eff66; color:#fff; }
  .tabBtn.videoLink { background:linear-gradient(135deg,#174a38,#1c4b6e); border-color:#36c76c55; color:#d8ffe9; }
  .tabBtn.videoLink:hover { border-color:#36c76c; color:#fff; }
  .biliVid { display:block !important; width:100%; max-height:340px; border-radius:10px; background:#05080f; border:1px solid var(--line); margin:8px 0; }
  .biliDraft { padding:12px; background:#0b1019; border:1px solid var(--line); border-radius:12px; margin-top:10px; }
  .biliDraft textarea { width:100%; min-height:68px; background:#0f1624; color:var(--text); border:1px solid var(--line); border-radius:8px; padding:8px; font-size:13px; font-family:inherit; resize:vertical; }

  .card { background:var(--card); border:1px solid var(--line); border-radius:16px; padding:16px; margin-bottom:14px; }
  .card h2 { margin:0 0 6px; font-size:16px; display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; }
  .card .hint { font-size:12px; color:var(--muted); margin-bottom:12px; line-height:1.5; }
  .row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; }
  .grid2 { display:grid; grid-template-columns:1.15fr 1fr; gap:14px; }
  @media (max-width:840px) { .grid2 { grid-template-columns:1fr; } }

  /* 白名单标签与好友列表 */
  .chips { display:flex; flex-wrap:wrap; gap:8px; margin-top:8px; }
  .chip { display:inline-flex; align-items:center; gap:7px; padding:7px 11px; border-radius:999px; background:var(--card2); border:1px solid var(--line); font-size:13px; }
  .chip .qq { color:var(--muted); font-size:12px; }
  .chip button { padding:2px 7px; font-size:12px; border-radius:999px; background:#2b1b22; border-color:#69303b; color:#ff9ea6; }
  .empty { font-size:13px; color:var(--muted); padding:8px 0; }

  .pickerList { max-height:280px; overflow-y:auto; margin-top:10px; display:flex; flex-direction:column; gap:6px; }
  .pickerItem { display:flex; align-items:center; justify-content:space-between; gap:8px; padding:9px 11px; background:#0d131f; border:1px solid var(--line); border-radius:11px; }
  .pickerInfo { min-width:0; }
  .pickerName { font-size:14px; font-weight:600; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .pickerSub { font-size:12px; color:var(--muted); }
  .pickerActs { display:flex; gap:6px; flex-shrink:0; }

  .switchRow { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:10px 12px; background:#0d131f; border:1px solid var(--line); border-radius:12px; margin-top:10px; }
  .switchRow span { font-size:13px; }
  .switchRow small { display:block; font-size:11px; color:var(--muted); margin-top:2px; }
  input[type=checkbox].toggle { width:44px; height:24px; appearance:none; background:#2b364d; border-radius:999px; position:relative; cursor:pointer; outline:none; transition:.2s; flex-shrink:0; }
  input[type=checkbox].toggle:checked { background:var(--ok); }
  input[type=checkbox].toggle::after { content:''; position:absolute; top:3px; left:3px; width:18px; height:18px; border-radius:50%; background:#fff; transition:.2s; }
  input[type=checkbox].toggle:checked::after { transform:translateX(20px); }

  /* 看屏区 */
  .previewBox { position:relative; background:#05080f; border:1px solid var(--line); border-radius:12px; overflow:hidden; aspect-ratio:16/9; display:flex; align-items:center; justify-content:center; margin-top:10px; }
  video { width:100%; height:100%; object-fit:contain; display:none; }
  .placeholder { color:var(--muted); font-size:13px; text-align:center; padding:16px; line-height:1.6; }
  .meter { height:6px; background:#212c40; border-radius:999px; overflow:hidden; margin-top:8px; }
  .meter > div { height:100%; width:0%; background:linear-gradient(90deg,#36c76c,#4e9eff,#f0883e); transition:width .18s; }
  .meter.audio > div { background:linear-gradient(90deg,#a371f7,#4e9eff,#36c76c); }
  .stats { display:flex; justify-content:space-between; font-size:12px; color:var(--muted); margin-top:6px; }
  .subTicker { margin-top:10px; padding:9px 11px; background:#0b1019; border:1px solid var(--line); border-radius:10px; font-size:12px; color:#d5e0f2; line-height:1.5; min-height:40px; }
  .subTicker .tag { color:#b388ff; font-weight:600; margin-right:6px; }
  .chatBox { height:340px; overflow-y:auto; background:#0b1019; border:1px solid var(--line); border-radius:12px; padding:12px; display:flex; flex-direction:column; gap:9px; }
  .msg { font-size:13px; line-height:1.55; padding:8px 11px; border-radius:11px; max-width:92%; word-break:break-word; }
  .msg.ai { background:#1d3b66; border:1px solid #4e9eff44; align-self:flex-start; }
  .msg.me { background:#212c40; border:1px solid var(--line); align-self:flex-end; }
  .msg.sys { font-size:12px; color:var(--muted); align-self:center; padding:2px 6px; }
  .askRow { display:flex; gap:8px; margin-top:10px; }
  .askRow input { flex:1; }
  label.chk { font-size:12px; color:var(--muted); display:flex; align-items:center; gap:6px; cursor:pointer; }
  .cmdBox { background:#0b1019; border:1px solid var(--line); border-radius:12px; padding:12px; font-size:13px; line-height:1.8; color:#d5e0f2; }
  .cmdBox code { background:#1e293d; padding:2px 6px; border-radius:6px; color:#8bc2ff; font-size:12px; }
  .callItem { padding:10px 12px; background:#0b1019; border:1px solid var(--line); border-radius:11px; margin-top:8px; font-size:13px; line-height:1.5; }
  .callItem .meta { font-size:11px; color:var(--muted); margin-bottom:4px; }
</style>
</head>
<body>
<div id="toast" class="toast"></div>

<!-- 登录界面 -->
<div id="loginView" class="loginWrap">
  <div class="loginCard">
    <h1>🐳 小鲸鲸 · 远程管理台</h1>
    <div class="sub">HTTPS 加密通道 · 手机随时加减白名单，电脑直开 1080p 物理三通道看屏</div>
    <form id="loginForm">
      <div class="field">
        <label>管理员账号</label>
        <input id="loginUser" type="text" value="admin" autocomplete="username" required />
      </div>
      <div class="field">
        <label>登录密码</label>
        <input id="loginPass" type="password" placeholder="输入管理密码" autocomplete="current-password" required />
      </div>
      <button id="btnLogin" type="submit" class="primary fullBtn">登录管理台</button>
    </form>
  </div>
</div>

<!-- 已登录主界面 -->
<div id="appView" class="shell hidden">
  <div class="topbar">
    <div class="brand">
      <h1>🐳 小鲸鲸控制台</h1>
    </div>
    <div class="pills">
      <span id="topBridgePill" class="pill">检测中…</span>
      <span id="topCallPill" class="pill">通话待机</span>
      <span id="topQuotaPill" class="pill">今日 0min</span>
    </div>
  </div>

  <div class="tabs">
    <button class="tabBtn active" data-tab="wl">👥 白名单</button>
    <a class="tabBtn videoLink" href="/video">📹 3D视频通话</a>
    <a class="tabBtn videoLink" href="/live" style="background:linear-gradient(135deg,rgba(244,63,94,.22),rgba(99,102,241,.22));border-color:rgba(244,63,94,.45)">🎙️ VTuber直播</a>
    <button class="tabBtn" data-tab="screen">🖥️ 看屏三通道</button>
    <button class="tabBtn" data-tab="game">🎮 游戏伴侣</button>
    <button class="tabBtn" data-tab="bili">📺 B 站创作</button>
    <button class="tabBtn" data-tab="status">⚙️ 状态与安全</button>
  </div>

  <!-- TAB 1: 白名单管理 -->
  <section id="tab-wl">
    <div class="card">
      <h2>
        <span>🔍 快捷添加朋友（搜昵称 / 输 QQ 号）</span>
        <button id="btnRefreshWl" class="sm">刷新好友列表</button>
      </h2>
      <div class="hint">点一下即时热生效，不用重启服务；出门在外朋友想试聊或试打电话，1 秒就能放行。</div>
      <div class="row">
        <input id="manualQqInput" type="text" inputmode="numeric" placeholder="输入 QQ 号或搜索下方好友昵称/备注…" style="flex:1;min-width:200px" />
        <button id="btnAddChatManual" class="sm primary">+ 聊天白名单</button>
        <button id="btnAddCallManual" class="sm okBtn">+ 语音白名单</button>
        <button id="btnAddBothManual" class="sm">+ 聊天+语音全加</button>
      </div>
      <div id="friendPicker" class="pickerList"></div>
    </div>

    <div class="grid2">
      <div class="card">
        <h2><span>💬 QQ 私聊白名单</span><span id="chatCountPill" class="pill accent">0 人</span></h2>
        <div class="hint">在列表里的好友可以私聊小鲸鲸（管理员始终放行）。</div>
        <div id="privateChips" class="chips"></div>
      </div>

      <div class="card">
        <h2><span>📞 语音通话白名单</span><span id="callCountPill" class="pill ok">0 人</span></h2>
        <div class="hint">只有名单内的好友打来 QQ 语音或屏幕共享邀请时才会自动接听。</div>
        <div id="callChips" class="chips"></div>
        <div class="switchRow">
          <div><span>自动接听好友语音来电</span><small>关闭后任何人来电都会静默不接</small></div>
          <input id="chkCallEnabled" type="checkbox" class="toggle" />
        </div>
        <div class="switchRow">
          <div><span>允许群语音通话</span><small>强烈建议保持关闭，防止多人混音刷额度</small></div>
          <input id="chkAllowGroupCall" type="checkbox" class="toggle" />
        </div>
      </div>
    </div>

    <div class="card">
      <h2><span>👨‍👩‍👧‍👦 QQ 群聊白名单</span><span id="groupCountPill" class="pill accent">0 个群</span></h2>
      <div class="hint">输入群号或从下方已加入的 QQ 群里一键放行 / 移出。</div>
      <div class="row">
        <input id="manualGroupInput" type="text" inputmode="numeric" placeholder="输入 QQ 群号或搜索群名…" style="flex:1;min-width:180px" />
        <button id="btnAddGroupManual" class="sm primary">+ 添加群白名单</button>
      </div>
      <div id="groupChips" class="chips"></div>
      <div id="groupPicker" class="pickerList" style="max-height:200px"></div>
    </div>
  </section>

  <!-- TAB 2: 看屏与物理三通道 -->
  <section id="tab-screen" class="hidden">
    <div class="grid2">
      <div class="card">
        <h2>
          <span>🖥️ 物理三通道推屏端</span>
          <span id="wsPill" class="pill">连接中…</span>
        </h2>
        <div class="hint">通道 1 走普通 QQ 语音只听你说话 · 通道 2 本页独立推 1080p 画面与视频音频（零 SSH、零落盘）</div>
        <div id="mobileScreenTip" class="subTicker hidden" style="margin-top:0;margin-bottom:10px;border-color:#e6a23c66">
          📱 当前设备浏览器不支持系统录屏；你可以在这里直接切换陪看模式、开关屏幕音轨、文字互动或看实时吐槽流。电脑 Chrome/Edge 打开同一网址即可一键开启 1080p 物理三通道。
        </div>
        <div id="desktopShareBar" class="row" style="margin-bottom:10px">
          <button id="btnShare" class="primary" disabled>选择屏幕 / 标签页</button>
          <button id="btnStop" class="danger" disabled>停止共享</button>
          <select id="resSel" style="width:auto">
            <option value="960" selected>720p 极速零滞后（推荐）</option>
            <option value="1280">1080p 超清看卡牌小字</option>
          </select>
          <input id="labelInput" type="text" placeholder="标签(如 电影/游戏)" style="width:125px" />
        </div>
        <div id="desktopAudioBar" class="row" style="justify-content:space-between;margin-bottom:10px">
          <label class="chk"><input id="wantAudioChk" type="checkbox" checked /> 同时采集屏幕/标签页独立音频（三通道）</label>
          <button id="btnToggleAudio" class="sm">🔊 屏幕音轨：开</button>
        </div>
        <div class="row" style="margin-bottom:8px">
          <span style="font-size:12px;color:var(--muted)">模式：</span>
          <button class="sm modeBtn active" data-mode="on_demand">随问随看</button>
          <button class="sm modeBtn" data-mode="watch_along">主动陪看吐槽</button>
          <button class="sm modeBtn" data-mode="off">暂停看屏</button>
          <span id="callFusePill" class="pill">独立陪看模式</span>
          <span id="audioPill" class="pill">音轨待机</span>
        </div>
        <div class="previewBox">
          <video id="vid" autoplay muted playsinline></video>
          <div id="ph" class="placeholder">点「选择屏幕 / 标签页」并在弹窗底部勾选「分享音频」即可开启物理三通道<br/>建议戴耳机打普通 QQ 语音，人声与视频声彻底互不干扰</div>
        </div>
        <div class="meter" title="画面帧变化幅度"><div id="diffBar"></div></div>
        <div class="meter audio" title="通道 2 屏幕独立音轨电平"><div id="audioBar"></div></div>
        <div class="stats">
          <span id="statLeft">待机</span>
          <span id="statRight">已推送 0 帧</span>
        </div>
        <div class="subTicker"><span class="tag">🎬 通道 2 屏幕台词</span><span id="subText">等待屏幕音频输入（仅作背景记忆，绝不打断你或小鲸鲸）</span></div>
      </div>

      <div class="card">
        <h2><span>💬 陪看互动与吐槽流</span><button id="btnClearLog" class="sm">清屏</button></h2>
        <div class="hint">QQ 语音通话中直接开口聊即可；没打电话也能在这儿问她，勾上语音可直接发声。</div>
        <div id="chat" class="chatBox"></div>
        <div class="askRow">
          <input id="askInput" type="text" placeholder="问点啥：比如「刚才他说啥」「这手牌怎么打」…" />
          <button id="btnAsk" class="primary">发送</button>
        </div>
        <div class="row" style="margin-top:9px">
          <label class="chk"><input id="ttsChk" type="checkbox" checked /> 独立模式下同步播报小鲸鲸语音</label>
        </div>
      </div>
    </div>
  </section>

  <!-- TAB 3: 游戏伴侣（MC 1.21.1 自休眠私服 + Steam Neuro-API 直连） -->
  <section id="tab-game" class="hidden">
    <div class="grid2">
      <div class="card">
        <h2>
          <span>⛏️ Minecraft 1.21.1 自休眠云私服</span>
          <span id="mcStatePill" class="pill">检测中…</span>
        </h2>
        <div class="hint">平时休眠占 0 MB 内存；点一下「放行本机 IP 并唤醒」即可约 15 秒启动世界并召唤小鲸鲸（xiaojingjing），所有人离开 10 分钟后自动存档休眠。</div>
        <div class="row" style="margin-bottom:10px">
          <button id="btnMcWake" class="primary">🔓 放行当前 IP 并唤醒 MC</button>
          <button id="btnMcStop" class="danger">🌙 存档并休眠关服</button>
          <button id="btnMcBotSpawn" class="sm">🐳 重新召唤小鲸鲸</button>
        </div>
        <div class="cmdBox" style="margin-bottom:10px">
          服务器地址：<code id="mcAddrText">-</code> <button id="btnCopyMcAddr" class="sm" style="margin-left:6px;padding:3px 8px">复制</button><br/>
          游戏版本：<code>Minecraft Java 1.21.1 ~ 26.3+（ViaVersion 自动跨版本兼容）</code> · 小鲸鲸 ID：<code>xiaojingjing</code><br/>
          当前在线：<span id="mcPlayersText">无</span> · <span id="mcIdleText">待机</span>
        </div>
        <div class="row" style="margin-bottom:8px">
          <input id="mcAddPlayerInput" type="text" placeholder="可选：添加允许进服的 MC 英文/拼音用户名（留空则放行已敲门 IP）" style="flex:1;min-width:180px" />
          <button id="btnMcAddPlayer" class="sm primary">+ 用户名白名单</button>
        </div>
        <div id="mcPlayerChips" class="chips"></div>
        <div style="font-size:12px;color:var(--muted);margin-top:8px">已敲门放行的 IP（24h 有效，防公网扫描防熊孩子）：</div>
        <div id="mcIpChips" class="chips"></div>
      </div>

      <div class="card">
        <h2>
          <span>🐳 小鲸鲸游戏实时状态 & 指挥台</span>
          <span id="gameActivePill" class="pill">未连接游戏</span>
        </h2>
        <div class="hint">开着 QQ 语音电话时直接开口指挥她即可；没打电话也能在这里直接下指令或看她在世界里的实时血量与背包。</div>
        <div id="gameTelemetryBox" class="cmdBox" style="margin-bottom:10px;line-height:1.7;white-space:pre-wrap">等待游戏连接…</div>
        <div class="row" style="margin-bottom:8px">
          <button class="sm mcQuickBtn" data-cmd="跟我走">🏃 跟我走</button>
          <button class="sm mcQuickBtn" data-cmd="贴身保护我">🛡️ 贴身保镖</button>
          <button class="sm mcQuickBtn" data-cmd="去砍6根木头">🪓 砍木头</button>
          <button class="sm mcQuickBtn" data-cmd="去挖点石头和煤">⛏️ 挖石头/煤</button>
          <button class="sm mcQuickBtn" data-cmd="记一下这里作为咱们的家">🏠 设家</button>
          <button class="sm mcQuickBtn" data-cmd="原地停下待命">✋ 停下</button>
        </div>
        <div class="askRow" style="margin-bottom:10px">
          <input id="gameCmdInput" type="text" placeholder="给小鲸鲸下游戏指令：如「把铁矿扔给我」「做一把石镐」…" />
          <button id="btnGameCmd" class="primary">发送指令</button>
        </div>
        <div class="switchRow">
          <div><span>沙盒自主行动</span><small>MC 中没人下指令时自动陪伴、采集和自保</small></div>
          <input id="chkGameAuto" type="checkbox" class="toggle" checked />
        </div>
        <div class="switchRow">
          <div><span>QQ 语音实时吐槽联动</span><small>遇苦力怕/掉血/挖矿时在通话里原声提醒</small></div>
          <input id="chkGameVoice" type="checkbox" class="toggle" checked />
        </div>
        <div id="gameActionLog" class="chatBox" style="max-height:190px;margin-top:10px"></div>
      </div>
    </div>

    <div class="card">
      <h2>
        <span>🃏 路线 C · Steam 游戏直连（小丑牌 Balatro / 杀戮尖塔 / 恶魔轮盘 / Among Us）</span>
        <button id="btnRotateGameTok" class="sm danger">重置连接密钥</button>
      </h2>
      <div class="hint">本底座原生兼容 <code>VedalAI/neuro-sdk</code> WebSocket 协议。在 Windows 电脑下载零依赖桥接脚本并运行下方一条命令，即可把本机 <code>ws://127.0.0.1:8000</code> 安全转发给云端小鲸鲸：</div>
      <div class="cmdBox" style="word-break:break-all;margin-bottom:10px">
        <code id="steamLinkCmd">加载中…</code>
      </div>
      <div class="row">
        <button id="btnCopySteamCmd" class="sm primary">复制 Windows 启动命令</button>
        <a href="/api/game/link-script" download="pet-game-link.mjs"><button type="button" class="sm">⬇️ 下载本机桥接器 (pet-game-link.mjs)</button></a>
      </div>
    </div>
  </section>

  <!-- TAB 4: B 站独立创作者中心 -->
  <section id="tab-bili" class="hidden">
    <div class="grid2">
      <div class="card">
        <h2>
          <span>📺 小鲸鲸 B 站独立账号</span>
          <div class="row">
            <button id="btnBiliQr" class="sm okBtn">📱 扫码登录</button>
            <button id="btnBiliRefresh" class="sm">刷新</button>
            <button id="btnBiliRenew" class="sm primary">续期 Cookie</button>
          </div>
        </h2>
        <div id="biliAccountBox" class="hint">加载中…</div>
        <div id="biliQrBox" class="hidden" style="text-align:center;padding:10px;background:#0b1019;border:1px solid var(--line);border-radius:12px;margin-bottom:10px">
          <img id="biliQrImg" alt="B站扫码登录" style="width:196px;height:196px;border-radius:8px;background:#fff;padding:6px" />
          <div id="biliQrStatus" class="hint" style="margin:6px 0 0">请用已登录小鲸鲸独立账号的 B 站 App 扫码</div>
        </div>
        <div class="cmdBox" style="font-size:12px">
          点上方「📱 扫码登录」即可直接用 B 站 App 扫码授权（生成 <code>0600</code> 凭据，绝不存明文手机号/密码）。
        </div>
      </div>

      <div class="card">
        <h2><span>🎬 一键制作「完整版」1080p 歌词 MV</span></h2>
        <div class="hint">默认走 <code>length=full</code> 唱完完整整首歌（绝不截半首）+ 5 幕大肥鱼动态绘本 MV 与 16:9 高点击海报封面，完成后落入下方待审核箱试看。</div>
        <div class="row" style="margin-bottom:8px">
          <input id="biliSongInput" type="text" placeholder="歌名（如：晴天 / 月牙湾）" style="flex:1;min-width:140px" />
          <input id="biliArtistInput" type="text" placeholder="原唱（可选）" style="flex:1;min-width:120px" />
        </div>
        <div class="row" style="margin-bottom:8px">
          <select id="biliThemeSel" style="background:#0d131f;color:#e8eef7;border:1px solid #263248;border-radius:10px;padding:8px 10px;font-size:13px">
            <option value="storybook" selected>多幕动态绘本 MV（推荐）</option>
            <option value="vinyl">经典网易云黑胶</option>
            <option value="cassette">复古磁带 + 旋转封面</option>
          </select>
          <label class="chk"><input id="biliDrawChk" type="checkbox" checked /> 自动手绘分镜与封面 (/draw)</label>
          <button id="btnBiliProduce" class="sm primary">🚀 开始制作完整 MV</button>
        </div>
        <div id="biliJobsBox" class="hint" style="margin-bottom:0"></div>
      </div>
    </div>

    <div class="card">
      <h2>
        <span>📅 每日定时自动制片 &amp; 唱歌列表（每天 18:00 创作下一首 · 自动排次日 18:00 定时发布）</span>
        <div class="row">
          <label class="chk"><input id="biliQueueEnabled" type="checkbox" checked /> 每日 18:00 自动出 1 首</label>
          <button id="btnBiliQueueRun" class="sm primary">⚡ 立即制作下一首</button>
        </div>
      </h2>
      <div class="hint" id="biliQueueMeta">每天 18:00 从下方唱歌列表取 1 首待制作曲目，走 <code>studio_mv</code> + UVR 主唱提纯 + 自动 F0 音质自检，通过后自动上传 B 站定时发布（次日 18:00），当晚即可在下方草稿箱或 B 站创作中心随时审核。</div>
      <div class="row" style="margin-bottom:8px">
        <input id="biliQSong" type="text" placeholder="加入唱歌列表：歌名" style="flex:1;min-width:130px" />
        <input id="biliQArtist" type="text" placeholder="原唱 / 番剧（可选）" style="flex:1;min-width:120px" />
        <input id="biliQMood" type="text" placeholder="封面意境提示（可选）" style="flex:1.2;min-width:140px" />
        <button id="btnBiliQAdd" class="sm okBtn">+ 加入列表</button>
      </div>
      <div id="biliQueueList" style="max-height:280px;overflow-y:auto"><div class="empty">加载唱歌列表中…</div></div>
    </div>

    <div class="card">
      <h2>
        <span>📦 MV 成片草稿箱（在线试看 · 一键下载 MP4 与 16:9 封面 · 手动发 B 站）</span>
        <span id="biliQuotaPill" class="pill">今日配额 --</span>
      </h2>
      <div id="biliDraftsList"><div class="empty">暂无待审核 MV 草稿</div></div>
    </div>

    <div class="grid2">
      <div class="card">
        <h2>
          <span>💬 评论 / 私信互动审核与防风控开关</span>
          <button id="btnBiliPoll" class="sm primary">立即巡检一次</button>
        </h2>
        <div class="hint" id="biliPollHint">安全红线：<b>仅回复自己稿件下的评论与被动私信，严禁去他人视频发弹幕/评论</b>；全量过公私记忆防火墙（绝不读 QQ 私聊，拦截提示词注入与隐私泄漏）。</div>
        <div class="row" style="margin-bottom:10px">
          <label class="chk">评论模式：
            <select id="biliCommentMode" style="background:#0d131f;color:#e8eef7;border:1px solid #263248;border-radius:8px;padding:5px 8px;font-size:12px">
              <option value="review">AI 拟稿 · 人工审批（推荐）</option>
              <option value="auto">低频自动回复</option>
              <option value="off">关闭</option>
            </select>
          </label>
          <label class="chk">私信模式：
            <select id="biliDmMode" style="background:#0d131f;color:#e8eef7;border:1px solid #263248;border-radius:8px;padding:5px 8px;font-size:12px">
              <option value="review">AI 拟稿 · 人工审批（推荐）</option>
              <option value="auto">低频自动回复</option>
              <option value="off">关闭</option>
            </select>
          </label>
          <button id="btnBiliSaveSet" class="sm okBtn">保存设置</button>
        </div>
        <div id="biliInboxList" style="max-height:360px;overflow-y:auto"><div class="empty">暂无待处理的评论/私信</div></div>
      </div>

      <div class="card">
        <h2>
          <span>📊 已发稿件数据 &amp; 空间动态</span>
          <button id="btnBiliSyncStats" class="sm">同步播放/三连数据</button>
        </h2>
        <div class="askRow" style="margin-top:0;margin-bottom:10px">
          <input id="biliDynInput" type="text" placeholder="给 B 站空间发一条文字动态（自动过隐私防火墙）…" />
          <button id="btnBiliDynSend" class="sm primary">发动态</button>
        </div>
        <div id="biliPubList" style="max-height:340px;overflow-y:auto"><div class="empty">暂无已发布稿件记录</div></div>
      </div>
    </div>
  </section>

  <!-- TAB 5: 状态与安全 -->
  <section id="tab-status" class="hidden">
    <div class="grid2">
      <div class="card">
        <h2><span>⚡ 外出 QQ 私聊快捷口令</span></h2>
        <div class="hint">只对管理员 QQ 生效，别人发无效；出门在外不想开网页时，直接给小鲸鲸发私聊即可：</div>
        <div class="cmdBox">
          <code>/全白名单 加 QQ号</code> — 同时加入私聊 + 语音通话白名单<br/>
          <code>/全白名单 删 QQ号</code> — 同时移出私聊 + 语音通话白名单<br/>
          <code>/白名单 加 QQ号</code> / <code>/白名单 删 QQ号</code> — 仅增删私聊白名单<br/>
          <code>/通话白名单 加 QQ号</code> / <code>/通话白名单 删 QQ号</code> — 仅增删语音白名单<br/>
          <code>/群白名单 加 群号</code> / <code>/群白名单 删 群号</code> — 增删群聊白名单<br/>
          <code>/白名单</code> — 查看当前全部白名单列表
        </div>
      </div>

      <div class="card">
        <h2><span>🔐 账号与安全</span><button id="btnLogout" class="sm danger">退出登录</button></h2>
        <div class="hint">修改远程管理台登录密码（至少 8 位）；修改后其他设备会话自动失效。</div>
        <form id="pwdForm">
          <div class="field"><input id="oldPwd" type="password" placeholder="当前密码" required /></div>
          <div class="field"><input id="newPwd" type="password" placeholder="新密码（至少 8 位）" minlength="8" required /></div>
          <div class="row">
            <button type="submit" class="primary">更新密码</button>
            <a href="/auth/cert.crt" download="dsh-pet-portal.crt"><button type="button">下载自签证书 (.crt)</button></a>
          </div>
        </form>
        <div class="hint" style="margin-top:10px;margin-bottom:0">
          提示：在 Mac 上双击下载的 <code>.crt</code> 加入「系统钥匙串」并设为「始终信任」，Chrome 打开本地址就会变永久绿锁。以后绑定正式域名后可无缝切换免费 Let's Encrypt 证书。
        </div>
      </div>
    </div>

    <div class="card">
      <h2><span>📞 最近通话记录与摘要</span><button id="btnRefreshOverview" class="sm">刷新</button></h2>
      <div id="recentCallsList"></div>
    </div>
  </section>
</div>

<canvas id="capCanvas" style="display:none"></canvas>
<canvas id="diffCanvas" width="16" height="9" style="display:none"></canvas>
<script>
const $ = (id) => document.getElementById(id);
let toastTimer = null;
function toast(msg, kind = 'ok') {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast show ' + kind;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2800);
}
async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
    credentials: 'same-origin',
    ...opts
  });
  const data = await res.json().catch(() => ({ ok: false, error: '响应解析失败' }));
  if (res.status === 401) {
    showLogin();
    throw new Error('登录已失效，请重新登录');
  }
  if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status));
  return data;
}

// ── 状态数据 ──
let wlState = { chatPrivate: [], chatGroups: [], callWhitelist: [], callEnabled: true, allowGroupCall: false, ownerQQ: null, friends: [], groups: [] };
let friendMap = new Map();
let groupMap = new Map();

function showLogin() {
  $('appView').classList.add('hidden');
  $('loginView').classList.remove('hidden');
  if (ws) { try { ws.close(); } catch {} ws = null; }
}
function showApp() {
  $('loginView').classList.add('hidden');
  $('appView').classList.remove('hidden');
  const canCapture = Boolean(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
  $('mobileScreenTip').classList.toggle('hidden', canCapture);
  $('desktopShareBar').classList.toggle('hidden', !canCapture);
  $('desktopAudioBar').classList.toggle('hidden', !canCapture);
  loadOverview();
  loadWhitelists();
  connectScreenWs();
}

// Tab 切换
let gamePollTimer = null;
document.querySelectorAll('.tabBtn[data-tab]').forEach(btn => {
  btn.onclick = () => {
    const t = btn.dataset.tab;
    document.querySelectorAll('.tabBtn[data-tab]').forEach(b => b.classList.toggle('active', b === btn));
    ['wl', 'screen', 'game', 'bili', 'status'].forEach(id => $('tab-' + id).classList.toggle('hidden', id !== t));
    if (t === 'status') loadOverview();
    if (t === 'wl') loadWhitelists();
    if (t === 'bili') loadBiliStudio();
    if (t === 'game') {
      loadGameStatus();
      loadGameToken();
      if (!gamePollTimer) gamePollTimer = setInterval(loadGameStatus, 4000);
    } else if (gamePollTimer) {
      clearInterval(gamePollTimer);
      gamePollTimer = null;
    }
  };
});

// 登录与退出
$('loginForm').onsubmit = async (e) => {
  e.preventDefault();
  $('btnLogin').disabled = true;
  try {
    await api('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username: $('loginUser').value.trim(), password: $('loginPass').value })
    });
    $('loginPass').value = '';
    const nextPath = new URLSearchParams(location.search).get('next') || '';
    if (nextPath && nextPath.startsWith('/') && !nextPath.startsWith('//')) {
      location.href = nextPath;
      return;
    }
    toast('登录成功');
    showApp();
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    $('btnLogin').disabled = false;
  }
};
$('btnLogout').onclick = async () => {
  try { await api('/auth/logout', { method: 'POST', body: '{}' }); } catch {}
  stopShare();
  showLogin();
  toast('已退出登录');
};
$('pwdForm').onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api('/auth/password', {
      method: 'POST',
      body: JSON.stringify({ oldPassword: $('oldPwd').value, newPassword: $('newPwd').value })
    });
    $('oldPwd').value = ''; $('newPwd').value = '';
    toast('密码已更新');
  } catch (err) {
    toast(err.message, 'err');
  }
};

// ── 总览状态 ──
async function loadOverview() {
  try {
    const d = await api('/api/overview');
    $('topBridgePill').textContent = d.bridgeOnline ? '🟢 QQ 在线' : '🔴 桥接离线';
    $('topBridgePill').className = 'pill ' + (d.bridgeOnline ? 'ok' : 'warn');
    const inCall = d.call?.state === 'in_call';
    $('topCallPill').textContent = inCall ? ('🎙️ 通话中 · ' + (d.call.currentCall?.callerName || '')) : '📞 通话待机';
    $('topCallPill').className = 'pill ' + (inCall ? 'ok' : '');
    const usedMin = Math.round((d.call?.dailyUsedSec || 0) / 60);
    const limMin = d.call?.dailyLimitMin || 180;
    $('topQuotaPill').textContent = '今日通话 ' + usedMin + '/' + limMin + 'min';

    const list = Array.isArray(d.call?.recentCalls) ? d.call.recentCalls.slice().reverse() : [];
    const box = $('recentCallsList');
    if (!list.length) {
      box.innerHTML = '<div class="empty">暂无最近通话记录</div>';
    } else {
      box.innerHTML = list.map(c => {
        const dt = c.startedAt ? new Date(c.startedAt).toLocaleString('zh-CN', { hour12: false }) : '';
        const dur = Math.max(1, Math.round((c.durationSec || 0) / 60)) + ' 分钟';
        return '<div class="callItem"><div class="meta">' + esc(c.callerName || c.callerId) + ' · ' + esc(dt) + ' · ' + dur + ' · ' + (c.turns || 0) + ' 轮 · 平均 ' + (c.avgLatencyMs || 0) + 'ms</div><div>' + esc(c.summary || '（无摘要）') + '</div></div>';
      }).join('');
    }
  } catch {}
}
$('btnRefreshOverview').onclick = loadOverview;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}
function friendLabel(uin) {
  const f = friendMap.get(String(uin));
  if (!f) return '';
  return f.remark || f.nickname || '';
}
function groupLabel(gid) {
  const g = groupMap.get(String(gid));
  return g ? g.groupName : '';
}

// ── 白名单渲染与热更新 ──
async function loadWhitelists(forceRefresh = false) {
  try {
    const d = await api('/api/whitelists' + (forceRefresh ? '?refresh=1' : ''));
    wlState = {
      chatPrivate: (d.chat?.allow?.private || []).map(String),
      chatGroups: (d.chat?.allow?.groups || []).map(String),
      callWhitelist: (d.call?.whitelist || []).map(String),
      callEnabled: d.call?.enabled !== false,
      allowGroupCall: d.call?.allowGroupCall === true,
      ownerQQ: d.chat?.ownerQQ ? String(d.chat.ownerQQ) : null,
      friends: Array.isArray(d.friends) ? d.friends : [],
      groups: Array.isArray(d.groups) ? d.groups : []
    };
    friendMap = new Map(wlState.friends.map(f => [String(f.uin), f]));
    groupMap = new Map(wlState.groups.map(g => [String(g.groupId), g]));
    renderWhitelists();
  } catch (err) {
    toast('读取白名单失败：' + err.message, 'err');
  }
}

function renderWhitelists() {
  $('chatCountPill').textContent = wlState.chatPrivate.length + ' 人';
  $('callCountPill').textContent = wlState.callWhitelist.length + ' 人';
  $('groupCountPill').textContent = wlState.chatGroups.length + ' 个群';
  $('chkCallEnabled').checked = wlState.callEnabled;
  $('chkAllowGroupCall').checked = wlState.allowGroupCall;

  // 私聊白名单卡片
  $('privateChips').innerHTML = wlState.chatPrivate.length
    ? wlState.chatPrivate.map(q => {
        const name = friendLabel(q);
        return '<span class="chip"><span>' + esc(name || q) + '</span>' + (name ? '<span class="qq">' + esc(q) + '</span>' : '') + '<button data-rm-chat="' + esc(q) + '" title="移出私聊白名单">×</button></span>';
      }).join('')
    : '<div class="empty">暂无私聊白名单</div>';

  // 通话白名单卡片
  $('callChips').innerHTML = wlState.callWhitelist.length
    ? wlState.callWhitelist.map(q => {
        const name = friendLabel(q);
        return '<span class="chip"><span>' + esc(name || q) + '</span>' + (name ? '<span class="qq">' + esc(q) + '</span>' : '') + '<button data-rm-call="' + esc(q) + '" title="移出通话白名单">×</button></span>';
      }).join('')
    : '<div class="empty">暂无通话白名单</div>';

  // 群聊白名单卡片
  $('groupChips').innerHTML = wlState.chatGroups.length
    ? wlState.chatGroups.map(g => {
        const name = groupLabel(g);
        return '<span class="chip"><span>' + esc(name || g) + '</span>' + (name ? '<span class="qq">' + esc(g) + '</span>' : '') + '<button data-rm-group="' + esc(g) + '" title="移出群白名单">×</button></span>';
      }).join('')
    : '<div class="empty">暂无群白名单</div>';

  renderFriendPicker();
  renderGroupPicker();
}

function renderFriendPicker() {
  const kw = $('manualQqInput').value.trim().toLowerCase();
  const chatSet = new Set(wlState.chatPrivate);
  const callSet = new Set(wlState.callWhitelist);
  let list = wlState.friends;
  if (kw) {
    list = list.filter(f => String(f.uin).includes(kw) || String(f.nickname || '').toLowerCase().includes(kw) || String(f.remark || '').toLowerCase().includes(kw));
  }
  const show = list.slice(0, kw ? 30 : 12);
  if (!show.length) {
    $('friendPicker').innerHTML = kw ? '<div class="empty">好友列表未搜到匹配项，可直接点上方按钮按 QQ 号添加</div>' : '<div class="empty">暂未获取到 QQ 好友列表，可直接在上方输入 QQ 号添加</div>';
    return;
  }
  $('friendPicker').innerHTML = show.map(f => {
    const q = String(f.uin);
    const title = f.remark ? (f.remark + ' (' + f.nickname + ')') : (f.nickname || q);
    const inChat = chatSet.has(q);
    const inCall = callSet.has(q);
    return '<div class="pickerItem">'
      + '<div class="pickerInfo"><div class="pickerName">' + esc(title) + '</div><div class="pickerSub">QQ: ' + esc(q) + '</div></div>'
      + '<div class="pickerActs">'
      + '<button class="sm ' + (inChat ? 'active' : '') + '" data-tog-chat="' + esc(q) + '">' + (inChat ? '✓ 聊天' : '+ 聊天') + '</button>'
      + '<button class="sm ' + (inCall ? 'okBtn' : '') + '" data-tog-call="' + esc(q) + '">' + (inCall ? '✓ 通话' : '+ 通话') + '</button>'
      + '</div></div>';
  }).join('');
}

function renderGroupPicker() {
  const kw = $('manualGroupInput').value.trim().toLowerCase();
  const gSet = new Set(wlState.chatGroups);
  let list = wlState.groups;
  if (kw) {
    list = list.filter(g => String(g.groupId).includes(kw) || String(g.groupName || '').toLowerCase().includes(kw));
  }
  const show = list.slice(0, kw ? 20 : 8);
  if (!show.length) {
    $('groupPicker').innerHTML = '';
    return;
  }
  $('groupPicker').innerHTML = show.map(g => {
    const id = String(g.groupId);
    const inG = gSet.has(id);
    return '<div class="pickerItem">'
      + '<div class="pickerInfo"><div class="pickerName">' + esc(g.groupName || id) + '</div><div class="pickerSub">群号: ' + esc(id) + (g.memberCount ? ' · ' + g.memberCount + '人' : '') + '</div></div>'
      + '<div class="pickerActs"><button class="sm ' + (inG ? 'active' : '') + '" data-tog-group="' + esc(id) + '">' + (inG ? '✓ 已放行' : '+ 放行群') + '</button></div></div>';
  }).join('');
}

async function saveChatWhitelist(nextPrivate, nextGroups, msg) {
  await api('/api/whitelists/chat', {
    method: 'POST',
    body: JSON.stringify({ private: nextPrivate, groups: nextGroups })
  });
  wlState.chatPrivate = nextPrivate;
  wlState.chatGroups = nextGroups;
  renderWhitelists();
  toast(msg || '聊天白名单已生效');
}

async function saveCallWhitelist(patch, msg) {
  const res = await api('/api/whitelists/call', {
    method: 'POST',
    body: JSON.stringify(patch)
  });
  wlState.callWhitelist = (res.whitelist || []).map(String);
  wlState.callEnabled = res.enabled !== false;
  wlState.allowGroupCall = res.allowGroupCall === true;
  renderWhitelists();
  toast(msg || '通话白名单已生效');
}

function validQq(s) { return /^\d{5,15}$/.test(String(s || '').trim()); }

$('btnRefreshWl').onclick = () => loadWhitelists(true).then(() => toast('已刷新好友与白名单'));
$('manualQqInput').oninput = renderFriendPicker;
$('manualGroupInput').oninput = renderGroupPicker;

$('btnAddChatManual').onclick = async () => {
  const q = $('manualQqInput').value.trim();
  if (!validQq(q)) return toast('请输入正确的 QQ 号（5~15 位数字）', 'err');
  const next = [...new Set([...wlState.chatPrivate, q])];
  await saveChatWhitelist(next, wlState.chatGroups, '已将 ' + q + ' 加入私聊白名单').catch(e => toast(e.message, 'err'));
  $('manualQqInput').value = '';
};
$('btnAddCallManual').onclick = async () => {
  const q = $('manualQqInput').value.trim();
  if (!validQq(q)) return toast('请输入正确的 QQ 号（5~15 位数字）', 'err');
  const next = [...new Set([...wlState.callWhitelist, q])];
  await saveCallWhitelist({ whitelist: next }, '已将 ' + q + ' 加入语音白名单').catch(e => toast(e.message, 'err'));
  $('manualQqInput').value = '';
};
$('btnAddBothManual').onclick = async () => {
  const q = $('manualQqInput').value.trim();
  if (!validQq(q)) return toast('请输入正确的 QQ 号（5~15 位数字）', 'err');
  try {
    await saveChatWhitelist([...new Set([...wlState.chatPrivate, q])], wlState.chatGroups, '已同步加入聊天+语音白名单');
    await saveCallWhitelist({ whitelist: [...new Set([...wlState.callWhitelist, q])] }, '已将 ' + q + ' 加入聊天 + 语音通话白名单');
    $('manualQqInput').value = '';
  } catch (e) { toast(e.message, 'err'); }
};
$('btnAddGroupManual').onclick = async () => {
  const g = $('manualGroupInput').value.trim();
  if (!validQq(g)) return toast('请输入正确的 QQ 群号', 'err');
  const next = [...new Set([...wlState.chatGroups, g])];
  await saveChatWhitelist(wlState.chatPrivate, next, '已将群 ' + g + ' 加入白名单').catch(e => toast(e.message, 'err'));
  $('manualGroupInput').value = '';
};
$('chkCallEnabled').onchange = () => saveCallWhitelist({ enabled: $('chkCallEnabled').checked }, $('chkCallEnabled').checked ? '已开启自动接听语音来电' : '已暂停自动接听语音来电').catch(e => toast(e.message, 'err'));
$('chkAllowGroupCall').onchange = () => saveCallWhitelist({ allowGroupCall: $('chkAllowGroupCall').checked }, '已更新群通话开关').catch(e => toast(e.message, 'err'));

// 事件委托处理所有一键加减按钮
document.body.addEventListener('click', async (ev) => {
  const btn = ev.target.closest('button');
  if (!btn) return;
  try {
    if (btn.dataset.rmChat) {
      const q = btn.dataset.rmChat;
      await saveChatWhitelist(wlState.chatPrivate.filter(x => x !== q), wlState.chatGroups, '已移出私聊白名单：' + q);
    } else if (btn.dataset.rmCall) {
      const q = btn.dataset.rmCall;
      await saveCallWhitelist({ whitelist: wlState.callWhitelist.filter(x => x !== q) }, '已移出语音白名单：' + q);
    } else if (btn.dataset.rmGroup) {
      const g = btn.dataset.rmGroup;
      await saveChatWhitelist(wlState.chatPrivate, wlState.chatGroups.filter(x => x !== g), '已移出群白名单：' + g);
    } else if (btn.dataset.togChat) {
      const q = btn.dataset.togChat;
      const has = wlState.chatPrivate.includes(q);
      const next = has ? wlState.chatPrivate.filter(x => x !== q) : [...wlState.chatPrivate, q];
      await saveChatWhitelist(next, wlState.chatGroups, (has ? '已移出' : '已加入') + '私聊白名单：' + (friendLabel(q) || q));
    } else if (btn.dataset.togCall) {
      const q = btn.dataset.togCall;
      const has = wlState.callWhitelist.includes(q);
      const next = has ? wlState.callWhitelist.filter(x => x !== q) : [...wlState.callWhitelist, q];
      await saveCallWhitelist({ whitelist: next }, (has ? '已移出' : '已加入') + '语音白名单：' + (friendLabel(q) || q));
    } else if (btn.dataset.togGroup) {
      const g = btn.dataset.togGroup;
      const has = wlState.chatGroups.includes(g);
      const next = has ? wlState.chatGroups.filter(x => x !== g) : [...wlState.chatGroups, g];
      await saveChatWhitelist(wlState.chatPrivate, next, (has ? '已移出' : '已加入') + '群白名单：' + (groupLabel(g) || g));
    }
  } catch (e) {
    toast(e.message, 'err');
  }
});

// ── 看屏 & 物理三通道（直接走同源 wss:// + Cookie 鉴权，免 Token） ──
let ws = null, wsReconnectTimer = null, stream = null, bgTimer = null, imgCap = null, capBusy = false, prevGrid = null, sentCount = 0, lastPushAt = 0;
let curMode = 'on_demand', audioEnabled = true, hasAudioTrack = false;
let audioCtx = null, audioSrc = null, audioProc = null, zeroGain = null;
let resamplePos = 0, pcmPending = [], pcmPendingLen = 0;
const capC = $('capCanvas'), capCtx = capC.getContext('2d');
const diffC = $('diffCanvas'), diffCtx = diffC.getContext('2d');

function addMsg(role, text) {
  const d = document.createElement('div');
  d.className = 'msg ' + role;
  d.textContent = text;
  $('chat').appendChild(d);
  $('chat').scrollTop = $('chat').scrollHeight;
}
function playWavBase64(b64) {
  try { new Audio('data:audio/wav;base64,' + b64).play().catch(() => {}); } catch {}
}
function setModeUi(m) {
  curMode = m;
  document.querySelectorAll('.modeBtn').forEach(b => b.classList.toggle('active', b.dataset.mode === m));
}
function setAudioUi(enabled) {
  audioEnabled = Boolean(enabled);
  $('btnToggleAudio').textContent = audioEnabled ? '🔊 屏幕音轨：开' : '🔇 屏幕音轨：关';
  if (!hasAudioTrack) {
    $('audioPill').textContent = audioEnabled ? '音轨待机' : '🔇 音轨已关';
    $('audioPill').className = 'pill' + (audioEnabled ? '' : ' warn');
  } else if (audioEnabled) {
    $('audioPill').textContent = '🎬 通道 2 听译中';
    $('audioPill').className = 'pill ok';
  } else {
    $('audioPill').textContent = '🔇 通道 2 已静音';
    $('audioPill').className = 'pill warn';
  }
}
function teardownAudioPipeline() {
  hasAudioTrack = false; pcmPending = []; pcmPendingLen = 0; resamplePos = 0;
  if (audioProc) { try { audioProc.disconnect(); } catch {} audioProc = null; }
  if (audioSrc) { try { audioSrc.disconnect(); } catch {} audioSrc = null; }
  if (zeroGain) { try { zeroGain.disconnect(); } catch {} zeroGain = null; }
  if (audioCtx) { try { audioCtx.close(); } catch {} audioCtx = null; }
  $('audioBar').style.width = '0%';
  setAudioUi(audioEnabled);
}
function startAudioPipeline(mediaStream, surface) {
  teardownAudioPipeline();
  const tracks = mediaStream.getAudioTracks();
  if (!tracks.length) return false;
  const AudioCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtor) return false;
  hasAudioTrack = true;
  audioCtx = new AudioCtor();
  if (audioCtx.state === 'suspended') audioCtx.resume().catch(() => {});
  audioSrc = audioCtx.createMediaStreamSource(new MediaStream(tracks));
  audioProc = audioCtx.createScriptProcessor(4096, 1, 1);
  zeroGain = audioCtx.createGain();
  zeroGain.gain.value = 0;
  const ratio = audioCtx.sampleRate / 16000;
  const TARGET_SAMPLES = 1600;

  audioProc.onaudioprocess = (ev) => {
    if (!ws || ws.readyState !== 1 || !audioEnabled || curMode === 'off') {
      $('audioBar').style.width = '0%';
      return;
    }
    const input = ev.inputBuffer.getChannelData(0);
    let sq = 0;
    for (let i = 0; i < input.length; i += 4) sq += input[i] * input[i];
    $('audioBar').style.width = Math.min(100, Math.round(Math.sqrt(sq / Math.max(1, input.length / 4)) * 380)) + '%';

    const out = [];
    let pos = resamplePos;
    while (pos < input.length) {
      const idx = Math.floor(pos), frac = pos - idx;
      const s0 = input[idx] || 0, s1 = input[Math.min(idx + 1, input.length - 1)] || s0;
      const v = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
      out.push(v < 0 ? Math.round(v * 32768) : Math.round(v * 32767));
      pos += ratio;
    }
    resamplePos = pos - input.length;
    if (!out.length) return;
    pcmPending.push(out); pcmPendingLen += out.length;
    if (pcmPendingLen >= TARGET_SAMPLES) {
      const merged = new Int16Array(pcmPendingLen);
      let off = 0;
      for (const arr of pcmPending) { merged.set(arr, off); off += arr.length; }
      pcmPending = []; pcmPendingLen = 0;
      if (ws.bufferedAmount < 64000) { try { ws.send(merged.buffer); } catch {} }
    }
  };
  audioSrc.connect(audioProc);
  audioProc.connect(zeroGain);
  zeroGain.connect(audioCtx.destination);
  tracks[0].onended = () => {
    teardownAudioPipeline();
    if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'audio_meta', active: false }));
  };
  setAudioUi(audioEnabled);
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'audio_meta', active: true, surface }));
  return true;
}

function connectScreenWs() {
  if (wsReconnectTimer) { clearTimeout(wsReconnectTimer); wsReconnectTimer = null; }
  if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
  const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
  ws = new WebSocket(proto + location.host + '/ws/screen');
  ws.onopen = () => {
    $('wsPill').textContent = '已连接'; $('wsPill').className = 'pill ok';
    $('btnShare').disabled = false;
  };
  ws.onclose = (ev) => {
    $('wsPill').textContent = '已断开'; $('wsPill').className = 'pill warn';
    $('btnShare').disabled = true;
    if (stream) stopShare();
    if (!$('appView').classList.contains('hidden') && ev.code !== 4401) {
      wsReconnectTimer = setTimeout(connectScreenWs, 3500);
    }
  };
  ws.onmessage = (ev) => {
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'status') {
      if (msg.mode) setModeUi(msg.mode);
      if (msg.screen?.audio && typeof msg.screen.audio.enabled === 'boolean') setAudioUi(msg.screen.audio.enabled);
      if (msg.callState === 'in_call') {
        $('callFusePill').textContent = '🎙️ 已融合 QQ 语音（三通道）'; $('callFusePill').className = 'pill ok';
        $('topCallPill').textContent = '🎙️ 通话中'; $('topCallPill').className = 'pill ok';
      } else {
        $('callFusePill').textContent = '💬 独立陪看模式'; $('callFusePill').className = 'pill';
      }
    } else if (msg.type === 'snap_now') {
      captureAndPush(true);
    } else if (msg.type === 'screen_audio') {
      $('subText').textContent = (msg.isFinal ? '' : '… ') + (msg.text || '');
    } else if (msg.type === 'reply') {
      addMsg('ai', '🐳 ' + msg.text + (msg.ms ? '  (' + msg.ms + 'ms)' : ''));
      if (msg.audio?.data) playWavBase64(msg.audio.data);
    } else if (msg.type === 'event' && msg.event) {
      if (msg.event.kind === 'watch_along') addMsg('ai', '🐳 [主动吐槽] ' + msg.event.text);
      else if (msg.event.kind === 'screen_reply') addMsg('ai', '🐳 [通话看屏] ' + msg.event.text);
      else addMsg('sys', msg.event.text);
    }
  };
}

async function startShare() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
    return toast('当前浏览器不支持录屏，请用电脑 Chrome/Edge 访问', 'err');
  }
  try {
    const wantAudio = $('wantAudioChk').checked;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 2 },
        audio: wantAudio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false
      });
    } catch (firstErr) {
      if (wantAudio && (firstErr?.name === 'TypeError' || firstErr?.name === 'OverconstrainedError')) {
        stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 2 }, audio: true });
      } else throw firstErr;
    }
    $('vid').srcObject = stream; $('vid').style.display = 'block'; $('ph').style.display = 'none';
    $('btnStop').disabled = false; $('btnShare').disabled = true;
    prevGrid = null; sentCount = 0; lastPushAt = 0;
    const vTrack = stream.getVideoTracks()[0];
    const surface = vTrack?.getSettings?.()?.displaySurface || 'unknown';
    vTrack.onended = () => stopShare();
    imgCap = (typeof ImageCapture !== 'undefined') ? new ImageCapture(vTrack) : null;
    bgTimer = createBgTimer(() => captureAndPush(false), 1400);
    setTimeout(() => captureAndPush(true), 250);

    const gotAudio = wantAudio && startAudioPipeline(stream, surface);
    if (gotAudio) {
      addMsg('sys', '已开启物理三通道：实时低延迟画面 + ' + (surface === 'browser' ? '标签页独立音频' : '系统音频（AI 说话自动防回声）'));
      $('subText').textContent = '通道 2 已接通，正在静默等待视频/游戏台词…';
    } else if (wantAudio) {
      addMsg('sys', '已共享画面（未捕获音频轨；如需听视频台词，重新共享时勾选弹窗底部的「分享音频」）');
    } else {
      addMsg('sys', '已开启纯画面共享');
    }
  } catch (e) {
    addMsg('sys', '未开启共享：' + e.message);
  }
}

function createBgTimer(fn, ms) {
  try {
    const blob = new Blob(['let t=setInterval(()=>postMessage(1),' + ms + ');onmessage=()=>clearInterval(t);'], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    const w = new Worker(url);
    w.onmessage = () => fn();
    return { stop() { try { w.postMessage(0); w.terminate(); } catch {} URL.revokeObjectURL(url); } };
  } catch {
    const id = setInterval(fn, ms);
    return { stop() { clearInterval(id); } };
  }
}

async function grabLiveFrame() {
  const track = stream && stream.getVideoTracks ? stream.getVideoTracks()[0] : null;
  if (track && track.readyState === 'live' && typeof ImageCapture !== 'undefined') {
    try {
      if (!imgCap || imgCap.track !== track) imgCap = new ImageCapture(track);
      const bmp = await imgCap.grabFrame();
      return { src: bmp, w: bmp.width, h: bmp.height, close: () => { try { bmp.close(); } catch {} } };
    } catch {}
  }
  const v = $('vid');
  if (!v.videoWidth || !v.videoHeight) return null;
  return { src: v, w: v.videoWidth, h: v.videoHeight, close: () => {} };
}

function stopShare() {
  if (bgTimer) { bgTimer.stop(); bgTimer = null; }
  imgCap = null; capBusy = false;
  teardownAudioPipeline();
  if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
  $('vid').srcObject = null; $('vid').style.display = 'none'; $('ph').style.display = 'block';
  $('btnStop').disabled = true;
  if (ws && ws.readyState === 1) {
    $('btnShare').disabled = false;
    ws.send(JSON.stringify({ type: 'stop_share' }));
  }
  $('statLeft').textContent = '已停止共享';
  $('subText').textContent = '已停止共享并清空内存台词缓存';
}

async function captureAndPush(forceSnap = false) {
  if (capBusy || !stream || !ws || ws.readyState !== 1 || curMode === 'off') return;
  const nowCheck = Date.now();
  // 随问随看(on_demand)模式极致省流：静默期每 6 秒仅保底抓 1 帧（留给“刚才怎么了”做对比），
  // 你一开口服务端会立刻发 snap_now (forceSnap=true) 毫秒级抓取当下画面，画质与实时性零损失、带宽与编码耗电狂降 ~80%！
  if (!forceSnap && curMode === 'on_demand' && lastPushAt && nowCheck - lastPushAt < 6000) {
    return;
  }
  // 严格背压保护：若上一帧还没传完，跳过中间帧绝不在 WS 队列里积压旧画面！
  if (!forceSnap && ws.bufferedAmount > 32768) {
    $('statLeft').textContent = '网络发包中，跳过旧帧防滞后 (' + Math.round(ws.bufferedAmount / 1024) + 'KB)';
    return;
  }
  if (forceSnap && ws.bufferedAmount > 131072) return;
  capBusy = true;
  let grabbed = null;
  try {
    grabbed = await grabLiveFrame();
    if (!grabbed) return;
    diffCtx.drawImage(grabbed.src, 0, 0, 16, 9);
    const px = diffCtx.getImageData(0, 0, 16, 9).data;
    const grid = [];
    for (let i = 0; i < px.length; i += 4) grid.push(Math.round(px[i]*0.299 + px[i+1]*0.587 + px[i+2]*0.114));
    let diff = 1;
    if (prevGrid) {
      let s = 0;
      for (let i = 0; i < grid.length; i++) s += Math.abs(grid[i] - prevGrid[i]);
      diff = Math.min(1, s / (grid.length * 255));
    }
    $('diffBar').style.width = Math.min(100, Math.round(diff * 320)) + '%';
    const now = Date.now();
    // 主动陪看模式仅在明显画面变化(Δ≥0.065)或 12 秒保活时才编码上传；随问随看静止画面 12 秒保活
    const minDiff = curMode === 'watch_along' ? 0.065 : 0.025;
    if (!forceSnap && prevGrid && diff < minDiff && now - lastPushAt < 12000) {
      $('statLeft').textContent = (curMode === 'on_demand' ? '随问省流待机' : '画面平稳，省流待机') + ' (Δ=' + diff.toFixed(3) + ')';
      return;
    }
    prevGrid = grid; lastPushAt = now;
    const maxW = Number($('resSel').value) || 960;
    const scale = Math.min(1, maxW / grabbed.w);
    const w = Math.round(grabbed.w * scale), h = Math.round(grabbed.h * scale);
    capC.width = w; capC.height = h;
    capCtx.drawImage(grabbed.src, 0, 0, w, h);
    const q = maxW <= 960 ? 0.62 : 0.68;
    const dataUrl = capC.toDataURL('image/jpeg', q);
    const b64 = dataUrl.slice(dataUrl.indexOf(',') + 1);
    const kb = Math.round((b64.length * 3) / 4096);
    ws.send(JSON.stringify({
      type: 'frame', data: b64, changeScore: Number(diff.toFixed(3)), lumaGrid: grid,
      width: w, height: h, capturedAt: now, force: Boolean(forceSnap),
      label: $('labelInput').value.trim() || '桌面窗口'
    }));
    sentCount++;
    $('statLeft').textContent = (forceSnap ? '⚡即时抓取 ' : '推送中 ') + w + 'x' + h + ' · ' + kb + 'KB (Δ=' + diff.toFixed(3) + ')';
    $('statRight').textContent = '已推送 ' + sentCount + ' 帧';
  } finally {
    if (grabbed) grabbed.close();
    capBusy = false;
  }
}

function sendAsk() {
  const txt = $('askInput').value.trim();
  if (!txt || !ws || ws.readyState !== 1) return;
  $('askInput').value = '';
  addMsg('me', txt);
  ws.send(JSON.stringify({ type: 'ask', text: txt, tts: $('ttsChk').checked }));
}
$('btnShare').onclick = startShare;
$('btnStop').onclick = stopShare;
$('btnAsk').onclick = sendAsk;
$('btnClearLog').onclick = () => { $('chat').innerHTML = ''; };
$('btnToggleAudio').onclick = () => {
  const next = !audioEnabled;
  setAudioUi(next);
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'set_audio', enabled: next }));
};
$('askInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') sendAsk(); });
document.querySelectorAll('.modeBtn').forEach(b => b.onclick = () => {
  setModeUi(b.dataset.mode);
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ type: 'set_mode', mode: b.dataset.mode }));
});

// ── 游戏伴侣（MC 1.21.1 自休眠私服 + Neuro-API Steam 直连） ──
let lastGameToken = '';
async function loadGameToken() {
  try {
    const d = await api('/api/game/token');
    lastGameToken = d.token || '';
    const origin = window.location.origin;
    $('steamLinkCmd').textContent = 'node pet-game-link.mjs --portal ' + origin + ' --token ' + lastGameToken + ' --insecure';
  } catch {}
}

async function loadGameStatus() {
  try {
    const d = await api('/api/game/status');
    const mc = d.mc || {};
    const hostOnly = window.location.hostname;
    $('mcAddrText').textContent = hostOnly + ':' + (mc.publicPort || 25565);

    const stMap = { sleeping: '🌙 休眠中 (0MB)', starting: '⏳ 唤醒中…', running: '🟢 运行中', stopping: '💾 保存关服中…' };
    $('mcStatePill').textContent = stMap[mc.state] || (mc.state || '未知');
    $('mcStatePill').className = 'pill ' + (mc.state === 'running' ? 'ok' : (mc.state === 'starting' ? 'warn' : ''));
    $('mcPlayersText').textContent = (mc.onlinePlayers && mc.onlinePlayers.length) ? mc.onlinePlayers.join('、') : '暂无在线';
    $('mcIdleText').textContent = mc.state === 'running'
      ? (mc.humanPlayers?.length ? ('游玩中 · 已运行 ' + Math.round((mc.uptimeSec || 0) / 60) + 'min') : ('无人计时 ' + Math.round((mc.idleSec || 0) / 60) + '/' + (mc.idleSleepMin || 10) + 'min 后自动休眠'))
      : '等待唤醒';

    // 渲染 MC 用户名白名单与敲门 IP
    const players = mc.access?.allowedPlayers || [];
    $('mcPlayerChips').innerHTML = players.length
      ? players.map(p => '<span class="chip">' + esc(p) + ' <button class="x" onclick="removeMcPlayer(\\'' + esc(p) + '\\')">×</button></span>').join('')
      : '<span style="font-size:12px;color:var(--muted)">未限定用户名（任何已敲门 IP 的玩家均可进入）</span>';
    const ips = mc.access?.allowedIps || [];
    $('mcIpChips').innerHTML = ips.length
      ? ips.map(x => {
          const leftH = x.expiresAt ? Math.max(1, Math.round((x.expiresAt - Date.now()) / 3600000)) + 'h' : '永久';
          return '<span class="chip">' + esc(x.ip) + ' (' + leftH + ') <button class="x" onclick="removeMcIp(\\'' + esc(x.ip) + '\\')">×</button></span>';
        }).join('')
      : '<span style="font-size:12px;color:var(--muted)">暂无放行 IP（点上方绿色按钮立即放行你当前电脑 IP）</span>';

    // 游戏大脑状态
    $('chkGameAuto').checked = d.settings?.autonomous !== false;
    $('chkGameVoice').checked = d.settings?.voiceCommentary !== false;
    const active = (d.sessions || [])[0] || null;
    if (active) {
      $('gameActivePill').textContent = '🟢 ' + active.game + ' (' + active.actionCount + '技能)';
      $('gameActivePill').className = 'pill ok';
      const t = active.telemetry || {};
      const lines = [];
      if (Number.isFinite(t.hp)) lines.push('❤️ 血量 ' + t.hp + '/' + (t.maxHp || 20) + ' · 🍗 饥饿 ' + (t.food ?? '-') + '/20 · 🕒 ' + (t.timeOfDay || '-'));
      if (t.pos) lines.push('📍 坐标 (' + t.pos.x + ', ' + t.pos.y + ', ' + t.pos.z + ') · 🎯 当前：' + (t.activeTask || '待命'));
      if (Array.isArray(t.nearbyPlayers) && t.nearbyPlayers.length) {
        lines.push('👥 附近玩家：' + t.nearbyPlayers.map(p => p.name + (p.dist !== null ? '(' + p.dist + '格)' : '')).join('、'));
      }
      if (Array.isArray(t.nearbyMobs) && t.nearbyMobs.length) {
        lines.push('👾 附近怪物：' + t.nearbyMobs.map(m => m.name + '(' + m.dist + '格)').join('、'));
      }
      if (Array.isArray(t.inventory) && t.inventory.length) {
        lines.push('🎒 背包：' + t.inventory.slice(0, 10).map(i => i.name + '×' + i.count).join('、'));
      }
      $('gameTelemetryBox').textContent = lines.length ? lines.join('\\n') : ('已连接《' + active.game + '》，等待游戏状态同步…');
      const acts = (active.recentActions || []).slice().reverse();
      $('gameActionLog').innerHTML = acts.length
        ? acts.map(a => '<div class="msg ' + (a.success ? 'ai' : 'sys') + '">' + esc(a.name) + '(' + esc(a.args ? JSON.stringify(a.args) : '') + ') → ' + esc(a.message || (a.success ? '完成' : '失败')) + (a.say ? ' | 「' + esc(a.say) + '」' : '') + '</div>').join('')
        : '<div class="empty">暂无游戏行动记录</div>';
    } else {
      $('gameActivePill').textContent = '待机（未连游戏）';
      $('gameActivePill').className = 'pill';
      $('gameTelemetryBox').textContent = '目前没有游戏接入；点左侧唤醒 MC，或在 Windows 运行下方 Steam 桥接命令接入小丑牌等 Neuro-API 游戏。';
      $('gameActionLog').innerHTML = '<div class="empty">等待游戏接入…</div>';
    }
  } catch (err) {
    $('mcStatePill').textContent = '离线';
  }
}

window.removeMcPlayer = async (name) => {
  try { await api('/api/mc/access', { method: 'POST', body: JSON.stringify({ removePlayer: name }) }); loadGameStatus(); } catch (e) { toast(e.message, 'err'); }
};
window.removeMcIp = async (ip) => {
  try { await api('/api/mc/access', { method: 'POST', body: JSON.stringify({ removeIp: ip }) }); loadGameStatus(); } catch (e) { toast(e.message, 'err'); }
};
$('btnMcWake').onclick = async () => {
  $('btnMcWake').disabled = true;
  try {
    const r = await api('/api/mc/wake', { method: 'POST', body: JSON.stringify({ hours: 24 }) });
    toast(r.alreadyRunning ? '已放行当前 IP，MC 正在运行中！' : '已放行当前 IP，正在唤醒 MC 世界（约 15 秒）…');
    loadGameStatus();
  } catch (e) { toast(e.message, 'err'); }
  finally { $('btnMcWake').disabled = false; }
};
$('btnMcStop').onclick = async () => {
  if (!confirm('确定保存世界并让 MC 服务器休眠关服吗？')) return;
  try { await api('/api/mc/stop', { method: 'POST', body: '{}' }); toast('正在存档关服…'); loadGameStatus(); } catch (e) { toast(e.message, 'err'); }
};
$('btnMcBotSpawn').onclick = async () => {
  try { await api('/api/mc/bot', { method: 'POST', body: JSON.stringify({ action: 'spawn' }) }); toast('已发出召唤指令'); loadGameStatus(); } catch (e) { toast(e.message, 'err'); }
};
$('btnMcAddPlayer').onclick = async () => {
  const p = $('mcAddPlayerInput').value.trim();
  if (!p) return;
  try {
    await api('/api/mc/access', { method: 'POST', body: JSON.stringify({ addPlayer: p }) });
    $('mcAddPlayerInput').value = '';
    toast('已加入 MC 白名单：' + p);
    loadGameStatus();
  } catch (e) { toast(e.message, 'err'); }
};
async function sendGameCommand(text) {
  const q = String(text || '').trim();
  if (!q) return;
  try {
    const r = await api('/api/game/command', { method: 'POST', body: JSON.stringify({ from: '主人', text: q, via: 'portal' }) });
    toast(r.reply || '指令已发送');
    loadGameStatus();
  } catch (e) { toast(e.message, 'err'); }
}
$('btnGameCmd').onclick = () => { const q = $('gameCmdInput').value.trim(); $('gameCmdInput').value = ''; sendGameCommand(q); };
$('gameCmdInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('btnGameCmd').click(); });
document.querySelectorAll('.mcQuickBtn').forEach(b => b.onclick = () => sendGameCommand(b.dataset.cmd));
$('chkGameAuto').onchange = () => api('/api/game/config', { method: 'POST', body: JSON.stringify({ autonomous: $('chkGameAuto').checked }) }).then(() => toast('已更新自主行动开关')).catch(e => toast(e.message, 'err'));
$('chkGameVoice').onchange = () => api('/api/game/config', { method: 'POST', body: JSON.stringify({ voiceCommentary: $('chkGameVoice').checked }) }).then(() => toast('已更新语音联动开关')).catch(e => toast(e.message, 'err'));
$('btnCopyMcAddr').onclick = () => navigator.clipboard?.writeText($('mcAddrText').textContent).then(() => toast('已复制服务器地址'));
$('btnCopySteamCmd').onclick = () => navigator.clipboard?.writeText($('steamLinkCmd').textContent).then(() => toast('已复制 Windows 启动命令'));
$('btnRotateGameTok').onclick = async () => {
  if (!confirm('重置后旧的 Steam 桥接密钥将立即失效，确定重置吗？')) return;
  try { await api('/api/game/token/rotate', { method: 'POST', body: '{}' }); toast('密钥已重置'); loadGameToken(); } catch (e) { toast(e.message, 'err'); }
};

// ── B 站独立创作者中心逻辑 ──
function escHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function loadBiliStudio(forceRefresh = false) {
  try {
    const [st, dr, ib, pb, qu] = await Promise.all([
      api('/api/bili/status' + (forceRefresh ? '?refresh=1' : '')),
      api('/api/bili/drafts'),
      api('/api/bili/inbox'),
      api('/api/bili/published'),
      api('/api/bili/queue').catch(() => ({ ok: true, queue: { enabled: true, items: [] } }))
    ]);
    const acc = st.account || {};
    if (acc.loggedIn) {
      $('biliAccountBox').innerHTML = '<span class="pill ok">已登录</span> <b>' + escHtml(acc.uname) + '</b> (UID: ' + escHtml(acc.mid) + ', Lv.' + (acc.level || 0) + ') · 粉丝 <b>' + (acc.follower || 0) + '</b><br/><span style="color:var(--muted)">简介：' + escHtml(acc.sign || '（未设置简介，建议写明小鲸鲸是 AI）') + '</span>';
    } else {
      $('biliAccountBox').innerHTML = '<span class="pill warn">未登录</span> ' + escHtml(acc.message || '请先运行下方命令扫码登录');
    }
    const set = st.settings || {};
    if (set.commentMode) $('biliCommentMode').value = set.commentMode;
    if (set.dmMode) $('biliDmMode').value = set.dmMode;
    const q = st.quota || {};
    $('biliQuotaPill').textContent = '今日 评论 ' + (q.comments || 0) + '/' + (set.maxCommentsPerDay || 12) + ' · 私信 ' + (q.dms || 0) + '/' + (set.maxDmsPerDay || 10) + ' · 动态 ' + (q.dynamics || 0) + '/' + (set.maxDynamicsPerDay || 1);

    const jobs = st.jobs || [];
    $('biliJobsBox').innerHTML = jobs.length
      ? jobs.map(j => '<div>⏳ [' + escHtml(j.status) + '] 《' + escHtml(j.title) + '》 ' + escHtml((j.logs || []).slice(-1)[0] || j.error || '') + '</div>').join('')
      : '当前无进行中的制片任务';
    if (window._biliJobPollTimer) { clearTimeout(window._biliJobPollTimer); window._biliJobPollTimer = null; }
    if (jobs.some(j => j.status === 'running') && !$('tab-bili').classList.contains('hidden')) {
      window._biliJobPollTimer = setTimeout(() => loadBiliStudio(false), 10000);
    }

    const queueObj = qu.queue || { enabled: true, items: [] };
    if ($('biliQueueEnabled')) $('biliQueueEnabled').checked = Boolean(queueObj.enabled);
    const qItems = queueObj.items || [];
    const qPending = qItems.filter(x => x.status === 'pending').length;
    const qDone = qItems.filter(x => x.status === 'done').length;
    if ($('biliQueueMeta')) {
      const pubTime = String(queueObj.publishHour ?? 18).padStart(2, '0') + ':' + String(queueObj.publishMinute ?? 0).padStart(2, '0');
      const modeTxt = queueObj.autoScheduleDaily !== false
        ? ('<b>质检通过自动传 B 站次日 ' + pubTime + ' 定时发布，当晚可随时审核/撤回</b>')
        : '<b>仅存本地草稿箱</b>';
      $('biliQueueMeta').innerHTML = '每天 <b>' + escHtml(queueObj.scheduleTime || '18:00') + '</b> 自动取 1 首制作（' + modeTxt + '）· 待制作 <b>' + qPending + '</b> 首 · 已完成 <b>' + qDone + '</b> 首'
        + (queueObj.lastRunDate ? (' · 最近完成：' + escHtml(queueObj.lastRunDate)) : '');
    }
    if ($('biliQueueList')) {
      $('biliQueueList').innerHTML = qItems.length ? qItems.map((it, idx) => {
        const cls = it.status === 'done' ? 'ok' : (it.status === 'failed' ? 'warn' : (it.status === 'running' ? 'accent' : ''));
        return '<div class="callItem" data-qid="' + escHtml(it.id) + '" style="display:flex;align-items:center;justify-content:space-between;gap:8px">'
          + '<div style="min-width:0;flex:1">'
          + '<span class="pill ' + cls + '">' + escHtml(it.status) + '</span> '
          + (it.requestedBy ? ('<span class="pill accent">🎵 点歌 @' + escHtml(it.requestedBy) + (it.requestCount > 1 ? (' ×' + it.requestCount) : '') + (it.commentLikes > 0 ? (' · 👍' + it.commentLikes) : '') + (it.commentReplies > 0 ? (' · 💬' + it.commentReplies) : '') + (it.rankScore ? (' · ' + it.rankScore + '分') : '') + '</span> ') : '')
          + '<b>' + (idx + 1) + '. 《' + escHtml(it.song) + '》</b>'
          + (it.artist ? (' <span style="color:var(--muted)">- ' + escHtml(it.artist) + '</span>') : '')
          + (it.error ? ('<div style="color:var(--danger);font-size:12px">' + escHtml(it.error) + '</div>') : '')
          + '</div>'
          + '<div class="row" style="gap:4px;flex-shrink:0">'
          + (it.status === 'pending' ? '<button class="sm biliQBoostBtn" title="投币/铁粉优先加权 +50 分">🪙 加权</button>' : '')
          + (it.status === 'pending' && idx > 0 ? '<button class="sm biliQTopBtn" title="置顶下一首制作">置顶</button>' : '')
          + (it.status === 'failed' || it.status === 'done' ? '<button class="sm biliQResetBtn">重排</button>' : '')
          + '<button class="sm danger biliQDelBtn">删</button>'
          + '</div></div>';
      }).join('') : '<div class="empty">唱歌列表为空，在上方添加想让小鲸鲸唱的歌吧</div>';
      document.querySelectorAll('#biliQueueList .callItem').forEach(row => {
        const qid = row.dataset.qid;
        row.querySelector('.biliQBoostBtn')?.addEventListener('click', async () => {
          try { await api('/api/bili/queue/' + encodeURIComponent(qid) + '/boost', { method: 'POST', body: JSON.stringify({ delta: 50 }) }); toast('已增加 +50 投币/优先热度分并重排'); loadBiliStudio(); }
          catch (e) { toast(e.message, 'err'); }
        });
        row.querySelector('.biliQTopBtn')?.addEventListener('click', async () => {
          try { await api('/api/bili/queue/' + encodeURIComponent(qid) + '/move-top', { method: 'POST', body: '{}' }); loadBiliStudio(); }
          catch (e) { toast(e.message, 'err'); }
        });
        row.querySelector('.biliQResetBtn')?.addEventListener('click', async () => {
          try { await api('/api/bili/queue/' + encodeURIComponent(qid) + '/reset', { method: 'POST', body: '{}' }); loadBiliStudio(); }
          catch (e) { toast(e.message, 'err'); }
        });
        row.querySelector('.biliQDelBtn')?.addEventListener('click', async () => {
          try { await api('/api/bili/queue/' + encodeURIComponent(qid) + '/delete', { method: 'POST', body: '{}' }); loadBiliStudio(); }
          catch (e) { toast(e.message, 'err'); }
        });
      });
    }

    const drafts = dr.drafts || [];
    const fmtBj = (iso) => {
      if (!iso) return '';
      const ms = Date.parse(iso);
      if (!Number.isFinite(ms)) return '';
      return new Date(ms + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16);
    };
    const statusLabel = (d) => {
      if (d.status === 'scheduled') return '🕒 定时发布 ' + (fmtBj(d.scheduledPublishAt) || '');
      if (d.status === 'published') return '✅ 已发布';
      if (d.status === 'cancelled_by_user') return '🛑 已取消';
      if (d.status === 'pending_review') return '📝 待审核';
      if (d.status === 'uploading') return '⬆️ 上传中';
      if (d.status === 'failed') return '⚠️ 失败';
      if (d.status === 'rejected') return '已驳回';
      return d.status || '';
    };
    $('biliDraftsList').innerHTML = drafts.length ? drafts.map(d => {
      const tagsStr = Array.isArray(d.tags) ? d.tags.join(',') : '';
      const badgeCls = d.status === 'published' ? 'ok' : (d.status === 'failed' || d.status === 'rejected' || d.status === 'cancelled_by_user' ? 'warn' : 'accent');
      const qa = d.meta?.audioQa;
      const qaBadge = qa ? (' <span class="pill ' + (qa.passed === false ? 'warn' : 'ok') + '" title="' + escHtml(qa.summary || '') + '">' + (qa.passed === false ? '⚠️ 音质自检拦下' : '🎧 F0自检通过') + '</span>') : '';
      const canPublish = !['published', 'scheduled', 'uploading'].includes(d.status);
      return '<div class="biliDraft" data-did="' + escHtml(d.id) + '">'
        + '<div class="row" style="justify-content:space-between;margin-bottom:6px">'
        + '<span><span class="pill ' + badgeCls + '">' + escHtml(statusLabel(d)) + '</span>' + qaBadge + ' <b>' + escHtml(d.title) + '</b> ' + (d.bvid ? ('<code>' + escHtml(d.bvid) + '</code>') : '') + '</span>'
        + '<span class="hint" style="margin:0">' + escHtml((d.meta?.durationSec || 0) + 's · ' + (d.meta?.theme || 'storybook')) + '</span>'
        + '</div>'
        + (d.status !== 'rejected' ? ('<video class="biliVid" controls preload="metadata" poster="/api/bili/media/' + encodeURIComponent(d.id) + '?kind=cover" src="/api/bili/media/' + encodeURIComponent(d.id) + '?kind=video"></video>') : '')
        + '<div class="row" style="margin-bottom:6px"><input class="biliEditTitle" value="' + escHtml(d.title) + '" placeholder="B站标题" style="flex:1;min-width:200px" /><input class="biliEditTags" value="' + escHtml(tagsStr) + '" placeholder="逗号分隔标签" style="flex:1;min-width:180px" /></div>'
        + '<textarea class="biliEditDesc" placeholder="视频简介">' + escHtml(d.desc || '') + '</textarea>'
        + (d.error ? ('<div class="hint" style="color:var(--danger);margin-top:6px">错误：' + escHtml(d.error) + '</div>') : '')
        + '<div class="row" style="margin-top:8px">'
        + '<a class="sm primary" style="text-decoration:none;display:inline-flex;align-items:center;padding:6px 10px;border-radius:8px" href="/api/bili/media/' + encodeURIComponent(d.id) + '?kind=video&download=1">⬇️ 下载 1080p MP4</a>'
        + '<a class="sm" style="text-decoration:none;display:inline-flex;align-items:center;padding:6px 10px;border-radius:8px;border:1px solid var(--line);color:var(--text)" href="/api/bili/media/' + encodeURIComponent(d.id) + '?kind=cover&download=1">🖼️ 下载 16:9 封面</a>'
        + '<button class="sm biliCopyBtn">📋 复制文案</button>'
        + '<button class="sm biliSaveBtn">保存文案</button>'
        + (canPublish ? '<button class="sm primary biliSchedBtn">🕒 定时发 B 站(下个18:00)</button><button class="sm okBtn biliPubBtn">✅ 立即投稿</button><button class="sm danger biliRejBtn">驳回</button>' : '')
        + '</div></div>';
    }).join('') : '<div class="empty">暂无待审核 MV 草稿</div>';

    document.querySelectorAll('.biliDraft').forEach(box => {
      const id = box.dataset.did;
      box.querySelector('.biliCopyBtn')?.addEventListener('click', async () => {
        const txt = '标题：' + box.querySelector('.biliEditTitle').value + '\\n标签：' + box.querySelector('.biliEditTags').value + '\\n\\n简介：\\n' + box.querySelector('.biliEditDesc').value;
        try { await navigator.clipboard.writeText(txt); toast('标题/标签/简介已复制'); }
        catch { toast('浏览器未授权剪贴板，请手动复制', 'err'); }
      });
      box.querySelector('.biliSaveBtn')?.addEventListener('click', async () => {
        try {
          await api('/api/bili/drafts/' + encodeURIComponent(id) + '/update', {
            method: 'POST',
            body: JSON.stringify({
              title: box.querySelector('.biliEditTitle').value,
              tags: box.querySelector('.biliEditTags').value,
              desc: box.querySelector('.biliEditDesc').value
            })
          });
          toast('文案已保存');
        } catch (e) { toast(e.message, 'err'); }
      });
      box.querySelector('.biliSchedBtn')?.addEventListener('click', async () => {
        if (!confirm('确定将这条完整版 MV 上传到 B 站并排入下一个空闲 18:00 定时发布吗？')) return;
        try {
          toast('正在上传并设置定时发布，请稍候…');
          const r = await api('/api/bili/drafts/' + encodeURIComponent(id) + '/publish', { method: 'POST', body: JSON.stringify({ autoSlot: true }) });
          toast('已排入定时发布 ' + (r.bvid || ''));
          loadBiliStudio();
        } catch (e) { toast(e.message, 'err'); loadBiliStudio(); }
      });
      box.querySelector('.biliPubBtn')?.addEventListener('click', async () => {
        if (!confirm('确定立即将这条完整版 MV 投稿公开到小鲸鲸的 B 站账号吗？')) return;
        try {
          toast('正在上传投稿，请稍候…');
          const r = await api('/api/bili/drafts/' + encodeURIComponent(id) + '/publish', { method: 'POST', body: '{}' });
          toast('投稿成功 ' + (r.bvid || ''));
          loadBiliStudio();
        } catch (e) { toast(e.message, 'err'); loadBiliStudio(); }
      });
      box.querySelector('.biliRejBtn')?.addEventListener('click', async () => {
        try {
          await api('/api/bili/drafts/' + encodeURIComponent(id) + '/reject', { method: 'POST', body: '{}' });
          toast('已驳回草稿');
          loadBiliStudio();
        } catch (e) { toast(e.message, 'err'); }
      });
    });

    const inbox = (ib.inbox || []).slice(0, 20);
    $('biliInboxList').innerHTML = inbox.length ? inbox.map(it => {
      const cls = it.status === 'sent' ? 'ok' : (it.status === 'blocked' ? 'warn' : 'accent');
      return '<div class="callItem" data-iid="' + escHtml(it.id) + '">'
        + '<div class="meta"><span class="pill ' + cls + '">' + escHtml(it.channel + ' · ' + it.status) + '</span> ' + escHtml(it.senderName) + (it.target?.title ? (' @ 《' + escHtml(it.target.title) + '》') : '') + '</div>'
        + '<div>来信：' + escHtml(it.incomingText) + '</div>'
        + (it.error ? ('<div style="color:var(--warn);font-size:12px;margin-top:4px">' + escHtml(it.error) + '</div>') : '')
        + (it.status === 'pending_review'
          ? ('<div class="askRow"><input class="biliReplyInput" value="' + escHtml(it.draftReply || '') + '" /><button class="sm okBtn biliApproveBtn">发送</button><button class="sm biliSkipBtn">跳过</button></div>')
          : (it.draftReply ? ('<div style="color:var(--muted);font-size:12px;margin-top:4px">回复：' + escHtml(it.draftReply) + '</div>') : ''))
        + '</div>';
    }).join('') : '<div class="empty">暂无评论或私信记录</div>';

    document.querySelectorAll('#biliInboxList .callItem').forEach(box => {
      const id = box.dataset.iid;
      box.querySelector('.biliApproveBtn')?.addEventListener('click', async () => {
        try {
          await api('/api/bili/inbox/' + encodeURIComponent(id) + '/approve', {
            method: 'POST',
            body: JSON.stringify({ text: box.querySelector('.biliReplyInput').value })
          });
          toast('回复已发出');
          loadBiliStudio();
        } catch (e) { toast(e.message, 'err'); }
      });
      box.querySelector('.biliSkipBtn')?.addEventListener('click', async () => {
        try {
          await api('/api/bili/inbox/' + encodeURIComponent(id) + '/skip', { method: 'POST', body: '{}' });
          loadBiliStudio();
        } catch (e) { toast(e.message, 'err'); }
      });
    });

    const pubs = pb.published || [];
    $('biliPubList').innerHTML = pubs.length ? pubs.map(v => {
      const s = v.stats || {};
      const stTag = v.status === 'scheduled'
        ? ('<span class="pill accent">🕒 定时 ' + escHtml(fmtBj(v.scheduledPublishAt)) + '</span> ')
        : (v.status === 'cancelled_by_user' ? '<span class="pill warn">🛑 已取消</span> ' : '');
      return '<div class="callItem"><div class="meta">' + stTag + escHtml(v.bvid || '审核中') + ' · ' + escHtml((v.publishedAt || '').slice(0, 10)) + '</div>'
        + '<div><b>' + escHtml(v.title) + '</b></div>'
        + '<div style="font-size:12px;color:var(--muted);margin-top:4px">播放 ' + (s.view || 0) + ' · 赞 ' + (s.like || 0) + ' · 币 ' + (s.coin || 0) + ' · 藏 ' + (s.favorite || 0) + ' · 评 ' + (s.reply || 0) + '</div></div>';
    }).join('') : '<div class="empty">还没有已发布稿件，审核通过第一条 MV 后会显示在这里</div>';
  } catch (e) {
    $('biliAccountBox').innerHTML = '<span class="pill warn">bili-studio 未运行</span> ' + escHtml(e.message);
  }
}

let biliQrTimer = null;
$('btnBiliQr').onclick = async () => {
  if (biliQrTimer) { clearInterval(biliQrTimer); biliQrTimer = null; }
  try {
    const r = await api('/api/bili/login/qr', { method: 'POST', body: '{}' });
    $('biliQrBox').classList.remove('hidden');
    if (r.qrDataUrl) $('biliQrImg').src = r.qrDataUrl;
    $('biliQrStatus').textContent = '请用已登录小鲸鲸 B 站账号的手机 App 扫码确认…';
    const authCode = r.authCode;
    let tries = 0;
    biliQrTimer = setInterval(async () => {
      tries += 1;
      if (tries > 70) {
        clearInterval(biliQrTimer); biliQrTimer = null;
        $('biliQrStatus').textContent = '二维码已超时，请重新点击「📱 扫码登录」';
        return;
      }
      try {
        const p = await api('/api/bili/login/poll', { method: 'POST', body: JSON.stringify({ authCode }) });
        $('biliQrStatus').textContent = p.message || p.status;
        if (p.status === 'success') {
          clearInterval(biliQrTimer); biliQrTimer = null;
          $('biliQrBox').classList.add('hidden');
          toast('B 站账号登录成功！');
          loadBiliStudio(true);
        } else if (p.status === 'expired' || p.status === 'error') {
          clearInterval(biliQrTimer); biliQrTimer = null;
        }
      } catch {}
    }, 2500);
  } catch (e) { toast(e.message, 'err'); }
};
$('btnBiliRefresh').onclick = () => loadBiliStudio(true);
$('btnBiliRenew').onclick = async () => {
  try { await api('/api/bili/account/renew', { method: 'POST', body: '{}' }); toast('Cookie 校验续期成功'); loadBiliStudio(true); }
  catch (e) { toast(e.message, 'err'); }
};
$('btnBiliProduce').onclick = async () => {
  const song = $('biliSongInput').value.trim();
  if (!song) return toast('请先输入歌名', 'err');
  try {
    await api('/api/bili/produce', {
      method: 'POST',
      body: JSON.stringify({
        song,
        artist: $('biliArtistInput').value.trim(),
        theme: $('biliThemeSel').value,
        drawCover: $('biliDrawChk').checked
      })
    });
    $('biliSongInput').value = '';
    $('biliArtistInput').value = '';
    toast('已启动完整版 MV 制片任务，完成后自动进入待审核箱');
    loadBiliStudio();
  } catch (e) { toast(e.message, 'err'); }
};
$('biliQueueEnabled').onchange = async () => {
  try {
    await api('/api/bili/queue/config', { method: 'POST', body: JSON.stringify({ enabled: $('biliQueueEnabled').checked }) });
    toast($('biliQueueEnabled').checked ? '已开启每日 18:00 自动创作下一首（次日 18:00 定时发布）' : '已暂停每日自动出片');
    loadBiliStudio();
  } catch (e) { toast(e.message, 'err'); }
};
$('btnBiliQAdd').onclick = async () => {
  const song = $('biliQSong').value.trim();
  if (!song) return toast('请输入歌名', 'err');
  try {
    await api('/api/bili/queue/add', {
      method: 'POST',
      body: JSON.stringify({
        song,
        artist: $('biliQArtist').value.trim(),
        moodHint: $('biliQMood').value.trim()
      })
    });
    $('biliQSong').value = '';
    $('biliQArtist').value = '';
    $('biliQMood').value = '';
    toast('已加入唱歌列表');
    loadBiliStudio();
  } catch (e) { toast(e.message, 'err'); }
};
$('btnBiliQueueRun').onclick = async () => {
  try {
    const r = await api('/api/bili/queue/run-next', { method: 'POST', body: JSON.stringify({ force: true }) });
    toast(r.skipped ? r.reason : ('已启动制作《' + (r.item?.song || '') + '》'));
    loadBiliStudio();
  } catch (e) { toast(e.message, 'err'); }
};
$('btnBiliSaveSet').onclick = async () => {
  try {
    await api('/api/bili/settings', {
      method: 'POST',
      body: JSON.stringify({ commentMode: $('biliCommentMode').value, dmMode: $('biliDmMode').value })
    });
    toast('互动设置已保存');
    loadBiliStudio();
  } catch (e) { toast(e.message, 'err'); }
};
$('btnBiliPoll').onclick = async () => {
  try {
    const r = await api('/api/bili/poll', { method: 'POST', body: '{}' });
    toast('巡检完成：新增 ' + (r.added || 0) + ' 条，自动发出 ' + (r.sent || 0) + ' 条');
    loadBiliStudio();
  } catch (e) { toast(e.message, 'err'); }
};
$('btnBiliSyncStats').onclick = async () => {
  try {
    await api('/api/bili/stats/sync', { method: 'POST', body: '{}' });
    toast('稿件数据已同步');
    loadBiliStudio();
  } catch (e) { toast(e.message, 'err'); }
};
$('btnBiliDynSend').onclick = async () => {
  const text = $('biliDynInput').value.trim();
  if (!text) return toast('请输入动态正文', 'err');
  try {
    await api('/api/bili/dynamic', { method: 'POST', body: JSON.stringify({ text }) });
    $('biliDynInput').value = '';
    toast('动态已发布到 B 站空间');
    loadBiliStudio();
  } catch (e) { toast(e.message, 'err'); }
};

// 启动自动检测会话
api('/auth/me').then(() => showApp()).catch(() => showLogin());
</script>
</body>
</html>`;
}

// ── 主网关服务 ──
const cfg = loadConfig();
let authRecord = loadOrInitAuth();
const tlsInfo = ensureTlsCert(cfg);

// 内存会话表 + 登录防爆破表
const sessions = new Map(); // sid -> { username, createdAt, lastSeenAt }
const loginFails = new Map(); // ip -> { count, resetAt }

// SnowLuma 好友/群列表 30s 缓存
let rosterCache = { at: 0, friends: [], groups: [] };

async function fetchRoster(force = false) {
  const now = Date.now();
  if (!force && now - rosterCache.at < 30000 && (rosterCache.friends.length || rosterCache.groups.length)) {
    return rosterCache;
  }
  const cur = loadConfig();
  const headers = { 'content-type': 'application/json' };
  if (cur.onebotToken) headers.authorization = `Bearer ${cur.onebotToken}`;
  const [fRes, gRes] = await Promise.all([
    fetchJsonSafe(`${cur.onebotHttp}/get_friend_list`, { method: 'POST', headers, body: '{}' }).catch(() => null),
    fetchJsonSafe(`${cur.onebotHttp}/get_group_list`, { method: 'POST', headers, body: '{}' }).catch(() => null)
  ]);
  const friends = (Array.isArray(fRes?.json?.data) ? fRes.json.data : []).map((f) => ({
    uin: String(f.user_id || f.uin || ''),
    nickname: String(f.nickname || ''),
    remark: String(f.remark || '')
  })).filter((f) => f.uin);
  const groups = (Array.isArray(gRes?.json?.data) ? gRes.json.data : []).map((g) => ({
    groupId: String(g.group_id || ''),
    groupName: String(g.group_name || ''),
    memberCount: Number(g.member_count || 0)
  })).filter((g) => g.groupId);
  rosterCache = { at: now, friends, groups };
  return rosterCache;
}

function getValidSession(req) {
  const sid = parseCookies(req)[SESSION_COOKIE];
  if (!sid) return null;
  const s = sessions.get(sid);
  if (!s) return null;
  const now = Date.now();
  if (now - s.lastSeenAt > SESSION_TTL_MS) {
    sessions.delete(sid);
    return null;
  }
  s.lastSeenAt = now;
  return { sid, ...s };
}

function recordLoginFail(ip) {
  const now = Date.now();
  const cur = loginFails.get(ip);
  if (!cur || now > cur.resetAt) {
    loginFails.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    cur.count += 1;
  }
}

function isIpLocked(ip) {
  const cur = loginFails.get(ip);
  if (!cur) return false;
  if (Date.now() > cur.resetAt) {
    loginFails.delete(ip);
    return false;
  }
  return cur.count >= LOGIN_MAX_FAILS;
}

const STATIC_MIME = {
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.vrm': 'model/gltf-binary',
  '.glb': 'model/gltf-binary',
  '.moc3': 'application/octet-stream',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml'
};

function serveStaticFile(req, res, rootDir, rawRelPath, { cacheControl = 'public, max-age=604800', compressible = true } = {}) {
  let decoded;
  try {
    decoded = decodeURIComponent(String(rawRelPath || '')).replace(/^\/+/, '');
  } catch {
    sendJson(res, { ok: false, error: 'bad path' }, 400);
    return;
  }
  if (!decoded || decoded.includes('\0')) {
    sendJson(res, { ok: false, error: 'not found' }, 404);
    return;
  }
  const absRoot = path.resolve(rootDir);
  const absFile = path.resolve(absRoot, decoded);
  if (absFile !== absRoot && !absFile.startsWith(absRoot + path.sep)) {
    sendJson(res, { ok: false, error: 'forbidden' }, 403);
    return;
  }
  let st;
  try {
    st = fs.statSync(absFile);
    if (!st.isFile()) throw new Error('not a file');
  } catch {
    sendJson(res, { ok: false, error: 'not found' }, 404);
    return;
  }

  const ext = path.extname(absFile).toLowerCase();
  const mime = STATIC_MIME[ext] || 'application/octet-stream';
  const etag = `W/"${st.size}-${Math.floor(st.mtimeMs)}"`;

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', cacheControl);
  res.setHeader('ETag', etag);

  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304);
    res.end();
    return;
  }

  const acceptGzip = compressible && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
  if (acceptGzip) {
    const gzFile = `${absFile}.gz`;
    let gzStat = null;
    try {
      const s = fs.statSync(gzFile);
      if (s.isFile() && s.mtimeMs >= st.mtimeMs) gzStat = s;
    } catch {}
    res.setHeader('Vary', 'Accept-Encoding');
    if (gzStat) {
      res.writeHead(200, {
        'content-type': mime,
        'content-encoding': 'gzip',
        'content-length': gzStat.size
      });
      fs.createReadStream(gzFile).pipe(res);
      return;
    }
    res.writeHead(200, {
      'content-type': mime,
      'content-encoding': 'gzip'
    });
    fs.createReadStream(absFile).pipe(zlib.createGzip({ level: 6 })).pipe(res);
    return;
  }

  res.writeHead(200, {
    'content-type': mime,
    'content-length': st.size
  });
  fs.createReadStream(absFile).pipe(res);
}

const server = https.createServer({ key: tlsInfo.key, cert: tlsInfo.cert }, async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', `https://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    // 1. 主页 HTML / 手机 3D 视频通话全屏页 / PWA Manifest / 自托管 3D 引擎库
    if (req.method === 'GET' && (pathname === '/' || pathname === '/screen')) {
      setSecurityHeaders(res, true);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(renderPortalHtml());
      return;
    }
    if (req.method === 'GET' && pathname === '/video') {
      setSecurityHeaders(res, true);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(renderVideoCallHtml());
      return;
    }
    if (req.method === 'GET' && pathname === '/live') {
      setSecurityHeaders(res, true);
      const headers = { 'content-type': 'text/html; charset=utf-8' };
      // OBS 浏览器源带合法只读 ot=<overlayToken> 访问 overlay 模式时，种下作用域仅限 /live2d 与 /ws/live-mirror 的 HttpOnly Cookie
      if (urlObj.searchParams.get('mode') === 'overlay' && urlObj.searchParams.get('ot') && hasValidOverlayToken(req, urlObj)) {
        const otVal = encodeURIComponent(String(urlObj.searchParams.get('ot')).trim());
        headers['Set-Cookie'] = `${OVERLAY_COOKIE}=${otVal}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=86400`;
      }
      res.writeHead(200, headers);
      res.end(renderLiveStudioHtml());
      return;
    }
    if (req.method === 'GET' && pathname === '/manifest-video.json') {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8' });
      res.end(JSON.stringify({
        name: '小鲸鲸 · 3D 视频通话',
        short_name: '小鲸鲸视频',
        start_url: '/video',
        display: 'standalone',
        orientation: 'portrait',
        background_color: '#0b1020',
        theme_color: '#0b1020'
      }, null, 2));
      return;
    }
    if (req.method === 'GET' && pathname.startsWith('/vendor/three/')) {
      serveStaticFile(req, res, VENDOR_THREE_DIR, pathname.slice('/vendor/three/'.length), {
        cacheControl: 'public, max-age=604800'
      });
      return;
    }
    if (req.method === 'GET' && pathname.startsWith('/vendor/three-vrm/')) {
      serveStaticFile(req, res, VENDOR_VRM_DIR, pathname.slice('/vendor/three-vrm/'.length), {
        cacheControl: 'public, max-age=604800'
      });
      return;
    }
    if (req.method === 'GET' && pathname.startsWith('/vendor/live2d/')) {
      serveStaticFile(req, res, VENDOR_LIVE2D_DIR, pathname.slice('/vendor/live2d/'.length), {
        cacheControl: 'public, max-age=604800'
      });
      return;
    }
    // Live2D 模型分发：允许已登录管理员会话，或持有合法只读 OBS overlay Token 的浏览器源读取（绝不开放给未鉴权公网）
    if (req.method === 'GET' && pathname.startsWith('/live2d/')) {
      if (!getValidSession(req) && !hasValidOverlayToken(req, urlObj)) {
        return sendJson(res, { ok: false, error: '未登录' }, 401);
      }
      const relL2d = pathname.slice('/live2d/'.length);
      const isCompressedImg = /\.(png|webp|jpg|jpeg)$/i.test(relL2d);
      serveStaticFile(req, res, LIVE2D_DIR, relL2d, {
        cacheControl: 'private, max-age=604800',
        compressible: !isCompressedImg
      });
      return;
    }

    // 2. 登录 / 退出 / 检查会话
    if (req.method === 'POST' && pathname === '/auth/login') {
      if (!checkSameOrigin(req)) return sendJson(res, { ok: false, error: '非法来源' }, 403);
      const ip = getClientIp(req);
      if (isIpLocked(ip)) {
        return sendJson(res, { ok: false, error: '密码错误次数过多，请 10 分钟后再试' }, 429);
      }
      const body = await readJsonBody(req);
      const user = String(body.username || '').trim();
      const pass = String(body.password || '');
      authRecord = loadOrInitAuth();
      if (user !== authRecord.username || !verifyPassword(pass, authRecord)) {
        recordLoginFail(ip);
        log(`登录失败 ip=${ip} user=${user}`);
        return sendJson(res, { ok: false, error: '账号或密码错误' }, 401);
      }
      loginFails.delete(ip);
      const sid = crypto.randomBytes(32).toString('hex');
      sessions.set(sid, { username: user, createdAt: Date.now(), lastSeenAt: Date.now() });
      if (sessions.size > 32) {
        const oldest = sessions.keys().next().value;
        if (oldest) sessions.delete(oldest);
      }
      log(`管理员登录成功 ip=${ip}`);
      return sendJson(res, { ok: true, username: user }, 200, {
        'Set-Cookie': `${SESSION_COOKIE}=${sid}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
      });
    }

    if (req.method === 'POST' && pathname === '/auth/logout') {
      const s = getValidSession(req);
      if (s) sessions.delete(s.sid);
      return sendJson(res, { ok: true }, 200, {
        'Set-Cookie': `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`
      });
    }

    // 以下全部路由严格要求已登录会话 Cookie
    const session = getValidSession(req);
    if (!session) {
      return sendJson(res, { ok: false, error: '未登录' }, 401);
    }

    if (req.method === 'GET' && pathname === '/auth/me') {
      return sendJson(res, { ok: true, username: session.username });
    }

    if (req.method === 'GET' && pathname === '/auth/cert.crt') {
      setSecurityHeaders(res, false);
      res.writeHead(200, {
        'content-type': 'application/x-x509-ca-cert',
        'content-disposition': 'attachment; filename="dsh-pet-portal.crt"'
      });
      res.end(fs.readFileSync(tlsInfo.certPath));
      return;
    }

    if (req.method === 'POST' && pathname === '/auth/password') {
      if (!checkSameOrigin(req)) return sendJson(res, { ok: false, error: '非法来源' }, 403);
      const body = await readJsonBody(req);
      const oldPassword = String(body.oldPassword || '');
      const newPassword = String(body.newPassword || '').trim();
      if (newPassword.length < 8) return sendJson(res, { ok: false, error: '新密码至少 8 位' }, 400);
      if (!verifyPassword(oldPassword, authRecord)) return sendJson(res, { ok: false, error: '当前密码错误' }, 400);
      authRecord = saveAuthRecord(authRecord.username, newPassword);
      try { fs.rmSync(path.join(STATE_DIR, 'portal-initial-password.txt'), { force: true }); } catch {}
      // 注销除当前外的所有其他会话
      for (const k of sessions.keys()) {
        if (k !== session.sid) sessions.delete(k);
      }
      log('管理员已更新登录密码');
      return sendJson(res, { ok: true });
    }

    const cur = loadConfig();
    const internalTok = readConsoleToken();
    const internalHeaders = { 'content-type': 'application/json', ...(internalTok ? { 'X-Console-Token': internalTok } : {}) };

    // 3. 总览状态（最小字段暴露）
    if (req.method === 'GET' && pathname === '/api/overview') {
      const [br, ca] = await Promise.all([
        fetchJsonSafe(`${cur.bridgeBase}/api/status`, { headers: internalHeaders }).catch(() => null),
        fetchJsonSafe(`${cur.callBase}/health`).catch(() => null)
      ]);
      return sendJson(res, {
        ok: true,
        bridgeOnline: Boolean(br?.ok),
        mode: br?.json?.mode || '',
        ownerQQ: br?.json?.ownerQQ || null,
        call: ca?.json || null
      });
    }

    // 4. 白名单读取与热更新
    if (req.method === 'GET' && pathname === '/api/whitelists') {
      const force = urlObj.searchParams.get('refresh') === '1';
      const [chatWl, callWl, roster] = await Promise.all([
        fetchJsonSafe(`${cur.bridgeBase}/api/whitelist`, { headers: internalHeaders }).catch(() => null),
        fetchJsonSafe(`${cur.callBase}/api/call/whitelist`, { headers: internalHeaders }).catch(() => null),
        fetchRoster(force)
      ]);
      return sendJson(res, {
        ok: true,
        chat: chatWl?.json || { allow: { private: [], groups: [] }, deny: { private: [], groups: [] } },
        call: callWl?.json || { enabled: true, whitelist: [], allowGroupCall: false },
        friends: roster.friends,
        groups: roster.groups
      });
    }

    if (req.method === 'POST' && pathname === '/api/whitelists/chat') {
      if (!checkSameOrigin(req)) return sendJson(res, { ok: false, error: '非法来源' }, 403);
      const body = await readJsonBody(req);
      // 先拉取当前配置以无损保留 deny 与 ownerQQ（禁止从网页清空 ownerQQ）
      const prev = await fetchJsonSafe(`${cur.bridgeBase}/api/whitelist`, { headers: internalHeaders });
      if (!prev.ok || !prev.json) return sendJson(res, { ok: false, error: '无法连接 qq-bridge' }, 502);
      const cleanList = (arr, fallback) => Array.isArray(arr)
        ? [...new Set(arr.map((x) => String(x || '').trim()).filter((x) => /^\d{5,15}$/.test(x)).map(Number))]
        : fallback;
      const payload = {
        allow: {
          private: cleanList(body.private, prev.json.allow?.private || []),
          groups: cleanList(body.groups, prev.json.allow?.groups || [])
        },
        deny: prev.json.deny || { private: [], groups: [] }
      };
      const upd = await fetchJsonSafe(`${cur.bridgeBase}/api/whitelist`, {
        method: 'POST',
        headers: internalHeaders,
        body: JSON.stringify(payload)
      });
      if (!upd.ok) return sendJson(res, { ok: false, error: upd.json?.error || '保存失败' }, upd.status);
      log(`聊天白名单已更新：私聊=${payload.allow.private.join(',')} 群=${payload.allow.groups.join(',')}`);
      return sendJson(res, { ok: true, ...upd.json });
    }

    if (req.method === 'POST' && pathname === '/api/whitelists/call') {
      if (!checkSameOrigin(req)) return sendJson(res, { ok: false, error: '非法来源' }, 403);
      const body = await readJsonBody(req);
      const upd = await fetchJsonSafe(`${cur.callBase}/api/call/whitelist`, {
        method: 'POST',
        headers: internalHeaders,
        body: JSON.stringify(body)
      });
      if (!upd.ok) return sendJson(res, { ok: false, error: upd.json?.error || '保存通话白名单失败' }, upd.status);
      return sendJson(res, upd.json);
    }

    // 5. 看屏与 3D 视频通话 HTTP 接口与模型分发（严格鉴权）
    if (req.method === 'GET' && pathname.startsWith('/avatars/')) {
      serveStaticFile(req, res, AVATARS_DIR, pathname.slice('/avatars/'.length), {
        cacheControl: 'private, max-age=604800'
      });
      return;
    }
    if (req.method === 'GET' && pathname === '/api/live/pilot-script') {
      const scriptPath = path.join(path.dirname(new URL(import.meta.url).pathname), 'pet-live-pilot.mjs');
      if (!fs.existsSync(scriptPath)) return sendJson(res, { ok: false, error: '未找到 pet-live-pilot.mjs' }, 404);
      setSecurityHeaders(res, false);
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'content-disposition': 'attachment; filename="pet-live-pilot.mjs"'
      });
      res.end(fs.readFileSync(scriptPath));
      return;
    }
    if (req.method === 'GET' && (pathname === '/api/live/status' || pathname === '/api/live/room-info' || pathname === '/api/live/overlay-token')) {
      const r = await fetchJsonSafe(`${cur.callBase}${pathname}${urlObj.search}`, { headers: internalHeaders, timeoutMs: 15000 });
      return sendJson(res, r.json || { ok: false, error: 'qq-call 未响应' }, r.status || 502);
    }
    if (req.method === 'POST' && pathname === '/api/live/overlay-token/rotate') {
      if (!checkSameOrigin(req)) return sendJson(res, { ok: false, error: '非法来源' }, 403);
      const r = await fetchJsonSafe(`${cur.callBase}${pathname}`, { method: 'POST', headers: internalHeaders, timeoutMs: 10000 });
      return sendJson(res, r.json || { ok: false, error: 'qq-call 未响应' }, r.status || 502);
    }
    if (req.method === 'GET' && (pathname === '/api/video/status' || pathname === '/api/video/avatars')) {
      const r = await fetchJsonSafe(`${cur.callBase}${pathname}`, { headers: internalHeaders });
      return sendJson(res, r.json || { ok: false, error: 'qq-call 未响应' }, r.status || 502);
    }
    if (req.method === 'POST' && pathname === '/api/video/avatars/upload') {
      if (!checkSameOrigin(req)) return sendJson(res, { ok: false, error: '非法来源' }, 403);
      const upReq = http.request({
        hostname: '127.0.0.1',
        port: cur.callPort,
        path: `${pathname}${urlObj.search}`,
        method: 'POST',
        headers: {
          ...(internalTok ? { 'X-Console-Token': internalTok } : {}),
          ...(req.headers['x-avatar-filename'] ? { 'X-Avatar-Filename': req.headers['x-avatar-filename'] } : {}),
          'content-type': req.headers['content-type'] || 'application/octet-stream',
          ...(req.headers['content-length'] ? { 'content-length': req.headers['content-length'] } : {})
        }
      }, (upRes) => {
        setSecurityHeaders(res, false);
        res.writeHead(upRes.statusCode || 200, { 'content-type': upRes.headers['content-type'] || 'application/json; charset=utf-8' });
        upRes.pipe(res);
      });
      upReq.on('error', () => sendJson(res, { ok: false, error: 'qq-call 未运行' }, 502));
      req.pipe(upReq);
      return;
    }
    if (pathname === '/api/screen/status' && req.method === 'GET') {
      const r = await fetchJsonSafe(`${cur.callBase}/api/screen/status`, { headers: internalHeaders });
      return sendJson(res, r.json || { ok: false }, r.status);
    }
    if ((pathname === '/api/screen/mode' || pathname === '/api/screen/ask' || pathname === '/api/screen/audio-text') && req.method === 'POST') {
      if (!checkSameOrigin(req)) return sendJson(res, { ok: false, error: '非法来源' }, 403);
      const body = await readJsonBody(req);
      const r = await fetchJsonSafe(`${cur.callBase}${pathname}`, {
        method: 'POST',
        headers: internalHeaders,
        body: JSON.stringify(body),
        timeoutMs: 30000
      });
      return sendJson(res, r.json || { ok: false }, r.status);
    }

    // 6. 游戏伴侣 & MC 自休眠私服代理接口（严格鉴权，绝不暴露底层 Token）
    if (req.method === 'GET' && pathname === '/api/game/link-script') {
      const scriptPath = path.join(path.dirname(new URL(import.meta.url).pathname), 'pet-game-link.mjs');
      if (!fs.existsSync(scriptPath)) return sendJson(res, { ok: false, error: '未找到 pet-game-link.mjs' }, 404);
      setSecurityHeaders(res, false);
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'content-disposition': 'attachment; filename="pet-game-link.mjs"'
      });
      res.end(fs.readFileSync(scriptPath));
      return;
    }
    if (req.method === 'GET' && (pathname === '/api/game/status' || pathname === '/api/game/token' || pathname === '/api/mc/status')) {
      const r = await fetchJsonSafe(`${cur.gameBase}${pathname}`, { headers: internalHeaders });
      return sendJson(res, r.json || { ok: false, error: 'game-hub 未运行' }, r.status || 502);
    }
    if (req.method === 'POST' && (
      pathname === '/api/game/token/rotate' ||
      pathname === '/api/game/config' ||
      pathname === '/api/game/command' ||
      pathname === '/api/game/action' ||
      pathname === '/api/mc/wake' ||
      pathname === '/api/mc/stop' ||
      pathname === '/api/mc/access' ||
      pathname === '/api/mc/bot'
    )) {
      if (!checkSameOrigin(req)) return sendJson(res, { ok: false, error: '非法来源' }, 403);
      const body = await readJsonBody(req);
      // 唤醒 MC 时自动把当前已登录管理员的来源 IP 加入 24h 敲门放行名单
      if (pathname === '/api/mc/wake' && !body.knockIp) {
        body.knockIp = getClientIp(req);
        body.note = `portal:${session.username}`;
      }
      const r = await fetchJsonSafe(`${cur.gameBase}${pathname}`, {
        method: 'POST',
        headers: internalHeaders,
        body: JSON.stringify(body),
        timeoutMs: 25000
      });
      return sendJson(res, r.json || { ok: false, error: 'game-hub 未响应' }, r.status || 502);
    }

    // 7. B 站独立创作者中心代理（支持 Range 视频试看流与严格同源审批）
    if (req.method === 'GET' && /^\/api\/bili\/media\/[a-zA-Z0-9_-]+$/.test(pathname)) {
      const upReq = http.request({
        hostname: '127.0.0.1',
        port: cur.biliPort,
        path: `${pathname}${urlObj.search}`,
        method: 'GET',
        headers: {
          ...(internalTok ? { 'X-Console-Token': internalTok } : {}),
          ...(req.headers.range ? { range: req.headers.range } : {})
        }
      }, (upRes) => {
        setSecurityHeaders(res, false);
        const passHeaders = {};
        for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition']) {
          if (upRes.headers[k]) passHeaders[k] = upRes.headers[k];
        }
        res.writeHead(upRes.statusCode || 200, passHeaders);
        upRes.pipe(res);
      });
      upReq.on('error', () => sendJson(res, { ok: false, error: 'bili-studio 未运行' }, 502));
      upReq.end();
      return;
    }
    if (req.method === 'GET' && (
      pathname === '/api/bili/status' ||
      pathname === '/api/bili/drafts' ||
      pathname === '/api/bili/published' ||
      pathname === '/api/bili/inbox' ||
      pathname === '/api/bili/queue' ||
      pathname === '/api/bili/scheduled/next-slot'
    )) {
      const r = await fetchJsonSafe(`${cur.biliBase}${pathname}${urlObj.search}`, { headers: internalHeaders, timeoutMs: 20000 });
      return sendJson(res, r.json || { ok: false, error: 'bili-studio 未运行' }, r.status || 502);
    }
    if (req.method === 'POST' && (
      pathname === '/api/bili/account/renew' ||
      pathname === '/api/bili/account/bio' ||
      pathname === '/api/bili/login/qr' ||
      pathname === '/api/bili/login/poll' ||
      pathname === '/api/bili/settings' ||
      pathname === '/api/bili/produce' ||
      pathname === '/api/bili/drafts/import' ||
      pathname === '/api/bili/stats/sync' ||
      pathname === '/api/bili/poll' ||
      pathname === '/api/bili/dynamic' ||
      pathname === '/api/bili/queue/config' ||
      pathname === '/api/bili/queue/add' ||
      pathname === '/api/bili/queue/run-next' ||
      pathname === '/api/bili/scheduled/finalize' ||
      /^\/api\/bili\/queue\/[a-zA-Z0-9_-]+\/(delete|move-top|reset|boost)$/.test(pathname) ||
      /^\/api\/bili\/drafts\/[a-zA-Z0-9_-]+\/(update|publish|reject)$/.test(pathname) ||
      /^\/api\/bili\/inbox\/[a-zA-Z0-9_-]+\/(approve|skip)$/.test(pathname)
    )) {
      if (!checkSameOrigin(req)) return sendJson(res, { ok: false, error: '非法来源' }, 403);
      const body = await readJsonBody(req);
      const isUpload = /\/publish$/.test(pathname);
      const r = await fetchJsonSafe(`${cur.biliBase}${pathname}`, {
        method: 'POST',
        headers: internalHeaders,
        body: JSON.stringify(body),
        timeoutMs: isUpload ? 600000 : 45000
      });
      return sendJson(res, r.json || { ok: false, error: 'bili-studio 未响应' }, r.status || 502);
    }

    sendJson(res, { ok: false, error: 'not found' }, 404);
  } catch (err) {
    sendJson(res, { ok: false, error: String(err?.message ?? err) }, 500);
  }
});

// ── 受鉴权 WebSocket 透传（/ws/screen 物理三通道 + /ws/video 3D 视频通话 + /ws/live 演播台 + /ws/live-mirror OBS 镜像 + /ws/neuro 游戏伴侣） ──
const wss = new WebSocketServer({ noServer: true, maxPayload: 3 * 1024 * 1024 });

server.on('upgrade', (req, socket, head) => {
  const urlObj = new URL(req.url || '/', 'https://localhost');
  if (urlObj.pathname === '/ws/screen' || urlObj.pathname === '/ws/video' || urlObj.pathname === '/ws/live') {
    const session = getValidSession(req);
    if (!session || !checkSameOrigin(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const ch = urlObj.pathname === '/ws/video' ? 'video' : (urlObj.pathname === '/ws/live' ? 'live' : 'screen');
    wss.handleUpgrade(req, socket, head, (clientWs) => {
      wss.emit('connection', clientWs, req, ch);
    });
    return;
  }
  if (urlObj.pathname === '/ws/live-mirror') {
    const session = getValidSession(req);
    const otOk = hasValidOverlayToken(req, urlObj);
    if (!session && !otOk) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (clientWs) => {
      wss.emit('connection', clientWs, req, 'live-mirror');
    });
    return;
  }
  if (urlObj.pathname === '/ws/neuro' || urlObj.pathname === '/ws/game' || urlObj.pathname === '/ws/pilot') {
    const providedTok = String(urlObj.searchParams.get('token') || req.headers['x-game-token'] || '').trim();
    const expectedTok = readGameLinkToken();
    const session = getValidSession(req);
    const tokenOk = Boolean(expectedTok && providedTok && providedTok.length === expectedTok.length && crypto.timingSafeEqual(Buffer.from(providedTok), Buffer.from(expectedTok)));
    if (!tokenOk && !session) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const ch = urlObj.pathname === '/ws/pilot' ? 'pilot' : 'neuro';
    wss.handleUpgrade(req, socket, head, (clientWs) => {
      wss.emit('connection', clientWs, req, ch);
    });
    return;
  }
  socket.destroy();
});

wss.on('connection', (clientWs, req, channel = 'screen') => {
  const cur = loadConfig();
  const tok = readConsoleToken();
  const upstreamUrl = channel === 'neuro'
    ? `ws://127.0.0.1:${cur.gamePort}/ws/neuro?token=${encodeURIComponent(tok)}`
    : channel === 'pilot'
      ? `ws://127.0.0.1:${cur.callPort}/ws/pilot?token=${encodeURIComponent(tok)}`
      : channel === 'video'
        ? `ws://127.0.0.1:${cur.callPort}/ws/video?token=${encodeURIComponent(tok)}`
        : channel === 'live'
          ? `ws://127.0.0.1:${cur.callPort}/ws/live?token=${encodeURIComponent(tok)}`
          : channel === 'live-mirror'
            ? `ws://127.0.0.1:${cur.callPort}/ws/live-mirror?token=${encodeURIComponent(tok)}`
            : `ws://127.0.0.1:${cur.callPort}/ws/screen?token=${encodeURIComponent(tok)}`;
  const upstreamWs = new WebSocket(upstreamUrl, { maxPayload: 3 * 1024 * 1024 });
  const pendingToUp = [];

  upstreamWs.on('open', () => {
    for (const item of pendingToUp) {
      if (upstreamWs.readyState === WebSocket.OPEN) {
        try { upstreamWs.send(item.data, { binary: item.isBinary }); } catch {}
      }
    }
    pendingToUp.length = 0;
  });

  clientWs.on('message', (data, isBinary) => {
    if (upstreamWs.readyState === WebSocket.OPEN) {
      try { upstreamWs.send(data, { binary: isBinary }); } catch {}
    } else if (upstreamWs.readyState === WebSocket.CONNECTING && pendingToUp.length < 40) {
      pendingToUp.push({ data, isBinary });
    }
  });

  upstreamWs.on('message', (data, isBinary) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      try { clientWs.send(data, { binary: isBinary }); } catch {}
    }
  });

  const closeBoth = () => {
    try { if (clientWs.readyState === WebSocket.OPEN || clientWs.readyState === WebSocket.CONNECTING) clientWs.close(); } catch {}
    try { if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) upstreamWs.close(); } catch {}
  };
  clientWs.on('close', closeBoth);
  clientWs.on('error', closeBoth);
  upstreamWs.on('close', closeBoth);
  upstreamWs.on('error', closeBoth);
});

server.listen(cfg.port, cfg.host, () => {
  log(`HTTPS 远程管理台已监听 https://${cfg.publicHost || cfg.host}:${cfg.port}/`);
});
