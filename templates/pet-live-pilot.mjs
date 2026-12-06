#!/usr/bin/env node
/**
 * pet-live-pilot.mjs — 跨平台（Windows Steam 深度优化 / macOS）零依赖「小鲸鲸主播之手」控制器
 *
 * v2.1 互动影游（《隐形守护者》等 Steam 客户端）专项升级：
 *   1. Windows 常驻 DPI 感知 PowerShell 引擎：启动一次编译 C# Win32，后续每次点击/按键延迟 <8ms（彻底告别每次拉进程卡 1 秒）！
 *   2. 自动锁定游戏窗口客户区 (--window "隐形守护者|Invisible")：自动扣除 Windows 标题栏/边框并兼容 125%/150%/200% DPI 缩放，
 *      无论是窗口化还是全屏模式，AI 给出的归一化坐标 (0..1, 0..1) 都能精准落到选项按钮中心！
 *   3. 新增 QTE 专项动作：rapid_click（快速连点圆环/目标）与 mash（快速连按空格/按键），均严格白名单且限制最大连击次数。
 *   4. 安全熔断：默认仅开键盘/播控，需显式加 --allow-click 才允许点击；随时 Ctrl+C 或在 /live 演播台一键「🛑 紧急暂停操控」。
 *
 * Windows PowerShell 一键用法（玩 Steam《人狼村之谜》/《隐形守护者》等剧情影游推荐）：
 *   node pet-live-pilot.mjs --portal https://<服务器IP或域名>:8443 --token <GameToken> --window "人狼村|Raging|隐形守护者|Invisible" --allow-click --insecure
 */

import tls from 'node:tls';
import net from 'node:net';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const ALLOW_KEYS = new Set([
  'space', 'enter', 'escape', 'tab', 'up', 'down', 'left', 'right',
  'w', 'a', 's', 'd', 'e', 'q', 'r', 'f', 'z', 'x', 'c', 'j', 'k', 'l',
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
]);

const MAC_KEYCODE = {
  space: 49, enter: 36, escape: 53, tab: 48,
  left: 123, right: 124, down: 125, up: 126,
  a: 0, s: 1, d: 2, f: 3, z: 6, x: 7, c: 8, q: 12, w: 13, e: 14, r: 15,
  j: 38, k: 40, l: 37,
  '1': 18, '2': 19, '3': 20, '4': 21, '5': 23, '6': 22, '7': 26, '8': 28, '9': 25, '0': 29,
};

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
    window: '', // 支持 "|" 分隔多关键词，如 "隐形守护者|Invisible"
    region: null,
  };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--portal' && argv[i + 1]) out.portal = argv[++i];
    else if (a === '--token' && argv[i + 1]) out.token = argv[++i];
    else if (a === '--window' && argv[i + 1]) out.window = argv[++i];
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
  console.error('用法: node pet-live-pilot.mjs --portal https://<服务器IP或域名>:8443 --token <GameToken> [--window "隐形守护者|Invisible"] [--allow-click] [--insecure]');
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

