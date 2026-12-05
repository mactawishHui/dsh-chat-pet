#!/usr/bin/env node
/**
 * pet-live-pilot.mjs — 跨平台（macOS / Windows）零依赖「小鲸鲸主播之手」本机键鼠控制器
 *
 * 作用：让云端 AI 虚拟主播「小鲸鲸」真正自己控制你电脑上的 B 站/视频播放器（暂停、倒回、快进、翻评论、点下一个视频）
 *       以及任意桌面/网页/单机游戏（按游戏方向键/空格/出牌点击），彻底告别“别人代玩、她只陪聊”。
 *
 * 安全铁律：
 *   1. 零任意命令执行：仅允许白名单内的播放快捷键、游戏常用按键与归一化坐标点击；
 *   2. 点击保护：默认仅开启键盘/播放控制；如需允许 AI 点击画面（如卡牌/选项/推荐视频），请加 --allow-click；
 *   3. 频率限流：每秒最多执行 2 次操作；随时按 Ctrl+C 或在 /live 演播台点「🛑 紧急暂停操控」立刻熔断；
 *   4. 走 TLS 加密 + GameToken 鉴权直连 https://<你的管理台>:8443/ws/pilot。
 *
 * 用法（macOS Terminal 或 Windows PowerShell）：
 *   node pet-live-pilot.mjs --portal https://<服务器IP或域名>:8443 --token <GameToken> [--allow-click] [--insecure]
 */

import tls from 'node:tls';
import net from 'node:net';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const ALLOW_KEYS = new Set([
  'space', 'enter', 'escape', 'tab', 'up', 'down', 'left', 'right',
  'w', 'a', 's', 'd', 'e', 'q', 'r', 'f', 'z', 'x', 'c', 'j', 'k', 'l',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
]);

// macOS virtual keycodes
const MAC_KEYCODE = {
  space: 49, enter: 36, escape: 53, tab: 48,
  left: 123, right: 124, down: 125, up: 126,
  a: 0, s: 1, d: 2, f: 3, z: 6, x: 7, c: 8, q: 12, w: 13, e: 14, r: 15,
  j: 38, k: 40, l: 37,
  '1': 18, '2': 19, '3': 20, '4': 21, '5': 23, '6': 22, '7': 26, '8': 28, '9': 25, '0': 29,
};

// Windows Virtual-Key codes
const WIN_VK = {
  space: 0x20, enter: 0x0D, escape: 0x1B, tab: 0x09,
  left: 0x25, up: 0x26, right: 0x27, down: 0x28,
  a: 0x41, c: 0x43, d: 0x44, e: 0x45, f: 0x46, j: 0x4A, k: 0x4B, l: 0x4C,
  q: 0x51, r: 0x52, s: 0x53, w: 0x57, x: 0x58, z: 0x5A,
  '0': 0x30, '1': 0x31, '2': 0x32, '3': 0x33, '4': 0x34,
  '5': 0x35, '6': 0x36, '7': 0x37, '8': 0x38, '9': 0x39,
};

function parseArgs(argv) {
  const out = {
    portal: process.env.PET_PORTAL_URL || '',
    token: process.env.PET_GAME_TOKEN || '',
    allowClick: false,
    insecure: false,
    region: null, // optional "x,y,w,h" in screen pixels
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--portal' && argv[i + 1]) out.portal = argv[++i];
    else if (a === '--token' && argv[i + 1]) out.token = argv[++i];
    else if (a === '--allow-click') out.allowClick = true;
    else if (a === '--insecure' || a === '-k') out.insecure = true;
    else if (a === '--region' && argv[i + 1]) {
      const parts = argv[++i].split(',').map(Number);
      if (parts.length === 4 && parts.every(Number.isFinite) && parts[2] > 50 && parts[3] > 50) {
        out.region = { x: parts[0], y: parts[1], w: parts[2], h: parts[3] };
      }
    }
  }
  return out;
}

const cfg = parseArgs(process.argv);
if (!cfg.portal || !cfg.token) {
  console.error('用法: node pet-live-pilot.mjs --portal https://<服务器IP或域名>:8443 --token <GameToken> [--allow-click] [--insecure]');
  process.exit(1);
}

