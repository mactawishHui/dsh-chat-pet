#!/usr/bin/env node
/**
 * bili-studio.mjs — 小鲸鲸独立 B 站创作者中心后台（ESM，仅监听 127.0.0.1:3380，~45MB 内存）
 *
 * 架构边界：
 *   1. 仅绑定 127.0.0.1 回环 + X-Console-Token 内部鉴权，绝不直接暴露公网（经 pet-portal HTTPS 管理台受控代理）；
 *   2. 公私记忆硬隔离：所有评论/私信/动态生成严格只读 state/bili-studio/ 与公开人设，绝不接触 QQ 私聊记录；
 *   3. 默认「人审优先」：投稿草稿先落入待审核队列（支持在 Portal 直接在线播 1080p 成片预览），评论/私信默认先由 AI 拟稿待批，跑顺后可随时切为低频拟人自动模式；
 *   4. 防风控硬配额：每日回复评论/私信/发动态均有硬上限与单用户频控，所有出站文本强制过 bili-firewall 隐私脱敏与防注入校验。
 */

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import { BiliClient, buildBiliDescV2 } from './bili-client.mjs';
import {
  auditPublicText,
  inspectStrangerInput,
  buildPublicSystemPrompt,
  buildUntrustedUserMessage,
} from './bili-firewall.mjs';
import { createStudioTools } from './bili-studio-tools.mjs';
import { runFinalMvQaCommittee, summarizeQaCommittee } from './mv-qa-agents.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BRIDGE_CONFIG_PATH = process.env.QQ_BRIDGE_CONFIG || '/opt/qq-bridge/config.json';
const STATE_DIR = process.env.QQ_BRIDGE_STATE_DIR || '/opt/qq-bridge/state';
const STUDIO_DIR = process.env.BILI_STUDIO_DIR || path.join(STATE_DIR, 'bili-studio');
const CONSOLE_TOKEN_PATH = process.env.CONSOLE_TOKEN_PATH || path.join(STATE_DIR, 'console-token');
const DASHSCOPE_KEY_PATH = process.env.DASHSCOPE_KEY_PATH || '/opt/qq-tts/apikey.txt';
const MV_MAKER_SCRIPT = process.env.MV_MAKER_SCRIPT || path.join(__dirname, 'mv-maker.mjs');

const DRAFTS_FILE = path.join(STUDIO_DIR, 'drafts.json');
const PUBLISHED_FILE = path.join(STUDIO_DIR, 'published.json');
const INBOX_FILE = path.join(STUDIO_DIR, 'inbox.json');
const SETTINGS_FILE = path.join(STUDIO_DIR, 'settings.json');
const QUOTA_FILE = path.join(STUDIO_DIR, 'quota.json');
const STATS_LOG_FILE = path.join(STUDIO_DIR, 'stats-history.jsonl');
const PERSONA_FILE = path.join(STUDIO_DIR, 'bili-persona.md');
const PLAYBOOK_FILE = path.join(STUDIO_DIR, 'creator-playbook.json');
const QUEUE_FILE = path.join(STUDIO_DIR, 'mv-queue.json');
const MEDIA_OUT_DIR = path.join(STUDIO_DIR, 'videos');
const PREVIEW_OUT_DIR = process.env.BILI_PREVIEW_DIR || '/opt/qq-bridge/audio/bili-preview';
const QQ_BRIDGE_URL = (process.env.QQ_BRIDGE_URL || 'http://127.0.0.1:3100').replace(/\/+$/, '');
const DRAW_BASE_URL = (process.env.DRAW_BASE_URL || process.env.TTS_BASE_URL || 'http://127.0.0.1:3210').replace(/\/+$/, '');
const PYTHON_BIN = process.env.MV_PYTHON_BIN || (fs.existsSync('/opt/qq-cover/venv/bin/python') ? '/opt/qq-cover/venv/bin/python' : 'python3');
const SING_ENGINE_SCRIPT = process.env.SING_ENGINE_SCRIPT || path.join(__dirname, 'humanized-sing-engine.mjs');
const RECOMMENDATIONS_FILE = process.env.SONG_RECOMMENDATIONS_FILE || path.join(__dirname, 'song-recommendations.json');
const CURATED_CATALOG_FILE = process.env.CURATED_CATALOG_FILE || path.join(__dirname, 'curated-songs-catalog.json');

const BIG_FAT_FISH_DNA =
  '二次元青春少女，海蓝至天蓝渐变飘逸长发配轻盈空气刘海与贴脸侧发，清澈灵动的蔚蓝大眼；头戴顶部居中系有天蓝色蝴蝶结的白色蕾丝荷叶边女仆发带，左右两侧对称戴着一对可爱的蓝色小鲸鱼/鲸鳍耳饰；身穿深蓝与纯白配色、带白色荷叶领边与胸口居中蓝色小鲸鱼徽章的水手女仆连衣裙（短泡泡袖白蕾丝袖口+白围裙）；身后拖着一条带浅色腹部条纹的软萌天蓝色大鲸鱼尾巴';

function execFileAsync(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message || err).trim().slice(-400)));
      else resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function isDraftHighlight(d) {
  if (!d || typeof d !== 'object') return false;
  if (d.meta?.isHighlight === true) return true;
  const l = String(d.meta?.length || '').toLowerCase().trim();
  if (l === 'highlight' || l === 'chorus' || l === 'short_mv') return true;
  const dur = Number(d.meta?.durationSec) || 0;
  return dur > 0 && dur <= 90;
}

function countQueuedPublishDrafts() {
  const drafts = loadDrafts();
  return drafts.filter((d) =>
    d?.status === 'queued_publish'
    && d?.assets?.video
    && fs.existsSync(d.assets.video)
  ).length;
}

function countQueuedPublishByType() {
  const drafts = loadDrafts();
  let shortCount = 0;
  let longCount = 0;
  for (const d of drafts) {
    if (d?.status !== 'queued_publish' || !d?.assets?.video || !fs.existsSync(d.assets.video)) continue;
    if (isDraftHighlight(d)) shortCount += 1;
    else longCount += 1;
  }
  return { shortCount, longCount, total: shortCount + longCount };
}

function countReadyStorybookReserve() {
  const drafts = loadDrafts();
  return drafts.filter((d) =>
    ['queued_publish', 'audio_review', 'pending_review', 'scheduled'].includes(d?.status)
    && (d?.status === 'audio_review' || d?.status === 'queued_publish' || d?.meta?.theme === 'storybook' || String(d?.assets?.video || '').includes('-storybook.mp4'))
  ).length;
}

function hasPublishedToday() {
  const today = todayBeijing();
  const q = loadQueue();
  if (q.lastPublishDate === today) return true;
  const pub = loadPublished();
  return pub.some((p) => {
    if (p?.status !== 'published') return false;
    const ts = Date.parse(String(p.publishedAt || p.uploadedAt || ''));
    if (!Number.isFinite(ts)) return false;
    return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10) === today;
  });
}

const QUIET_MODE_ALLOWED_KINDS = new Set([
  'draft_ready',
  'queue_empty_alert',
  'comment_draft',
  'comment_replied',
  'song_request',
  'qa_blocked',
]);

/** 24/7 主动推送通知至主人 QQ 私聊（经本机 qq-bridge /api/bili-admin/push；quietMode 下放行成品 MV、观众评论/点歌、质检拦截与断粮提醒） */
async function notifyOwnerQQ(event) {
  try {
    const q = loadQueue();
    const kind = String(event?.kind || 'notice');
    if (q.quietMode !== false && event?.forceNotify !== true && !QUIET_MODE_ALLOWED_KINDS.has(kind)) {
      log(`[qq-push] 静默模式跳过非关键提醒: ${kind} (${event?.song || event?.bvid || '-'})`);
      return { ok: true, suppressed: true, kind };
    }
    const token = readTextSafe(CONSOLE_TOKEN_PATH);
    const headers = { 'content-type': 'application/json' };
    if (token) headers['x-console-token'] = token;
    const res = await fetch(`${QQ_BRIDGE_URL}/api/bili-admin/push`, {
      method: 'POST',
      headers,
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(300000),
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => '');
      log(`[qq-push] 推送跳过 HTTP ${res.status}: ${txt.slice(0, 120)}`);
    } else {
      log(`[qq-push] ✅ 已推送事件到主人 QQ: ${kind}`);
    }
  } catch (e) {
    log(`[qq-push] 推送跳过(${e?.message || e})`);
  }
}

const log = (...args) => console.log(new Date().toISOString().slice(11, 19), '[bili-studio]', ...args);

function readJsonSafe(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

function writeJsonAtomic(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, p);
}

function readTextSafe(p) {
  try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; }
}

function todayBeijing() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function loadConfig() {
  const raw = readJsonSafe(BRIDGE_CONFIG_PATH, {});
  const bili = raw.bili || {};
  return {
    port: Number(process.env.BILI_STUDIO_PORT || bili.port || 3380),
    host: '127.0.0.1',
    cookieFile: process.env.BILI_COOKIE_FILE || bili.cookieFile || path.join(STATE_DIR, 'bili-cookies.json'),
    biliupBin: process.env.BILIUP_BIN || bili.biliupBin || '',
    llmBaseUrl: String(process.env.BILI_LLM_BASE_URL || bili.llmBaseUrl || 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/+$/, ''),
    llmModel: String(process.env.BILI_LLM_MODEL || bili.llmModel || 'qwen-plus-latest'),
    llmApiKey: String(process.env.BILI_LLM_API_KEY || process.env.DASHSCOPE_API_KEY || readTextSafe(DASHSCOPE_KEY_PATH) || ''),
    singer: String(bili.singer || '小鲸鲸'),
    renderThreads: Number(process.env.BILI_RENDER_THREADS || bili.renderThreads || 2),
    configBlocklist: Array.isArray(bili.privateBlocklist) ? bili.privateBlocklist : [],
  };
}

const DEFAULT_SETTINGS = {
  autoPublish: false,
  commentMode: 'review', // 永久默认 review（主人明确指示：禁用 AI 自动发评论以防 B 站阿瓦隆风控屏蔽，仅保留点赞+拟稿供人工参考）
  dmMode: 'review',      // 'off' | 'review' | 'auto'
  autoQueueRequests: true,
  autoPinFirstComment: false,       // 永久关闭自动发置顶首评（避免触发评论屏蔽风控）
  autoLikeComments: false,          // 能回复评论时不自动点赞；仅在无法公开回复时触发兜底点赞
  replyToRequesterComments: false,  // 永久关闭跨视频旧评论回访/评论区艾特回来看（防风控）
  autoDynamicMentionRequesters: true, // 点歌新视频放出后自动发 1 条带官方 type=2 蓝字真 @ 的动态通知点歌人
  pollIntervalMin: 30,
  maxCommentsPerDay: 12,
  maxDmsPerDay: 10,
  maxDmPerUserPerDay: 2,
  maxDynamicsPerDay: 1,
  privateBlocklist: [],
  excludeAnalyticsUids: [],
};

function loadSettings(cfg) {
  const saved = readJsonSafe(SETTINGS_FILE, {});
  const merged = { ...DEFAULT_SETTINGS, ...saved };
  merged.privateBlocklist = [...new Set([...(cfg.configBlocklist || []), ...(Array.isArray(saved.privateBlocklist) ? saved.privateBlocklist : [])])];
  merged.excludeAnalyticsUids = Array.isArray(saved.excludeAnalyticsUids)
    ? [...new Set(saved.excludeAnalyticsUids.map((u) => String(u || '').trim()).filter(Boolean))]
    : [];
  return merged;
}

function saveSettings(patch) {
  const cur = readJsonSafe(SETTINGS_FILE, {});
  const next = { ...DEFAULT_SETTINGS, ...cur };
  if (typeof patch.autoPublish === 'boolean') next.autoPublish = patch.autoPublish;
  if (['off', 'review', 'auto'].includes(patch.commentMode)) next.commentMode = patch.commentMode;
  if (['off', 'review', 'auto'].includes(patch.dmMode)) next.dmMode = patch.dmMode;
  if (typeof patch.autoQueueRequests === 'boolean') next.autoQueueRequests = patch.autoQueueRequests;
  if (typeof patch.autoPinFirstComment === 'boolean') next.autoPinFirstComment = patch.autoPinFirstComment;
  if (typeof patch.autoLikeComments === 'boolean') next.autoLikeComments = patch.autoLikeComments;
  if (typeof patch.replyToRequesterComments === 'boolean') next.replyToRequesterComments = patch.replyToRequesterComments;
  if (typeof patch.autoDynamicMentionRequesters === 'boolean') next.autoDynamicMentionRequesters = patch.autoDynamicMentionRequesters;
  if (Number.isFinite(Number(patch.pollIntervalMin))) next.pollIntervalMin = Math.max(10, Math.min(180, Number(patch.pollIntervalMin)));
  if (Number.isFinite(Number(patch.maxCommentsPerDay))) next.maxCommentsPerDay = Math.max(0, Math.min(40, Number(patch.maxCommentsPerDay)));
  if (Number.isFinite(Number(patch.maxDmsPerDay))) next.maxDmsPerDay = Math.max(0, Math.min(30, Number(patch.maxDmsPerDay)));
  if (Number.isFinite(Number(patch.maxDynamicsPerDay))) next.maxDynamicsPerDay = Math.max(0, Math.min(3, Number(patch.maxDynamicsPerDay)));
  if (Array.isArray(patch.privateBlocklist)) {
    next.privateBlocklist = patch.privateBlocklist.map((s) => String(s || '').trim()).filter((s) => s.length >= 2).slice(0, 80);
  }
  if (Array.isArray(patch.excludeAnalyticsUids)) {
    next.excludeAnalyticsUids = [...new Set(patch.excludeAnalyticsUids.map((s) => String(s || '').trim()).filter((s) => /^\d{1,16}$/.test(s)))].slice(0, 20);
  }
  writeJsonAtomic(SETTINGS_FILE, next);
  return next;
}

function loadQuota() {
  const day = todayBeijing();
  const q = readJsonSafe(QUOTA_FILE, {});
  if (q.day !== day) {
    return { day, comments: 0, dms: 0, dynamics: 0, dmPerUser: {}, commentPerUser: {}, requestPerUser: {} };
  }
  return {
    day,
    comments: Number(q.comments) || 0,
    dms: Number(q.dms) || 0,
    dynamics: Number(q.dynamics) || 0,
    dmPerUser: (q.dmPerUser && typeof q.dmPerUser === 'object') ? q.dmPerUser : {},
    commentPerUser: (q.commentPerUser && typeof q.commentPerUser === 'object') ? q.commentPerUser : {},
    requestPerUser: (q.requestPerUser && typeof q.requestPerUser === 'object') ? q.requestPerUser : {},
  };
}

function bumpQuota(kind, uid = '') {
  const q = loadQuota();
  if (kind === 'comment') {
    q.comments += 1;
    if (uid) q.commentPerUser[uid] = (Number(q.commentPerUser[uid]) || 0) + 1;
  } else if (kind === 'dm') {
    q.dms += 1;
    if (uid) q.dmPerUser[uid] = (Number(q.dmPerUser[uid]) || 0) + 1;
  } else if (kind === 'request') {
    if (uid) q.requestPerUser[uid] = (Number(q.requestPerUser[uid]) || 0) + 1;
  } else if (kind === 'dynamic') q.dynamics += 1;
  writeJsonAtomic(QUOTA_FILE, q);
  return q;
}

function loadDrafts() { return readJsonSafe(DRAFTS_FILE, []); }
function saveDrafts(list) { writeJsonAtomic(DRAFTS_FILE, list.slice(0, 100)); }
function loadPublished() { return readJsonSafe(PUBLISHED_FILE, []); }
function savePublished(list) { writeJsonAtomic(PUBLISHED_FILE, list.slice(0, 200)); }
function loadInbox() { return readJsonSafe(INBOX_FILE, []); }
function saveInbox(list) { writeJsonAtomic(INBOX_FILE, list.slice(0, 250)); }

const DEFAULT_QUEUE = {
  enabled: true,
  scheduleTime: '10:00',
  publishHour: 18,
  publishMinute: 0,
  dailyProduceTarget: 1,   // 每日无人值守默认产出 1 首全质检通过的 1080p MV（一天长视频、一天高潮精剪短视频交叉制作）
  maxDailyAttempts: 4,     // 每日最多尝试 4 首（某首质检拦截时静默补试下一首）
  maxReserveCount: 12,     // 待发队列上限（兼容旧长库存与每日长短交叉补产）
  targetReserveCount: 4,
  alternateLongShort: true,// 开启长/短视频逐日交叉制作与 18:00 交叉发布（缺短视频存货时自动先发旧长视频库存）
  lastProducedLength: '',  // 上一次每日批产通过质检的类型：'full' | 'highlight'
  lastPublishedLength: '', // 上一次 18:00 发布的视频类型：'full' | 'highlight'
  audioFirst: false,       // 关闭音频先审，直接产出完整 MV 推送 QQ（不回复默认通过）
  autoScheduleDaily: false,// 关闭旧版提前上传 B 站定时发布，改由本地 queued_publish 队列每日 18:00 放出
  autoPublishQueue: true,  // 开启默认通过待发队列：每天 18:00 自动发布 1 首，主人回复不通过则移出
  quietMode: true,         // 静默模式：仅推送成品 MV 与断粮提醒，不发任何多余打扰消息
  autoPublish: false,
  minFreeDiskMb: 3072,
  lastRunDate: '',
  lastRunAt: '',
  lastRunItemId: '',
  lastRunError: '',
  dailyStats: { date: '', produced: 0, attempts: 0, failed: 0 },
  lastPublishDate: '',
  lastEmptyAlertDate: '',
  lastEmptyAlertReason: '',
  items: [],
};

function loadQueue() {
  const raw = readJsonSafe(QUEUE_FILE, null);
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_QUEUE, dailyStats: { ...DEFAULT_QUEUE.dailyStats }, items: [] };
  const merged = {
    ...DEFAULT_QUEUE,
    ...raw,
    autoPublish: false,
    audioFirst: raw.audioFirst === true,
    autoScheduleDaily: raw.autoScheduleDaily === true,
    autoPublishQueue: raw.autoPublishQueue !== false,
    quietMode: raw.quietMode !== false,
    dailyProduceTarget: Math.max(1, Math.min(5, Math.floor(Number(raw.dailyProduceTarget) || DEFAULT_QUEUE.dailyProduceTarget))),
    maxDailyAttempts: Math.max(2, Math.min(8, Math.floor(Number(raw.maxDailyAttempts) || DEFAULT_QUEUE.maxDailyAttempts))),
    maxReserveCount: Math.max(2, Math.min(20, Math.floor(Number(raw.maxReserveCount) || DEFAULT_QUEUE.maxReserveCount))),
    dailyStats: (raw.dailyStats && typeof raw.dailyStats === 'object')
      ? {
          date: String(raw.dailyStats.date || ''),
          produced: Number(raw.dailyStats.produced) || 0,
          attempts: Number(raw.dailyStats.attempts) || 0,
          failed: Number(raw.dailyStats.failed) || 0,
        }
      : { ...DEFAULT_QUEUE.dailyStats },
    items: Array.isArray(raw.items) ? raw.items : [],
  };
  return merged;
}

function saveQueue(q) {
  const clean = {
    ...DEFAULT_QUEUE,
    ...q,
    autoPublish: false,
    audioFirst: q.audioFirst === true,
    autoScheduleDaily: q.autoScheduleDaily === true,
    autoPublishQueue: q.autoPublishQueue !== false,
    quietMode: q.quietMode !== false,
    dailyStats: (q.dailyStats && typeof q.dailyStats === 'object')
      ? {
          date: String(q.dailyStats.date || ''),
          produced: Number(q.dailyStats.produced) || 0,
          attempts: Number(q.dailyStats.attempts) || 0,
          failed: Number(q.dailyStats.failed) || 0,
        }
      : { ...DEFAULT_QUEUE.dailyStats },
    items: (Array.isArray(q.items) ? q.items : []).slice(0, 200),
  };
  writeJsonAtomic(QUEUE_FILE, clean);
  return clean;
}