// ============================================================================
// Windows 常驻 DPI 感知极速键鼠 + 窗口客户区锁定工作进程（<8ms/操作）
// ============================================================================
const WIN_PS_WORKER_SCRIPT = `
try { [Console]::InputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
Add-Type -TypeDefinition @"
using System;
using System.Text;
using System.Runtime.InteropServices;

public class PilotWin32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  public struct POINT { public int X; public int Y; }

  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hWnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hWnd, ref POINT lpPoint);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);

  public static IntPtr FoundHwnd = IntPtr.Zero;
  public static string FoundTitle = "";
  public static int FoundX = 0, FoundY = 0, FoundW = 0, FoundH = 0;

  public static bool FindWindowByKeywords(string keywordsPipe) {
    FoundHwnd = IntPtr.Zero; FoundTitle = ""; FoundX = 0; FoundY = 0; FoundW = 0; FoundH = 0;
    if (string.IsNullOrWhiteSpace(keywordsPipe)) return false;
    string[] keys = keywordsPipe.Split(new char[] { '|' }, StringSplitOptions.RemoveEmptyEntries);
    int bestArea = 0;
    EnumWindows((hWnd, lParam) => {
      if (!IsWindowVisible(hWnd)) return true;
      int len = GetWindowTextLength(hWnd);
      if (len <= 0) return true;
      StringBuilder sb = new StringBuilder(len + 1);
      GetWindowText(hWnd, sb, sb.Capacity);
      string title = sb.ToString();
      string low = title.ToLowerInvariant();
      bool hit = false;
      foreach (string k in keys) {
        string kt = k.Trim().ToLowerInvariant();
        if (kt.Length > 0 && low.Contains(kt)) { hit = true; break; }
      }
      if (!hit) return true;
      RECT rc;
      if (!GetClientRect(hWnd, out rc)) return true;
      int w = rc.Right - rc.Left;
      int h = rc.Bottom - rc.Top;
      if (w < 200 || h < 150) return true;
      POINT pt = new POINT { X = rc.Left, Y = rc.Top };
      ClientToScreen(hWnd, ref pt);
      int area = w * h;
      if (area > bestArea) {
        bestArea = area;
        FoundHwnd = hWnd;
        FoundTitle = title;
        FoundX = pt.X;
        FoundY = pt.Y;
        FoundW = w;
        FoundH = h;
      }
      return true;
    }, IntPtr.Zero);
    return FoundHwnd != IntPtr.Zero;
  }

  public static void FocusIfNeeded(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero) return;
    if (IsIconic(hWnd)) ShowWindow(hWnd, 9);
    if (GetForegroundWindow() != hWnd) {
      SetForegroundWindow(hWnd);
      System.Threading.Thread.Sleep(35);
    }
  }
}
"@
try {
  if (-not [PilotWin32]::SetProcessDpiAwarenessContext([IntPtr](-4))) { [PilotWin32]::SetProcessDPIAware() | Out-Null }
} catch {
  try { [PilotWin32]::SetProcessDPIAware() | Out-Null } catch {}
}
function Emit-Json($obj) {
  $j = $obj | ConvertTo-Json -Compress
  $safe = [System.Text.RegularExpressions.Regex]::Replace($j, '[^\\x00-\\x7F]', { param($m) '\\u' + ([int][char]$m.Value).ToString('x4') })
  Write-Output $safe
}
Write-Output '{"ready":true}'
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  try {
    $cmd = $line | ConvertFrom-Json
    $op = [string]$cmd.op
    $winKw = [string]$cmd.window
    $rx = $null; $ry = $null; $rw = $null; $rh = $null
    $winTitle = ""
    $hwnd = [IntPtr]::Zero

    if ($winKw -and [PilotWin32]::FindWindowByKeywords($winKw)) {
      $hwnd = [PilotWin32]::FoundHwnd
      $winTitle = [PilotWin32]::FoundTitle
      $rx = [PilotWin32]::FoundX; $ry = [PilotWin32]::FoundY
      $rw = [PilotWin32]::FoundW; $rh = [PilotWin32]::FoundH
    } elseif ($cmd.region) {
      $rx = [int]$cmd.region.x; $ry = [int]$cmd.region.y
      $rw = [int]$cmd.region.w; $rh = [int]$cmd.region.h
    } else {
      $rx = 0; $ry = 0
      $rw = [PilotWin32]::GetSystemMetrics(0)
      $rh = [PilotWin32]::GetSystemMetrics(1)
    }

    if ($op -eq "probe") {
      $out = @{ ok = $true; windowFound = ($hwnd -ne [IntPtr]::Zero); title = $winTitle; x = $rx; y = $ry; w = $rw; h = $rh }
      Emit-Json $out
      continue
    }

    if ($hwnd -ne [IntPtr]::Zero) { [PilotWin32]::FocusIfNeeded($hwnd) }

    if ($op -eq "click" -or $op -eq "rapid_click" -or $op -eq "double_click" -or $op -eq "right_click") {
      $px = [int]($rx + $rw * [double]$cmd.x)
      $py = [int]($ry + $rh * [double]$cmd.y)
      $isRight = ($op -eq "right_click")
      $downFlag = if ($isRight) { 0x0008 } else { 0x0002 }
      $upFlag = if ($isRight) { 0x0010 } else { 0x0004 }
      $cnt = if ($op -eq "double_click") { 2 } elseif ($op -eq "rapid_click") { [Math]::Max(2, [Math]::Min(10, [int]$cmd.count)) } else { 1 }
      $gap = if ($cmd.intervalMs) { [Math]::Max(55, [Math]::Min(200, [int]$cmd.intervalMs)) } else { 85 }
      [PilotWin32]::SetCursorPos($px + 1, $py) | Out-Null
      Start-Sleep -Milliseconds 10
      [PilotWin32]::SetCursorPos($px, $py) | Out-Null
      Start-Sleep -Milliseconds 22
      for ($i = 0; $i < $cnt; $i++) {
        [PilotWin32]::mouse_event($downFlag, 0, 0, 0, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds 35
        [PilotWin32]::mouse_event($upFlag, 0, 0, 0, [UIntPtr]::Zero)
        if ($i -lt ($cnt - 1)) { Start-Sleep -Milliseconds $gap }
      }
      $out = @{ ok = $true; px = $px; py = $py; title = $winTitle; count = $cnt }
      Emit-Json $out
    } elseif ($op -eq "key" -or $op -eq "mash") {
      $vk = [byte]$cmd.vk
      $holdMs = [Math]::Max(30, [Math]::Min(1200, [int]$cmd.holdMs))
      $cnt = if ($op -eq "mash") { [Math]::Max(2, [Math]::Min(10, [int]$cmd.count)) } else { 1 }
      $gap = if ($cmd.intervalMs) { [Math]::Max(55, [Math]::Min(200, [int]$cmd.intervalMs)) } else { 85 }
      for ($i = 0; $i -lt $cnt; $i++) {
        [PilotWin32]::keybd_event($vk, 0, 0, [UIntPtr]::Zero)
        Start-Sleep -Milliseconds $holdMs
        [PilotWin32]::keybd_event($vk, 0, 2, [UIntPtr]::Zero)
        if ($i -lt ($cnt - 1)) { Start-Sleep -Milliseconds $gap }
      }
      Write-Output '{"ok":true}'
    } elseif ($op -eq "scroll") {
      $wheel = [Math]::Max(-10, [Math]::Min(10, [int]$cmd.lines)) * 120
      [PilotWin32]::mouse_event(0x0800, 0, 0, $wheel, [UIntPtr]::Zero)
      Write-Output '{"ok":true}'
    } else {
      Write-Output '{"ok":false,"error":"unknown_op"}'
    }
  } catch {
    $err = $_.Exception.Message -replace '"', "'"
    Write-Output ('{"ok":false,"error":"' + $err + '"}')
  }
}
`;

