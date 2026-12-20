#!/usr/bin/env node
/**
 * bili-daily-mv.mjs — 每日无人值守自动制作 2 首完整 1080p MV 并入待发队列（默认每天 10:00 Asia/Beijing 触发）
 *
 * 工作流：
 *   1. 检查磁盘剩余空间 >= minFreeDiskMb（默认 3 GB），不足自动跳过防撑爆服务器；
 *   2. 读取 /opt/qq-bridge/state/bili-studio/mv-queue.json，检查 enabled===true；
 *   3. 调用本机 127.0.0.1:3380 POST /api/bili/queue/run-daily-batch：
 *      - 自动从单人女声舒适区曲库补货（严格排除戏腔/男女对唱/高风险曲目）；
 *      - 串行产出 2 首通过三重硬门禁（音频防跑调防空唱 + 字幕对齐 + VLM人物一致性）的完整 1080p MV；
 *      - 每首通过即默认进入 queued_publish 待发队列并把成片发到主人 QQ（不回复即默认通过，回复「不通过」秒移出）；
 *      - 单首质检不通过则静默丢弃并自动补试下一首，不打扰主人。
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const STATE_DIR = process.env.QQ_BRIDGE_STATE_DIR || '/opt/qq-bridge/state';
const STUDIO_DIR = process.env.BILI_STUDIO_DIR || path.join(STATE_DIR, 'bili-studio');
const QUEUE_FILE = path.join(STUDIO_DIR, 'mv-queue.json');
const CONSOLE_TOKEN_PATH = process.env.CONSOLE_TOKEN_PATH || path.join(STATE_DIR, 'console-token');
const STUDIO_BASE = (process.env.BILI_STUDIO_URL || 'http://127.0.0.1:3380').replace(/\/+$/, '');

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
  const q = readJson(QUEUE_FILE, { enabled: false, minFreeDiskMb: 3072, items: [] });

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

  const token = readText(CONSOLE_TOKEN_PATH);
  const headers = { 'content-type': 'application/json' };
  if (token) headers['x-console-token'] = token;

  const res = await fetch(`${STUDIO_BASE}/api/bili/queue/run-daily-batch`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ force }),
    signal: AbortSignal.timeout(30000),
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

  console.log(
    `[bili-daily-mv] ✅ 已启动今日无人值守双首批次（首曲）：《${data.item?.song}》(${data.item?.artist || '原唱自动识别'}) | job=${data.job?.id} | queuedNow=${data.queuedNow ?? 0} | freeDisk=${freeMb}MB`
  );
}

main().catch((err) => {
  console.error('[bili-daily-mv] ERROR:', err?.message || err);
  process.exit(1);
});