/** 计算下一个空闲的 B 站 18:00 (Asia/Shanghai) 定时发布时间戳（严格 >= 4.5h 后且每天至多 1 条防互抢流量） */
function computeNextFreeScheduleSlot({ hour = 18, minute = 0, minLeadHours = 4.5 } = {}) {
  const occupiedDays = new Set();
  const addOccupied = (isoOrSec) => {
    if (!isoOrSec) return;
    const ms = typeof isoOrSec === 'number' ? isoOrSec * 1000 : Date.parse(String(isoOrSec));
    if (Number.isFinite(ms) && ms > 0) {
      occupiedDays.add(new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10));
    }
  };
  for (const p of loadPublished()) {
    if (p.status === 'scheduled' && (p.scheduledPublishAt || p.dtime)) {
      addOccupied(p.scheduledPublishAt || p.dtime);
    }
  }
  for (const d of loadDrafts()) {
    if (d.status === 'scheduled' && (d.scheduledPublishAt || d.dtime)) {
      addOccupied(d.scheduledPublishAt || d.dtime);
    }
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const minSec = nowSec + Math.ceil(minLeadHours * 3600);
  // 以当前北京时间零点为基准逐天扫描
  const bjTodayStr = todayBeijing();
  const baseUtcMs = Date.parse(`${bjTodayStr}T00:00:00+08:00`);
  for (let offset = 0; offset < 30; offset += 1) {
    const dayMs = baseUtcMs + offset * 86400 * 1000;
    const dateStr = new Date(dayMs + 8 * 3600 * 1000).toISOString().slice(0, 10);
    const slotMs = Date.parse(`${dateStr}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+08:00`);
    const slotSec = Math.floor(slotMs / 1000);
    if (slotSec >= minSec && !occupiedDays.has(dateStr)) {
      return {
        dtime: slotSec,
        dateStr,
        beijingTime: `${dateStr} ${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00 CST`,
        isoStr: new Date(slotSec * 1000).toISOString(),
      };
    }
  }
  const fallback = minSec + 3600;
  return {
    dtime: fallback,
    dateStr: new Date(fallback * 1000 + 8 * 3600 * 1000).toISOString().slice(0, 10),
    beijingTime: new Date(fallback * 1000 + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' CST',
    isoStr: new Date(fallback * 1000).toISOString(),
  };
}

function updateQueueItem(itemId, patch) {
  if (!itemId) return null;
  const q = loadQueue();
  const it = q.items.find((x) => x.id === itemId);
  if (!it) return null;
  Object.assign(it, patch, { updatedAt: new Date().toISOString() });
  saveQueue(q);
  return it;
}

const SONG_REQUEST_HINT_RE = /(点歌|想听|求唱|再来一首|来一首|唱一首|唱个|翻唱|唱一下|唱唱|下一首|三首选|选一首|投一票|投票|投给|扣\s*[1-3]|选\s*第?[1-3]|[1-3]\s*号|^\s*[1-3]\s*[.。!！~～]?$|《[^》]{1,30}》)/i;

function normalizeSongKey(s = '') {
  return String(s || '')
    .replace(/[《》「」『』""''（）()\s·\-_—]/g, '')
    .toLowerCase();
}

/** 从视频置顶首评中提取扣数字投票选项（如 "1.《像鱼》 2.《勾指起誓》 3.《锦鲤抄》"） */
function extractVoteOptionsFromText(text = '') {
  const out = [];
  const re = /([1-9])\s*[.、:：]\s*《([^》]{1,30})》/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    out.push({ num: m[1], song: m[2].trim() });
  }
  return out;
}

/** 判断评论是否可能包含点歌或投票选歌意图（覆盖显式关键词、扣数字投票、以及直接提及待唱队列/投票池歌名） */
function shouldCheckSongRequest(text = '', firstComment = '') {
  const clean = String(text || '').trim();
  if (!clean) return false;
  if (SONG_REQUEST_HINT_RE.test(clean)) return true;
  const voteOpts = extractVoteOptionsFromText(firstComment);
  for (const opt of voteOpts) {
    if (opt.song && clean.includes(opt.song)) return true;
  }
  try {
    const q = loadQueue();
    for (const it of (q.items || [])) {
      const s = String(it?.song || '').trim();
      if (s.length >= 2 && clean.includes(s)) return true;
    }
  } catch {}
  return false;
}