const portalUrl = new URL(cfg.portal.startsWith('http') || cfg.portal.startsWith('ws') ? cfg.portal : `https://${cfg.portal}`);
const upstreamIsTls = portalUrl.protocol === 'https:' || portalUrl.protocol === 'wss:';
const upstreamHost = portalUrl.hostname;
const upstreamPort = Number(portalUrl.port || (upstreamIsTls ? 443 : 80));
const upstreamPath = `/ws/pilot?token=${encodeURIComponent(cfg.token)}`;
const platform = os.platform();
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), '[pet-live-pilot]', ...a);

let lastExecAt = 0;

// ── 跨平台零依赖键鼠执行层（macOS JXA CoreGraphics / Windows PowerShell user32） ──

async function runMacJxa(script) {
  const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', script], { timeout: 6000 });
  return String(stdout || '').trim();
}

async function runWinPs(script) {
  const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 6000 });
  return String(stdout || '').trim();
}

async function macKey(keyName, holdMs = 55) {
  const code = MAC_KEYCODE[keyName];
  if (code === undefined) throw new Error(`不支持的按键: ${keyName}`);
  const ms = Math.max(30, Math.min(1200, Math.round(holdMs)));
  await runMacJxa(`
    ObjC.import('CoreGraphics');
    const down = $.CGEventCreateKeyboardEvent(null, ${code}, true);
    const up = $.CGEventCreateKeyboardEvent(null, ${code}, false);
    $.CGEventPost($.kCGHIDEventTap, down);
    delay(${(ms / 1000).toFixed(3)});
    $.CGEventPost($.kCGHIDEventTap, up);
  `);
}

async function macClick(normX, normY) {
  const rx = cfg.region ? cfg.region.x : null;
  const ry = cfg.region ? cfg.region.y : null;
  const rw = cfg.region ? cfg.region.w : null;
  const rh = cfg.region ? cfg.region.h : null;
  await runMacJxa(`
    ObjC.import('CoreGraphics');
    const main = $.CGMainDisplayID();
    const sw = $.CGDisplayPixelsWide(main);
    const sh = $.CGDisplayPixelsHigh(main);
    const x = ${rx !== null ? `${rx} + ${rw} * ${normX}` : `sw * ${normX}`};
    const y = ${ry !== null ? `${ry} + ${rh} * ${normY}` : `sh * ${normY}`};
    const pt = { x, y };
    const mv = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, $.kCGMouseButtonLeft);
    const dn = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseDown, pt, $.kCGMouseButtonLeft);
    const up = $.CGEventCreateMouseEvent(null, $.kCGEventLeftMouseUp, pt, $.kCGMouseButtonLeft);
    $.CGEventPost($.kCGHIDEventTap, mv);
    delay(0.03);
    $.CGEventPost($.kCGHIDEventTap, dn);
    delay(0.04);
    $.CGEventPost($.kCGHIDEventTap, up);
  `);
}

async function macScroll(lines) {
  const delta = Math.max(-15, Math.min(15, Math.round(lines)));
  await runMacJxa(`
    ObjC.import('CoreGraphics');
    const ev = $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 1, ${delta});
    $.CGEventPost($.kCGHIDEventTap, ev);
  `);
}

async function winKey(keyName, holdMs = 55) {
  const vk = WIN_VK[keyName];
  if (vk === undefined) throw new Error(`不支持的按键: ${keyName}`);
  const ms = Math.max(30, Math.min(1200, Math.round(holdMs)));
  await runWinPs(`
    Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class P { [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo); }'
    [P]::keybd_event(${vk}, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds ${ms}
    [P]::keybd_event(${vk}, 0, 2, [UIntPtr]::Zero)
  `);
}

async function winClick(normX, normY) {
  await runWinPs(`
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class M { [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y); [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, uint d, UIntPtr e); }'
    $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
    $x = [int](${cfg.region ? `${cfg.region.x} + ${cfg.region.w} * ${normX}` : `$b.Width * ${normX}`})
    $y = [int](${cfg.region ? `${cfg.region.y} + ${cfg.region.h} * ${normY}` : `$b.Height * ${normY}`})
    [M]::SetCursorPos($x, $y) | Out-Null
    Start-Sleep -Milliseconds 30
    [M]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
    Start-Sleep -Milliseconds 40
    [M]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  `);
}

