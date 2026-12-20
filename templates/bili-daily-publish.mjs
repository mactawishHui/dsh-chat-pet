#!/usr/bin/env node
/**
 * bili-daily-publish.mjs — 每日 18:00 Asia/Beijing 从本地 queued_publish 待发队列自动发布 1 首 MV 到 B 站
 *
 * 规则：
 *   - 严格 FIFO 按入队顺序每天放出 1 首（主人未在 QQ 回复不通过即默认通过）；
 *   - 全程静默发布，不发多余成功通知；
 *   - 仅当队列已空（今天无歌可发，或刚发完后余量为 0 导致明天无备播）时，发送唯一允许的断粮提醒到主人 QQ。
 */

import fs from 'node:fs';
import path from 'node:path';

const STATE_DIR = process.env.QQ_BRIDGE_STATE_DIR || '/opt/qq-bridge/state';
const CONSOLE_TOKEN_PATH = process.env.CONSOLE_TOKEN_PATH || path.join(STATE_DIR, 'console-token');
const STUDIO_BASE = (process.env.BILI_STUDIO_URL || 'http://127.0.0.1:3380').replace(/\/+$/, '');

function readText(p) {
  try { return fs.readFileSync(p, 'utf8').trim(); } catch { return ''; }
}

async function main() {
  const force = process.argv.includes('--force');
  const token = readText(CONSOLE_TOKEN_PATH);
  const headers = { 'content-type': 'application/json' };
  if (token) headers['x-console-token'] = token;

  const res = await fetch(`${STUDIO_BASE}/api/bili/publish-queue/run-daily`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ force }),
    signal: AbortSignal.timeout(300000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.ok) {
    console.error(`[bili-daily-publish] 执行失败 HTTP ${res.status}:`, data?.error || JSON.stringify(data));
    process.exit(1);
  }
  if (data.skipped) {
    console.log(`[bili-daily-publish] 已跳过: ${data.reason} (remainingQueued=${data.remainingQueued ?? '?'})`);
    return;
  }
  if (data.empty) {
    console.log('[bili-daily-publish] ⚠️ 待发队列为空，已发送断粮提醒到主人 QQ。');
    return;
  }
  console.log(
    `[bili-daily-publish] ✅ 18:00 自动发布完成: 《${data.song}》(${data.bvid || '处理中'}) | 剩余待发=${data.remainingQueued ?? 0} 首`
  );
}

main().catch((err) => {
  console.error('[bili-daily-publish] ERROR:', err?.message || err);
  process.exit(1);
});