/** 用轻量 LLM 精准识别观众评论中的点歌/投票请求（支持扣数字投票上下文与自然口语点歌） */
async function detectSongRequestWithLlm(cfg, text, { videoTitle = '', firstComment = '' } = {}) {
  if (!cfg.llmApiKey || !text) return { isRequest: false, song: '', artist: '' };
  const voteOpts = extractVoteOptionsFromText(firstComment);
  const voteHint = voteOpts.length
    ? `\n本视频置顶首评投票选项：${voteOpts.map((o) => `${o.num}.《${o.song}》`).join(' ')}（若观众回复对应数字如“3”或提及其中某首歌作为选择，请映射为该歌名！）`
    : '';
  try {
    const res = await fetch(`${cfg.llmBaseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cfg.llmApiKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: cfg.llmModel,
        temperature: 0.1,
        max_tokens: 120,
        enable_thinking: false,
        messages: [
          {
            role: 'system',
            content: '你是点歌与投票识别器。判断 B 站观众评论是否在点一首具体歌曲或给置顶首评的投票选项选歌让 UP 主翻唱。只输出严格 JSON：{"isRequest":true/false,"song":"纯净歌名(不含书名号)","artist":"原唱或番剧名(若不确定留空)"}。若对方只是夸当前视频、闲聊或没有明确选出哪首歌，返回 {"isRequest":false,"song":"","artist":""}。',
          },
          {
            role: 'user',
            content: `当前视频：${videoTitle || '翻唱视频'}${voteHint}\n观众评论：${String(text).slice(0, 220)}`,
          },
        ],
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return { isRequest: false, song: '', artist: '' };
    const data = await res.json();
    let raw = String(data?.choices?.[0]?.message?.content || '').trim();
    raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const s = raw.indexOf('{');
    const e = raw.lastIndexOf('}');
    if (s < 0 || e <= s) return { isRequest: false, song: '', artist: '' };
    const parsed = JSON.parse(raw.slice(s, e + 1));
    const song = String(parsed.song || '').replace(/[《》「」『』]/g, '').trim().slice(0, 36);
    const artist = String(parsed.artist || '').trim().slice(0, 36);
    return { isRequest: Boolean(parsed.isRequest && song.length >= 1), song, artist };
  } catch {
    return { isRequest: false, song: '', artist: '' };
  }
}

/**
 * 计算粉丝点歌的综合排期分（透明可解释，兼顾先到先得 + 热度共识 + 忠实互动 + 防饿死）：
 *   1. 先到先得 & 防饿死：等待每小时 +1.5 分（先点 1 天即自带 +36 分，等越久权重越高绝不被无限插队）；
 *   2. 多人共点同一首：每多 1 位观众同点 +40 分（强共识信号，且发片首评全部 @ 提醒）；
 *   3. 评论区点赞热度：每获 1 赞 +5 分（上限 250，巡检时自动刷新最新点赞数）；
 *   4. 活跃互动观众加权：在自有视频历史互动次数 ×6 分（上限 60）；
 *   5. 投币/铁粉加权：manualBoost（B 站公开评论接口不透出单人投币名单，主人在 Portal 一键 +50 分加权）。
 */
function computeViewerRequestScore(it, nowMs = Date.now()) {
  const firstAt = Date.parse(it.requestedAt || it.addedAt || '') || nowMs;
  const waitHours = Math.max(0, (nowMs - firstAt) / 3600_000);
  const reqs = Array.isArray(it.requesters) ? it.requesters : [];
  const reqCount = Math.max(1, Number(it.requestCount) || reqs.length || 1);
  const likes = Math.max(0, Number(it.commentLikes) || 0);
  const replies = Math.max(0, Number(it.commentReplies) || 0);
  const engagement = Math.max(0, Number(it.requesterEngagement) || 0);
  const manualBoost = Number(it.manualBoost) || 0;
  // 1) 先到先得与防饿死: 等待每小时 +1.5
  // 2) 多人同点同一首: 每多 1 人 +40
  // 3) 点歌评论获赞数: 每赞 +5 (封顶 250)
  // 4) 点歌评论楼中楼附和讨论数: 每条 +8 (封顶 240)
  // 5) 历史忠实互动观众: 每次 +6 (封顶 60)
  // 6) 投币/铁粉手工加权: +manualBoost
  return Number((
    waitHours * 1.5
    + (reqCount - 1) * 40
    + Math.min(likes, 50) * 5
    + Math.min(replies, 30) * 8
    + Math.min(engagement, 10) * 6
    + manualBoost
  ).toFixed(1));
}

function getRequesterNameList(it) {
  const names = [];
  if (Array.isArray(it?.requesters)) {
    for (const r of it.requesters) {
      const n = String(r?.name || '').replace(/^@+/, '').trim();
      if (n && !names.includes(n)) names.push(n);
    }
  }
  const fallback = String(it?.requestedBy || '').split(/[,，]/).map((s) => s.replace(/^@+/, '').trim()).filter(Boolean);
  for (const n of fallback) {
    if (!names.includes(n)) names.push(n);
  }
  return names.slice(0, 5);
}

/** 统计指定 UID 在本账号历史互动总次数（评论 + 私信）作为忠实互动权重依据 */
function countUserHistoryInteractions(uidSet) {
  if (!uidSet || uidSet.size === 0) return 0;
  const inbox = loadInbox();
  let n = 0;
  for (const it of inbox) {
    if (uidSet.has(String(it.senderUid || ''))) n += 1;
  }
  return n;
}

/** 按「正在制作 -> 粉丝点歌(综合分降序/先到先得) -> 默认歌单(保持原序) -> 失败 -> 已完成」重排歌单 */
function sortQueueItems(items, nowMs = Date.now()) {
  const running = [];
  const viewerPending = [];
  const defaultPending = [];
  const failed = [];
  const done = [];

  for (const it of items) {
    if (it.status === 'running') {
      running.push(it);
    } else if (it.status === 'done') {
      done.push(it);
    } else if (it.status === 'failed') {
      failed.push(it);
    } else if (it.priority === 'viewer_request' || it.requestedBy || (Array.isArray(it.requesters) && it.requesters.length > 0)) {
      it.priority = 'viewer_request';
      it.rankScore = computeViewerRequestScore(it, nowMs);
      viewerPending.push(it);
    } else {
      defaultPending.push(it);
    }
  }

  viewerPending.sort((a, b) => {
    const diff = (Number(b.rankScore) || 0) - (Number(a.rankScore) || 0);
    if (Math.abs(diff) > 0.05) return diff;
    return String(a.requestedAt || a.addedAt || '').localeCompare(String(b.requestedAt || b.addedAt || ''));
  });

  return [...running, ...viewerPending, ...defaultPending, ...failed, ...done];
}

/** 将观众点歌安全排入 mv-queue.json 粉丝点歌优先区（同曲合并加票 + 综合排期打分排序） */
function enqueueViewerSongRequest({
  song,
  artist = '',
  requestedBy = '',
  requestedByUid = '',
  sourceCommentRpid = '',
  sourceOid = 0,
  commentLikes = 0,
  commentReplies = 0,
  privateBlocklist = [],
}) {
  const cleanSong = String(song || '').replace(/[《》「」『』]/g, '').trim();
  const key = normalizeSongKey(cleanSong);
  if (!cleanSong || cleanSong.length > 36 || !key) return { queued: false, reason: 'invalid_song' };

  const chk = auditPublicText(cleanSong, { kind: 'title', privateBlocklist });
  if (!chk.ok) return { queued: false, reason: 'firewall_blocked' };

  // 检查是否已发布过同名歌曲
  const published = loadPublished();
  const alreadyPub = published.find((v) => {
    const k1 = normalizeSongKey(v.song || '');
    const k2 = normalizeSongKey(v.title || '');
    return (k1 && k1 === key) || (k2 && k2.includes(key));
  });
  if (alreadyPub) return { queued: false, reason: 'already_published', existing: alreadyPub };

  const q = loadQueue();
  const nowIso = new Date().toISOString();
  const cleanName = String(requestedBy || '').replace(/^@+/, '').trim().slice(0, 24);
  const uidStr = String(requestedByUid || '').trim();
  const existing = q.items.find((it) => normalizeSongKey(it.song) === key && ['pending', 'running', 'done'].includes(it.status));

  if (existing) {
    if (existing.status === 'done' || existing.status === 'running') {
      return { queued: false, reason: existing.status === 'done' ? 'already_done' : 'already_running', existing };
    }
    // 若已在 pending（无论是其他粉丝点的，还是原默认歌单曲目）：升级为粉丝点歌并合并点歌人 + 加权热度！
    if (!Array.isArray(existing.requesters)) {
      existing.requesters = existing.requestedBy
        ? [{ uid: existing.requestedByUid || '', name: existing.requestedBy, rpid: existing.sourceCommentRpid || '', oid: existing.sourceOid || 0, likes: Number(existing.commentLikes) || 0, requestedAt: existing.requestedAt || existing.addedAt || nowIso }]
        : [];
    }
    const alreadyMe = existing.requesters.some((r) => (uidStr && r.uid === uidStr) || (cleanName && r.name === cleanName));
    if (!alreadyMe && (cleanName || uidStr)) {
      existing.requesters.push({
        uid: uidStr,
        name: cleanName || `UID:${uidStr}`,
        rpid: String(sourceCommentRpid || ''),
        oid: Number(sourceOid) || 0,
        likes: Math.max(0, Number(commentLikes) || 0),
        replies: Math.max(0, Number(commentReplies) || 0),
        requestedAt: nowIso,
      });
    }
    existing.priority = 'viewer_request';
    existing.requestedAt = existing.requestedAt || nowIso;
    existing.requestCount = Math.max(1, existing.requesters.length);
    existing.requestedBy = getRequesterNameList(existing).join(',');
    if (!existing.requestedByUid && uidStr) existing.requestedByUid = uidStr;
    existing.commentLikes = existing.requesters.reduce((acc, r) => acc + Math.max(0, Number(r.likes) || 0), 0);
    existing.commentReplies = existing.requesters.reduce((acc, r) => acc + Math.max(0, Number(r.replies) || 0), 0);
    existing.requesterEngagement = countUserHistoryInteractions(new Set(existing.requesters.map((r) => String(r.uid || '')).filter(Boolean)));
    existing.coverHook = existing.requestCount >= 2 ? `热门点歌 · ${existing.requestCount}人想听！` : '粉丝点歌 · 完整翻唱！';
    existing.updatedAt = nowIso;
    q.items = sortQueueItems(q.items);
    saveQueue(q);
    if (!alreadyMe && uidStr) bumpQuota('request', uidStr);
    const rank = q.items.filter((x) => x.status === 'pending').findIndex((x) => x.id === existing.id) + 1;
    log(`[queue] 🔥 观众 @${cleanName || '观众'} 助力点歌《${existing.song}》(共 ${existing.requestCount} 人点，当前排期 #${rank})`);
    return { queued: !alreadyMe, boosted: !alreadyMe, reason: alreadyMe ? 'already_queued' : 'boosted_existing', item: existing, existing, rank };
  }

  // 单用户每日最多自动入队 1 首，待制粉丝点歌上限 8 首防刷单
  const quota = loadQuota();
  if (uidStr && (Number(quota.requestPerUser?.[uidStr]) || 0) >= 1) {
    return { queued: false, reason: 'user_daily_limit' };
  }
  const pendingViewerCount = q.items.filter((it) => it.status === 'pending' && it.priority === 'viewer_request').length;
  if (pendingViewerCount >= 8) {
    return { queued: false, reason: 'viewer_queue_full' };
  }

  const engagement = countUserHistoryInteractions(new Set(uidStr ? [uidStr] : []));
  const item = {
    id: 'q_' + crypto.randomBytes(5).toString('hex'),
    song: cleanSong,
    artist: String(artist || '').trim(),
    bvid: '',
    theme: 'storybook',
    moodHint: '',
    priority: 'viewer_request',
    requestedBy: cleanName,
    requestedByUid: uidStr,
    requesters: [{
      uid: uidStr,
      name: cleanName || (uidStr ? `UID:${uidStr}` : '粉丝'),
      rpid: String(sourceCommentRpid || ''),
      oid: Number(sourceOid) || 0,
      likes: Math.max(0, Number(commentLikes) || 0),
      replies: Math.max(0, Number(commentReplies) || 0),
      requestedAt: nowIso,
    }],
    requestCount: 1,
    commentLikes: Math.max(0, Number(commentLikes) || 0),
    commentReplies: Math.max(0, Number(commentReplies) || 0),
    requesterEngagement: engagement,
    manualBoost: 0,
    sourceCommentRpid: String(sourceCommentRpid || ''),
    sourceOid: Number(sourceOid) || 0,
    requestedAt: nowIso,
    coverHook: '粉丝点歌 · 完整翻唱！',
    status: 'pending',
    attempts: 0,
    draftId: '',
    error: '',
    addedAt: nowIso,
  };

  q.items.push(item);
  q.items = sortQueueItems(q.items);
  saveQueue(q);
  if (uidStr) bumpQuota('request', uidStr);
  const rank = q.items.filter((x) => x.status === 'pending').findIndex((x) => x.id === item.id) + 1;
  log(`[queue] 🎵 评论区自动收单：@${cleanName || '观众'} 点歌《${item.song}》已加入粉丝点歌队列（当前排期 #${rank}，综合分 ${item.rankScore}）`);
  return { queued: true, item, rank };
}

/** 根据刚拉取到的自有视频评论点赞数与楼中楼讨论数，动态刷新粉丝点歌队列热度并重排 */
function refreshViewerQueueLikes(oid, replies, myMid = '') {
  if (!Array.isArray(replies) || !replies.length) return;
  const statByRpid = new Map();
  for (const r of replies) {
    if (r.rpid) {
      // rcount 扣除小鲸鲸自己发的那 1 条回复，避免自刷讨论热度
      const subs = Array.isArray(r.subReplies) ? r.subReplies : [];
      const selfCount = myMid ? subs.filter((s) => String(s.mid) === String(myMid)).length : 0;
      const crowdReplies = Math.max(0, (Number(r.rcount) || subs.length) - selfCount);
      statByRpid.set(String(r.rpid), { likes: Math.max(0, Number(r.like) || 0), replies: crowdReplies });
    }
    for (const s of (r.subReplies || [])) {
      if (s.rpid) statByRpid.set(String(s.rpid), { likes: Math.max(0, Number(s.like) || 0), replies: 0 });
    }
  }
  const q = loadQueue();
  let changed = false;
  for (const it of q.items) {
    if (it.status !== 'pending' || it.priority !== 'viewer_request') continue;
    if (Array.isArray(it.requesters) && it.requesters.length) {
      let sumLikes = 0;
      let sumReplies = 0;
      for (const req of it.requesters) {
        if (req.rpid && statByRpid.has(String(req.rpid))) {
          const st = statByRpid.get(String(req.rpid));
          if (st.likes !== req.likes) { req.likes = st.likes; changed = true; }
          if (st.replies !== req.replies) { req.replies = st.replies; changed = true; }
        }
        sumLikes += Math.max(0, Number(req.likes) || 0);
        sumReplies += Math.max(0, Number(req.replies) || 0);
      }
      if (sumLikes !== it.commentLikes) { it.commentLikes = sumLikes; changed = true; }
      if (sumReplies !== it.commentReplies) { it.commentReplies = sumReplies; changed = true; }
    } else if (it.sourceCommentRpid && statByRpid.has(String(it.sourceCommentRpid))) {
      const st = statByRpid.get(String(it.sourceCommentRpid));
      if (st.likes !== it.commentLikes) { it.commentLikes = st.likes; changed = true; }
      if (st.replies !== it.commentReplies) { it.commentReplies = st.replies; changed = true; }
    }
  }
  if (changed) {
    q.items = sortQueueItems(q.items);
    saveQueue(q);
  }
}

/** 开唱选曲前先巡检自有视频下待唱点歌评论的最新点赞与讨论呼声并重排 */
async function syncViewerQueueHeatBeforeSing() {
  const q = loadQueue();
  const hasPendingViewer = q.items.some((x) => x.status === 'pending' && x.priority === 'viewer_request');
  if (!hasPendingViewer) return;
  const prof = await getAccountCached().catch(() => null);
  const myMid = String(prof?.mid || bili.readCookies().mid || '');
  if (!myMid) return;
  const ownAids = getOwnVideoAidSet(myMid);
  const pub = loadPublished()
    .filter((v) => v.aid > 0 && ownAids.has(Number(v.aid)) && (!v.ownerMid || String(v.ownerMid) === myMid))
    .slice(0, 6);
  for (const v of pub) {
    try {
      const replies = await bili.listVideoReplies(v.aid, { ps: 20 });
      refreshViewerQueueLikes(v.aid, replies, myMid);
    } catch {}
  }
}

/** 选定某首粉丝点歌准备开唱时，回原自有视频的点歌评论下说一句「好的，下一首就唱这首！」 */
async function notifySelectedSongRequester(item) {
  if (!item || item.priority !== 'viewer_request' || item.selectedNotifiedAt) return;
  const settings = loadSettings(cfg);
  if (!settings.replyToRequesterComments || settings.commentMode !== 'auto') return;
  const prof = await getAccountCached().catch(() => null);
  const myMid = String(prof?.mid || bili.readCookies().mid || '');
  const ownAids = getOwnVideoAidSet(myMid);
  const firstReq = (Array.isArray(item.requesters) ? item.requesters : []).find((r) => Number(r.oid) > 0 && r.rpid);
  const oid = Number(firstReq?.oid || item.sourceOid || 0);
  const rpid = String(firstReq?.rpid || item.sourceCommentRpid || '');
  if (!(oid > 0) || !rpid || !ownAids.has(oid)) return;

  const msg = `呼声收到啦，这首《${item.song}》排到啦，下一首就唱这首！录完画完发出来会在你这条评论下通知你回来看～`;
  const audit = auditPublicText(msg, { kind: 'comment', privateBlocklist: settings.privateBlocklist });
  if (!audit.ok) return;
  try {
    const res = await bili.replyCommentWithDmFallback({
      oid,
      root: rpid,
      parent: rpid,
      message: audit.text,
      receiverId: String(firstReq?.uid || item.requestedByUid || ''),
      dmText: `哈喽呀！小鲸鲸看到你点的《${item.song}》啦，已经排到下一首开唱了，录完画完发出来再来通知你听～（评论区好像被吞啦，特意私信跟你说一声！）`,
      allowedOids: ownAids,
    });
    updateQueueItem(item.id, { selectedNotifiedAt: new Date().toISOString() });
    log(`[queue] 📣 已通过 ${res.channel} 通知点歌观众：下一首就唱《${item.song}》 (oid=${oid})`);
  } catch (e) {
    log(`[queue] 预告回复跳过(${e.message})`);
  }
}

// ── 轻量公开 LLM 生成回复（严格只走公开人设 + bili-firewall 防注入） ────────────
async function generatePublicReply(cfg, { channel, senderName, inputText, videoContext = '', extraContext = '' }) {
  if (!cfg.llmApiKey) {
    throw new Error('未配置 BILI_LLM_API_KEY / DashScope API Key，无法自动拟稿');
  }
  const personaText = readTextSafe(PERSONA_FILE);
  const playbook = readJsonSafe(PLAYBOOK_FILE, null);
  const playbookHint = playbook?.summary ? String(playbook.summary).slice(0, 400) : '';
  const systemPrompt = buildPublicSystemPrompt({ personaText, channel, videoContext, playbookHint });
  const userPrompt = buildUntrustedUserMessage({ senderName, text: inputText, extraContext });

  const res = await fetch(`${cfg.llmBaseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${cfg.llmApiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: cfg.llmModel,
      temperature: 0.75,
      max_tokens: 180,
      enable_thinking: false,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(25000),
  });
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}`);
  const data = await res.json();
  let reply = String(data?.choices?.[0]?.message?.content || '').trim();
  reply = reply.replace(/^["'「『]+|["'」』]+$/g, '').trim();
  return reply;
}

// ── 核心服务状态与任务管理器 ───────────────────────────────────────────────────
fs.mkdirSync(STUDIO_DIR, { recursive: true });
fs.mkdirSync(MEDIA_OUT_DIR, { recursive: true });

const cfg = loadConfig();
const bili = new BiliClient({ cookieFile: cfg.cookieFile, biliupBin: cfg.biliupBin, log });
let accountCache = { data: null, fetchedAt: 0 };
const activeJobs = new Map(); // jobId -> { id, kind, title, status, startedAt, logs: [] }
let pendingQr = null; // { authCode, url, createdAt }

function makeQrPngDataUrl(text) {
  return new Promise((resolve) => {
    const py = fs.existsSync('/opt/qq-cover/venv/bin/python') ? '/opt/qq-cover/venv/bin/python' : 'python3';
    const script = 'import sys,io,base64,qrcode; img=qrcode.make(sys.argv[1]); buf=io.BytesIO(); img.save(buf,format="PNG"); print("data:image/png;base64,"+base64.b64encode(buf.getvalue()).decode())';
    const child = spawn(py, ['-c', script, String(text)], { stdio: ['ignore', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d.toString(); });
    child.on('close', (code) => resolve(code === 0 ? out.trim() : ''));
    child.on('error', () => resolve(''));
  });
}

async function getAccountCached(force = false) {
  if (!force && accountCache.data && Date.now() - accountCache.fetchedAt < 60_000) {
    return accountCache.data;
  }
  const sum = bili.getCookieSummary();
  if (!sum.hasSess) {
    accountCache = { data: { loggedIn: false, message: '尚未扫码登录 B 站账号' }, fetchedAt: Date.now() };
    return accountCache.data;
  }
  try {
    const prof = await bili.getAccountProfile();
    accountCache = { data: prof, fetchedAt: Date.now() };
    return prof;
  } catch (err) {
    return { loggedIn: false, message: String(err?.message || err) };
  }
}

function importDraftFromMetaFile(metaFilePath) {
  const abs = path.resolve(metaFilePath);
  if (!fs.existsSync(abs)) throw new Error(`未找到元数据文件: ${abs}`);
  const meta = JSON.parse(fs.readFileSync(abs, 'utf8'));
  const videoPath = meta?.assets?.video || '';
  if (!videoPath || !fs.existsSync(videoPath)) throw new Error(`元数据指向的视频不存在: ${videoPath}`);

  const drafts = loadDrafts();
  const exists = drafts.find((d) => d.assets?.video === path.resolve(videoPath));
  if (exists) return exists;

  const id = 'dr_' + crypto.randomBytes(6).toString('hex');
  const draft = {
    id,
    status: 'pending_review',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    title: meta.title || path.basename(videoPath, path.extname(videoPath)),
    desc: meta.desc || '',
    dynamic: meta.dynamic || '',
    firstComment: meta.firstComment || '',
    requestedBy: meta.requestedBy || meta.meta?.requestedBy || '',
    tags: Array.isArray(meta.tags) ? meta.tags : [],
    tid: Number(meta.tid) || 31,
    copyright: Number(meta.copyright) || 1,
    is_ai_generated: meta.is_ai_generated !== false,
    assets: {
      video: path.resolve(videoPath),
      audio: meta.assets?.audio ? path.resolve(meta.assets.audio) : '',
      lrc: meta.assets?.lrc ? path.resolve(meta.assets.lrc) : '',
      ...(meta.assets?.renderedLrc ? { renderedLrc: path.resolve(meta.assets.renderedLrc) } : {}),
      ...(meta.assets?.qaReport ? { qaReport: path.resolve(meta.assets.qaReport) } : {}),
      cover: meta.assets?.cover ? path.resolve(meta.assets.cover) : '',
      biliCover: meta.assets?.biliCover ? path.resolve(meta.assets.biliCover) : (meta.assets?.cover ? path.resolve(meta.assets.cover) : ''),
      ...(Array.isArray(meta.assets?.scenes) && meta.assets.scenes.length ? { scenes: meta.assets.scenes } : {}),
      metaFile: abs,
    },
    meta: meta.meta || {},
    bvid: '',
    error: '',
  };
  drafts.unshift(draft);
  saveDrafts(drafts);
  log(`[draft] 已导入待审核投稿草稿: ${draft.id} | ${draft.title}`);
  return draft;
}

function loadRecommendationPools() {
  const raw = readJsonSafe(RECOMMENDATIONS_FILE, null);
  const comfort = Array.isArray(raw?.pools?.comfort) ? [...raw.pools.comfort] : [];
  const meme = Array.isArray(raw?.pools?.meme) ? [...raw.pools.meme] : [];

  // 动态补充 curated-songs-catalog.json 中的单人女声精选曲目到舒适区候选池（过滤男声/摇滚，去重）
  const seen = new Set([...comfort, ...meme].map((x) => normalizeSongKey(x?.song || '')));
  const curated = readJsonSafe(CURATED_CATALOG_FILE, null);
  const catList = Array.isArray(curated) ? curated : (Array.isArray(curated?.songs) ? curated.songs : []);
  for (const item of catList) {
    if (item?.vocalType && item.vocalType !== 'female_orig') continue;
    const s = String(item?.song || item?.title || '').trim();
    const k = normalizeSongKey(s);
    if (!s || !k || seen.has(k)) continue;
    seen.add(k);
    comfort.push({
      song: s,
      artist: String(item?.artist || '').trim(),
      bvid: String(item?.bvid || '').trim(),
      tier: 'comfort',
      tag: String(item?.category || item?.style || item?.tag || '精选治愈女声').trim(),
      difficulty: '★★☆☆☆',
      duetMode: 'solo',
      reason: String(item?.reason || item?.notes || '高口碑单人女声精选曲目，贴合小鲸鲸清亮声线，稳定性高。').trim(),
      mvConcept: String(item?.mvConcept || item?.moodHint || '').trim(),
    });
  }
  return { comfort, meme };
}

function lookupCuratedSong(songName = '') {
  const key = normalizeSongKey(songName);
  if (!key) return null;
  const { comfort, meme } = loadRecommendationPools();
  const all = [...meme, ...comfort];
  return all.find((x) => normalizeSongKey(x.song) === key)
    || all.find((x) => normalizeSongKey(x.song).includes(key) || key.includes(normalizeSongKey(x.song)))
    || null;
}

function getSongRecommendations({ category = 'all', limit = 4, includeDone = false } = {}) {
  const { comfort, meme } = loadRecommendationPools();
  const doneKeys = new Set();
  if (!includeDone) {
    for (const p of loadPublished()) {
      const k1 = normalizeSongKey(p?.song || '');
      if (k1) doneKeys.add(k1);
      const m = String(p?.title || '').match(/《([^》]+)》/g) || [];
      for (const t of m) {
        const kt = normalizeSongKey(t);
        if (kt) doneKeys.add(kt);
      }
    }
    for (const d of loadDrafts()) {
      if (['audio_review', 'pending_review', 'uploading', 'scheduled', 'published'].includes(d?.status)) {
        const kd = normalizeSongKey(d?.meta?.song || '');
        if (kd) doneKeys.add(kd);
      }
    }
  }

  const filterFresh = (arr) => arr.filter((x) => !doneKeys.has(normalizeSongKey(x.song)));
  const lim = Math.max(1, Math.min(10, Number(limit) || 4));
  const rawCat = String(category || 'all').trim().toLowerCase();
  const isComfort = /^(comfort|soft|easy|fresh|solo|舒适|舒适区|小清新|治愈|单人|女声)$/.test(rawCat);
  const isMeme = /^(meme|challenge|hot|fun|hard|梗|梗曲|热梗|挑战|有梗|鬼畜|混唱)$/.test(rawCat);

  const comfortFresh = filterFresh(comfort);
  const memeFresh = filterFresh(meme);
  const pickedComfort = isMeme ? [] : comfortFresh.slice(0, isComfort ? Math.max(lim, 6) : lim);
  const pickedMeme = isComfort ? [] : memeFresh.slice(0, isMeme ? Math.max(lim, 6) : lim);

  return {
    ok: true,
    category: isComfort ? 'comfort' : (isMeme ? 'meme' : 'all'),
    excludedDoneCount: doneKeys.size,
    comfort: pickedComfort,
    meme: pickedMeme,
    totals: { comfortAvailable: comfortFresh.length, memeAvailable: memeFresh.length },
  };
}

const AUTO_UNSAFE_SONG_RE = /(赤伶|琵琶曲|关山酒|春庭雪|牵丝戏|吹梦到西洲|戏腔|昆曲|京剧|戏曲|男女|混唱|对唱|合唱|说唱|rap|dj版?|加速版?|慢摇|串烧)/i;

function isSafeAutonomousSong(item) {
  if (!item) return false;
  if (item.priority === 'owner_manual') return true;
  if (String(item.duetMode || '').toLowerCase() === 'duet') return false;
  if (item.vocalType && item.vocalType !== 'female_orig') return false;
  if (item.qaStatus === 'rejected') return false;
  const hay = [item.song, item.title, item.tag, item.reason, item.moodHint].filter(Boolean).join(' ');
  if (AUTO_UNSAFE_SONG_RE.test(hay)) return false;
  // 允许显式标记 autoSafe: true 的纯女声高搜索热梗/动漫/影视曲目进入无人值守队列
  if (item.tier === 'meme' && item.autoSafe !== true) return false;
  return true;
}

/**
 * 自动补货待制作歌单（破局升级版）：
 *   1. 选曲结构升级：按「2 首高搜索热梗/动漫/影视纯女声曲 + 1 首高识别度舒适区金曲」（约 60:40）交替补入，摆脱纯 KTV 慢歌内卷；
 *   2. 篇幅节奏升级：每 3 首自动穿插 1 首 45~80 秒「高潮精剪短 MV」（length='highlight'，6 幕快节奏直奔副歌，约每周 2~3 条）搭配 2 首完整版（约每周 4~5 条），专攻 B 站完播率冲二阶流量池！
 */
function autoRefillComfortQueue(minPending = 6) {
  const q = loadQueue();
  const doneKeys = new Set();
  for (const p of loadPublished()) {
    const k1 = normalizeSongKey(p?.song || '');
    if (k1) doneKeys.add(k1);
    const m = String(p?.title || '').match(/《([^》]+)》/g) || [];
    for (const t of m) {
      const kt = normalizeSongKey(t);
      if (kt) doneKeys.add(kt);
    }
  }
  for (const d of loadDrafts()) {
    if (['queued_publish', 'audio_review', 'pending_review', 'uploading', 'scheduled', 'published', 'rejected', 'auto_rejected'].includes(d?.status)) {
      const kd = normalizeSongKey(d?.meta?.song || '');
      if (kd) doneKeys.add(kd);
    }
  }
  for (const it of q.items) {
    const ki = normalizeSongKey(it?.song || '');
    if (ki) doneKeys.add(ki);
  }

  const safePending = q.items.filter((x) => x.status === 'pending' && isSafeAutonomousSong(x));
  const need = Math.max(0, Number(minPending) - safePending.length);
  if (need <= 0) return { added: [], safePendingCount: safePending.length };

  const { comfort, meme } = loadRecommendationPools();
  const memeAvail = meme.filter((c) => c?.autoSafe === true && isSafeAutonomousSong(c) && !doneKeys.has(normalizeSongKey(c.song)));
  const comfortAvail = comfort.filter((c) => isSafeAutonomousSong(c) && !doneKeys.has(normalizeSongKey(c.song)));

  // 按 1:1 严格长/短交叉补齐待制歌单（与每日「一天长视频、一天高潮精剪短视频」节奏完全对齐）
  const lastPending = safePending.at(-1);
  let nextIsShort = lastPending ? (String(lastPending.length || 'full') !== 'highlight') : false;
  let slotCursor = safePending.length;
  let mIdx = 0;
  let cIdx = 0;
  const added = [];
  while (added.length < need && (mIdx < memeAvail.length || cIdx < comfortAvail.length)) {
    const wantMeme = (slotCursor % 3 !== 2); // 0,1 优先热梗/动漫/影视，2 选高识别度舒适区
    let cand = null;
    if (wantMeme && mIdx < memeAvail.length) {
      cand = memeAvail[mIdx++];
    } else if (!wantMeme && cIdx < comfortAvail.length) {
      cand = comfortAvail[cIdx++];
    } else if (mIdx < memeAvail.length) {
      cand = memeAvail[mIdx++];
    } else if (cIdx < comfortAvail.length) {
      cand = comfortAvail[cIdx++];
    }
    if (!cand) break;
    const key = normalizeSongKey(cand.song);
    if (!key || doneKeys.has(key)) continue;
    doneKeys.add(key);

    const isHighlightSlot = nextIsShort && (cand.preferShort !== false);
    nextIsShort = !isHighlightSlot;
    slotCursor += 1;

    const item = {
      id: 'q_auto_' + crypto.randomBytes(4).toString('hex'),
      song: cand.song,
      artist: String(cand.artist || '').trim(),
      bvid: String(cand.bvid || '').trim(),
      theme: 'storybook',
      length: isHighlightSlot ? 'highlight' : 'full',
      duetMode: 'solo',
      videoStyleMode: 'ambient',
      videoMode: 'auto',
      moodHint: String(cand.mvConcept || '').trim().slice(0, 240),
      priority: 'default',
      source: cand.tier === 'meme' ? 'auto_hot_meme_pool' : 'auto_comfort_pool',
      requestedBy: '',
      requestedByUid: '',
      titleHook: String(cand.titleHook || '').trim(),
      coverHook: isHighlightSlot ? '1分钟高能副歌精剪！' : '',
      status: 'pending',
      attempts: 0,
      draftId: '',
      error: '',
      addedAt: new Date().toISOString(),
    };
    q.items.push(item);
    added.push(item);
  }
  if (added.length) {
    saveQueue(q);
    log(`[auto-refill] 已按热梗优先+短长穿插补入 ${added.length} 首待制曲目: ${added.map((x) => `《${x.song}》(${x.length === 'highlight' ? '60s高潮短MV' : '完整版'})`).join('、')}`);
  }
  return { added, safePendingCount: safePending.length + added.length };
}

/** 四重硬门禁综合判定（上游音质 + 上游字幕对齐 + 上游分镜 VLM + 成片 3+1 多 Agent 终审委员会） */
function evaluateDraftHardQa(draft) {
  const reasons = [];
  const aqa = draft?.meta?.audioQa || null;
  const sqa = draft?.meta?.subtitleQa || null;
  const vqa = draft?.meta?.vlmQa || null;
  const comm = draft?.meta?.qaCommittee || null;
  const audioOk = !(aqa && aqa.passed === false);
  const subtitleOk = !(sqa && sqa.passed === false);
  const vlmOk = !(vqa && vqa.enabled && vqa.passed === false);
  const committeeOk = !(comm && comm.passed === false);
  if (!audioOk) reasons.push(`上游音频自检未过(${aqa.summary || '跑调/跳频'})`);
  if (!subtitleOk) reasons.push(`上游字幕对齐未过(${sqa.summary || '歌词漂移'})`);
  if (!vlmOk) reasons.push(`上游分镜VLM未过(${vqa.passedCount ?? 0}/${vqa.totalAudited ?? 0} PASS)`);
  if (!committeeOk) {
    const b = Array.isArray(comm.blockers) && comm.blockers.length ? comm.blockers.slice(0, 2).join('；') : (comm.summary || '成片终审未通过');
    reasons.push(`成片多Agent终审拦截(${b})`);
  }
  return {
    passed: audioOk && subtitleOk && vlmOk && committeeOk,
    audioOk,
    subtitleOk,
    vlmOk,
    committeeOk,
    hasCommittee: Boolean(comm),
    reasons,
  };
}

/** 对指定草稿的最终成片 MP4 运行 3+1 终审检查 Agent 委员会，并将评分卡持久化到 drafts.json 与 .bili.json */
async function runDraftQaCommittee(draftId, { force = true } = {}) {
  const drafts = loadDrafts();
  const cur = drafts.find((d) => d.id === draftId);
  if (!cur) throw new Error(`草稿不存在: ${draftId}`);
  if (!cur.assets?.video || !fs.existsSync(cur.assets.video)) {
    throw new Error(`草稿《${cur.meta?.song || cur.title}》尚未渲染出最终 MP4 视频，无法执行成片多 Agent 质检`);
  }
  if (!force && cur.meta?.qaCommittee && cur.meta.qaCommittee.checkedAt) {
    return { ok: true, cached: true, draft: cur, qaCommittee: cur.meta.qaCommittee };
  }

  const report = await runFinalMvQaCommittee({
    videoPath: cur.assets.video,
    audioPath: cur.assets.audio || '',
    lrcPath: cur.assets.lrc || '',
    renderedLrcPath: cur.assets.renderedLrc || '',
    subtitleShiftSec: Number(cur.meta?.subtitleShiftSec) || 0,
    coverPath: (cur.assets?.biliCover && fs.existsSync(cur.assets.biliCover)) ? cur.assets.biliCover : (cur.assets?.cover || ''),
    songTitle: cur.meta?.song || cur.title || cur.id,
    sceneCount: (cur.assets?.scenes || []).length || Number(cur.meta?.sceneCount) || (cur.meta?.isHighlight ? 6 : 12),
    isHighlight: Boolean(cur.meta?.isHighlight || cur.meta?.length === 'highlight'),
    artBible: cur.meta?.artBible || null,
    upstreamAudioQa: cur.meta?.audioQa || null,
    upstreamSubtitleQa: cur.meta?.subtitleQa || null,
    upstreamVlmQa: cur.meta?.vlmQa || null,
    writeReportFile: true,
    log,
  });
  const summaryObj = summarizeQaCommittee(report);

  const latestDrafts = loadDrafts();
  const target = latestDrafts.find((d) => d.id === draftId);
  if (target) {
    target.meta = { ...(target.meta || {}), qaCommittee: summaryObj };
    if (report.reportPath) {
      target.assets = { ...(target.assets || {}), qaReport: report.reportPath };
    }
    target.updatedAt = new Date().toISOString();
    saveDrafts(latestDrafts);
    if (target.assets?.metaFile && fs.existsSync(target.assets.metaFile)) {
      try {
        const m = readJsonSafe(target.assets.metaFile, null);
        if (m) {
          m.meta = { ...(m.meta || {}), qaCommittee: summaryObj };
          if (report.reportPath) m.assets = { ...(m.assets || {}), qaReport: report.reportPath };
          fs.writeFileSync(target.assets.metaFile, JSON.stringify(m, null, 2) + '\n', 'utf8');
        }
      } catch {}
    }
  }
  return { ok: true, cached: false, draft: target || cur, qaCommittee: summaryObj, report };
}

/** 唯一允许主动打扰主人的断粮提醒：仅当待发队列已空（今天或明天无歌可发）时触发，每日同原因去重 */
async function maybeSendQueueEmptyAlert(reasonCode = 'today_empty', detail = '', { force = false } = {}) {
  const remaining = countQueuedPublishDrafts();
  if (!force && remaining > 0) return { alerted: false, remaining };
  const today = todayBeijing();
  const q = loadQueue();
  if (!force && q.lastEmptyAlertDate === today && q.lastEmptyAlertReason === reasonCode) {
    return { alerted: false, deduped: true, remaining };
  }
  q.lastEmptyAlertDate = today;
  q.lastEmptyAlertReason = reasonCode;
  saveQueue(q);
  const publishedToday = hasPublishedToday();
  log(`[queue-alert] ⚠️ 触发断粮提醒: reason=${reasonCode} remaining=${remaining} publishedToday=${publishedToday}`);
  await notifyOwnerQQ({
    kind: 'queue_empty_alert',
    reasonCode,
    detail: String(detail || '').trim(),
    remainingQueued: remaining,
    publishedToday,
    forceNotify: true,
  });
  return { alerted: true, remaining, publishedToday };
}

/** 后台启动完整全曲 MV 制片任务（length=full，默认 studio_mv + storybook 多幕绘本 MV；autoQueuePublish=true 时全质检通过进本地待发队列并推送成片 QQ） */
function startProduceJob({
  song = '',
  artist = '',
  bvid = '',
  moodHint = '',
  theme = 'storybook',
  drawCover = true,
  original = false,
  title = '',
  lyrics = '',
  mode = 'studio_mv',
  length = 'full',
  level = 'studio',
  duetMode = 'auto',
  deoperaStrength = 0.65,
  videoMode = 'auto',
  videoStyleMode = '',
  skipCache = false,
  requestedBy = '',
  titleHook = '',
  coverHook = '',
  cleanupWav = false,
  queueItemId = '',
  autoSchedule = false,
  autoQueuePublish = false,
  strictQa = false,
  dailyBatch = false,
  forceNotify = false,
}) {
  const cleanName = String(title || song || '').replace(/[《》]/g, '').trim();
  if (!cleanName) throw new Error('歌名不能为空');
  const runningCount = [...activeJobs.values()].filter((j) => j.status === 'running').length;
  if (runningCount >= 2) throw new Error('已有正在进行中的制片任务，请稍候完成后再新建');

  const resolvedTheme = ['storybook', 'cassette', 'vinyl'].includes(theme) ? theme : 'storybook';
  const jobId = 'job_' + crypto.randomBytes(5).toString('hex');
  const safeFile = cleanName.replace(/[^\w\u4e00-\u9fa5\-]+/g, '_').slice(0, 40) || 'song';
  const outMp4 = path.join(MEDIA_OUT_DIR, `${Date.now()}-${safeFile}-${resolvedTheme}.mp4`);
  const job = {
    id: jobId,
    kind: original ? 'produce_original' : 'produce_cover',
    title: cleanName,
    artist: String(artist || '').trim(),
    theme: resolvedTheme,
    videoMode: videoMode || 'auto',
    duetMode: duetMode || 'auto',
    requestedBy: String(requestedBy || '').trim(),
    queueItemId: String(queueItemId || ''),
    autoSchedule: Boolean(autoSchedule),
    autoQueuePublish: Boolean(autoQueuePublish),
    strictQa: Boolean(strictQa),
    dailyBatch: Boolean(dailyBatch),
    forceNotify: Boolean(forceNotify),
    status: 'running',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    draftId: '',
    error: '',
    logs: [],
  };
  activeJobs.set(jobId, job);

  const resolvedLength = /^(highlight|chorus|hook|short_mv|高潮|精剪|短版)$/i.test(String(length || '').trim()) ? 'highlight' : 'full';
  const args = [
    MV_MAKER_SCRIPT,
    'produce',
    '--theme', job.theme,
    '--mode', mode || 'studio_mv',
    '--level', level || 'studio',
    '--duet-mode', duetMode || 'auto',
    '--deopera', String(Number.isFinite(Number(deoperaStrength)) ? Number(deoperaStrength) : 0.65),
    '--video-mode', videoMode || 'auto',
    '--length', resolvedLength,
    '--threads', String(cfg.renderThreads || 2),
    '--out', outMp4,
    '--workDir', MEDIA_OUT_DIR,
  ];
  if (videoStyleMode) args.push('--video-style', videoStyleMode);
  if (skipCache) args.push('--skip-cache');
  if (strictQa) args.push('--strict-qa');
  if (original) {
    args.push('--original', '--title', cleanName, '--lyrics', String(lyrics || ''));
  } else {
    args.push('--song', cleanName);
    if (job.artist) args.push('--artist', job.artist);
    if (bvid) args.push('--bvid', String(bvid).trim());
  }
  if (moodHint) args.push('--mood', String(moodHint).trim());
  if (job.requestedBy) args.push('--requested-by', job.requestedBy);
  if (titleHook) args.push('--title-hook', String(titleHook).trim());
  if (coverHook) args.push('--cover-hook', String(coverHook).trim());
  if (drawCover) args.push('--draw');
  if (cleanupWav) args.push('--cleanup-wav');

  if (queueItemId) {
    updateQueueItem(queueItemId, { status: 'running', jobId, error: '', lastRunAt: new Date().toISOString() });
  }

  log(`[produce] 启动${resolvedLength === 'highlight' ? '60秒高潮精剪短' : '完整版'} MV 制片任务 ${jobId}: 《${cleanName}》(${job.theme}, ${mode || 'studio_mv'}, ${resolvedLength}, strictQa=${job.strictQa}, autoQueue=${job.autoQueuePublish})`);
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  const pushLog = (line) => {
    const s = String(line || '').trim();
    if (!s) return;
    job.logs.push(s.slice(0, 220));
    if (job.logs.length > 40) job.logs.shift();
  };
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { for (const ln of d.toString().split(/\r?\n/)) pushLog(ln); });

  const recordDailyAttempt = (succeeded) => {
    if (!job.dailyBatch) return;
    const q = loadQueue();
    const today = todayBeijing();
    if (q.dailyStats.date !== today) {
      q.dailyStats = { date: today, produced: 0, attempts: 0, failed: 0 };
    }
    q.dailyStats.attempts += 1;
    if (succeeded) {
      q.dailyStats.produced += 1;
      q.lastProducedLength = resolvedLength === 'highlight' ? 'highlight' : 'full';
    } else {
      q.dailyStats.failed += 1;
    }
    q.lastRunDate = today;
    q.lastRunAt = new Date().toISOString();
    saveQueue(q);
  };

  child.on('error', (err) => {
    job.status = 'failed';
    job.error = err.message;
    job.finishedAt = new Date().toISOString();
    if (queueItemId) {
      const q = loadQueue();
      const it = q.items.find((x) => x.id === queueItemId);
      if (it) {
        it.status = 'failed';
        it.attempts = (Number(it.attempts) || 0) + 1;
        it.error = err.message;
        it.updatedAt = new Date().toISOString();
      }
      q.lastRunError = err.message;
      saveQueue(q);
    }
    if (job.dailyBatch) {
      recordDailyAttempt(false);
      setTimeout(() => { maybeChainNextDailyJob().catch(() => {}); }, 5000).unref();
    }
  });
  child.on('close', (code) => {
    job.finishedAt = new Date().toISOString();
    if (code === 0) {
      try {
        const metaFile = outMp4.replace(/\.[^.]+$/, '') + '.bili.json';
        const draft = importDraftFromMetaFile(metaFile);
        job.draftId = draft.id;
        job.status = 'done';
        log(`[produce] 任务 ${jobId} 完成 -> 草稿 ${draft.id}`);
        if (queueItemId) {
          const q = loadQueue();
          const it = q.items.find((x) => x.id === queueItemId);
          if (it) {
            it.status = 'done';
            it.draftId = draft.id;
            it.error = '';
            it.finishedAt = job.finishedAt;
            it.updatedAt = job.finishedAt;
            // 将粉丝原点歌评论坐标（含 uid，用于新视频简介 desc_v2 真 @ 艾特）写入草稿
            const origins = [];
            if (Array.isArray(it.requesters) && it.requesters.length) {
              for (const req of it.requesters) {
                if (Number(req.oid) > 0 && req.rpid) {
                  origins.push({
                    oid: Number(req.oid),
                    rpid: String(req.rpid),
                    name: String(req.name || ''),
                    uid: String(req.uid || it.requestedByUid || ''),
                  });
                }
              }
            } else if (Number(it.sourceOid) > 0 && it.sourceCommentRpid) {
              origins.push({
                oid: Number(it.sourceOid),
                rpid: String(it.sourceCommentRpid),
                name: String(it.requestedBy || ''),
                uid: String(it.requestedByUid || ''),
              });
            }
            if (origins.length) {
              const allDrafts = loadDrafts();
              const dRef = allDrafts.find((x) => x.id === draft.id);
              if (dRef) {
                dRef.requestOrigins = origins;
                saveDrafts(allDrafts);
              }
            }
          }
          q.lastRunDate = todayBeijing();
          q.lastRunAt = job.finishedAt;
          q.lastRunItemId = queueItemId;
          q.lastRunError = '';
          saveQueue(q);
        }

        const qa = draft.meta?.audioQa || null;
        const subtitleQa = draft.meta?.subtitleQa || null;
        const vlmQa = draft.meta?.vlmQa || null;
        const qaCommittee = draft.meta?.qaCommittee || null;
        const qaEval = evaluateDraftHardQa(draft);
        const qaFailed = !qaEval.passed;

        if (job.autoQueuePublish) {
          if (qaFailed) {
            const allDrafts = loadDrafts();
            const dRef = allDrafts.find((x) => x.id === draft.id);
            if (dRef) {
              dRef.status = 'auto_rejected';
              dRef.error = qaEval.reasons.join('；');
              dRef.updatedAt = new Date().toISOString();
              saveDrafts(allDrafts);
            }
            log(`[produce] 🚫 质检硬门禁自动拦截 ${draft.id}《${cleanName}》: ${qaEval.reasons.join('；')}`);
            if (!job.dailyBatch || job.forceNotify) {
              notifyOwnerQQ({
                kind: 'qa_blocked',
                forceNotify: true,
                stage: 'post_render_gate',
                draftId: draft.id,
                song: draft.meta?.song || cleanName,
                qaCommittee,
                reasons: qaEval.reasons,
              });
            }
            recordDailyAttempt(false);
            setTimeout(() => { maybeChainNextDailyJob().catch(() => {}); }, 5000).unref();
            return;
          }
          // 全部硬门禁通过 -> 自动进入待发队列（默认通过，不回复每天 18:00 放出 1 首）
          const allDrafts = loadDrafts();
          const dRef = allDrafts.find((x) => x.id === draft.id);
          if (dRef) {
            dRef.status = 'queued_publish';
            dRef.queuedPublishAt = new Date().toISOString();
            dRef.updatedAt = dRef.queuedPublishAt;
            saveDrafts(allDrafts);
          }
          recordDailyAttempt(true);
          const queuedCount = countQueuedPublishDrafts();
          const qSnap = loadQueue();
          log(`[produce] ✅ 硬门禁全通过，已自动加入待发队列: ${draft.id}《${cleanName}》(当前待发共 ${queuedCount} 首)`);
          notifyOwnerQQ({
            kind: 'draft_ready',
            queuedPublish: true,
            quietMode: qSnap.quietMode !== false,
            draftId: draft.id,
            song: draft.meta?.song || cleanName,
            artist: draft.meta?.artist || job.artist || '',
            title: draft.title,
            titleCandidates: draft.meta?.titleCandidates || [],
            tags: draft.tags || [],
            durationSec: draft.meta?.durationSec || 0,
            requestedBy: draft.requestedBy || '',
            audioQa: qa,
            subtitleQa,
            vlmQa,
            qaCommittee,
            qaFailed: false,
            queuedCount,
            videoModeUsed: draft.meta?.videoModeUsed || 'exquisite_image',
            videoFallbackReason: draft.meta?.videoFallbackReason || '',
            sceneCount: (draft.assets?.scenes || []).length || Number(draft.meta?.sceneCount) || 12,
            animatedSceneCount: Number(draft.meta?.animatedSceneCount) || 0,
            reserveCount: queuedCount,
            targetReserveCount: Number(qSnap.targetReserveCount) || 4,
          });
          setTimeout(() => { maybeChainNextDailyJob().catch(() => {}); }, 5000).unref();
          return;
        }

        // 旧版手工/非队列模式兼容路径
        let autoScheduledInfo = '';
        if (job.autoSchedule) {
          if (qaFailed) {
            log(`[produce] ⚠️ 草稿 ${draft.id} 质检未通过 (${qaEval.reasons.join('；')})，已拦截不上传 B 站`);
          } else {
            const qCfg = loadQueue();
            const slot = computeNextFreeScheduleSlot({
              hour: Number.isFinite(Number(qCfg.publishHour)) ? Number(qCfg.publishHour) : 18,
              minute: Number.isFinite(Number(qCfg.publishMinute)) ? Number(qCfg.publishMinute) : 0,
            });
            autoScheduledInfo = slot.beijingTime;
            log(`[produce] 🕒 质检通过，自动上传 ${draft.id} 至 B 站定时发布队列 -> ${slot.beijingTime} (dtime=${slot.dtime})`);
            publishDraftById(draft.id, { dtime: slot.dtime }).catch((err) => {
              log(`[produce] 自动上传定时发布失败(${draft.id}): ${err?.message || err}`);
            });
          }
        }
        const qSnap = loadQueue();
        notifyOwnerQQ({
          kind: 'draft_ready',
          queuedPublish: false,
          quietMode: qSnap.quietMode !== false,
          forceNotify: job.forceNotify,
          draftId: draft.id,
          song: draft.meta?.song || cleanName,
          artist: draft.meta?.artist || job.artist || '',
          title: draft.title,
          titleCandidates: draft.meta?.titleCandidates || [],
          tags: draft.tags || [],
          durationSec: draft.meta?.durationSec || 0,
          requestedBy: draft.requestedBy || '',
          audioQa: qa,
          subtitleQa,
          vlmQa,
          qaCommittee,
          qaFailed,
          videoModeUsed: draft.meta?.videoModeUsed || 'exquisite_image',
          videoFallbackReason: draft.meta?.videoFallbackReason || '',
          sceneCount: (draft.assets?.scenes || []).length || Number(draft.meta?.sceneCount) || 12,
          animatedSceneCount: Number(draft.meta?.animatedSceneCount) || 0,
          autoScheduledInfo,
          reserveCount: countReadyStorybookReserve(),
          targetReserveCount: Number(qSnap.targetReserveCount) || 4,
        });
      } catch (e) {
        job.status = 'failed';
        job.error = `产物入库失败: ${e.message}`;
        if (queueItemId) updateQueueItem(queueItemId, { status: 'failed', error: job.error });
        if (job.dailyBatch) {
          recordDailyAttempt(false);
          setTimeout(() => { maybeChainNextDailyJob().catch(() => {}); }, 5000).unref();
        } else {
          notifyOwnerQQ({ kind: 'job_failed', jobId, song: cleanName, error: job.error, forceNotify: job.forceNotify });
        }
      }
    } else {
      job.status = 'failed';
      job.error = job.logs.at(-1) || `mv-maker 退出码 ${code}`;
      log(`[produce] 任务 ${jobId} 失败: ${job.error}`);
      if (queueItemId) {
        const q = loadQueue();
        const it = q.items.find((x) => x.id === queueItemId);
        if (it) {
          it.status = 'failed';
          it.attempts = (Number(it.attempts) || 0) + 1;
          it.error = job.error;
          it.updatedAt = new Date().toISOString();
        }
        q.lastRunError = job.error;
        saveQueue(q);
      }
      if (job.dailyBatch) {
        recordDailyAttempt(false);
        setTimeout(() => { maybeChainNextDailyJob().catch(() => {}); }, 5000).unref();
      } else {
        notifyOwnerQQ({ kind: 'job_failed', jobId, song: cleanName, error: job.error, forceNotify: job.forceNotify });
      }
    }
    // 1 小时后从内存活跃表清理已完成记录
    setTimeout(() => activeJobs.delete(jobId), 3600 * 1000).unref();
  });

  return job;
}

/** 每日串行自动补试接力：单日任务未过质检时静默补试下一首，直到当日达标（默认每日 1 首，长/短交叉）或触达单日尝试上限 */
async function maybeChainNextDailyJob() {
  const q = loadQueue();
  if (!q.enabled) return { ok: true, skipped: true, reason: 'disabled' };
  const today = todayBeijing();
  const ds = q.dailyStats?.date === today ? q.dailyStats : { date: today, produced: 0, attempts: 0, failed: 0 };
  const target = Math.max(1, Number(q.dailyProduceTarget) || 1);
  const maxAttempts = Math.max(target, Number(q.maxDailyAttempts) || 4);
  const maxReserve = Math.max(target, Number(q.maxReserveCount) || 12);
  const qCounts = countQueuedPublishByType();
  const queuedNow = qCounts.total;
  const allowShortBypass = Boolean(q.alternateLongShort !== false && q.lastProducedLength === 'full' && qCounts.shortCount === 0 && queuedNow < maxReserve + 2);

  if (queuedNow >= maxReserve && !allowShortBypass) {
    log(`[daily-batch] 待发队列已达上限 (${queuedNow}/${maxReserve} 首)，今日暂停继续补产`);
    return { ok: true, skipped: true, reason: 'max_reserve_reached', queuedNow };
  }
  if (ds.produced >= target) {
    log(`[daily-batch] ✅ 今日自动出片已达标 (${ds.produced}/${target} 首通过全门禁，当前待发共 ${queuedNow} 首)`);
    return { ok: true, skipped: true, reason: 'daily_target_reached', ds, queuedNow };
  }
  if (ds.attempts >= maxAttempts) {
    log(`[daily-batch] ⚠️ 今日尝试已达上限 (${ds.attempts}/${maxAttempts} 次，通过 ${ds.produced} 首，当前待发 ${queuedNow} 首)`);
    if (queuedNow === 0) {
      await maybeSendQueueEmptyAlert('daily_production_empty', `今日自动尝试 ${ds.attempts} 首均未过质检，且待发队列已空`);
    }
    return { ok: true, skipped: true, reason: 'max_attempts_reached', ds, queuedNow };
  }
  return await runDailyAutonomousBatch({ force: false, fromChain: true });
}

/** 启动每日无人值守 2 首完整 MV 自动生产批次（自动补舒适区歌单 + 三重硬门禁 + 通过自动进待发队列） */
async function runDailyAutonomousBatch({ force = false, fromChain = false } = {}) {
  const q0 = loadQueue();
  if (!force && !q0.enabled) {
    return { ok: true, skipped: true, reason: '每日自动制片开关已关闭' };
  }
  if ([...activeJobs.values()].some((j) => j.status === 'running')) {
    return { ok: true, skipped: true, reason: '已有正在进行中的制片任务，跳过并发' };
  }
  const today = todayBeijing();
  if (q0.dailyStats?.date !== today) {
    q0.dailyStats = { date: today, produced: 0, attempts: 0, failed: 0 };
    saveQueue(q0);
  }
  const target = Math.max(1, Number(q0.dailyProduceTarget) || 1);
  const maxAttempts = Math.max(target, Number(q0.maxDailyAttempts) || 4);
  const maxReserve = Math.max(target, Number(q0.maxReserveCount) || 12);
  const qCounts = countQueuedPublishByType();
  const queuedNow = qCounts.total;

  // 计算今日交叉排班目标类型（一天长视频 full，一天高潮精剪短视频 highlight）
  const alternate = q0.alternateLongShort !== false;
  let lastProdLen = String(q0.lastProducedLength || '').trim();
  if (!lastProdLen) {
    const latestDraft = loadDrafts().find((d) => ['queued_publish', 'published', 'pending_review'].includes(d?.status));
    if (latestDraft) lastProdLen = isDraftHighlight(latestDraft) ? 'highlight' : 'full';
  }
  const desiredLength = alternate
    ? (lastProdLen === 'highlight' ? 'full' : 'highlight')
    : '';

  // 防库存饿死护栏：若旧长视频已占满 maxReserve 但短视频存货为 0，仍允许补产 1 首短视频（上限 maxReserve+2）
  const allowShortReserveBypass = Boolean(desiredLength === 'highlight' && qCounts.shortCount === 0 && queuedNow < maxReserve + 2);
  if (!force && queuedNow >= maxReserve && !allowShortReserveBypass) {
    return { ok: true, skipped: true, reason: `待发队列库存已满 (${queuedNow}/${maxReserve} 首)` };
  }
  if (!force && q0.dailyStats.produced >= target) {
    return { ok: true, skipped: true, reason: `今日 (${today}) 已产出 ${q0.dailyStats.produced}/${target} 首合格 MV` };
  }
  if (!force && q0.dailyStats.attempts >= maxAttempts) {
    if (queuedNow === 0) {
      await maybeSendQueueEmptyAlert('daily_production_empty', `今日尝试 ${q0.dailyStats.attempts} 首均未通过质检，且待发队列已空`);
    }
    return { ok: true, skipped: true, reason: `今日 (${today}) 已达最大尝试次数 (${q0.dailyStats.attempts}/${maxAttempts})` };
  }

  await syncViewerQueueHeatBeforeSing().catch(() => {});
  autoRefillComfortQueue(Math.max(4, target * 2));
  const q = loadQueue();
  const safePending = [];
  for (const it of q.items) {
    if (it.status !== 'pending') continue;
    if (!isSafeAutonomousSong(it)) {
      it.status = 'skipped_unsafe_auto';
      it.error = '无人值守模式自动跳过戏腔/男女对唱/高风险曲目';
      it.updatedAt = new Date().toISOString();
      continue;
    }
    safePending.push(it);
  }
  saveQueue(q);

  let next = null;
  if (desiredLength && safePending.length) {
    // 优先认领队列里明确标记为今日目标类型（full / highlight）的曲目；若无明确匹配则取队首并按今日目标类型制作
    next = safePending.find((it) => {
      const l = String(it.length || '').trim().toLowerCase();
      return desiredLength === 'highlight' ? l === 'highlight' : (l === 'full' || l === '');
    }) || safePending[0];
  } else {
    next = safePending[0] || null;
  }

  if (!next) {
    if (queuedNow === 0) {
      await maybeSendQueueEmptyAlert('song_pool_exhausted', '安全单人女声曲库已全部制作完成，待发队列为空');
    }
    return { ok: true, skipped: true, reason: '暂无可自动制作的安全单人女声曲目' };
  }

  const effectiveLength = desiredLength || next.length || 'full';
  const reqNames = getRequesterNameList(next).join(',');
  const job = startProduceJob({
    song: next.song,
    artist: next.artist || '',
    bvid: next.bvid || '',
    moodHint: next.moodHint || '',
    theme: next.theme || 'storybook',
    mode: next.mode || 'studio_mv',
    length: effectiveLength,
    level: 'studio',
    duetMode: next.duetMode || 'solo',
    videoStyleMode: next.videoStyleMode || 'ambient',
    videoMode: next.videoMode || 'auto',
    requestedBy: reqNames,
    titleHook: next.titleHook || '',
    coverHook: effectiveLength === 'highlight' ? (next.coverHook || '高潮精剪版') : (next.coverHook || ''),
    drawCover: true,
    cleanupWav: true,
    queueItemId: next.id,
    autoSchedule: false,
    autoQueuePublish: true,
    strictQa: true,
    dailyBatch: true,
    forceNotify: false,
  });
  log(`[daily-batch] 🚀 已启动今日第 ${(q.dailyStats.attempts || 0) + 1} 首自动制片${fromChain ? '(串行接力)' : ''}: 《${next.song}》[${effectiveLength === 'highlight' ? '高潮精剪短MV' : '完整版长MV'}] (上次产出=${lastProdLen || '无'}, 库存 短${qCounts.shortCount}/长${qCounts.longCount}, ${job.id})`);
  return { ok: true, skipped: false, item: next, effectiveLength, job, dailyStats: q.dailyStats, queuedNow };
}

/** 每日 18:00 自动从 queued_publish 队列发布 1 首（FIFO，静默发布；仅队列断粮时发唯一提醒） */
async function runDailyQueuePublish({ force = false } = {}) {
  const q = loadQueue();
  if (!force && !q.autoPublishQueue) {
    return { ok: true, skipped: true, reason: '自动待发队列发布开关已关闭 (autoPublishQueue=false)' };
  }
  const today = todayBeijing();
  const publishedToday = hasPublishedToday();
  if (!force && publishedToday) {
    const rem = countQueuedPublishDrafts();
    if (rem === 0) {
      await maybeSendQueueEmptyAlert('tomorrow_empty', '今日已发完，但待发队列已空（0 首），明天 18:00 面临断更');
    }
    return { ok: true, skipped: true, reason: `今日 (${today}) 已发布过稿件`, remainingQueued: rem };
  }

  const drafts = loadDrafts();
  const rawCandidates = drafts
    .filter((d) => d?.status === 'queued_publish' && d?.assets?.video && fs.existsSync(d.assets.video))
    .sort((a, b) => Date.parse(a.queuedPublishAt || a.createdAt || 0) - Date.parse(b.queuedPublishAt || b.createdAt || 0));

  if (!rawCandidates.length) {
    await maybeSendQueueEmptyAlert('today_empty', '当前待发队列剩余 0 首，今天 18:00 已无歌可发');
    return { ok: true, empty: true, alerted: true, remainingQueued: 0 };
  }

  // 18:00 长/短视频交叉发布排序：
  //   - 上一次发了长视频 -> 优先发短视频存货（高潮精剪），若暂无短视频存货则无缝兜底发旧长视频库存（FIFO）！
  //   - 上一次发了短视频 -> 优先发旧长视频库存（FIFO），若暂无长视频存货则兜底发短视频！
  let lastPubLen = String(q.lastPublishedLength || '').trim();
  if (!lastPubLen) {
    const lastPubDraft = drafts
      .filter((d) => d?.status === 'published')
      .sort((a, b) => Date.parse(b.publishedAt || b.updatedAt || 0) - Date.parse(a.publishedAt || a.updatedAt || 0))[0];
    if (lastPubDraft) lastPubLen = isDraftHighlight(lastPubDraft) ? 'highlight' : 'full';
  }
  const desiredPubLen = (q.alternateLongShort !== false)
    ? (lastPubLen === 'full' ? 'highlight' : 'full')
    : '';
  const shortPool = rawCandidates.filter((d) => isDraftHighlight(d));
  const longPool = rawCandidates.filter((d) => !isDraftHighlight(d));
  const candidates = desiredPubLen === 'highlight'
    ? [...shortPool, ...longPool]
    : (desiredPubLen === 'full' ? [...longPool, ...shortPool] : rawCandidates);
  log(`[daily-publish] 🎯 18:00 交叉排期目标=${desiredPubLen || 'FIFO'} (上次发布=${lastPubLen || '未知'}, 待发库存 短${shortPool.length}/长${longPool.length})`);

  // 发片前终审门禁：逐首核验 3+1 检查 Agent 评分卡（未检旧草稿当场补检），任何未过检稿件一律移出待发队列并通知主人
  let target = null;
  const blockedList = [];
  for (const cand of candidates) {
    let curCand = cand;
    if (!curCand.meta?.qaCommittee) {
      log(`[daily-publish] 🔍 队首《${curCand.meta?.song || curCand.title}》尚未过 3+1 成片终审，发布前当场补检…`);
      try {
        const qaRun = await runDraftQaCommittee(curCand.id, { force: true });
        if (qaRun?.draft) curCand = qaRun.draft;
      } catch (e) {
        log(`[daily-publish] ⚠️ 补检异常(${curCand.id}): ${e.message}`);
      }
    }
    const qaEval = evaluateDraftHardQa(curCand);
    if (!qaEval.passed) {
      const allDrafts = loadDrafts();
      const dRef = allDrafts.find((x) => x.id === curCand.id);
      if (dRef) {
        dRef.status = 'auto_rejected';
        dRef.error = `发片前终审拦截: ${qaEval.reasons.join('；')}`;
        dRef.updatedAt = new Date().toISOString();
        saveDrafts(allDrafts);
      }
      blockedList.push({ draftId: curCand.id, song: curCand.meta?.song || curCand.title, reasons: qaEval.reasons });
      log(`[daily-publish] 🚫 发片前多Agent终审拦截 ${curCand.id}《${curCand.meta?.song || curCand.title}》: ${qaEval.reasons.join('；')}`);
      await notifyOwnerQQ({
        kind: 'qa_blocked',
        forceNotify: true,
        stage: 'pre_publish_gate',
        draftId: curCand.id,
        song: curCand.meta?.song || curCand.title,
        qaCommittee: curCand.meta?.qaCommittee || null,
        reasons: qaEval.reasons,
      });
      continue;
    }
    target = curCand;
    break;
  }

  if (!target) {
    await maybeSendQueueEmptyAlert('today_empty', `待发队列候选曲目全部被多 Agent 终审拦截 (${blockedList.map((b) => `《${b.song}》`).join('、')})，今天 18:00 已无合格歌可发`);
    return { ok: true, empty: true, alerted: true, blockedList, remainingQueued: countQueuedPublishDrafts() };
  }

  log(`[daily-publish] 🚀 18:00 终审通过，自动发布待发队列队首: ${target.id} 《${target.meta?.song || target.title}》`);
  const res = await publishDraftById(target.id, {
    dtime: 0,
    autoSlot: false,
    async: false,
    notifyQQ: false,
    allowQaOverride: false,
  });
  const q2 = loadQueue();
  q2.lastPublishDate = today;
  q2.lastPublishedLength = isDraftHighlight(target) ? 'highlight' : 'full';
  saveQueue(q2);

  const remaining = countQueuedPublishDrafts();
  if (remaining === 0) {
    await maybeSendQueueEmptyAlert('tomorrow_empty', `今日刚发出《${target.meta?.song || target.title}》，待发队列现已清零（0 首），明天 18:00 目前无备播歌曲`);
  }
  return {
    ok: true,
    published: true,
    draftId: target.id,
    song: target.meta?.song || target.title,
    bvid: res.bvid || '',
    remainingQueued: remaining,
  };
}

/** 从每日歌单队列认领下一首待制作曲目并启动制片（支持默认完整 MV 直出进待发队列，或显式 audioOnly） */
async function runNextQueueItem({ force = false, autoSchedule = undefined, audioOnly = undefined } = {}) {
  const q0 = loadQueue();
  if (!force && !q0.enabled) {
    return { ok: true, skipped: true, reason: '每日自动制片开关已关闭' };
  }
  const today = todayBeijing();
  if (!force && q0.lastRunDate === today) {
    return { ok: true, skipped: true, reason: `今日 (${today}) 已完成定时制片` };
  }
  if ([...activeJobs.values()].some((j) => j.status === 'running')) {
    return { ok: true, skipped: true, reason: '已有正在进行中的制片任务，跳过并发' };
  }
  // 开唱前先刷新一次自有视频下的最新点赞与讨论呼声，确保选出当前综合分/呼声最高的那首
  await syncViewerQueueHeatBeforeSing().catch(() => {});
  autoRefillComfortQueue(4);
  const q = loadQueue();
  // 优先取待制作 pending；若无 pending 则允许重试失败次数 <2 的条目
  const next = q.items.find((x) => x.status === 'pending' && isSafeAutonomousSong(x))
    || q.items.find((x) => x.status === 'pending')
    || q.items.find((x) => x.status === 'failed' && (Number(x.attempts) || 0) < 2);
  if (!next) {
    return { ok: true, skipped: true, reason: '唱歌列表已全部制作完成，请添加新歌' };
  }
  // 若选中的是粉丝点歌且有原评论，先回一句「好的，下一首就唱这首！」
  await notifySelectedSongRequester(next).catch(() => {});
  const reqNames = getRequesterNameList(next).join(',');
  const useAudioFirst = audioOnly !== undefined ? Boolean(audioOnly) : (q.audioFirst === true);
  if (useAudioFirst) {
    const job = studioTools.startAudioProduceJob({
      song: next.song,
      artist: next.artist || '',
      bvid: next.bvid || '',
      moodHint: next.moodHint || '',
      theme: next.theme || 'storybook',
      mode: next.mode || 'studio_mv',
      level: 'studio',
      requestedBy: reqNames,
      titleHook: next.titleHook || '',
      coverHook: next.coverHook || '',
      queueItemId: next.id,
    });
    return { ok: true, skipped: false, audioOnly: true, item: next, job };
  }
  const shouldAutoQueue = q.autoPublishQueue !== false && autoSchedule !== true;
  const shouldAutoSchedule = autoSchedule !== undefined ? Boolean(autoSchedule) : (q.autoScheduleDaily === true);
  const job = startProduceJob({
    song: next.song,
    artist: next.artist || '',
    bvid: next.bvid || '',
    moodHint: next.moodHint || '',
    theme: next.theme || 'storybook',
    mode: next.mode || 'studio_mv',
    length: next.length || 'full',
    level: 'studio',
    duetMode: next.duetMode || 'solo',
    videoStyleMode: next.videoStyleMode || 'ambient',
    videoMode: next.videoMode || 'auto',
    requestedBy: reqNames,
    titleHook: next.titleHook || '',
    coverHook: next.coverHook || '',
    drawCover: true,
    cleanupWav: true,
    queueItemId: next.id,
    autoSchedule: shouldAutoSchedule,
    autoQueuePublish: shouldAutoQueue,
    strictQa: true,
    dailyBatch: false,
    forceNotify: Boolean(force),
  });
  return { ok: true, skipped: false, audioOnly: false, item: next, job, autoSchedule: shouldAutoSchedule, autoQueuePublish: shouldAutoQueue };
}

/** 严格在自有新稿件下自动发首评并尝试置顶（严格走 allowedOids 白名单 + 防火墙，绝不触碰他人视频） */
async function ensureFirstCommentForPublished(bvid) {
  if (!bvid) return { ok: false, skipped: true };
  const settings = loadSettings(cfg);
  if (settings.autoPinFirstComment === false) return { ok: true, skipped: true, reason: 'disabled' };
  const prof = await getAccountCached();
  const myMid = String(prof?.mid || bili.readCookies().mid || '');
  if (!myMid) return { ok: false, skipped: true, reason: 'no_mid' };

  const pub = loadPublished();
  const entry = pub.find((v) => v.bvid === bvid);
  if (!entry || !(Number(entry.aid) > 0) || !entry.firstComment || entry.firstCommentRpid || (Number(entry.firstCommentTries) || 0) >= 4) {
    return { ok: true, skipped: true };
  }
  if (entry.ownerMid && String(entry.ownerMid) !== myMid) {
    return { ok: false, skipped: true, reason: 'owner_mismatch' };
  }
  const ownAids = getOwnVideoAidSet(myMid);
  if (!ownAids.has(Number(entry.aid))) {
    return { ok: false, skipped: true, reason: 'not_in_own_aids' };
  }

  const audit = auditPublicText(entry.firstComment, { kind: 'comment', privateBlocklist: settings.privateBlocklist });
  entry.firstCommentAttemptedAt = new Date().toISOString();
  entry.firstCommentTries = (Number(entry.firstCommentTries) || 0) + 1;
  if (!audit.ok) {
    entry.firstCommentTries = 99;
    entry.firstCommentError = `防火墙拦截: ${audit.reasons.join('、')}`;
    savePublished(pub);
    return { ok: false, error: entry.firstCommentError };
  }

  try {
    const posted = await bili.postTopLevelComment({
      oid: entry.aid,
      message: audit.text,
      allowedOids: ownAids,
    });
    entry.firstCommentRpid = posted.rpid || '';
    entry.firstCommentError = '';
    let pinned = false;
    if (posted.rpid) {
      await sleepMs(1500);
      try {
        await bili.pinComment({ oid: entry.aid, rpid: posted.rpid, allowedOids: ownAids });
        pinned = true;
      } catch (pe) {
        log(`[first-comment] 首评已发出但置顶跳过(${pe.message})`);
      }
    }
    entry.firstCommentPinned = pinned;
    savePublished(pub);
    log(`[first-comment] 已在自有视频 ${bvid} 发首评 rpid=${posted.rpid} pinned=${pinned}`);
    return { ok: true, rpid: posted.rpid, pinned };
  } catch (e) {
    entry.firstCommentError = String(e?.message || e);
    savePublished(pub);
    log(`[first-comment] 发首评失败(${bvid}): ${entry.firstCommentError}`);
    return { ok: false, error: entry.firstCommentError };
  }
}

/** 点歌新视频过审放出后，优先通过官方 B 站动态 type=2 真 @ 艾特点歌人（蓝字可点 + 系统「@我的」提醒，零评论阿瓦隆风控）；旧评论回访默认关闭 */
async function notifyDeliveredSongRequesters(bvid) {
  if (!bvid) return { ok: false, skipped: true };
  const settings = loadSettings(cfg);
  const pub = loadPublished();
  const entry = pub.find((v) => v.bvid === bvid);
  const origins = Array.isArray(entry?.requestOrigins) ? entry.requestOrigins : [];
  if (!entry || !origins.length || entry.deliveryNotifiedAt || entry.dynamicMentionedAt || !(Number(entry.aid) > 0)) {
    return { ok: true, skipped: true };
  }

  const songName = String(entry.song || entry.title || '这首歌').replace(/[《》]/g, '').trim();

  // 1) 首选方案：发一条带官方 type=2 (biz_id=UID) 的 B 站动态真 @ 艾特点歌观众（蓝字可跳转 + 触发「@我的」提醒）
  if (settings.autoDynamicMentionRequesters !== false) {
    const mentions = origins
      .map((o) => ({ name: String(o?.name || '').trim(), uid: String(o?.uid || '').trim() }))
      .filter((o) => o.name && /^\d+$/.test(o.uid))
      .slice(0, 3);
    const q = loadQuota();
    if (mentions.length && q.dynamics < settings.maxDynamicsPerDay) {
      const atStr = mentions.map((m) => `@${m.name} `).join('');
      const dynText = `来交作业啦～特别感谢 ${atStr}之前点歌的《${songName}》！完整版绘本 MV 刚刚发出来啦（${bvid}），戴上耳机听听看这版怎么样呀～`;
      const audit = auditPublicText(dynText, { kind: 'dynamic', privateBlocklist: settings.privateBlocklist });
      if (audit.ok) {
        try {
          const r = await bili.publishDynamic({ text: audit.text, mentions });
          bumpQuota('dynamic');
          const nowIso = new Date().toISOString();
          entry.dynamicMentionedAt = nowIso;
          entry.deliveryNotifiedAt = nowIso;
          entry.deliveryDynamicId = r.dynId || '';
          savePublished(pub);
          log(`[delivery-notify] ✨ 已发官方动态(id=${r.dynId}) 真 @ 艾特点歌观众: ${mentions.map((m) => m.name).join('、')} -> 《${songName}》`);
          return { ok: true, sent: mentions.length, channel: 'dynamic', dynId: r.dynId };
        } catch (e) {
          log(`[delivery-notify] 动态真 @ 艾特跳过(${e.message})`);
        }
      }
    }
  }

  // 2) 旧评论回访默认关闭（仅当显式开启 replyToRequesterComments + commentMode=auto 时启用）
  if (!settings.replyToRequesterComments || settings.commentMode !== 'auto') {
    return { ok: true, skipped: true, reason: 'reply_disabled_use_dynamic_mention' };
  }
  const prof = await getAccountCached();
  const myMid = String(prof?.mid || bili.readCookies().mid || '');
  if (!myMid) return { ok: false, skipped: true };
  const ownAids = getOwnVideoAidSet(myMid);

  const msg = `来交作业啦～你点的《${songName}》唱完发出来咯，有空可以听听看这版怎么样呀！`;
  const audit = auditPublicText(msg, { kind: 'comment', privateBlocklist: settings.privateBlocklist });
  if (!audit.ok) return { ok: false, error: `防火墙拦截: ${audit.reasons.join('、')}` };

  let sent = 0;
  for (const org of origins.slice(0, 3)) {
    const oid = Number(org.oid || 0);
    const rpid = String(org.rpid || '');
    if (!(oid > 0) || !rpid || !ownAids.has(oid)) continue;
    try {
      if (sent > 0) await sleepMs(3500);
      const res = await bili.replyCommentWithDmFallback({
        oid,
        root: rpid,
        parent: rpid,
        message: audit.text,
        receiverId: String(org.uid || ''),
        dmText: `来交作业啦～你之前点的《${songName}》小鲸鲸已经唱完并做好 MV 发出来咯，欢迎去主页听听看这版怎么样呀！（评论区回复可能被吞，特意私信通知你一声～）`,
        allowedOids: ownAids,
      });
      sent += 1;
      log(`[delivery-notify] 📣 已通过 ${res.channel} 通知交作业: 《${songName}》 (oid=${oid}, rpid=${rpid})`);
    } catch (e) {
      log(`[delivery-notify] 通知跳过(oid=${oid}, rpid=${rpid}): ${e.message}`);
    }
  }
  if (sent > 0) {
    entry.deliveryNotifiedAt = new Date().toISOString();
    savePublished(pub);
  }
  return { ok: true, sent };
}

/** 审核通过并上传投稿至 B 站（支持立即投稿 dtime=0 或官方定时发布 dtime>0 / autoSlot=true；async=true 时立即返回并后台上传完成后推 QQ） */
async function publishDraftById(draftId, { dtime = 0, autoSlot = false, async: runAsync = false, notifyQQ = false, allowQaOverride = false } = {}) {
  const drafts = loadDrafts();
  const idx = drafts.findIndex((d) => d.id === draftId);
  if (idx < 0) throw new Error('草稿不存在');
  const draft = drafts[idx];
  if (draft.status === 'uploading') throw new Error('该草稿正在后台上传中，请稍候完成后会自动通知');
  if ((draft.status === 'published' || draft.status === 'scheduled') && draft.bvid) {
    throw new Error(`该草稿已提交 (${draft.status}: ${draft.bvid})`);
  }
  if (!draft.assets?.video || !fs.existsSync(draft.assets.video)) {
    throw new Error(`视频文件不存在，请先渲染 1080p 视频: ${draft.assets?.video || '(空)'}`);
  }
  if (!allowQaOverride) {
    const qaEval = evaluateDraftHardQa(draft);
    if (!qaEval.passed) {
      throw new Error(`多Agent终审门禁拦截投稿: ${qaEval.reasons.join('；')}（如确认放行请走主人二次确认）`);
    }
  }

  let targetDtime = Math.floor(Number(dtime) || 0);
  if (!targetDtime && autoSlot) {
    const qCfg = loadQueue();
    const slot = computeNextFreeScheduleSlot({
      hour: Number.isFinite(Number(qCfg.publishHour)) ? Number(qCfg.publishHour) : 18,
      minute: Number.isFinite(Number(qCfg.publishMinute)) ? Number(qCfg.publishMinute) : 0,
    });
    targetDtime = slot.dtime;
  }
  const isScheduled = targetDtime > 0;
  if (isScheduled) {
    const minAllowed = Math.floor(Date.now() / 1000) + 4 * 3600 + 180;
    if (targetDtime < minAllowed) {
      throw new Error(`定时发布时间 dtime=${targetDtime} 距离当前不足 4 小时 3 分钟（B 站硬性要求 >4 小时）`);
    }
  }
  const scheduledIso = isScheduled ? new Date(targetDtime * 1000).toISOString() : '';
  const bjStr = isScheduled
    ? new Date(targetDtime * 1000 + 8 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 19) + ' CST'
    : '';

  const settings = loadSettings(cfg);
  // 出站隐私防火墙校验标题、简介与动态
  for (const [field, kind] of [['title', 'title'], ['desc', 'desc'], ['dynamic', 'dynamic']]) {
    const val = String(draft[field] || '').trim();
    if (!val && field !== 'title') continue;
    const chk = auditPublicText(val, { kind, privateBlocklist: settings.privateBlocklist });
    if (!chk.ok) throw new Error(`隐私防火墙拦截 ${field}: ${chk.reasons.join('、')}`);
  }

  const prevStatus = draft.status;
  draft.status = 'uploading';
  draft.error = '';
  draft.updatedAt = new Date().toISOString();
  saveDrafts(drafts);

  const draftSnapshot = {
    title: draft.title,
    desc: draft.desc,
    dynamic: draft.dynamic,
    tags: draft.tags,
    tid: draft.tid || 31,
    copyright: draft.copyright || 1,
    is_ai_generated: draft.is_ai_generated !== false,
    assets: { ...(draft.assets || {}) },
    meta: { ...(draft.meta || {}) },
    requestedBy: draft.requestedBy || draft.meta?.requestedBy || '',
    requestOrigins: Array.isArray(draft.requestOrigins) ? draft.requestOrigins : [],
    firstComment: draft.firstComment || '',
  };

  const runUpload = async () => {
    try {
      const coverPath = (draftSnapshot.assets?.biliCover && fs.existsSync(draftSnapshot.assets.biliCover))
        ? draftSnapshot.assets.biliCover
        : (draftSnapshot.assets?.cover || '');
      // 自动为点歌人构建 B 站官方 desc_v2（新视频简介真 @ 艾特 + 触发「@我的」通知）
      const mentionList = (draftSnapshot.requestOrigins || [])
        .map((o) => ({ name: String(o?.name || '').trim(), uid: String(o?.uid || '').trim() }))
        .filter((o) => o.name && /^\d+$/.test(o.uid));
      let finalDesc = String(draftSnapshot.desc || '');
      for (const m of mentionList) {
        if (finalDesc.includes(m.name) && !finalDesc.includes(`@${m.name}`)) {
          finalDesc = finalDesc.replace(m.name, `@${m.name} `);
        }
      }
      const descV2 = buildBiliDescV2(finalDesc, mentionList);
      const res = await bili.uploadVideo({
        video: draftSnapshot.assets.video,
        cover: coverPath,
        title: draftSnapshot.title,
        desc: finalDesc,
        descV2,
        dynamic: draftSnapshot.dynamic,
        tags: draftSnapshot.tags,
        tid: draftSnapshot.tid,
        copyright: draftSnapshot.copyright,
        isAiGenerated: draftSnapshot.is_ai_generated,
        dtime: targetDtime,
      });
      if (res.bvid && Array.isArray(descV2) && descV2.length) {
        // 兜底补刷一次官方 web/edit 接口确保 desc_v2 真 @ 艾特生效（兼容 biliup client 端忽略 extra-fields 的情况）
        await bili.updateVideoDesc({ bvid: res.bvid, desc: finalDesc, descV2 })
          .then(() => log(`[publish] ✨ 已为 ${res.bvid} 写入官方 desc_v2 简介 @艾特 (${mentionList.map((m) => m.name).join('、')})`))
          .catch((e) => log(`[publish] desc_v2 兜底补刷跳过(${e.message})`));
      }
      const nowIso = new Date().toISOString();
      const latest = loadDrafts();
      const cur = latest.find((d) => d.id === draftId);
      if (cur) {
        cur.status = isScheduled ? 'scheduled' : 'published';
        cur.bvid = res.bvid || '';
        cur.aid = res.aid || 0;
        cur.error = '';
        if (isScheduled) {
          cur.dtime = targetDtime;
          cur.scheduledPublishAt = scheduledIso;
        } else {
          cur.publishedAt = nowIso;
        }
        cur.updatedAt = nowIso;
        saveDrafts(latest);
      }
      // 写入已发布/定时发布稿件表供后续定时收尾、巡检评论与数据复盘
      const prof = await getAccountCached().catch(() => null);
      const myMid = String(prof?.mid || bili.readCookies().mid || '');
      const pub = loadPublished();
      pub.unshift({
        bvid: res.bvid || '',
        aid: res.aid || 0,
        ownerMid: myMid,
        draftId,
        status: isScheduled ? 'scheduled' : 'published',
        ...(isScheduled ? { dtime: targetDtime, scheduledPublishAt: scheduledIso } : {}),
        title: draftSnapshot.title,
        tags: draftSnapshot.tags,
        theme: draftSnapshot.meta?.theme || 'storybook',
        song: draftSnapshot.meta?.song || '',
        artist: draftSnapshot.meta?.artist || '',
        original: Boolean(draftSnapshot.meta?.original),
        requestedBy: draftSnapshot.requestedBy,
        requestOrigins: draftSnapshot.requestOrigins,
        firstComment: draftSnapshot.firstComment,
        publishedAt: isScheduled ? scheduledIso : nowIso,
        uploadedAt: nowIso,
        stats: { view: 0, like: 0, coin: 0, favorite: 0, share: 0, reply: 0, danmaku: 0 },
      });
      savePublished(pub);
      if (isScheduled) {
        log(`[publish] 🕒 定时投稿成功: ${draftSnapshot.title} -> ${res.bvid || '已入定时队列'} (将于 ${bjStr} 放出)`);
      } else {
        log(`[publish] 投稿成功: ${draftSnapshot.title} -> ${res.bvid || '已提交审核'}`);
        // 若已拿到 aid，稍候 3 秒尝试在自有新视频下自动发首评并置顶（若尚未过审，后续 syncPublishedStats 会自动补发）
        if (res.bvid && Number(res.aid) > 0 && draftSnapshot.firstComment) {
          setTimeout(() => { ensureFirstCommentForPublished(res.bvid).catch(() => {}); }, 3000).unref();
        }
      }
      if (notifyQQ) {
        notifyOwnerQQ({
          kind: 'publish_done',
          forceNotify: true,
          draftId,
          song: draftSnapshot.meta?.song || '',
          title: draftSnapshot.title,
          bvid: res.bvid || '',
          aid: res.aid || 0,
          status: isScheduled ? 'scheduled' : 'published',
          dtime: targetDtime,
          scheduledAt: bjStr,
          scheduledPublishAt: scheduledIso,
        });
      }
      return { ok: true, bvid: res.bvid, aid: res.aid, status: isScheduled ? 'scheduled' : 'published', dtime: targetDtime, scheduledAt: bjStr, scheduledPublishAt: scheduledIso };
    } catch (err) {
      const errMsg = String(err?.message || err);
      const latest = loadDrafts();
      const cur = latest.find((d) => d.id === draftId);
      if (cur && cur.status === 'uploading') {
        // 仅网络/上传失败时恢复回上传前状态（保留 queued_publish 或 pending_review）
        cur.status = prevStatus === 'queued_publish' ? 'queued_publish' : 'pending_review';
        cur.error = `上传失败: ${errMsg}`;
        cur.updatedAt = new Date().toISOString();
        saveDrafts(latest);
      }
      if (notifyQQ) {
        notifyOwnerQQ({
          kind: 'publish_failed',
          forceNotify: true,
          draftId,
          song: draftSnapshot.meta?.song || '',
          title: draftSnapshot.title,
          error: errMsg,
        });
      }
      throw err;
    }
  };

  if (runAsync) {
    runUpload().catch((err) => {
      log(`[publish] 后台上传失败(${draftId}): ${err?.message || err}`);
    });
    let sizeMb = 0;
    try { sizeMb = Number((fs.statSync(draftSnapshot.assets.video).size / (1024 * 1024)).toFixed(1)); } catch {}
    return {
      ok: true,
      async: true,
      status: 'uploading',
      draftId,
      title: draftSnapshot.title,
      song: draftSnapshot.meta?.song || '',
      sizeMb,
      dtime: targetDtime,
      scheduledAt: bjStr,
      scheduledPublishAt: scheduledIso,
    };
  }
  return await runUpload();
}

/** 定时发布收尾任务：检查已到点的 scheduled 稿件，若正式公开则补发置顶首评与点歌回访，若被主人手动取消则干净归档 */
async function finalizeDueScheduledVideos() {
  const prof = await getAccountCached().catch(() => null);
  const myMid = String(prof?.mid || bili.readCookies().mid || '');
  const pub = loadPublished();
  const nowMs = Date.now();
  const details = [];
  let checked = 0;
  let finalized = 0;
  let cancelled = 0;
  let pending = 0;

  for (const entry of pub) {
    if (entry.status !== 'scheduled' || !entry.bvid) continue;
    const dueMs = entry.dtime ? Number(entry.dtime) * 1000 : Date.parse(entry.scheduledPublishAt || '');
    // 提前 3 分钟内也允许检查（防止时钟微差）
    if (Number.isFinite(dueMs) && dueMs > nowMs + 180 * 1000) continue;

    checked += 1;
    const st = await bili.getCreatorArchiveStatus(entry.bvid);
    if (st.status === 'live') {
      entry.status = 'published';
      if (st.aid) entry.aid = st.aid;
      if (st.ownerMid) entry.ownerMid = st.ownerMid;
      else if (myMid && !entry.ownerMid) entry.ownerMid = myMid;
      entry.publishedAt = new Date().toISOString();
      entry.finalizedAt = entry.publishedAt;
      savePublished(pub);
      // 同步更新对应草稿状态
      if (entry.draftId) {
        const drafts = loadDrafts();
        const dRef = drafts.find((d) => d.id === entry.draftId);
        if (dRef) {
          dRef.status = 'published';
          dRef.publishedAt = entry.publishedAt;
          dRef.updatedAt = entry.publishedAt;
          saveDrafts(drafts);
        }
      }
      const fcRes = entry.firstComment ? await ensureFirstCommentForPublished(entry.bvid).catch((e) => ({ ok: false, error: e.message })) : { skipped: true };
      const dnRes = (Array.isArray(entry.requestOrigins) && entry.requestOrigins.length)
        ? await notifyDeliveredSongRequesters(entry.bvid).catch((e) => ({ ok: false, error: e.message }))
        : { skipped: true };
      finalized += 1;
      details.push({
        bvid: entry.bvid,
        title: entry.title,
        action: 'finalized',
        note: `firstComment=${fcRes.rpid || (fcRes.skipped ? 'skip' : fcRes.error || 'err')}, notify=${dnRes.sent ?? (dnRes.skipped ? 'skip' : 'err')}`,
      });
      log(`[scheduled] ✅ 定时稿件 ${entry.bvid} 已公开放出，完成置顶首评与回访收尾`);
      notifyOwnerQQ({
        kind: 'published_live',
        bvid: entry.bvid,
        title: entry.title,
        song: entry.song || '',
        firstCommentPinned: Boolean(fcRes?.pinned),
        notifiedCount: Number(dnRes?.sent) || 0,
      });
    } else if (st.status === 'cancelled') {
      entry.status = 'cancelled_by_user';
      entry.cancelledAt = new Date().toISOString();
      savePublished(pub);
      if (entry.draftId) {
        const drafts = loadDrafts();
        const dRef = drafts.find((d) => d.id === entry.draftId);
        if (dRef) {
          dRef.status = 'cancelled_by_user';
          dRef.updatedAt = entry.cancelledAt;
          saveDrafts(drafts);
        }
      }
      cancelled += 1;
      details.push({ bvid: entry.bvid, title: entry.title, action: 'cancelled_by_user', note: st.stateDesc || st.message || '' });
      log(`[scheduled] 🛑 检测到定时稿件 ${entry.bvid} 已被主人取消/删除，已干净归档`);
    } else {
      pending += 1;
      details.push({ bvid: entry.bvid, title: entry.title, action: 'still_pending', note: st.stateDesc || st.status });
    }
  }
  return { ok: true, checked, finalized, cancelled, pending, details };
}

let lastStatsSyncMs = 0;
const pollState = {
  lastPollAt: '',
  nextPollAt: '',
  lastPollResult: null,
  strictOwnVideosOnly: true,
  danmakuForbidden: true,
};

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 严格获取仅属于小鲸鲸自有账号（myMid）的已发布视频 aid 白名单，绝不允许对他人视频评论或发弹幕 */
function getOwnVideoAidSet(myMid = '') {
  const pub = loadPublished();
  const aids = new Set();
  for (const v of pub) {
    if (!(Number(v.aid) > 0)) continue;
    if (myMid && v.ownerMid && String(v.ownerMid) !== String(myMid)) continue;
    aids.add(Number(v.aid));
  }
  return aids;
}

/** 同步已发布稿件数据快照（严格仅同步本账号自有稿件，为评论归属白名单与 Phase 3 复盘服务） */
async function syncPublishedStats() {
  const prof = await getAccountCached();
  const myMid = String(prof?.mid || bili.readCookies().mid || '');
  const remoteList = await bili.listMyVideos({ pn: 1, ps: 20 });
  const localPub = loadPublished();
  const byBvid = new Map(localPub.filter((x) => x.bvid).map((x) => [x.bvid, x]));

  for (const v of remoteList) {
    if (!v.bvid) continue;
    let detail = null;
    try { detail = await bili.getVideoStats(v.bvid); } catch {}
    // 双重归属校验：若详情返回 ownerMid 且与当前账号不符，绝不纳入自有稿件表
    if (myMid && detail?.ownerMid && String(detail.ownerMid) !== myMid) continue;
    const existing = byBvid.get(v.bvid) || {
      bvid: v.bvid,
      aid: v.aid || detail?.aid || 0,
      ownerMid: detail?.ownerMid || myMid,
      title: v.title || detail?.title || '',
      publishedAt: v.created ? new Date(v.created * 1000).toISOString() : new Date().toISOString(),
    };
    existing.aid = detail?.aid || existing.aid || v.aid || 0;
    existing.ownerMid = detail?.ownerMid || existing.ownerMid || myMid;
    existing.title = detail?.title || existing.title || v.title;
    if (existing.status === 'scheduled' && detail?.aid > 0) {
      existing.status = 'published';
      if (existing.draftId) {
        const allDrafts = loadDrafts();
        const dRef = allDrafts.find((x) => x.id === existing.draftId);
        if (dRef && dRef.status === 'scheduled') {
          dRef.status = 'published';
          dRef.aid = existing.aid;
          dRef.publishedAt = dRef.publishedAt || new Date().toISOString();
          dRef.updatedAt = new Date().toISOString();
          saveDrafts(allDrafts);
        }
      }
    }
    existing.stats = {
      view: detail?.view ?? v.play ?? 0,
      like: detail?.like ?? v.like ?? 0,
      coin: detail?.coin ?? v.coin ?? 0,
      favorite: detail?.favorite ?? v.favorite ?? 0,
      share: detail?.share ?? v.share ?? 0,
      reply: detail?.reply ?? v.comment ?? 0,
      danmaku: detail?.danmaku ?? v.danmaku ?? 0,
    };
    existing.lastSyncedAt = new Date().toISOString();
    byBvid.set(v.bvid, existing);
  }

  const merged = [...byBvid.values()].sort((a, b) => String(b.publishedAt || '').localeCompare(String(a.publishedAt || '')));
  savePublished(merged);
  lastStatsSyncMs = Date.now();

  // 追加一条时间序列快照供 Phase 3 复盘使用
  try {
    fs.appendFileSync(STATS_LOG_FILE, JSON.stringify({
      at: new Date().toISOString(),
      videos: merged.map((m) => ({ bvid: m.bvid, title: m.title, ...m.stats })),
    }) + '\n', 'utf8');
  } catch {}

  // 对 48 小时内新过审、且带有首评文案的自有稿件自动补发置顶首评（跳过尚未到点的 scheduled 与已取消稿件）
  const nowMs = Date.now();
  for (const m of merged) {
    if (m.status === 'cancelled_by_user') continue;
    const dueMs = m.dtime ? Number(m.dtime) * 1000 : Date.parse(m.scheduledPublishAt || '');
    if (m.status === 'scheduled' && (!Number.isFinite(dueMs) || dueMs > nowMs)) continue;
    const pubMs = Date.parse(m.publishedAt || '') || 0;
    if (
      m.bvid &&
      Number(m.aid) > 0 &&
      m.firstComment &&
      !m.firstCommentRpid &&
      (Number(m.firstCommentTries) || 0) < 4 &&
      (!pubMs || (nowMs - pubMs) < 48 * 3600 * 1000)
    ) {
      await ensureFirstCommentForPublished(m.bvid).catch(() => {});
    }
    if (
      m.bvid &&
      Number(m.aid) > 0 &&
      Array.isArray(m.requestOrigins) &&
      m.requestOrigins.length > 0 &&
      !m.deliveryNotifiedAt &&
      (!pubMs || (nowMs - pubMs) < 48 * 3600 * 1000)
    ) {
      await notifyDeliveredSongRequesters(m.bvid).catch(() => {});
    }
  }

  return loadPublished();
}

/**
 * 低频拟人巡检评论与私信（严格遵守三道铁律）：
 *   1. 仅巡检并回复「小鲸鲸自己账号已发布视频」下的评论与观众主动发来的私信，严禁去他人视频下发弹幕或发评论；
 *   2. 严格过 bili-firewall 入站防注入 + 出站隐私脱敏，物理隔离 QQ 私聊记忆；
 *   3. 低频随机间隔 + 每日硬配额 + 单用户防循环上限 + 人类拟真发送延迟。
 */
async function pollCommunityOnce() {
  const settings = loadSettings(cfg);
  if (settings.commentMode === 'off' && settings.dmMode === 'off') {
    return { ok: true, added: 0, sent: 0, note: '评论与私信互动均已关闭' };
  }
  const prof = await getAccountCached();
  if (!prof?.loggedIn) return { ok: false, error: '未登录 B 站账号' };

  const myMid = String(prof.mid || '');
  // 若有新发未过审或待补发置顶首评的稿件，立即刷新自有视频列表；否则按 45 分钟节流
  const pubNow = loadPublished();
  const hasPendingNew = pubNow.some((v) => !(Number(v.aid) > 0) || (v.firstComment && !v.firstCommentRpid && (Number(v.firstCommentTries) || 0) < 4));
  if (!pubNow.length || hasPendingNew || (Date.now() - lastStatsSyncMs) > 45 * 60 * 1000) {
    try { await syncPublishedStats(); } catch (e) { log(`[poll] 自有稿件同步跳过(${e.message})`); }
  }
  const ownAids = getOwnVideoAidSet(myMid);

  const inbox = loadInbox();
  const seenKeys = new Set(inbox.map((x) => x.dedupeKey));
  let added = 0;
  let sent = 0;

  // 1) 严格仅巡检自己账号最近 10 个已发布视频下的评论（含一级评论与楼中楼追评），跳过尚未放出的定时稿与已取消稿
  if (settings.commentMode !== 'off') {
    const pub = loadPublished()
      .filter((v) => v.aid > 0 && v.status !== 'scheduled' && v.status !== 'cancelled_by_user' && ownAids.has(Number(v.aid)) && (!v.ownerMid || String(v.ownerMid) === myMid))
      .slice(0, 10);
    for (let vi = 0; vi < pub.length; vi++) {
      const v = pub[vi];
      if (vi > 0) await sleepMs(1500 + Math.floor(Math.random() * 1500));
      let replies = [];
      try { replies = await bili.listVideoReplies(v.aid, { ps: 15 }); } catch { continue; }
      refreshViewerQueueLikes(v.aid, replies, myMid);
      // 展平需要关注的评论：一级评论 + 楼中楼里直接回复/追评小鲸鲸的最新一条
      const candidates = [];
      for (const r of replies) {
        if (r.mid !== myMid) {
          // 若一级评论下小鲸鲸已经回复过，仅看楼中楼里有没有新追评，不再重复回一级评论
          const subs = Array.isArray(r.subReplies) ? r.subReplies : [];
          const iRepliedRoot = subs.some((s) => s.mid === myMid);
          if (!iRepliedRoot) {
            candidates.push(r);
          }
          // 若楼中楼最后一条是观众追评（不是小鲸鲸自己发的），也纳入回应候选
          const lastSub = subs.at(-1);
          if (lastSub && lastSub.mid !== myMid && iRepliedRoot) {
            candidates.push(lastSub);
          }
        }
      }
      for (const r of candidates) {
        if (r.mid === myMid) continue; // 不回复自己
        const dedupeKey = `comment:${r.rpid}`;
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);

        const qBefore = loadQuota();
        const perUserVideoKey = `${r.mid}@${v.aid}`;
        const perUserVideoCount = Number(qBefore.commentPerUser?.[perUserVideoKey]) || 0;
        const checkIn = inspectStrangerInput(r.message);
        const item = {
          id: 'in_' + crypto.randomBytes(5).toString('hex'),
          dedupeKey,
          channel: 'comment',
          status: checkIn.safe ? 'pending_review' : 'blocked',
          createdAt: new Date().toISOString(),
          senderUid: r.mid,
          senderName: r.uname,
          incomingText: checkIn.sanitizedText || r.message.slice(0, 200),
          riskFlags: checkIn.flags,
          target: { oid: v.aid, bvid: v.bvid, title: v.title, root: r.root, parent: r.rpid },
          draftReply: '',
          error: checkIn.safe ? '' : `入站安全护栏拦截: ${checkIn.flags.join(',')}`,
        };

        if (checkIn.safe && perUserVideoCount < 2) {
          const tryFallbackLike = async (reason = '') => {
            if (item.liked) return;
            try {
              await bili.likeComment({ oid: v.aid, rpid: r.rpid, allowedOids: ownAids });
              item.liked = true;
              item.likedAt = new Date().toISOString();
              log(`[poll] ❤️ 无法公开评论(${reason || 'fallback'})，已改为给 ${r.uname} 点红心赞 (rpid=${r.rpid})`);
            } catch (le) {
              log(`[poll] 兜底点赞跳过(${r.rpid}): ${le.message}`);
            }
          };
          try {
            // 评论区自动识别观众点歌/投票选歌 -> 自动排入优先歌单，并把真实入队结果告知回复生成器
            let extraContext = '';
            if (settings.autoQueueRequests !== false && shouldCheckSongRequest(checkIn.sanitizedText, v.firstComment || '')) {
              const reqDet = await detectSongRequestWithLlm(cfg, checkIn.sanitizedText, { videoTitle: v.title, firstComment: v.firstComment || '' });
              if (reqDet.isRequest && reqDet.song) {
                const enq = enqueueViewerSongRequest({
                  song: reqDet.song,
                  artist: reqDet.artist,
                  requestedBy: r.uname,
                  requestedByUid: r.mid,
                  sourceCommentRpid: r.rpid,
                  sourceOid: v.aid,
                  commentLikes: r.like || 0,
                  commentReplies: Math.max(0, (Number(r.rcount) || 0)),
                  privateBlocklist: settings.privateBlocklist,
                });
                item.songRequest = {
                  song: reqDet.song,
                  artist: reqDet.artist,
                  status: enq.queued ? 'queued' : enq.reason,
                  queueItemId: enq.item?.id || enq.existing?.id || '',
                  rank: enq.rank || 0,
                };
                if (enq.boosted) {
                  extraContext = `【系统真实状态】这首《${enq.item.song}》之前也有小伙伴点过，你刚刚把这位观众也记进了点歌单并提高了排期热度（目前排在第 ${enq.rank || 1} 位）。注意：每天只发 1 首歌，绝不要承诺“明天就唱”，也不要说会在评论区 @ 艾特或回原评论通知，只开心说已记进点歌单加了热度、做好发在主页欢迎常来看看！`;
                } else if (enq.queued) {
                  extraContext = `【系统真实状态】你刚刚把观众点的《${enq.item.song}》自动排进了粉丝点歌单（目前排在第 ${enq.rank || 1} 位，按先后顺序和点赞互动热度排期）。注意：每天只发 1 首歌，绝不要承诺“明天就唱”或“明天凌晨唱”，也不要说会在评论区 @ 艾特或回原评论通知，开心回复已记进点歌单、做好发在主页欢迎常来看看！`;
                } else if (enq.reason === 'already_queued') {
                  extraContext = `【系统真实状态】《${enq.existing?.song || reqDet.song}》已经在点歌单里啦，每天更一首会陆续学完做好发在主页欢迎常来看看（不要承诺明天一定发，也不要说会在评论区 @ 艾特）。`;
                } else if (enq.reason === 'already_published') {
                  extraContext = `【系统真实状态】《${reqDet.song}》你之前已经唱过发在主页啦，可以开心地让对方去主页翻看～`;
                }
                if (enq.queued || enq.boosted) {
                  notifyOwnerQQ({
                    kind: 'song_request',
                    forceNotify: true,
                    song: enq.item?.song || reqDet.song,
                    artist: enq.item?.artist || reqDet.artist || '',
                    requesterName: r.uname || '观众',
                    commentText: String(checkIn.sanitizedText || r.message || '').slice(0, 140),
                    videoTitle: v.title || '',
                    bvid: v.bvid || '',
                    rank: enq.rank || 1,
                    score: enq.item?.priorityScore || 0,
                    boosted: Boolean(enq.boosted),
                    queueItemId: enq.item?.id || '',
                  });
                }
              }
            }
            const draftReply = await generatePublicReply(cfg, {
              channel: 'comment',
              senderName: r.uname,
              inputText: checkIn.sanitizedText,
              videoContext: `小鲸鲸自己的视频《${v.title}》(${v.bvid})`,
              extraContext,
            });
            const audit = auditPublicText(draftReply, { kind: 'comment', privateBlocklist: settings.privateBlocklist });
            if (audit.ok) {
              item.draftReply = audit.text;
              // 能公开评论就直接回复（不点赞）；不能评论（模式非 auto / 配额满 / 被吞评转私信）时改为点红心赞兜底
              const q = loadQuota();
              if (settings.commentMode === 'auto' && q.comments < settings.maxCommentsPerDay) {
                if (sent > 0) await sleepMs(3500 + Math.floor(Math.random() * 4500));
                const repRes = await bili.replyCommentWithDmFallback({
                  oid: v.aid,
                  root: r.root,
                  parent: r.rpid,
                  message: audit.text,
                  receiverId: r.mid,
                  dmText: `哈喽呀～看到你在《${v.title}》下的评论啦！因为评论区回复好像没显示出来，小鲸鲸特意私信来认真回复你：${audit.text}`,
                  allowedOids: ownAids,
                });
                bumpQuota(repRes.dmFallback ? 'dm' : 'comment', repRes.dmFallback ? r.mid : perUserVideoKey);
                item.status = 'sent';
                item.deliveryChannel = repRes.channel;
                if (repRes.dmFallback) {
                  item.dmFallbackReason = repRes.reason || 'comment_shadow_hidden';
                  await tryFallbackLike(item.dmFallbackReason);
                }
                item.sentAt = new Date().toISOString();
                sent += 1;
                // 无论自动回复成功还是转私信兜底，一律实时通知主人 QQ 观众发了新评论
                await notifyOwnerQQ({
                  kind: 'comment_replied',
                  forceNotify: true,
                  inboxId: item.id,
                  bvid: v.bvid || '',
                  videoTitle: v.title || '',
                  senderName: r.uname || '观众',
                  commentText: String(checkIn.sanitizedText || r.message || '').slice(0, 180),
                  replyText: audit.text,
                  deliveryChannel: repRes.channel || 'comment',
                  dmFallback: Boolean(repRes.dmFallback),
                  liked: Boolean(item.liked),
                  isSubReply: Boolean(r.root && String(r.root) !== String(r.rpid)),
                  songRequest: item.songRequest || null,
                });
              } else {
                await tryFallbackLike(settings.commentMode !== 'auto' ? `mode_${settings.commentMode}` : 'daily_comment_quota_full');
                // 方案一：机房停发评论，将视频直达链接 + 观众原评 + 拟好回复实时推到主人 QQ（绝不被 quietMode 静音吞掉）
                await notifyOwnerQQ({
                  kind: 'comment_draft',
                  forceNotify: true,
                  inboxId: item.id,
                  bvid: v.bvid || '',
                  videoTitle: v.title || '',
                  senderName: r.uname || '观众',
                  commentText: String(checkIn.sanitizedText || r.message || '').slice(0, 180),
                  draftReply: audit.text,
                  liked: Boolean(item.liked),
                  isSubReply: Boolean(r.root && String(r.root) !== String(r.rpid)),
                  songRequest: item.songRequest || null,
                });
              }
            } else {
              item.draftReply = draftReply;
              item.status = 'blocked';
              item.error = `出站防火墙拦截: ${audit.reasons.join('、')}`;
              await tryFallbackLike('reply_audit_blocked');
              await notifyOwnerQQ({
                kind: 'comment_draft',
                forceNotify: true,
                inboxId: item.id,
                bvid: v.bvid || '',
                videoTitle: v.title || '',
                senderName: r.uname || '观众',
                commentText: String(checkIn.sanitizedText || r.message || '').slice(0, 180),
                draftReply: '',
                note: item.error,
                liked: Boolean(item.liked),
                isSubReply: Boolean(r.root && String(r.root) !== String(r.rpid)),
                songRequest: item.songRequest || null,
              });
            }
          } catch (e) {
            item.error = `拟稿/回复失败: ${e.message}`;
            await tryFallbackLike('reply_exception');
            await notifyOwnerQQ({
              kind: 'comment_draft',
              forceNotify: true,
              inboxId: item.id,
              bvid: v.bvid || '',
              videoTitle: v.title || '',
              senderName: r.uname || '观众',
              commentText: String(checkIn.sanitizedText || r.message || '').slice(0, 180),
              draftReply: '',
              note: item.error,
              liked: Boolean(item.liked),
              isSubReply: Boolean(r.root && String(r.root) !== String(r.rpid)),
              songRequest: item.songRequest || null,
            });
          }
        } else if (perUserVideoCount >= 2) {
          item.status = 'skipped';
          item.error = '该观众在此视频下今日自动互动已达 2 轮上限（防刷屏）';
        }
        inbox.unshift(item);
        added += 1;
        if (added >= 6) break; // 单轮最多处理 6 条防高频
      }
      if (added >= 6) break;
    }
  }

  // 2) 巡检待回复私信（含未读及 24h 内未回复的真人文字私信，绝不主动私信陌生人）
  if (settings.dmMode !== 'off') {
    let sessions = [];
    try { sessions = await bili.listDmSessions({ size: 15, recentHours: 24, includeRecentRead: true }); } catch {}
    for (const s of sessions) {
      if (!s.text || s.senderUid === myMid) continue;
      if (Number(s.systemMsgType || 0) !== 0 || Number(s.msgType || 1) !== 1) continue;
      // 使用精确 msgSeqno / timestamp 防 64 位 msg_key 浮点截断丢精
      const dedupeKey = `dm:${s.talkerId}:${s.msgSeqno || s.timestamp || s.msgKey}`;
      const legacyKey = s.msgKey ? `dm:${s.talkerId}:${s.msgKey}` : '';
      if (seenKeys.has(dedupeKey) || (legacyKey && seenKeys.has(legacyKey))) continue;
      seenKeys.add(dedupeKey);

      const qNow = loadQuota();
      const perUserCount = Number(qNow.dmPerUser?.[s.talkerId]) || 0;
      const checkIn = inspectStrangerInput(s.text);
      const item = {
        id: 'in_' + crypto.randomBytes(5).toString('hex'),
        dedupeKey,
        channel: 'dm',
        status: checkIn.safe ? 'pending_review' : 'blocked',
        createdAt: new Date().toISOString(),
        senderUid: s.talkerId,
        senderName: `UID:${s.talkerId}`,
        incomingText: checkIn.sanitizedText || s.text.slice(0, 200),
        riskFlags: checkIn.flags,
        target: { receiverId: s.talkerId, ackSeqno: s.msgSeqno || 0 },
        draftReply: '',
        error: checkIn.safe ? '' : `入站安全护栏拦截: ${checkIn.flags.join(',')}`,
      };

      if (checkIn.safe && perUserCount < settings.maxDmPerUserPerDay) {
        try {
          const draftReply = await generatePublicReply(cfg, {
            channel: 'dm',
            senderName: item.senderName,
            inputText: checkIn.sanitizedText,
          });
          const audit = auditPublicText(draftReply, { kind: 'dm', privateBlocklist: settings.privateBlocklist });
          if (audit.ok) {
            item.draftReply = audit.text;
            const q = loadQuota();
            if (settings.dmMode === 'auto' && q.dms < settings.maxDmsPerDay) {
              if (sent > 0) await sleepMs(3500 + Math.floor(Math.random() * 4500));
              await bili.sendDm({ receiverId: s.talkerId, text: audit.text });
              if (s.msgSeqno) await bili.ackDmSession({ talkerId: s.talkerId, ackSeqno: s.msgSeqno });
              bumpQuota('dm', s.talkerId);
              item.status = 'sent';
              item.sentAt = new Date().toISOString();
              sent += 1;
            }
          } else {
            item.draftReply = draftReply;
            item.status = 'blocked';
            item.error = `出站防火墙拦截: ${audit.reasons.join('、')}`;
          }
        } catch (e) {
          item.error = `拟稿/回复失败: ${e.message}`;
        }
      } else if (perUserCount >= settings.maxDmPerUserPerDay) {
        item.status = 'skipped';
        item.error = '该用户今日私信自动互动已达上限';
      }
      inbox.unshift(item);
      added += 1;
      if (added >= 10) break;
    }
  }

  saveInbox(inbox);
  pollState.lastPollAt = new Date().toISOString();
  pollState.lastPollResult = { ok: true, added, sent, watchedVideos: ownAids.size };
  return { ok: true, added, sent, watchedVideos: ownAids.size };
}

async function approveInboxReply(itemId, overrideText = '') {
  const inbox = loadInbox();
  const item = inbox.find((x) => x.id === itemId);
  if (!item) throw new Error('互动记录不存在');
  if (item.status === 'sent') throw new Error('该条回复已经发送过了');

  const settings = loadSettings(cfg);
  const text = String(overrideText || item.draftReply || '').trim();
  const kind = item.channel === 'dm' ? 'dm' : 'comment';
  const audit = auditPublicText(text, { kind, privateBlocklist: settings.privateBlocklist });
  if (!audit.ok) throw new Error(`隐私防火墙拦截: ${audit.reasons.join('、')}`);

  const q = loadQuota();
  if (kind === 'comment' && q.comments >= settings.maxCommentsPerDay) {
    throw new Error(`今日评论回复额度已满 (${settings.maxCommentsPerDay})`);
  }
  if (kind === 'dm' && q.dms >= settings.maxDmsPerDay) {
    throw new Error(`今日私信回复额度已满 (${settings.maxDmsPerDay})`);
  }

  if (kind === 'comment') {
    const prof = await getAccountCached();
    const ownAids = getOwnVideoAidSet(String(prof?.mid || ''));
    const videoHint = item.videoTitle ? `《${item.videoTitle}》` : '视频';
    const repRes = await bili.replyCommentWithDmFallback({
      oid: item.target.oid,
      root: item.target.root,
      parent: item.target.parent,
      message: audit.text,
      receiverId: String(item.senderUid || ''),
      dmText: `哈喽呀～看到你在${videoHint}下的留言啦！评论区回复好像没成功显示出来，小鲸鲸特意私信来回复你：${audit.text}`,
      allowedOids: ownAids,
    });
    item.deliveryChannel = repRes.channel;
    if (repRes.dmFallback) item.dmFallbackReason = repRes.reason || 'comment_shadow_hidden';
    bumpQuota(repRes.dmFallback ? 'dm' : 'comment', repRes.dmFallback ? String(item.senderUid || '') : `${item.senderUid}@${item.target.oid}`);
  } else {
    await bili.sendDm({ receiverId: item.target.receiverId, text: audit.text });
    if (item.target?.ackSeqno) await bili.ackDmSession({ talkerId: item.target.receiverId, ackSeqno: item.target.ackSeqno });
    bumpQuota('dm', item.target.receiverId);
  }

  item.draftReply = audit.text;
  item.status = 'sent';
  item.error = '';
  item.sentAt = new Date().toISOString();
  saveInbox(inbox);
  return item;
}

// ── HTTP 鉴权与请求辅助 ───────────────────────────────────────────────────────
function checkConsoleAuth(req) {
  const expected = readTextSafe(CONSOLE_TOKEN_PATH);
  if (!expected) return true; // 本地调试模式无 token 文件时放行 127.0.0.1
  const provided = String(req.headers['x-console-token'] || '').trim();
  if (!provided || provided.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

function sendJson(res, obj, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req, limitBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > limitBytes) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('JSON 格式错误')); }
    });
    req.on('error', reject);
  });
}

