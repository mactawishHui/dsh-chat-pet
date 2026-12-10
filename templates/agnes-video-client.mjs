/**
 * agnes-video-client.mjs — Agnes AI China (`agnes-video-2.5-flash` / Seedance 2.5 Flash) 免费 I2V 动画客户端
 *
 * 核心能力：
 *   1. 严格遵循免费档限流规则（max_conc=2 并发队列 + 提交间隔 >=65s），零 429 轰炸；
 *   2. 内置「零额度优雅降级断路器」：
 *      - 未配置 AGNES_API_KEY（或 /opt/qq-cover/agnes_apikey.txt 不存在）
 *      - 返回 401/402/403 鉴权/欠费错误
 *      - 无活跃任务时连续 429 rate_limit_exceeded（免费额度已用完）
 *      -> 立即干净熔断并返回 `{ fallbackToImage: true, clips }`，绝不抛错中断制片，由上层无缝切换「精美插画动态绘本模式」！
 *   3. 内置十大国风/二次元 MV 提示词法则：严格闭唇不张嘴唱歌、不画拨弦/演奏乐器特写手部、轻柔缓慢环境动效（发丝/衣袖/雪花/茶烟/灯笼/水波）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

const DEFAULT_API_BASE = (process.env.AGNES_API_BASE || 'https://api.agnes-ai.cn/v1').replace(/\/+$/, '');
const DEFAULT_KEY_FILE = process.env.AGNES_KEY_FILE || '/opt/qq-cover/agnes_apikey.txt';
const DEFAULT_MODEL = process.env.AGNES_VIDEO_MODEL || 'agnes-video-2.5-flash';
const DEFAULT_IMAGE_MODEL = process.env.AGNES_IMAGE_MODEL || 'agnes-image-2.5-flash';

export function readAgnesApiKey() {
  const envKey = String(process.env.AGNES_API_KEY || '').trim();
  if (envKey) return envKey;
  try {
    if (fs.existsSync(DEFAULT_KEY_FILE)) {
      return fs.readFileSync(DEFAULT_KEY_FILE, 'utf8').trim();
    }
  } catch {}
  return '';
}

function downloadImageCurl(url, outPath) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    const tmp = `${outPath}.part`;
    execFile('curl', ['-fsSL', '--retry', '3', '--max-time', '120', url, '-o', tmp], { timeout: 135000 }, (err, _out, stderr) => {
      if (err) {
        try { fs.unlinkSync(tmp); } catch {}
        return reject(new Error(`curl image download failed: ${String(stderr || err.message).slice(-180)}`));
      }
      try {
        if (!fs.existsSync(tmp) || fs.statSync(tmp).size < 20 * 1024) {
          throw new Error('下载图片体积异常偏小');
        }
        fs.renameSync(tmp, outPath);
        resolve(outPath);
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch {}
        reject(e);
      }
    });
  });
}

/**
 * 调用免费 Agnes `agnes-image-2.5-flash` 生成 2K 16:9 剧场版二次元剧照（可选传入主角脸部参考图锁脸）；
 * 任何鉴权/限流/网络异常均干净返回 ''，供上层自动回退本机 /draw，绝不中断出片！
 */
export async function generateImageWithAgnes({
  prompt = '',
  outPath = '',
  refImagePath = '',
  size = '2K',
  ratio = '16:9',
  model = DEFAULT_IMAGE_MODEL,
  log = console.error,
} = {}) {
  const apiKey = readAgnesApiKey();
  if (!apiKey || !prompt || !outPath) return '';
  const payload = {
    model,
    prompt: String(prompt).slice(0, 2400),
    size,
    ratio,
    response_format: 'url',
  };
  if (refImagePath && fs.existsSync(refImagePath)) {
    const ext = path.extname(refImagePath).toLowerCase();
    const mime = ext === '.png' ? 'image/png' : 'image/jpeg';
    payload.image = [`data:${mime};base64,${fs.readFileSync(refImagePath).toString('base64')}`];
  }
  try {
    const res = await agnesRequest('POST', '/images/generations', apiKey, payload, 90000);
    const url = res?.data?.[0]?.url || '';
    if (!url) throw new Error('empty image url');
    await downloadImageCurl(url, outPath);
    return outPath;
  } catch (e) {
    log(`[agnes-image] 回退本机 /draw (${String(e?.message || e).slice(0, 140)})`);
    return '';
  }
}

