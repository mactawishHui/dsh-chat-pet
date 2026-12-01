#!/usr/bin/env node
/**
 * bili-daily-mv.mjs — 每日定时自动制作 1 首完整版 MV，自动 F0 音质自检通过后上传至 B 站定时发布队列（默认 18:00 放出）
 *
 * 触发方式：
 *   - systemd timer（默认每天 18:00 Asia/Beijing 执行：当天定时稿件 18:00 放出的同时开始创作明天这一首，当晚 ~18:30 即可在管理后台与 B 站后台审核）
 *   - 或手工执行：node /opt/qq-cover/bili-daily-mv.mjs [--force] [--no-schedule]
 *
 * 安全护栏：
 *   1. 检查磁盘剩余空间 >= minFreeDiskMb（默认 3 GB），不足自动跳过防撑爆服务器；
 *   2. 读取 /opt/qq-bridge/state/bili-studio/mv-queue.json，检查 enabled===true 且当日尚未执行（--force 可忽略）；
 *   3. 调用本机 127.0.0.1:3380 /api/bili/queue/run-next 启动 studio_mv 高保真全曲制作任务；
 *   4. 若开启 autoScheduleDaily（默认 true）：制片完成且通过自动音质自检（无严重八度跳频/卡顿）后，
 *      自动通过 B 站官方定时发布（--dtime 下一空闲日期的 18:00 CST）上传，白天提前转码过审，
 *      主人随时可在 B 站创作中心 → 内容管理 → 稿件管理 → 定时发布 预览或取消；
 *      若质检未通过则严格拦截留在本地草稿箱，绝不把瑕疵音频传上 B 站！
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const STATE_DIR = process.env.QQ_BRIDGE_STATE_DIR || '/opt/qq-bridge/state';
const STUDIO_DIR = process.env.BILI_STUDIO_DIR || path.join(STATE_DIR, 'bili-studio');
const QUEUE_FILE = path.join(STUDIO_DIR, 'mv-queue.json');
const DRAFTS_FILE = path.join(STUDIO_DIR, 'drafts.json');
const CONSOLE_TOKEN_PATH = process.env.CONSOLE_TOKEN_PATH || path.join(STATE_DIR, 'console-token');
const STUDIO_BASE = (process.env.BILI_STUDIO_URL || 'http://127.0.0.1:3380').replace(/\/+$/, '');

function countReadyStorybookReserve() {
  const drafts = readJson(DRAFTS_FILE, []);
  if (!Array.isArray(drafts)) return 0;
  return drafts.filter((d) =>
    ['audio_review', 'pending_review', 'scheduled'].includes(d?.status)
    && (d?.status === 'audio_review' || d?.meta?.theme === 'storybook' || String(d?.assets?.video || '').includes('-storybook.mp4'))
  ).length;
}

function getFreeDiskMb(targetDir) {
  try {
    const out = execFileSync('df', ['-Pm', targetDir], { encoding: 'utf8', timeout: 5000 });
    const lines = out.trim().split(/\r?\n/);
    if (lines.length < 2) return 999999;
    const cols = lines[1].trim().split(/\s+/);
    const avail = Number(cols[3]);
    return Number.isFinite(avail) ? avail : 999999;
  } catch {
    return 999999;
  }
}

function readText(p) {
  try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; }
}

function readJson(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

async function main() {
  const force = process.argv.includes('--force');
  const noSchedule = process.argv.includes('--no-schedule');
  const q = readJson(QUEUE_FILE, { enabled: false, autoScheduleDaily: true, minFreeDiskMb: 3072, items: [] });

  if (!force && !q.enabled) {
    console.log('[bili-daily-mv] 每日定时出片开关已关闭 (enabled=false)，本次跳过。');
    return;
  }

  const minMb = Math.max(1024, Number(q.minFreeDiskMb) || 3072);
  const freeMb = getFreeDiskMb(STUDIO_DIR);
  if (freeMb < minMb) {
    console.error(`[bili-daily-mv] 磁盘剩余空间不足 (${freeMb} MB < ${minMb} MB)，跳过今日制片以防撑爆磁盘。`);
    process.exit(0);
  }

  // 常备库存兜底策略（默认 targetReserveCount=3）：只要待审+定时中的现代绘本 MV 存货不足 3 首，就自动补做 1 首入库兜底！
  const targetReserve = Math.max(1, Number(q.targetReserveCount) || 3);
  const readyReserve = countReadyStorybookReserve();
  const needTopUp = readyReserve < targetReserve;
  if (!force && !needTopUp) {
    console.log(`[bili-daily-mv] ✅ 当前常备绘本 MV 库存已满 (${readyReserve}/${targetReserve} 首待审或定时中)，本次跳过补库。`);
    return;
  }

  const token = readText(CONSOLE_TOKEN_PATH);
  const headers = { 'content-type': 'application/json' };
  if (token) headers['x-console-token'] = token;

  const autoSchedule = !noSchedule && q.autoScheduleDaily === true;
  const audioOnly = q.audioFirst !== false;
  const res = await fetch(`${STUDIO_BASE}/api/bili/queue/run-next`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ force: Boolean(force || needTopUp), autoSchedule, audioOnly }),
    signal: AbortSignal.timeout(20000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.ok) {
    console.error(`[bili-daily-mv] 触发失败 HTTP ${res.status}:`, data?.error || JSON.stringify(data));
    process.exit(1);
  }

  if (data.skipped) {
    console.log(`[bili-daily-mv] 已跳过: ${data.reason}`);
    return;
  }

  const modeDesc = autoSchedule
    ? '制片+质检通过后自动上传 B 站定时发布(18:00)'
    : '仅存本地草稿箱';
  console.log(
    `[bili-daily-mv] ✅ 已启动今日定时 MV 制片（${modeDesc}）: 《${data.item?.song}》(${data.item?.artist || '原唱自动识别'}) | job=${data.job?.id} | freeDisk=${freeMb}MB`
  );
}

main().catch((err) => {
  console.error('[bili-daily-mv] ERROR:', err?.message || err);
  process.exit(1);
});