function streamFileWithRange(req, res, filePath, contentType, downloadName = '') {
  if (!filePath || !fs.existsSync(filePath)) return sendJson(res, { ok: false, error: '媒体文件不存在' }, 404);
  const stat = fs.statSync(filePath);
  const total = stat.size;
  const dispHeaders = downloadName
    ? { 'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}` }
    : {};
  const range = req.headers.range;
  if (range && !downloadName) {
    const m = String(range).match(/bytes=(\d+)-(\d*)/);
    if (m) {
      const start = Math.min(total - 1, Number(m[1]));
      const end = m[2] ? Math.min(total - 1, Number(m[2])) : Math.min(total - 1, start + 2 * 1024 * 1024);
      res.writeHead(206, {
        'content-type': contentType,
        'content-range': `bytes ${start}-${end}/${total}`,
        'accept-ranges': 'bytes',
        'content-length': end - start + 1,
      });
      fs.createReadStream(filePath, { start, end }).pipe(res);
      return;
    }
  }
  res.writeHead(200, {
    'content-type': contentType,
    'accept-ranges': 'bytes',
    'content-length': total,
    ...dispHeaders,
  });
  fs.createReadStream(filePath).pipe(res);
}

// ── 音频先审 & QQ 远程精修扩展工具集 ──────────────────────────────────────────
const studioTools = createStudioTools({
  cfg,
  activeJobs,
  loadDrafts,
  saveDrafts,
  loadQueue,
  saveQueue,
  updateQueueItem,
  importDraftFromMetaFile,
  notifyOwnerQQ,
  countReadyStorybookReserve,
  todayBeijing,
  log,
  MEDIA_OUT_DIR,
  PREVIEW_OUT_DIR,
  MV_MAKER_SCRIPT,
  SING_ENGINE_SCRIPT,
  DRAW_BASE_URL,
  PYTHON_BIN,
});

// ── HTTP Server ───────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    if (req.method === 'GET' && pathname === '/health') {
      return sendJson(res, { ok: true, service: 'bili-studio', time: new Date().toISOString() });
    }
    if (!checkConsoleAuth(req)) {
      return sendJson(res, { ok: false, error: 'unauthorized' }, 401);
    }

    if (req.method === 'GET' && pathname === '/api/bili/status') {
      const force = urlObj.searchParams.get('refresh') === '1';
      const [account] = await Promise.all([getAccountCached(force)]);
      const drafts = loadDrafts();
      const inbox = loadInbox();
      const published = loadPublished();
      return sendJson(res, {
        ok: true,
        cookie: bili.getCookieSummary(),
        account,
        settings: loadSettings(cfg),
        quota: loadQuota(),
        poll: pollState,
        jobs: [...activeJobs.values()],
        counts: {
          queuedPublishDrafts: countQueuedPublishDrafts(),
          autoRejectedDrafts: drafts.filter((d) => d.status === 'auto_rejected').length,
          audioReviewDrafts: drafts.filter((d) => d.status === 'audio_review').length,
          pendingDrafts: drafts.filter((d) => d.status === 'pending_review').length,
          scheduledDrafts: drafts.filter((d) => d.status === 'scheduled').length,
          reserveCount: countReadyStorybookReserve(),
          targetReserveCount: Number(loadQueue().targetReserveCount) || 4,
          dailyStats: loadQueue().dailyStats || { date: '', produced: 0, attempts: 0, failed: 0 },
          publishedToday: hasPublishedToday(),
          totalDrafts: drafts.length,
          pendingInbox: inbox.filter((i) => i.status === 'pending_review').length,
          published: published.length,
        },
      });
    }

    if (req.method === 'POST' && pathname === '/api/bili/account/renew') {
      const r = await bili.renewLogin();
      const account = await getAccountCached(true);
      return sendJson(res, { ok: true, ...r, account });
    }

    if (req.method === 'POST' && pathname === '/api/bili/account/bio') {
      const body = await readJsonBody(req);
      const sign = String(body.sign || '').trim();
      if (!sign || sign.length > 70) {
        return sendJson(res, { ok: false, error: '主页签名须在 1~70 字之间' }, 400);
      }
      const settings = loadSettings(cfg);
      const audit = auditPublicText(sign, { kind: 'desc', privateBlocklist: settings.privateBlocklist });
      if (!audit.ok) {
        return sendJson(res, { ok: false, error: `隐私防火墙拦截: ${audit.reasons.join('、')}` }, 400);
      }
      const r = await bili.updateAccountBio(audit.text);
      const account = await getAccountCached(true);
      return sendJson(res, { ok: true, ...r, account });
    }

    if (req.method === 'POST' && pathname === '/api/bili/login/qr') {
      const qr = await bili.startTvQrLogin();
      pendingQr = qr;
      const qrDataUrl = await makeQrPngDataUrl(qr.url);
      return sendJson(res, { ok: true, authCode: qr.authCode, url: qr.url, qrDataUrl });
    }

    if (req.method === 'POST' && pathname === '/api/bili/login/poll') {
      const body = await readJsonBody(req);
      const authCode = String(body.authCode || pendingQr?.authCode || '').trim();
      if (!authCode) return sendJson(res, { ok: false, error: '没有进行中的扫码会话' }, 400);
      const r = await bili.pollTvQrLogin(authCode);
      if (r.status === 'success') {
        pendingQr = null;
        const account = await getAccountCached(true);
        return sendJson(res, { ok: true, ...r, account });
      }
      return sendJson(res, { ok: true, ...r });
    }

    if (req.method === 'POST' && pathname === '/api/bili/settings') {
      const body = await readJsonBody(req);
      const next = saveSettings(body);
      return sendJson(res, { ok: true, settings: next });
    }

    if (req.method === 'GET' && pathname === '/api/bili/drafts') {
      return sendJson(res, { ok: true, drafts: loadDrafts(), jobs: [...activeJobs.values()] });
    }

    if (req.method === 'POST' && pathname === '/api/bili/drafts/import') {
      const body = await readJsonBody(req);
      const draft = importDraftFromMetaFile(body.metaFile || '');
      return sendJson(res, { ok: true, draft });
    }

    if (req.method === 'POST' && pathname === '/api/bili/produce') {
      const body = await readJsonBody(req);
      const job = body.audioOnly === true
        ? studioTools.startAudioProduceJob(body)
        : startProduceJob(body);
      return sendJson(res, { ok: true, job });
    }

    if (req.method === 'GET' && pathname === '/api/bili/recommend') {
      const category = urlObj.searchParams.get('category') || 'all';
      const limit = Number(urlObj.searchParams.get('limit') || 4);
      const includeDone = urlObj.searchParams.get('includeDone') === '1';
      return sendJson(res, getSongRecommendations({ category, limit, includeDone }));
    }

    if (req.method === 'POST' && pathname === '/api/bili/make') {
      const body = await readJsonBody(req);
      const cleanSong = String(body.song || body.title || '').replace(/[《》]/g, '').trim();
      if (!cleanSong) return sendJson(res, { ok: false, error: '请提供要制作的歌名' }, 400);
      const preset = lookupCuratedSong(cleanSong);
      const merged = {
        song: cleanSong,
        artist: String(body.artist || preset?.artist || '').trim(),
        bvid: String(body.bvid || preset?.bvid || '').trim(),
        duetMode: body.duetMode || preset?.duetMode || 'auto',
        deoperaStrength: body.deoperaStrength !== undefined ? Number(body.deoperaStrength) : 0.65,
        videoMode: ['auto', 'video', 'image'].includes(String(body.videoMode || '').toLowerCase())
          ? String(body.videoMode).toLowerCase()
          : 'auto',
        videoStyleMode: String(body.videoStyleMode || 'ambient').trim().toLowerCase(),
        moodHint: String(body.moodHint || preset?.mvConcept || '').trim(),
        theme: body.theme || 'storybook',
        mode: body.mode || 'studio_mv',
        length: /^(highlight|chorus|hook|short_mv|short|高潮|精剪|短版)$/i.test(String(body.length || '').trim()) ? 'highlight' : 'full',
        level: body.level || 'studio',
        requestedBy: String(body.requestedBy || '').trim(),
        titleHook: String(body.titleHook || preset?.titleHook || '').trim(),
        coverHook: String(body.coverHook || '').trim(),
        skipCache: Boolean(body.skipCache),
        drawCover: true,
        autoSchedule: false,
        autoQueuePublish: body.autoQueuePublish !== undefined ? Boolean(body.autoQueuePublish) : (loadQueue().autoPublishQueue !== false),
        strictQa: Boolean(body.strictQa),
        forceNotify: true,
      };
      const audioOnly = body.audioOnly !== undefined ? Boolean(body.audioOnly) : (loadQueue().audioFirst === true);
      const job = audioOnly
        ? studioTools.startAudioProduceJob(merged)
        : startProduceJob(merged);
      return sendJson(res, {
        ok: true,
        audioOnly,
        matchedPreset: preset ? { song: preset.song, tier: preset.tier, artist: preset.artist, bvid: preset.bvid } : null,
        params: {
          song: merged.song,
          artist: merged.artist,
          bvid: merged.bvid,
          duetMode: merged.duetMode,
          length: merged.length,
          videoMode: merged.videoMode,
          videoStyleMode: merged.videoStyleMode,
        },
        job,
      });
    }

    if (req.method === 'GET' && pathname === '/api/bili/queue') {
      return sendJson(res, { ok: true, queue: loadQueue(), jobs: [...activeJobs.values()] });
    }

    if (req.method === 'POST' && pathname === '/api/bili/queue/config') {
      const body = await readJsonBody(req);
      const q = loadQueue();
      if (typeof body.enabled === 'boolean') q.enabled = body.enabled;
      if (typeof body.autoScheduleDaily === 'boolean') q.autoScheduleDaily = body.autoScheduleDaily;
      if (typeof body.autoPublishQueue === 'boolean') q.autoPublishQueue = body.autoPublishQueue;
      if (typeof body.quietMode === 'boolean') q.quietMode = body.quietMode;
      if (typeof body.audioFirst === 'boolean') q.audioFirst = body.audioFirst;
      if (Number.isFinite(Number(body.dailyProduceTarget))) {
        q.dailyProduceTarget = Math.max(1, Math.min(5, Math.floor(Number(body.dailyProduceTarget))));
      }
      if (Number.isFinite(Number(body.maxDailyAttempts))) {
        q.maxDailyAttempts = Math.max(2, Math.min(8, Math.floor(Number(body.maxDailyAttempts))));
      }
      if (Number.isFinite(Number(body.maxReserveCount))) {
        q.maxReserveCount = Math.max(2, Math.min(20, Math.floor(Number(body.maxReserveCount))));
      }
      if (Number.isFinite(Number(body.targetReserveCount))) {
        q.targetReserveCount = Math.max(1, Math.min(10, Math.floor(Number(body.targetReserveCount))));
      }
      if (Number.isFinite(Number(body.publishHour))) q.publishHour = Math.max(0, Math.min(23, Math.floor(Number(body.publishHour))));
      if (Number.isFinite(Number(body.publishMinute))) q.publishMinute = Math.max(0, Math.min(59, Math.floor(Number(body.publishMinute))));
      if (typeof body.scheduleTime === 'string' && /^\d{2}:\d{2}$/.test(body.scheduleTime.trim())) {
        q.scheduleTime = body.scheduleTime.trim();
      }
      if (Number.isFinite(Number(body.minFreeDiskMb))) {
        q.minFreeDiskMb = Math.max(1024, Math.min(20480, Number(body.minFreeDiskMb)));
      }
      saveQueue(q);
      return sendJson(res, { ok: true, queue: q });
    }

    if (req.method === 'POST' && pathname === '/api/bili/queue/refill') {
      const body = await readJsonBody(req).catch(() => ({}));
      const r = autoRefillComfortQueue(Number(body.minPending) || 6);
      return sendJson(res, { ok: true, ...r, queue: loadQueue() });
    }

    if (req.method === 'POST' && pathname === '/api/bili/queue/run-daily-batch') {
      const body = await readJsonBody(req).catch(() => ({}));
      const r = await runDailyAutonomousBatch({ force: Boolean(body.force) });
      return sendJson(res, r);
    }

    if (req.method === 'POST' && pathname === '/api/bili/publish-queue/run-daily') {
      const body = await readJsonBody(req).catch(() => ({}));
      const r = await runDailyQueuePublish({ force: Boolean(body.force) });
      return sendJson(res, r);
    }

    if (req.method === 'POST' && pathname === '/api/bili/queue/add') {
      const body = await readJsonBody(req);
      const song = String(body.song || '').replace(/[《》]/g, '').trim();
      if (!song) return sendJson(res, { ok: false, error: '歌名不能为空' }, 400);
      const q = loadQueue();
      const reqBy = String(body.requestedBy || '').trim().slice(0, 24);
      const item = {
        id: 'q_' + crypto.randomBytes(5).toString('hex'),
        song,
        artist: String(body.artist || '').trim(),
        bvid: String(body.bvid || '').trim(),
        theme: ['storybook', 'cassette', 'vinyl'].includes(body.theme) ? body.theme : 'storybook',
        moodHint: String(body.moodHint || '').trim().slice(0, 240),
        priority: body.priority === 'viewer_request' || reqBy ? 'viewer_request' : 'default',
        requestedBy: reqBy,
        requestedByUid: String(body.requestedByUid || '').trim(),
        titleHook: String(body.titleHook || '').trim().slice(0, 40),
        coverHook: String(body.coverHook || '').trim().slice(0, 24),
        status: 'pending',
        attempts: 0,
        draftId: '',
        error: '',
        addedAt: new Date().toISOString(),
      };
      if (body.front) q.items.unshift(item);
      else q.items.push(item);
      saveQueue(q);
      return sendJson(res, { ok: true, item, queue: q });
    }

    if (req.method === 'POST' && pathname === '/api/bili/queue/run-next') {
      const body = await readJsonBody(req);
      const r = await runNextQueueItem({
        force: Boolean(body.force),
        autoSchedule: body.autoSchedule !== undefined ? Boolean(body.autoSchedule) : undefined,
        audioOnly: body.audioOnly !== undefined ? Boolean(body.audioOnly) : undefined,
      });
      return sendJson(res, r);
    }

    const qActMatch = pathname.match(/^\/api\/bili\/queue\/([a-zA-Z0-9_-]+)\/(delete|move-top|reset|boost)$/);
    if (req.method === 'POST' && qActMatch) {
      const [, qid, act] = qActMatch;
      const body = await readJsonBody(req).catch(() => ({}));
      const q = loadQueue();
      const idx = q.items.findIndex((x) => x.id === qid);
      if (idx < 0) return sendJson(res, { ok: false, error: '歌单条目不存在' }, 404);
      if (act === 'delete') {
        q.items.splice(idx, 1);
      } else if (act === 'move-top') {
        const [picked] = q.items.splice(idx, 1);
        q.items.unshift(picked);
      } else if (act === 'boost') {
        const delta = Number.isFinite(Number(body.delta)) ? Number(body.delta) : 50;
        q.items[idx].priority = 'viewer_request';
        q.items[idx].manualBoost = (Number(q.items[idx].manualBoost) || 0) + delta;
        q.items[idx].updatedAt = new Date().toISOString();
        q.items = sortQueueItems(q.items);
      } else if (act === 'reset') {
        q.items[idx].status = 'pending';
        q.items[idx].attempts = 0;
        q.items[idx].error = '';
      }
      saveQueue(q);
      return sendJson(res, { ok: true, queue: q });
    }

    const mediaMatch = pathname.match(/^\/api\/bili\/media\/([a-zA-Z0-9_-]+)$/);
    if (req.method === 'GET' && mediaMatch) {
      const draft = loadDrafts().find((d) => d.id === mediaMatch[1]);
      if (!draft) return sendJson(res, { ok: false, error: '草稿不存在' }, 404);
      const kind = urlObj.searchParams.get('kind') || 'video';
      const wantDl = urlObj.searchParams.get('download') === '1';
      const baseTitle = String(draft.meta?.song || draft.title || draft.id).replace(/[\\/:*?"<>|《》]/g, '').trim() || draft.id;
      if (kind === 'cover') {
        const cov = (draft.assets?.biliCover && fs.existsSync(draft.assets.biliCover)) ? draft.assets.biliCover : draft.assets?.cover;
        const isPng = String(cov || '').endsWith('.png');
        const mime = isPng ? 'image/png' : 'image/jpeg';
        const dlName = wantDl ? `${baseTitle}-16x9封面.${isPng ? 'png' : 'jpg'}` : '';
        return streamFileWithRange(req, res, cov, mime, dlName);
      }
      const dlName = wantDl ? `${baseTitle}-小鲸鲸完整版-1080p.mp4` : '';
      return streamFileWithRange(req, res, draft.assets?.video, 'video/mp4', dlName);
    }

    const draftExtMatch = pathname.match(/^\/api\/bili\/drafts\/([^/]+)\/(lrc|render-video|redraw-scene|remix|preview|qa)$/);
    if (draftExtMatch) {
      const rawId = decodeURIComponent(draftExtMatch[1]);
      const act = draftExtMatch[2];
      const found = studioTools.findDraft(rawId);
      if (!found) return sendJson(res, { ok: false, error: `草稿不存在: ${rawId}` }, 404);
      if (act === 'qa' && req.method === 'GET') {
        const qaReport = (found.assets?.qaReport && fs.existsSync(found.assets.qaReport))
          ? readJsonSafe(found.assets.qaReport, null)
          : null;
        return sendJson(res, { ok: true, draftId: found.id, qaCommittee: found.meta?.qaCommittee || null, report: qaReport });
      }
      if (act === 'qa' && req.method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({}));
        const r = await runDraftQaCommittee(found.id, { force: body.force !== false });
        return sendJson(res, r);
      }
      if (act === 'lrc' && req.method === 'GET') {
        return sendJson(res, studioTools.readDraftLrc(found.id));
      }
      if (act === 'lrc' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const saved = studioTools.saveDraftLrc(found.id, body);
        let renderJob = null;
        if (body.rerender === true) {
          renderJob = studioTools.startVideoRenderForDraft(found.id, { note: '已按修改后的歌词重渲染' });
        }
        return sendJson(res, { ...saved, renderJob });
      }
      if (act === 'render-video' && req.method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({}));
        const job = studioTools.startVideoRenderForDraft(found.id, body);
        return sendJson(res, { ok: true, draftId: found.id, job });
      }
      if (act === 'redraw-scene' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const r = await studioTools.redrawDraftScenes(found.id, body);
        return sendJson(res, r);
      }
      if (act === 'remix' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const job = studioTools.startAudioProduceJob({
          song: found.meta?.song || found.title,
          artist: body.artist !== undefined ? body.artist : (found.meta?.artist || ''),
          bvid: body.bvid !== undefined ? body.bvid : (found.meta?.sourceBvid || ''),
          moodHint: found.meta?.moodHint || '',
          theme: found.meta?.theme || 'storybook',
          mode: found.meta?.mode || 'studio_mv',
          requestedBy: found.requestedBy || '',
          existingDraftId: found.id,
          keepOrigRanges: body.keepOrigRanges || '',
          vocalDuckRanges: body.vocalDuckRanges || '',
          rvcProtect: body.rvcProtect,
          rvcIndexRate: body.rvcIndexRate,
          skipCache: true,
          note: body.note || '定向精修音频完成，请试听确认',
          chainRender: body.rerender === true,
        });
        return sendJson(res, { ok: true, draftId: found.id, job });
      }
      if (act === 'preview' && req.method === 'POST') {
        const body = await readJsonBody(req).catch(() => ({}));
        const r = await studioTools.buildDraftPreviewMedia(found.id, body);
        return sendJson(res, r);
      }
    }

    const draftActMatch = pathname.match(/^\/api\/bili\/drafts\/([a-zA-Z0-9_-]+)\/(update|publish|reject)$/);
    if (req.method === 'POST' && draftActMatch) {
      const [, id, act] = draftActMatch;
      const body = await readJsonBody(req);
      if (act === 'update') {
        const drafts = loadDrafts();
        const cur = drafts.find((d) => d.id === id);
        if (!cur) return sendJson(res, { ok: false, error: '草稿不存在' }, 404);
        if (body.title !== undefined) {
          const nextTitle = String(body.title).trim().slice(0, 80);
          if (nextTitle) {
            cur.title = nextTitle;
            cur.meta = { ...(cur.meta || {}), titleLockedByOwner: true, titleIsAutoPlaceholder: false };
          }
        }
        if (body.desc !== undefined) cur.desc = String(body.desc).trim().slice(0, 1800);
        if (body.dynamic !== undefined) cur.dynamic = String(body.dynamic).trim().slice(0, 230);
        if (body.firstComment !== undefined) cur.firstComment = String(body.firstComment).trim().slice(0, 220);
        if (body.tags !== undefined) {
          cur.tags = (Array.isArray(body.tags) ? body.tags : String(body.tags).split(/[,，]/))
            .map((t) => String(t || '').replace(/^[#＃\s]+|[#＃\s]+$/g, '').trim()).filter(Boolean).slice(0, 10);
        }
        if (Number.isFinite(Number(body.tid))) cur.tid = Number(body.tid);
        cur.updatedAt = new Date().toISOString();
        saveDrafts(drafts);
        // 同步写回 .bili.json 保持一致
        if (cur.assets?.metaFile && fs.existsSync(cur.assets.metaFile)) {
          try {
            const m = readJsonSafe(cur.assets.metaFile, null);
            if (m) {
              m.title = cur.title;
              m.desc = cur.desc;
              m.dynamic = cur.dynamic;
              m.firstComment = cur.firstComment;
              m.tags = cur.tags;
              m.tid = cur.tid;
              fs.writeFileSync(cur.assets.metaFile, JSON.stringify(m, null, 2) + '\n', 'utf8');
            }
          } catch {}
        }
        return sendJson(res, { ok: true, draft: cur });
      }
      if (act === 'reject') {
        const drafts = loadDrafts();
        const cur = drafts.find((d) => d.id === id);
        if (!cur) return sendJson(res, { ok: false, error: '草稿不存在' }, 404);
        cur.status = 'rejected';
        cur.updatedAt = new Date().toISOString();
        saveDrafts(drafts);
        return sendJson(res, {
          ok: true,
          draft: cur,
          remainingQueued: countQueuedPublishDrafts(),
          publishedToday: hasPublishedToday(),
        });
      }
      if (act === 'publish') {
        const useAsync = Boolean(body.async);
        const r = await publishDraftById(id, {
          dtime: Number(body.dtime) || 0,
          autoSlot: Boolean(body.autoSlot),
          async: useAsync,
          notifyQQ: body.notifyQQ !== undefined ? Boolean(body.notifyQQ) : useAsync,
          allowQaOverride: Boolean(body.allowQaOverride),
        });
        return sendJson(res, r);
      }
    }

    if (req.method === 'GET' && pathname === '/api/bili/scheduled/next-slot') {
      const qCfg = loadQueue();
      const slot = computeNextFreeScheduleSlot({
        hour: Number.isFinite(Number(qCfg.publishHour)) ? Number(qCfg.publishHour) : 18,
        minute: Number.isFinite(Number(qCfg.publishMinute)) ? Number(qCfg.publishMinute) : 0,
      });
      return sendJson(res, { ok: true, slot });
    }

    if (req.method === 'POST' && pathname === '/api/bili/scheduled/finalize') {
      const r = await finalizeDueScheduledVideos();
      return sendJson(res, r);
    }

    if (req.method === 'GET' && pathname === '/api/bili/published') {
      return sendJson(res, { ok: true, published: loadPublished() });
    }

    if (req.method === 'POST' && pathname === '/api/bili/stats/sync') {
      const published = await syncPublishedStats();
      return sendJson(res, { ok: true, published });
    }

    if (req.method === 'GET' && pathname === '/api/bili/inbox') {
      return sendJson(res, { ok: true, inbox: loadInbox(), quota: loadQuota() });
    }

    if (req.method === 'POST' && pathname === '/api/bili/poll') {
      const r = await pollCommunityOnce();
      return sendJson(res, r);
    }

    const inboxActMatch = pathname.match(/^\/api\/bili\/inbox\/([a-zA-Z0-9_-]+)\/(approve|skip)$/);
    if (req.method === 'POST' && inboxActMatch) {
      const [, id, act] = inboxActMatch;
      const body = await readJsonBody(req);
      if (act === 'skip') {
        const inbox = loadInbox();
        const item = inbox.find((x) => x.id === id);
        if (!item) return sendJson(res, { ok: false, error: '记录不存在' }, 404);
        item.status = 'skipped';
        saveInbox(inbox);
        return sendJson(res, { ok: true, item });
      }
      const item = await approveInboxReply(id, body.text || '');
      return sendJson(res, { ok: true, item });
    }

    if (req.method === 'POST' && pathname === '/api/bili/dynamic') {
      const body = await readJsonBody(req);
      const settings = loadSettings(cfg);
      const q = loadQuota();
      if (q.dynamics >= settings.maxDynamicsPerDay) {
        return sendJson(res, { ok: false, error: `今日动态额度已满 (${settings.maxDynamicsPerDay})` }, 429);
      }
      const audit = auditPublicText(body.text || '', { kind: 'dynamic', privateBlocklist: settings.privateBlocklist });
      if (!audit.ok) {
        return sendJson(res, { ok: false, error: `隐私防火墙拦截: ${audit.reasons.join('、')}` }, 400);
      }
      const r = await bili.publishDynamic({ text: audit.text });
      bumpQuota('dynamic');
      return sendJson(res, { ok: true, ...r });
    }

    sendJson(res, { ok: false, error: 'not found' }, 404);
  } catch (err) {
    sendJson(res, { ok: false, error: String(err?.message || err) }, 500);
  }
});