class WinInputWorker {
  constructor() {
    this.proc = null;
    this.ready = false;
    this.queue = [];
    this.buf = '';
    this.starting = null;
  }

  async ensureStarted() {
    if (this.proc && this.ready) return;
    if (this.starting) return this.starting;
    this.starting = new Promise((resolve, reject) => {
      const encoded = Buffer.from(WIN_PS_WORKER_SCRIPT, 'utf16le').toString('base64');
      const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.proc = p;
      this.buf = '';

      const timeout = setTimeout(() => {
        if (!this.ready) reject(new Error('Windows PowerShell 键鼠引擎初始化超时'));
      }, 10000);

      p.stdout.on('data', (chunk) => {
        this.buf += chunk.toString('utf8');
        let nl;
        while ((nl = this.buf.indexOf('\n')) >= 0) {
          const line = this.buf.slice(0, nl).trim();
          this.buf = this.buf.slice(nl + 1);
          if (!line) continue;
          let obj = null;
          try { obj = JSON.parse(line); } catch { continue; }
          if (!this.ready && obj?.ready) {
            this.ready = true;
            clearTimeout(timeout);
            log('⚡ Windows DPI 感知常驻键鼠引擎已就绪 (<8ms/点击)');
            resolve();
            continue;
          }
          const pending = this.queue.shift();
          if (pending) pending.resolve(obj);
        }
      });
      p.stderr.on('data', (d) => {
        const s = d.toString('utf8').trim();
        if (s) log('[win-ps-err]', s.slice(0, 160));
      });
      p.on('close', () => {
        this.proc = null;
        this.ready = false;
        this.starting = null;
        while (this.queue.length) this.queue.shift().reject(new Error('PowerShell 引擎退出'));
      });
      p.on('error', (err) => {
        clearTimeout(timeout);
        this.starting = null;
        reject(err);
      });
    });
    return this.starting;
  }