async function winScroll(lines) {
  const wheel = Math.max(-10, Math.min(10, Math.round(lines))) * 120;
  await runWinPs(`
    Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class S { [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint x, uint y, int d, UIntPtr e); }'
    [S]::mouse_event(0x0800, 0, 0, ${wheel}, [UIntPtr]::Zero)
  `);
}

async function executePilotCommand(cmd) {
  const now = Date.now();
  if (now - lastExecAt < 300) {
    return { ok: false, message: '操作频率过快，已节流保护' };
  }
  lastExecAt = now;

  const action = String(cmd?.action || '').toLowerCase().trim();
  const isMac = platform === 'darwin';
  const isWin = platform === 'win32';
  if (!isMac && !isWin) return { ok: false, message: `当前仅支持 macOS/Windows，当前系统: ${platform}` };

  const sendKey = (k, ms = 55) => (isMac ? macKey(k, ms) : winKey(k, ms));
  const sendScroll = (n) => (isMac ? macScroll(n) : winScroll(n));
  const sendClick = (x, y) => (isMac ? macClick(x, y) : winClick(x, y));

  if (action === 'pause' || action === 'play') {
    await sendKey('space', 50);
    return { ok: true, message: action === 'pause' ? '已按空格暂停' : '已按空格继续播放' };
  }
  if (action === 'back') {
    await sendKey('left', 50);
    return { ok: true, message: '已倒回 5 秒' };
  }
  if (action === 'forward') {
    await sendKey('right', 50);
    return { ok: true, message: '已快进 5 秒' };
  }
  if (action === 'fullscreen') {
    await sendKey('f', 50);
    return { ok: true, message: '已切换全屏' };
  }
  if (action === 'scroll_down') {
    await sendScroll(-5);
    return { ok: true, message: '已向下滚动画面' };
  }
  if (action === 'scroll_up') {
    await sendScroll(5);
    return { ok: true, message: '已向上滚动画面' };
  }
  if (action === 'key') {
    const k = String(cmd?.key || '').toLowerCase().trim();
    if (!ALLOW_KEYS.has(k)) return { ok: false, message: `拒绝非白名单按键: ${k}` };
    await sendKey(k, 60);
    return { ok: true, message: `已按键 [${k}]` };
  }
  if (action === 'hold') {
    const k = String(cmd?.key || '').toLowerCase().trim();
    const ms = Math.max(100, Math.min(1200, Number(cmd?.ms || 450)));
    if (!ALLOW_KEYS.has(k)) return { ok: false, message: `拒绝非白名单长按键: ${k}` };
    await sendKey(k, ms);
    return { ok: true, message: `已长按 [${k}] ${ms}ms` };
  }
  if (action === 'click') {
    if (!cfg.allowClick) {
      return { ok: false, message: '本机未加 --allow-click 参数，已拒绝鼠标点击（保护安全）' };
    }
    const x = Number(cmd?.x);
    const y = Number(cmd?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0.02 || x > 0.98 || y < 0.02 || y > 0.98) {
      return { ok: false, message: '点击坐标越界' };
    }
    await sendClick(x, y);
    return { ok: true, message: `已点击 (${(x * 100).toFixed(0)}%, ${(y * 100).toFixed(0)}%)` };
  }
  return { ok: false, message: `未知指令: ${action}` };
}

// ── 极简 RFC6455 客户端帧编码/解码 ──

function encodeWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let headerLen = 2 + 4;
  if (len >= 126 && len < 65536) headerLen += 2;
  else if (len >= 65536) headerLen += 8;
  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  let off = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    off = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    off = 10;
  }
  const maskKey = crypto.randomBytes(4);
  maskKey.copy(frame, off);
  off += 4;
  for (let i = 0; i < len; i++) frame[off + i] = payloadBuf[i] ^ maskKey[i & 3];
  return frame;
}