// 后台低频拟人巡检定时器（含随机抖动防风控；严格仅巡检自有视频评论与被动私信，绝不向他人视频发弹幕或发评论）
function scheduleCommunityPoll() {
  const s = loadSettings(cfg);
  const intervalMin = Math.max(10, s.pollIntervalMin || 15);
  const baseMs = intervalMin * 60 * 1000;
  const jitterSpanMs = (intervalMin <= 20 ? 6 : 10) * 60 * 1000;
  const jitterMs = Math.floor((Math.random() - 0.5) * jitterSpanMs);
  const waitMs = Math.max(8 * 60 * 1000, baseMs + jitterMs);
  pollState.nextPollAt = new Date(Date.now() + waitMs).toISOString();
  setTimeout(async () => {
    try {
      const cur = loadSettings(cfg);
      if (cur.commentMode !== 'off' || cur.dmMode !== 'off') {
        const res = await pollCommunityOnce();
        if (res.added || res.sent) log(`[poll] 巡检完成: 新增 ${res.added} 条, 自动回复 ${res.sent} 条 (监控自有稿件 ${res.watchedVideos || 0} 条)`);
      }
    } catch (e) {
      log(`[poll] 跳过(${e.message})`);
    } finally {
      scheduleCommunityPoll();
    }
  }, waitMs).unref();
}