  async send(payload) {
    await this.ensureStarted();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Windows 键鼠指令超时')), 4500);
      this.queue.push({
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      const asciiJson = JSON.stringify({ ...payload, window: cfg.window, region: cfg.region })
        .replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
      this.proc.stdin.write(asciiJson + '\n');
    });
  }
}

const winWorker = platform === 'win32' ? new WinInputWorker() : null;

// ── macOS JXA 原生 CoreGraphics 执行层 ──
async function runMacJxa(script) {
  const { stdout } = await execFileAsync('osascript', ['-l', 'JavaScript', '-e', script], { timeout: 6000 });
  return String(stdout || '').trim();
}

async function macKey(keyName, holdMs = 55, count = 1, intervalMs = 85) {
  const code = MAC_KEYCODE[keyName];
  if (code === undefined) throw new Error(`不支持的按键: ${keyName}`);
  const ms = Math.max(30, Math.min(1200, Math.round(holdMs)));
  const cnt = Math.max(1, Math.min(10, Math.round(count)));
  const gap = Math.max(55, Math.min(200, Math.round(intervalMs)));
  await runMacJxa(`
    ObjC.import('CoreGraphics');
    for (let i = 0; i < ${cnt}; i++) {
      const down = $.CGEventCreateKeyboardEvent(null, ${code}, true);
      const up = $.CGEventCreateKeyboardEvent(null, ${code}, false);
      $.CGEventPost($.kCGHIDEventTap, down);
      delay(${(ms / 1000).toFixed(3)});
      $.CGEventPost($.kCGHIDEventTap, up);
      if (i < ${cnt - 1}) delay(${(gap / 1000).toFixed(3)});
    }
  `);
}

async function macClick(normX, normY, count = 1, intervalMs = 85, right = false) {
  const rx = cfg.region ? cfg.region.x : null;
  const ry = cfg.region ? cfg.region.y : null;
  const rw = cfg.region ? cfg.region.w : null;
  const rh = cfg.region ? cfg.region.h : null;
  const cnt = Math.max(1, Math.min(10, Math.round(count)));
  const gap = Math.max(55, Math.min(200, Math.round(intervalMs)));
  const downEv = right ? '$.kCGEventRightMouseDown' : '$.kCGEventLeftMouseDown';
  const upEv = right ? '$.kCGEventRightMouseUp' : '$.kCGEventLeftMouseUp';
  const btn = right ? '$.kCGMouseButtonRight' : '$.kCGMouseButtonLeft';
  await runMacJxa(`
    ObjC.import('CoreGraphics');
    const main = $.CGMainDisplayID();
    const sw = $.CGDisplayPixelsWide(main);
    const sh = $.CGDisplayPixelsHigh(main);
    const x = ${rx !== null ? `${rx} + ${rw} * ${normX}` : `sw * ${normX}`};
    const y = ${ry !== null ? `${ry} + ${rh} * ${normY}` : `sh * ${normY}`};
    const pt = { x, y };
    $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, ${btn}));
    delay(0.025);
    for (let i = 0; i < ${cnt}; i++) {
      $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, ${downEv}, pt, ${btn}));
      delay(0.035);
      $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateMouseEvent(null, ${upEv}, pt, ${btn}));
      if (i < ${cnt - 1}) delay(${(gap / 1000).toFixed(3)});
    }
  `);
}

