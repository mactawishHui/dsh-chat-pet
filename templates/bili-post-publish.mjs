#!/usr/bin/env node
/**
 * bili-post-publish.mjs — B 站定时发布收尾任务（每日 18:10 / 18:25 Asia/Beijing 自动执行）
 *
 * 职责：
 *   1. 检查所有到点的 B 站定时发布稿件（status === 'scheduled' 且 scheduledPublishAt <= now）；
 *   2. 若稿件已正式放出（开放浏览）：自动更新为 published、发布并置顶首评、回到原点歌评论下通知点歌粉丝交作业；
 *   3. 若主人在 18:00 前已在 B 站创作中心手动删稿/取消定时：自动标记 cancelled_by_user 并干净跳过，绝不报错刷屏；
 *   4. 若仍在转码/释放延迟中：保留 scheduled 状态，等待 18:25 第二次重试或社区巡检兜底。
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
  const token = readText(CONSOLE_TOKEN_PATH);
  const headers = { 'content-type': 'application/json' };
  if (token) headers['x-console-token'] = token;

  const res = await fetch(`${STUDIO_BASE}/api/bili/scheduled/finalize`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(60000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.ok) {
    console.error(`[bili-post-publish] 收尾失败 HTTP ${res.status}:`, data?.error || JSON.stringify(data));
    process.exit(1);
  }
  console.log(
    `[bili-post-publish] ✅ 定时发布收尾检查完成: checked=${data.checked || 0}, finalized=${data.finalized || 0}, cancelled=${data.cancelled || 0}, pending=${data.pending || 0}`
  );
  if (Array.isArray(data.details) && data.details.length) {
    for (const d of data.details) {
      console.log(`  - ${d.bvid} (${d.title || ''}): ${d.action}${d.note ? ` (${d.note})` : ''}`);
    }
  }
}

main().catch((err) => {
  console.error('[bili-post-publish] ERROR:', err?.message || err);
  process.exit(1);
});