function attachFrameParser(socket, onFrame) {
  let buf = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = Boolean(buf[1] & 0x80);
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      const need = off + (masked ? 4 : 0) + len;
      if (buf.length < need) return;
      let payload;
      if (masked) {
        const key = buf.subarray(off, off + 4);
        off += 4;
        payload = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) payload[i] = buf[off + i] ^ key[i & 3];
      } else {
        payload = Buffer.from(buf.subarray(off, off + len));
      }
      buf = buf.subarray(need);
      onFrame(opcode, payload);
    }
  });
}

function connectLoop() {
  const wsKey = crypto.randomBytes(16).toString('base64');
  const sock = upstreamIsTls
    ? tls.connect({
        host: upstreamHost,
        port: upstreamPort,
        servername: net.isIP(upstreamHost) ? undefined : upstreamHost,
        rejectUnauthorized: !cfg.insecure,
      })
    : net.connect({ host: upstreamHost, port: upstreamPort });

  let hb = null;
  const sendJson = (obj) => {
    if (!sock.destroyed && sock.writable) {
      try { sock.write(encodeWsFrame(1, Buffer.from(JSON.stringify(obj), 'utf8'))); } catch {}
    }
  };

  let headBuf = Buffer.alloc(0);
  const onFirst = (chunk) => {
    headBuf = Buffer.concat([headBuf, chunk]);
    const idx = headBuf.indexOf('\r\n\r\n');
    if (idx < 0) return;
    const headStr = headBuf.subarray(0, idx).toString('utf8');
    const rest = headBuf.subarray(idx + 4);
    sock.off('data', onFirst);
    if (!headStr.startsWith('HTTP/1.1 101')) {
      log(`❌ 握手失败: ${headStr.split('\r\n')[0]}`);
      sock.destroy();
      return;
    }
    log(`✅ 主播之手已连接演播台！系统=${platform} | 点击权限=${cfg.allowClick ? '已开启' : '仅键盘/播控'} | 随时按 Ctrl+C 停止`);
    if (platform === 'darwin') {
      log('💡 macOS 首次使用若按键无效，请在「系统设置 → 隐私与安全性 → 辅助功能」勾选当前终端 App');
    }
    sendJson({ type: 'pilot_hello', platform, allowClick: cfg.allowClick, hostname: os.hostname().slice(0, 24) });
    hb = setInterval(() => sendJson({ type: 'pilot_ping', ts: Date.now() }), 20000);

    attachFrameParser(sock, async (opcode, payload) => {
      if (opcode === 8) { sock.destroy(); return; }
      if (opcode === 9) { try { sock.write(encodeWsFrame(10, payload)); } catch {} return; }
      if (opcode !== 1) return;
      let msg;
      try { msg = JSON.parse(payload.toString('utf8')); } catch { return; }
      if (msg.type === 'pilot_cmd') {
        try {
          const res = await executePilotCommand(msg);
          log(`🖐️ 执行 [${msg.action}${msg.key ? ':' + msg.key : ''}${msg.x !== undefined ? ` (${(msg.x * 100).toFixed(0)}%,${(msg.y * 100).toFixed(0)}%)` : ''}] → ${res.ok ? '✅' : '⛔'} ${res.message}`);
          sendJson({ type: 'pilot_ack', id: msg.id || '', ...res });
        } catch (err) {
          const errMsg = String(err?.message ?? err).slice(0, 140);
          log(`⚠️ 执行失败: ${errMsg}`);
          sendJson({ type: 'pilot_ack', id: msg.id || '', ok: false, message: errMsg });
        }
      }
    });
    if (rest.length) sock.emit('data', rest);
  };

  sock.on('connect', () => {
    sock.write([
      `GET ${upstreamPath} HTTP/1.1`,
      `Host: ${upstreamHost}:${upstreamPort}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${wsKey}`,
      'Sec-WebSocket-Version: 13',
      '', '',
    ].join('\r\n'));
  });
  sock.on('data', onFirst);
  sock.on('error', (err) => log(`⚠️ 连接异常: ${err?.message ?? err}`));
  sock.on('close', () => {
    if (hb) clearInterval(hb);
    log('🔄 3 秒后尝试重连演播台…');
    setTimeout(connectLoop, 3000);
  });
}

connectLoop();