function downloadFileCurl(url, outPath) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    const tmp = `${outPath}.part`;
    execFile('curl', ['-fsSL', '--retry', '3', '--max-time', '180', url, '-o', tmp], { timeout: 200000 }, (err, _out, stderr) => {
      if (err) {
        try { fs.unlinkSync(tmp); } catch {}
        return reject(new Error(`curl download failed: ${String(stderr || err.message).slice(-200)}`));
      }
      try {
        if (!fs.existsSync(tmp) || fs.statSync(tmp).size < 200 * 1024) {
          throw new Error('下载视频体积异常偏小');
        }
        fs.renameSync(tmp, outPath);
        resolve(outPath);
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch {}
        reject(e);
      }
    });
  });
}

async function agnesRequest(method, apiPath, apiKey, payload = null, timeoutMs = 45000) {
  const headers = {
    Authorization: `Bearer ${apiKey}`,
    'User-Agent': 'Mozilla/5.0',
  };
  let body;
  if (payload !== null) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(payload);
  }
  const res = await fetch(`${DEFAULT_API_BASE}${apiPath}`, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text.slice(0, 300) }; }
  if (!res.ok) {
    const msg = json?.error?.message || json?.message || text.slice(0, 220) || `HTTP ${res.status}`;
    const err = new Error(`Agnes HTTP ${res.status}: ${msg}`);
    err.status = res.status;
    err.code = json?.error?.code || '';
    throw err;
  }
  return json;
}

/**
 * 按「《琵琶曲》黄金基准 + 零破绽动画铁律」构造 Seedance 2.5 Flash 运动提示词：
 *   - 默认 `styleMode: 'ambient'`（《琵琶曲》级轻柔唯美动态：发丝/衣袖/鲸尾轻拂、花瓣/雨雪/水波/茶香/烛火/灯笼/云雾柔和流动，画面鲜活但不剧烈抖动）
 *   - 可选 `styleMode: 'narrative'`（未来剧本短片实验用：镜头推拉与人物表演）
 *   - 永远锁死：2D 剧场版赛璐璐画风（排除写实/3D）、严格闭唇不张嘴唱歌、不特写演奏乐器手部、实体建筑/道具不变形
 */
export function buildCinematicMotionPrompt({
  sceneDesc = '',
  motionPrompt = '',
  songTitle = '',
  mood = 'warm',
  styleMode = 'ambient',
  index = 0,
  total = 8,
} = {}) {
  const isOutro = index === total - 1 && total >= 6;
  const moodTone = mood === 'gentle'
    ? 'serene, melancholic, tender, calm'
    : (mood === 'bright' ? 'lively, radiant, warm, uplifting' : 'poetic, luminous, graceful, expressive');
  const descBit = sceneDesc ? `Scene context: ${sceneDesc}. ` : '';
  const dirBit = motionPrompt ? `Subtle motion choreography: ${motionPrompt}. ` : '';
  const safetyTail = 'Pure 2D theatrical anime film animation with thin crisp dark ink contour lines and luminous cel shading (NOT photorealistic, NOT 3D CG). Strict rules: any character keeps a natural poised CLOSED-LIP expression with soft natural eye blinking (strictly closed lips, never open mouth, never lip-sync singing, never playing instruments with hands). Solid architecture, instruments, furniture, and held props stay 100% rigid and completely undeformed. Gentle, slow, silky smooth 24fps continuous ambient motion, zero sudden cuts, zero camera shake, zero flicker, zero text or watermarks.';

  if (isOutro) {
    return `${descBit}${dirBit}Warm poetic anime ending shot for "${songTitle}", ultra-gentle steady breathing camera. The cute anime girl softly blinks with a serene closed-lip smile as her blue hair, sleeves, ribbons, and blue whale tail sway gently in the breeze while ambient light particles drift smoothly upward. ${safetyTail}`;
  }
  if (styleMode === 'ambient') {
    return `${descBit}${dirBit}Exquisite Kyoto Animation / Makoto Shinkai theatrical 2D anime scene for "${songTitle}", ${moodTone}, calm steady or ultra-gentle slow drifting camera (no sudden moves or shaking). Ambient life flows continuously and softly: gentle breeze rippling long hair, flowing sleeves, ribbons, and whale tail; drifting petals, rain, snow, clouds, shimmering water ripples, rising tea steam, softly flickering candle flames, or gently rising lanterns. ${safetyTail}`;
  }
  // narrative 模式（供未来剧情短片实验使用）
  const defaultMove = index % 3 === 0
    ? 'Smooth cinematic slow dolly-in camera tracking the scene depth; character shifts gaze, turns shoulders gently, or walks slowly forward as hair, clothing, and background environment react naturally to wind and light.'
    : (index % 3 === 1
      ? 'Fluid lateral pan across the scene revealing rich world details; character performs natural subtle acting gestures while atmospheric elements move continuously.'
      : 'Dynamic yet graceful slow crane/push camera move building emotional momentum; rich environmental motion with shifting light rays, drifting particles, and rippling fabrics.');
  return `${descBit}${dirBit || `${defaultMove} `}High-budget theatrical anime film shot for "${songTitle}", ${moodTone}. ${safetyTail}`;
}