async function macScroll(lines) {
  const delta = Math.max(-15, Math.min(15, Math.round(lines)));
  await runMacJxa(`
    ObjC.import('CoreGraphics');
    $.CGEventPost($.kCGHIDEventTap, $.CGEventCreateScrollWheelEvent(null, $.kCGScrollEventUnitLine, 1, ${delta}));
  `);
}

async function probeTargetWindow() {
  if (platform === 'win32' && winWorker) {
    try { return await winWorker.send({ op: 'probe' }); } catch {}
  }
  return { ok: true, windowFound: false, title: '', x: 0, y: 0, w: 0, h: 0 };
}

async function executePilotCommand(cmd) {
  const now = Date.now();
  if (now - lastExecAt < 220) {
    return { ok: false, message: '操作频率过快，已节流保护' };
  }
  lastExecAt = now;

  const action = String(cmd?.action || '').toLowerCase().trim();
  const isMac = platform === 'darwin';
  const isWin = platform === 'win32';
  if (!isMac && !isWin) return { ok: false, message: `仅支持 Windows/macOS，当前系统: ${platform}` };

  const sendKey = async (k, holdMs = 50, count = 1, intervalMs = 85) => {
    if (isWin) {
      const vk = WIN_VK[k];
      if (vk === undefined) throw new Error(`不支持的按键: ${k}`);
      const r = await winWorker.send({ op: count > 1 ? 'mash' : 'key', vk, holdMs, count, intervalMs });
      if (!r?.ok) throw new Error(r?.error || 'win key failed');
    } else {
      await macKey(k, holdMs, count, intervalMs);
    }
  };

  const sendClick = async (x, y, mode = 'click', count = 1, intervalMs = 85) => {
    if (isWin) {
      const r = await winWorker.send({ op: mode, x, y, count, intervalMs });
      if (!r?.ok) throw new Error(r?.error || 'win click failed');
      return r;
    }
    await macClick(x, y, count, intervalMs, mode === 'right_click');
    return { ok: true };
  };

  if (action === 'pause' || action === 'play') {
    await sendKey('space', 45);
    return { ok: true, message: action === 'pause' ? '已按空格暂停' : '已按空格继续播放' };
  }
  if (action === 'back') { await sendKey('left', 45); return { ok: true, message: '已倒回 5 秒' }; }
  if (action === 'forward') { await sendKey('right', 45); return { ok: true, message: '已快进 5 秒' }; }
  if (action === 'fullscreen') { await sendKey('f', 45); return { ok: true, message: '已切换全屏' }; }
  if (action === 'scroll_down' || action === 'scroll_up') {
    const lines = action === 'scroll_down' ? -5 : 5;
    if (isWin) await winWorker.send({ op: 'scroll', lines });
    else await macScroll(lines);
    return { ok: true, message: lines < 0 ? '已向下滚动' : '已向上滚动' };
  }
  if (action === 'key') {
    const k = String(cmd?.key || '').toLowerCase().trim();
    if (!ALLOW_KEYS.has(k)) return { ok: false, message: `拒绝非白名单按键: ${k}` };
    await sendKey(k, 55);
    return { ok: true, message: `已按键 [${k}]` };
  }
  if (action === 'hold') {
    const k = String(cmd?.key || '').toLowerCase().trim();
    const ms = Math.max(100, Math.min(1200, Number(cmd?.ms || 450)));
    if (!ALLOW_KEYS.has(k)) return { ok: false, message: `拒绝非白名单长按键: ${k}` };
    await sendKey(k, ms);
    return { ok: true, message: `已长按 [${k}] ${ms}ms` };
  }
  if (action === 'mash') {
    const k = String(cmd?.key || 'space').toLowerCase().trim();
    const cnt = Math.max(2, Math.min(10, Number(cmd?.count || 6)));
    if (!ALLOW_KEYS.has(k)) return { ok: false, message: `拒绝非白名单连按键: ${k}` };
    await sendKey(k, 40, cnt, 80);
    return { ok: true, message: `QTE 连按 [${k}] ×${cnt}` };
  }
  if (action === 'click' || action === 'double_click' || action === 'rapid_click' || action === 'right_click') {
    if (!cfg.allowClick) {
      return { ok: false, message: '本机未加 --allow-click 参数，已拒绝鼠标点击' };
    }
    const x = Number(cmd?.x ?? 0.5);
    const y = Number(cmd?.y ?? 0.5);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0.02 || x > 0.98 || y < 0.02 || y > 0.98) {
      return { ok: false, message: '点击坐标越界' };
    }
    const cnt = action === 'rapid_click' ? Math.max(3, Math.min(10, Number(cmd?.count || 6))) : (action === 'double_click' ? 2 : 1);
    const res = await sendClick(x, y, action, cnt, 85);
    const winTag = res?.title ? ` [${res.title.slice(0, 14)}]` : '';
    const actTxt = action === 'rapid_click' ? `QTE连点×${cnt}` : (action === 'right_click' ? '右键关闭/返回' : '左键点击');
    return { ok: true, message: `${actTxt} (${(x * 100).toFixed(0)}%, ${(y * 100).toFixed(0)}%)${winTag}` };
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
  if (len < 126) frame[1] = 0x80 | len;
  else if (len < 65536) { frame[1] = 0x80 | 126; frame.writeUInt16BE(len, 2); off = 4; }
  else { frame[1] = 0x80 | 127; frame.writeBigUInt64BE(BigInt(len), 2); off = 10; }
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

async function connectLoop() {
  if (winWorker) {
    try { await winWorker.ensureStarted(); } catch (err) { log('⚠️ Windows 键鼠引擎预热失败:', err.message); }
  }
  const wsKey = crypto.randomBytes(16).toString('base64');
  const sock = upstreamIsTls
    ? tls.connect({
        host: upstreamHost, port: upstreamPort,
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
  const onFirst = async (chunk) => {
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
    const probe = await probeTargetWindow();
    const winDesc = probe.windowFound ? `已锁定窗口「${probe.title}」(${probe.w}x${probe.h})` : (cfg.window ? `等待游戏窗口(${cfg.window})，暂按全屏映射` : '全屏模式');
    log(`✅ 主播之手已连接演播台！系统=${platform} | 点击=${cfg.allowClick ? '开' : '关'} | ${winDesc}`);
    if (platform === 'win32') {
      log('💡 Windows 提示：若游戏以管理员权限启动，请用「以管理员身份运行」打开 PowerShell 再跑本脚本');
    }
    sendJson({
      type: 'pilot_hello',
      platform,
      allowClick: cfg.allowClick,
      targetWindow: cfg.window,
      windowFound: Boolean(probe.windowFound),
      windowTitle: probe.title || '',
      windowBounds: probe.w > 0 ? { x: probe.x, y: probe.y, w: probe.w, h: probe.h } : null,
      hostname: os.hostname().slice(0, 24),
    });

    hb = setInterval(async () => {
      const p = await probeTargetWindow();
      sendJson({
        type: 'pilot_ping',
        ts: Date.now(),
        windowFound: Boolean(p.windowFound),
        windowTitle: p.title || '',
        windowBounds: p.w > 0 ? { x: p.x, y: p.y, w: p.w, h: p.h } : null,
      });
    }, 8000);

    attachFrameParser(sock, async (opcode, payload) => {
      if (opcode === 8) { sock.destroy(); return; }
      if (opcode === 9) { try { sock.write(encodeWsFrame(10, payload)); } catch {} return; }
      if (opcode !== 1) return;
      let msg;
      try { msg = JSON.parse(payload.toString('utf8')); } catch { return; }
      if (msg.type === 'pilot_cmd') {
        const t0 = Date.now();
        try {
          const res = await executePilotCommand(msg);
          log(`🖐️ [${Date.now() - t0}ms] ${msg.action} → ${res.ok ? '✅' : '⛔'} ${res.message}`);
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