server.listen(cfg.port, cfg.host, () => {
  // 重启恢复：清理残留的 uploading 状态（避免进程意外重启导致草稿永久卡死在上传中）
  try {
    const drafts = loadDrafts();
    let recovered = 0;
    for (const d of drafts) {
      if (d.status === 'uploading') {
        d.status = 'pending_review';
        d.error = '上次上传因服务重启中断，请重新发起投稿';
        d.updatedAt = new Date().toISOString();
        recovered += 1;
      }
    }
    if (recovered > 0) {
      saveDrafts(drafts);
      log(`[startup] 已恢复 ${recovered} 条残留 uploading 草稿回 pending_review`);
    }
  } catch {}
  // 重启恢复：清理 mv-queue.json 中因进程重启残留的 running 状态，防止曲目永久卡死；若已过今日 10:00 且当日未产满目标首数，自动续跑今日批次
  let recoveredQueueSongs = [];
  try {
    const q = loadQueue();
    for (const it of (q.items || [])) {
      if (it && it.status === 'running') {
        it.status = 'pending';
        it.error = '';
        it.updatedAt = new Date().toISOString();
        recoveredQueueSongs.push(it.song || it.id);
      }
    }
    if (recoveredQueueSongs.length > 0) {
      saveQueue(q);
      log(`[startup] ♻️ 已恢复 ${recoveredQueueSongs.length} 首因服务重启中断的制作中曲目回 pending: ${recoveredQueueSongs.map((s) => `《${s}》`).join('、')}`);
    }
  } catch {}

  log(`B 站创作者中心已监听 http://${cfg.host}:${cfg.port}/ | studioDir=${STUDIO_DIR}`);
  scheduleCommunityPoll();

  setTimeout(() => {
    try {
      const q = loadQueue();
      if (!q.enabled) return;
      const bjNow = new Date(Date.now() + 8 * 3600 * 1000);
      const hhmm = bjNow.toISOString().slice(11, 16);
      const sched = /^\d{2}:\d{2}$/.test(String(q.scheduleTime || '')) ? String(q.scheduleTime) : '10:00';
      if (hhmm < sched || hhmm >= '22:00') return;
      const today = todayBeijing();
      const ds = q.dailyStats?.date === today ? q.dailyStats : { date: today, produced: 0, attempts: 0, failed: 0 };
      const target = Math.max(1, Number(q.dailyProduceTarget) || 2);
      const maxAttempts = Math.max(target, Number(q.maxDailyAttempts) || 4);
      const maxReserve = Math.max(target, Number(q.maxReserveCount) || 10);
      const queuedNow = countQueuedPublishDrafts();
      if (queuedNow >= maxReserve || ds.produced >= target || ds.attempts >= maxAttempts) return;
      log(`[startup] 🔄 检测到今日(${today})自动出片未完成 (${ds.produced}/${target} 首${recoveredQueueSongs.length ? `，刚恢复中断曲目` : ''})，自动续跑每日批次…`);
      runDailyAutonomousBatch({ force: false }).catch((e) => log(`[startup] 自动续跑跳过(${e?.message || e})`));
    } catch (e) {
      log(`[startup] 自动续跑检查跳过(${e?.message || e})`);
    }
  }, 6000).unref();
});