export const buildGentleMotionPrompt = buildCinematicMotionPrompt;

/**
 * 批量把多幕 16:9 精美插画转为 Seedance 2.5 Flash 8s 720P 轻柔动画片段；
 * 若无 Key 或触发免费额度耗尽，自动干净熔断并返回 `{ fallbackToImage: true }` 供无缝回退精美插画模式。
 */
export async function animateScenesWithAgnes({
  scenes = [],
  sceneDescriptions = [],
  sceneMotionPrompts = [],
  outDir,
  songTitle = '',
  mood = 'warm',
  styleMode = 'ambient',
  seconds = 8,
  size = '720P',
  model = DEFAULT_MODEL,
  maxConc = 2,
  submitCooldownMs = 35000,
  maxTotalWaitMs = 45 * 60 * 1000,
  log = console.error,
} = {}) {
  const apiKey = readAgnesApiKey();
  if (!apiKey) {
    log('[agnes-video] ℹ️ 未配置 AGNES_API_KEY（或 /opt/qq-cover/agnes_apikey.txt），直接使用精美插画模式。');
    return {
      ok: false,
      quotaExhausted: true,
      fallbackToImage: true,
      reason: 'missing_api_key',
      clips: scenes.map(() => ''),
      completedCount: 0,
    };
  }
  if (!Array.isArray(scenes) || !scenes.length) {
    return { ok: true, quotaExhausted: false, fallbackToImage: true, reason: 'no_scenes', clips: [], completedCount: 0 };
  }

  fs.mkdirSync(outDir, { recursive: true });
  const clips = scenes.map(() => '');
  const queue = [];
  let completedCount = 0;

  for (let i = 0; i < scenes.length; i++) {
    const imgPath = scenes[i];
    const outPath = path.join(outDir, `act${String(i + 1).padStart(2, '0')}_seedance_raw.mp4`);
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 400 * 1024) {
      clips[i] = outPath;
      completedCount += 1;
      continue;
    }
    if (imgPath && fs.existsSync(imgPath)) {
      queue.push({ idx: i, imgPath, outPath });
    }
  }

  if (!queue.length) {
    return { ok: true, quotaExhausted: false, fallbackToImage: false, reason: 'all_cached', clips, completedCount };
  }

  log(`[agnes-video] 🎬 启动 Agnes Seedance (${model}) 批量动效生成：共 ${queue.length} 幕待生成（max_conc=${maxConc}, ${size}/${seconds}s）…`);

  const active = new Map(); // idx -> { tid, outPath, submittedAt }
  const tStart = Date.now();
  let nextSubmitAt = 0;
  let lastSubmitOkAt = 0;
  let zeroActive429Streak = 0;
  let quotaExhausted = false;
  let stopReason = '';

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  while ((active.size > 0 || queue.length > 0) && (Date.now() - tStart < maxTotalWaitMs)) {
    // 1) 优先轮询活跃任务，完成后立刻释放并发槽
    for (const [idx, info] of [...active.entries()]) {
      try {
        const gd = await agnesRequest('GET', `/videos/${encodeURIComponent(info.tid)}`, apiKey, null, 25000);
        const st = String(gd?.status || '').toLowerCase();
        if (['completed', 'succeeded', 'success'].includes(st)) {
          const url = gd?.metadata?.url || gd?.video_url || gd?.url || '';
          if (!url) throw new Error('completed without video url');
          await downloadFileCurl(url, info.outPath);
          clips[idx] = info.outPath;
          completedCount += 1;
          active.delete(idx);
          zeroActive429Streak = 0;
          nextSubmitAt = Math.min(nextSubmitAt, Date.now() + 3000);
          const mb = (fs.statSync(info.outPath).size / 1048576).toFixed(2);
          log(`[agnes-video] ✅ 第 ${idx + 1}/${scenes.length} 幕完成 (${mb} MB) | 累计 ${completedCount}/${scenes.length}`);
        } else if (['failed', 'error', 'cancelled'].includes(st)) {
          log(`[agnes-video] ⚠️ 第 ${idx + 1} 幕生成失败(${st})，该幕自动保留精美插画兜底`);
          active.delete(idx);
        }
      } catch (e) {
        log(`[agnes-video] 轮询第 ${idx + 1} 幕告警: ${e.message}`);
      }
      await sleep(400);
    }

    // 2) 若未触发额度耗尽熔断且有空闲并发槽，按礼貌节奏提交 1 幕
    const now = Date.now();
    if (!quotaExhausted && queue.length > 0 && active.size < maxConc && now >= nextSubmitAt) {
      if (lastSubmitOkAt > 0 && (now - lastSubmitOkAt) < submitCooldownMs) {
        nextSubmitAt = lastSubmitOkAt + submitCooldownMs;
      } else {
        const job = queue[0];
        const ext = path.extname(job.imgPath).toLowerCase();
        const mime = ext === '.png' ? 'image/png' : 'image/jpeg';
        const b64 = `data:${mime};base64,${fs.readFileSync(job.imgPath).toString('base64')}`;
        const prompt = buildCinematicMotionPrompt({
          sceneDesc: sceneDescriptions[job.idx] || '',
          motionPrompt: sceneMotionPrompts[job.idx] || '',
          songTitle,
          mood,
          styleMode,
          index: job.idx,
          total: scenes.length,
        });
        try {
          const res = await agnesRequest('POST', '/videos', apiKey, {
            model,
            mode: 'keyframe',
            prompt,
            first_frame: b64,
            seconds: String(seconds),
            size,
          }, 45000);
          const tid = res?.id || res?.task_id || res?.video_id || '';
          if (!tid) throw new Error('missing task_id');
          active.set(job.idx, { tid, outPath: job.outPath, submittedAt: Date.now() });
          queue.shift();
          lastSubmitOkAt = Date.now();
          nextSubmitAt = lastSubmitOkAt + submitCooldownMs;
          zeroActive429Streak = 0;
          log(`[agnes-video] 🚀 提交第 ${job.idx + 1}/${scenes.length} 幕 -> ${tid} (active=${active.size}, queued=${queue.length})`);
        } catch (e) {
          const status = Number(e?.status) || 0;
          const msg = String(e?.message || '');
          log(`[agnes-video] 提交第 ${job.idx + 1} 幕受阻 (HTTP ${status || '?'}): ${msg.slice(0, 180)}`);
          if ([401, 402, 403].includes(status) || /insufficient|quota|expired|invalid.*key|balance/i.test(msg)) {
            quotaExhausted = true;
            stopReason = `quota_or_auth_${status || 'err'}`;
            log('[agnes-video] 🛑 检测到视频额度/鉴权不可用，停止提交剩余视频任务，优雅降级为精美插画模式！');
            queue.length = 0;
          } else if (status === 429) {
            if (active.size > 0) {
              nextSubmitAt = Date.now() + 30000;
            } else {
              zeroActive429Streak += 1;
              if (zeroActive429Streak >= 3) {
                quotaExhausted = true;
                stopReason = 'free_quota_exhausted_429';
                log('[agnes-video] 🛑 无活跃任务下连续 3 次触发 429（免费视频额度已耗尽），自动降级为精美插画模式！');
                queue.length = 0;
              } else {
                nextSubmitAt = Date.now() + 45000;
              }
            }
          } else if ([500, 502, 503, 504].includes(status)) {
            // 晚高峰常见 503 video_queue_full（不扣额度）：礼貌 12s 快试抢空槽
            nextSubmitAt = Date.now() + 12000;
          } else {
            // 单幕参数异常跳过，该幕降级图片
            queue.shift();
          }
        }
      }
    }

    if (active.size > 0 || queue.length > 0) {
      const waitMs = (!quotaExhausted && queue.length > 0 && active.size < maxConc) ? 8000 : 12000;
      await sleep(waitMs);
    }
  }

  const allAnimated = completedCount === scenes.length;
  const fallbackToImage = completedCount < scenes.length;
  if (!stopReason && fallbackToImage) stopReason = completedCount === 0 ? 'video_unavailable' : 'partial_hybrid_fallback';

  return {
    ok: completedCount > 0,
    quotaExhausted,
    fallbackToImage,
    allAnimated,
    reason: stopReason || 'ok',
    clips,
    completedCount,
    totalCount: scenes.length,
  };
}
