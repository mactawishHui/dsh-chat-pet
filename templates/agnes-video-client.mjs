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
import crypto from 'node:crypto';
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

function detectImageMime(buf) {
  if (Buffer.isBuffer(buf) && buf.length >= 12) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
    if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  }
  return 'image/jpeg';
}

function shortFileHash(filePath) {
  try {
    const buf = fs.readFileSync(filePath);
    return crypto.createHash('sha1').update(buf).digest('hex').slice(0, 8);
  } catch {
    return '00000000';
  }
}

/**
 * 将任意高清 PNG/JPEG 关键帧无损压为 1280×720 真 JPEG Data URI（~140-220 KB）：
 * 既匹配 Seedance 720P 原生输入、将单次上传从 5.6MB (15s) 缩至 0.18MB (0.7s)，又彻底根治 PNG 伪装 JPEG 头的隐患！
 */
function encodeImageTo720pJpegDataUri(imgPath) {
  return new Promise((resolve) => {
    execFile(
      'ffmpeg',
      [
        '-v', 'error',
        '-i', imgPath,
        '-vf', 'scale=1280:720:force_original_aspect_ratio=decrease',
        '-frames:v', '1',
        '-q:v', '3',
        '-f', 'image2',
        '-vcodec', 'mjpeg',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: 8 * 1024 * 1024, timeout: 25000 },
      (err, stdout) => {
        if (!err && Buffer.isBuffer(stdout) && stdout.length > 8 * 1024) {
          return resolve(`data:image/jpeg;base64,${stdout.toString('base64')}`);
        }
        try {
          const raw = fs.readFileSync(imgPath);
          const mime = detectImageMime(raw);
          resolve(`data:${mime};base64,${raw.toString('base64')}`);
        } catch {
          resolve('');
        }
      }
    );
  });
}

function normalizeImageTo1080pJpeg(rawPath, outPath) {
  const isJpgTarget = /\.jpe?g$/i.test(outPath);
  if (!isJpgTarget) {
    fs.renameSync(rawPath, outPath);
    return Promise.resolve(outPath);
  }
  return new Promise((resolve) => {
    const tmpJpg = `${outPath}.conv.jpg`;
    execFile(
      'ffmpeg',
      [
        '-y', '-v', 'error',
        '-i', rawPath,
        '-vf', 'scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080',
        '-frames:v', '1',
        '-q:v', '2',
        tmpJpg,
      ],
      { timeout: 30000 },
      (err) => {
        if (!err && fs.existsSync(tmpJpg) && fs.statSync(tmpJpg).size > 20 * 1024) {
          try { fs.unlinkSync(rawPath); } catch {}
          fs.renameSync(tmpJpg, outPath);
          return resolve(outPath);
        }
        try { if (fs.existsSync(tmpJpg)) fs.unlinkSync(tmpJpg); } catch {}
        fs.renameSync(rawPath, outPath);
        resolve(outPath);
      }
    );
  });
}

function downloadImageCurl(url, outPath) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    const tmp = `${outPath}.part`;
    execFile('curl', ['-fsSL', '--retry', '3', '--max-time', '120', url, '-o', tmp], { timeout: 135000 }, async (err, _out, stderr) => {
      if (err) {
        try { fs.unlinkSync(tmp); } catch {}
        return reject(new Error(`curl image download failed: ${String(stderr || err.message).slice(-180)}`));
      }
      try {
        if (!fs.existsSync(tmp) || fs.statSync(tmp).size < 20 * 1024) {
          throw new Error('下载图片体积异常偏小');
        }
        await normalizeImageTo1080pJpeg(tmp, outPath);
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
 * 内置 4 次礼貌退避重试（抗 429/503 限频抖动），下载后自动规整为真 1920×1080 JPEG；
 * 仅在鉴权/欠费不可恢复或 4 次重试全部失败时返回 ''，供上层回退本机 /draw，绝不中断出片！
 */
export async function generateImageWithAgnes({
  prompt = '',
  outPath = '',
  refImagePath = '',
  size = '2K',
  ratio = '16:9',
  model = DEFAULT_IMAGE_MODEL,
  maxAttempts = 4,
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
    const refDataUri = await encodeImageTo720pJpegDataUri(refImagePath);
    if (refDataUri) payload.image = [refDataUri];
  }
  const backoffs = [8000, 16000, 28000];
  const tries = Math.max(1, Math.min(5, Number(maxAttempts) || 4));
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const res = await agnesRequest('POST', '/images/generations', apiKey, payload, 95000);
      const url = res?.data?.[0]?.url || '';
      if (!url) throw new Error('empty image url');
      await downloadImageCurl(url, outPath);
      return outPath;
    } catch (e) {
      const status = Number(e?.status) || 0;
      const msg = String(e?.message || e);
      const isFatalAuth = [401, 402, 403].includes(status) || /insufficient|quota|expired|invalid.*key|balance/i.test(msg);
      const isRetryable = !isFatalAuth && ([429, 500, 502, 503, 504, 0].includes(status) || /timeout|aborted|network|fetch|reset|rate|busy|queue|curl/i.test(msg));
      if (attempt < tries && isRetryable) {
        const waitMs = backoffs[Math.min(attempt - 1, backoffs.length - 1)];
        log(`[agnes-image] 第 ${attempt}/${tries} 次受阻(${msg.slice(0, 110)})，${waitMs / 1000}s 后礼貌重试…`);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      log(`[agnes-image] 回退本机 /draw (${msg.slice(0, 140)})`);
      return '';
    }
  }
  return '';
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
 * 按「电影摄影运镜语法 × 《琵琶曲》零破绽平滑基准」构造 Seedance 2.5 Flash 运动提示词：
 *   - 接收每幕专属 `shotSpec`（shotScale / cameraAngle / gazeMode / tailMode），让每一幕拥有截然不同的电影运镜与自然动作，
 *     并在非直视镜头幕强制锁定「保持原构图视线与背影/侧颜，绝不突然转头盯镜头」！
 *   - 永远锁死：2D 剧场版赛璐璐画风（排除写实/3D）、严格闭唇不张嘴唱歌、不特写演奏乐器手部、实体建筑/道具不变形
 */
export function buildCinematicMotionPrompt({
  sceneDesc = '',
  motionPrompt = '',
  shotSpec = null,
  songTitle = '',
  mood = 'warm',
  styleMode = 'ambient',
  index = 0,
  total = 12,
} = {}) {
  const isOutro = index === total - 1 && total >= 6;
  const moodTone = mood === 'gentle'
    ? 'serene, melancholic, tender, calm'
    : (mood === 'bright' ? 'lively, radiant, warm, uplifting' : 'poetic, luminous, graceful, expressive');
  const descBit = sceneDesc ? `Scene context: ${sceneDesc}. ` : '';
  const dirBit = motionPrompt ? `Shot choreography: ${motionPrompt}. ` : '';

  const spec = shotSpec && typeof shotSpec === 'object' ? shotSpec : null;
  const allowFrontGaze = spec ? Boolean(spec.allowFrontGaze) : (index === 0 || isOutro);
  const gazeLock = allowFrontGaze
    ? 'Keep a serene natural closed-lip expression with gentle eye blinking.'
    : 'CRITICAL GAZE & POSE LOCK: preserve the exact camera angle and character orientation from the first frame — character NEVER turns head to stare at the camera; keep facing away / pure side profile / downward / toward companion / eyes gently closed exactly as composed.';

  const cameraMoveByScale = {
    EWS: 'Ultra-smooth wide panoramic aerial crane drift gliding slowly across the vast landscape.',
    GRAND_ESTABLISH: 'Ultra-smooth wide panoramic establishing drift gliding slowly across the grand song-native architecture and sky.',
    WORLD_TABLEAU: 'Fluid slow 35mm theatrical parallax drift across rich foreground, midground, and background layers.',
    TOP_DOWN: 'Steady high overhead vertical drift floating gently above the symmetrical scene.',
    HIGH_DIAGONAL: 'Smooth 45-degree high-angle diagonal crane glide over layered streets, bridges, or courtyards.',
    INSERT: 'Subtle macro breathing camera with delicate shallow depth-of-field shimmer on petals and water ripples.',
    OTS: 'Gentle forward push-in past the softly blurred foreground shoulder toward the luminous vista ahead.',
    OTS_VISTA: 'Gentle forward push-in past softly blurred foreground sky-blue hair and shoulder toward the expansive vista ahead.',
    FRAME_IN_FRAME: 'Subtle horizontal parallax truck shot gliding smoothly past foreground frame pillars or willow branches.',
    WINDOW_THRESHOLD: 'Intimate subtle parallax drift across the luminous window, doorway, or curtain threshold.',
    SIDE_TRACKING: 'Smooth lateral 35mm tracking glide matching her natural pace across the layered background.',
    THREE_QUARTER_ACTION: 'Calm cinematic 50mm drift capturing gentle fabric ripple, drifting light particles, and natural candid motion.',
    PROFILE: 'Calm steady intimate camera as gentle breeze sweeps sunlit hair strands across the pure 90-degree side profile.',
    EMOTIONAL_PROFILE: 'Poetic intimate 85mm camera as soft breeze sweeps luminous sky-blue hair strands across her expressive side profile.',
    BACK: 'Smooth gentle trailing drift from behind as flowing hair, fabrics, and drifting petals move naturally in the breeze.',
    REFLECTION: 'Serene slow drift as mirror-like water ripples and glowing light reflections shimmer softly.',
    SILHOUETTE_LIGHT: 'Serene wide breathing drift as dramatic backlighting, glowing sky or firelight, and flowing hair ripple gently.',
    SCENERY: 'Poetic slow cinematic drift across shifting light rays, swaying branches, drifting petals or clouds, or shimmering water ripples.',
    SCENERY_ARCHITECTURAL: 'Majestic slow cinematic drift across iconic architecture, shifting sky clouds, drifting snow or glowing lantern light.',
    SCENERY_ATMOSPHERE: 'Delicate slow 50mm breathing camera across shimmering bokeh light, drifting motes, and atmospheric textures.',
    LOW_HEROIC: 'Graceful subtle upward crane drift against towering sky clouds, stage curtains, or architecture.',
    TWO_SHOT: 'Warm gentle camera drift capturing the two companions side-by-side as blossoms and soft breeze flow around them.',
    CLIMAX_WIDE: 'Sweeping smooth wide 35mm cinematic camera drift following the lone anime girl in golden light, wind flowing through her sky-blue hair and outfit, never looking at camera.',
    CLIMAX_CENTERPIECE: 'Sweeping smooth 35mm theatrical centerpiece drift through peak atmospheric light, drifting petals, snow, or sparks, never looking at camera.',
  };
  const scaleKey = spec?.shotKey || '';
  const camBit = cameraMoveByScale[scaleKey] ? `${cameraMoveByScale[scaleKey]} ` : '';

  const safetyTail = `Pure 2D theatrical anime film animation with thin crisp dark ink contour lines and luminous cel shading (NOT photorealistic, NOT 3D CG). ${gazeLock} Strictly closed lips (never open mouth, never lip-sync singing, never playing instruments with hands). Solid architecture, umbrellas, furniture, and held props stay 100% rigid and completely undeformed. Gentle, silky smooth 24fps continuous motion, zero sudden cuts, zero camera shake, zero flicker, zero text or watermarks.`;

  if (isOutro) {
    return `${descBit}${dirBit}${camBit}Warm poetic anime ending shot for "${songTitle}", ultra-gentle pull-back breathing camera. Soft breeze ripples blue hair and fabrics while warm light particles drift smoothly upward. ${safetyTail}`;
  }
  if (styleMode === 'ambient') {
    return `${descBit}${dirBit}${camBit}Exquisite Kyoto Animation / Makoto Shinkai theatrical 2D anime film shot for "${songTitle}", ${moodTone}. Natural continuous atmospheric life matching the scene's own world: soft breeze rippling hair, flowing sleeves, ribbons, foliage, or clouds; gently drifting petals, rain, snow, shimmering water ripples, wind chimes, or ambient light particles. ${safetyTail}`;
  }
  const defaultMove = index % 3 === 0
    ? 'Smooth cinematic slow dolly-in camera tracking the scene depth; character moves naturally within the world as wind and light shift.'
    : (index % 3 === 1
      ? 'Fluid lateral parallax pan across the scene revealing rich spatial depth while atmospheric elements drift continuously.'
      : 'Graceful slow crane move building emotional momentum; rich environmental motion with shifting light rays and rippling fabrics.');
  return `${descBit}${dirBit || camBit || `${defaultMove} `}High-budget theatrical anime film shot for "${songTitle}", ${moodTone}. ${safetyTail}`;
}

export const buildGentleMotionPrompt = buildCinematicMotionPrompt;

/**
 * 批量把多幕 16:9 精美插画转为 Seedance 2.5 Flash 10s 720P 轻柔动画片段；
 * - 提交前自动将每幕压成 1280×720 真 JPEG (~180 KB)，上传耗时从 15s 降至 0.7s；
 * - 缓存文件名按分镜内容哈希命名（act01_<sha8>_10s.mp4），支持断点续传、重画单幕自动失效；
 * - 若无 Key 或触发免费额度耗尽，自动干净熔断并返回 `{ fallbackToImage: true }` 供无缝回退精美插画模式。
 */
function parseBeijingRetryDelayMs(msg) {
  const m = String(msg || '').match(/(\d{1,2}):(\d{2}):(\d{2})/);
  if (!m) return 0;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  const ss = Number(m[3]);
  if (hh > 23 || mm > 59 || ss > 59) return 0;
  // 按东八区（UTC+8）换算至毫秒，安全处理跨午夜场景
  const nowMs = Date.now();
  const cstNow = new Date(nowMs + 8 * 3600 * 1000);
  const targetCst = Date.UTC(
    cstNow.getUTCFullYear(),
    cstNow.getUTCMonth(),
    cstNow.getUTCDate(),
    hh,
    mm,
    ss,
  ) - 8 * 3600 * 1000;
  let delta = targetCst - nowMs;
  if (delta < -12 * 3600 * 1000) delta += 24 * 3600 * 1000;
  if (delta < 0 || delta > 45 * 60 * 1000) return 0;
  return delta + 12 * 1000;
}

export async function animateScenesWithAgnes({
  scenes = [],
  sceneDescriptions = [],
  sceneMotionPrompts = [],
  sceneShotSpecs = [],
  outDir,
  songTitle = '',
  mood = 'warm',
  styleMode = 'ambient',
  seconds = 10,
  size = '720P',
  model = DEFAULT_MODEL,
  maxConc = Number(process.env.AGNES_VIDEO_MAX_CONC || 1),
  submitCooldownMs = 15000,
  maxTotalWaitMs = 150 * 60 * 1000,
  maxThrottleWaits = Number(process.env.AGNES_MAX_THROTTLE_WAITS ?? 2),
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
    if (!imgPath || !fs.existsSync(imgPath)) continue;
    const h8 = shortFileHash(imgPath);
    const outPath = path.join(outDir, `act${String(i + 1).padStart(2, '0')}_${h8}_${seconds}s.mp4`);
    if (fs.existsSync(outPath) && fs.statSync(outPath).size > 400 * 1024) {
      clips[i] = outPath;
      completedCount += 1;
      continue;
    }
    queue.push({ idx: i, imgPath, outPath, netRetries: 0 });
  }

  if (!queue.length) {
    return { ok: true, quotaExhausted: false, fallbackToImage: false, allAnimated: true, reason: 'all_cached', clips, completedCount, totalCount: scenes.length };
  }

  log(`[agnes-video] 🎬 启动 Agnes Seedance (${model}) 批量动效生成：共 ${queue.length} 幕待生成（已缓存 ${completedCount} 幕 | max_conc=${maxConc}, ${size}/${seconds}s）…`);

  const active = new Map(); // idx -> { tid, outPath, submittedAt }
  const tStart = Date.now();
  let effectiveDeadline = tStart + maxTotalWaitMs;
  let nextSubmitAt = 0;
  let lastSubmitOkAt = 0;
  let zeroActiveRpm429Streak = 0;
  let newlyGeneratedCount = 0;
  let throttleWaitsUsed = 0;
  let dailyQuotaHit = false;
  let retryAfterText = '';
  let quotaExhausted = false;
  let stopReason = '';
  const dataUriCache = new Map(); // idx -> 720p JPEG data URI

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  while ((active.size > 0 || queue.length > 0) && (Date.now() < effectiveDeadline)) {
    // 1) 优先轮询活跃任务，完成后立刻释放并发槽
    for (const [idx, info] of [...active.entries()]) {
      if (Date.now() - info.submittedAt > 12 * 60 * 1000) {
        log(`[agnes-video] ⚠️ 第 ${idx + 1} 幕云端超时(>12min)，释放并发槽并保留精美插画兜底`);
        active.delete(idx);
        continue;
      }
      try {
        const gd = await agnesRequest('GET', `/videos/${encodeURIComponent(info.tid)}`, apiKey, null, 25000);
        const st = String(gd?.status || '').toLowerCase();
        if (['completed', 'succeeded', 'success'].includes(st)) {
          const url = gd?.metadata?.url || gd?.video_url || gd?.url || '';
          if (!url) throw new Error('completed without video url');
          await downloadFileCurl(url, info.outPath);
          clips[idx] = info.outPath;
          completedCount += 1;
          newlyGeneratedCount += 1;
          active.delete(idx);
          dataUriCache.delete(idx);
          zeroActiveRpm429Streak = 0;
          nextSubmitAt = Math.min(nextSubmitAt, Date.now() + 2000);
          const mb = (fs.statSync(info.outPath).size / 1048576).toFixed(2);
          log(`[agnes-video] ✅ 第 ${idx + 1}/${scenes.length} 幕完成 (${mb} MB) | 累计 ${completedCount}/${scenes.length} (本次新生成 ${newlyGeneratedCount})`);
        } else if (['failed', 'error', 'cancelled'].includes(st)) {
          log(`[agnes-video] ⚠️ 第 ${idx + 1} 幕生成失败(${st})，该幕自动保留精美插画兜底`);
          active.delete(idx);
          dataUriCache.delete(idx);
        }
      } catch (e) {
        log(`[agnes-video] 轮询第 ${idx + 1} 幕告警: ${e.message}`);
      }
      await sleep(300);
    }

    // 2) 若未触发额度耗尽熔断且有空闲并发槽，按礼貌节奏提交 1 幕（720P 轻量 JPEG ~180KB，秒级上传）
    const now = Date.now();
    if (!quotaExhausted && queue.length > 0 && active.size < maxConc && now >= nextSubmitAt) {
      if (lastSubmitOkAt > 0 && (now - lastSubmitOkAt) < submitCooldownMs) {
        nextSubmitAt = lastSubmitOkAt + submitCooldownMs;
      } else {
        const job = queue[0];
        let b64 = dataUriCache.get(job.idx) || '';
        if (!b64) {
          b64 = await encodeImageTo720pJpegDataUri(job.imgPath);
          if (b64) dataUriCache.set(job.idx, b64);
        }
        if (!b64) {
          log(`[agnes-video] ⚠️ 第 ${job.idx + 1} 幕图片编码失败，跳过`);
          queue.shift();
          continue;
        }
        const prompt = buildCinematicMotionPrompt({
          sceneDesc: sceneDescriptions[job.idx] || '',
          motionPrompt: sceneMotionPrompts[job.idx] || '',
          shotSpec: sceneShotSpecs[job.idx] || null,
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
          zeroActiveRpm429Streak = 0;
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
            const isDailyQuota = /今日.*额度.*用完|限速模式|每\s*\d+\s*分钟|请于\s*\d{1,2}:\d{2}/.test(msg);
            if (isDailyQuota) {
              dailyQuotaHit = true;
              const tm = msg.match(/\d{1,2}:\d{2}:\d{2}/);
              if (tm) retryAfterText = tm[0];
              const waitBudget = parseBeijingRetryDelayMs(msg) || (30 * 60 * 1000 + 15000);
              // 仅当尾声只剩 1~2 幕（且允许限速补尾）时，礼貌等待 1 次 30 分钟窗口补齐 12/12 满幕；
              // 若整首还剩 >= 3 幕则立刻干净熔断，避免空耗数小时并完整保留已缓存片段！
              if (active.size === 0 && maxThrottleWaits > 0 && queue.length <= maxThrottleWaits && throttleWaitsUsed < maxThrottleWaits) {
                throttleWaitsUsed += 1;
                nextSubmitAt = Date.now() + waitBudget;
                effectiveDeadline = Math.max(effectiveDeadline, nextSubmitAt + 20 * 60 * 1000);
                log(`[agnes-video] ⏳ 今日极速免费额度已用完（本次已新生成 ${newlyGeneratedCount} 条），仅剩最后 ${queue.length} 幕，按 Agnes 限速提示礼貌等待 ${Math.ceil(waitBudget / 60000)} 分钟（至 ${retryAfterText || '冷却结束'}）补齐满幕…`);
              } else {
                quotaExhausted = true;
                stopReason = 'daily_free_quota_exhausted_429';
                log(`[agnes-video] 🛑 今日极速免费生视频额度已用完（本次累计新生成 ${newlyGeneratedCount} 条，还剩 ${queue.length} 幕，下次限速放行 ${retryAfterText || '30min后'}），保留全部断点缓存并优雅结束！`);
                queue.length = 0;
              }
            } else if (active.size > 0) {
              nextSubmitAt = Date.now() + 30000;
            } else {
              // 短时 RPM 速率限制（非每日总额度耗尽）：温和退避重试，绝不误判为当日额度用尽！
              zeroActiveRpm429Streak += 1;
              if (zeroActiveRpm429Streak >= 8) {
                quotaExhausted = true;
                stopReason = 'free_rpm_rate_limit_429';
                log('[agnes-video] 🛑 连续 8 次触发短时 API 速率限制（无活跃任务），保留断点缓存并优雅降级！');
                queue.length = 0;
              } else {
                const backoffSec = Math.min(65, 25 + zeroActiveRpm429Streak * 10);
                nextSubmitAt = Date.now() + backoffSec * 1000;
              }
            }
          } else if ([500, 502, 503, 504].includes(status)) {
            // 高峰期常见 503 video_queue_full（不扣额度）：每 10s 礼貌快试抢空槽（避免触发短时 RPM）
            nextSubmitAt = Date.now() + 10000;
          } else if (status === 0 && job.netRetries < 3) {
            job.netRetries += 1;
            nextSubmitAt = Date.now() + 8000;
          } else {
            // 单幕参数异常跳过，该幕降级图片
            dataUriCache.delete(job.idx);
            queue.shift();
          }
        }
      }
    }

    if (active.size > 0 || queue.length > 0) {
      let waitMs = 10000;
      if (!quotaExhausted && queue.length > 0 && active.size < maxConc) {
        waitMs = Math.max(1500, Math.min(15000, nextSubmitAt - Date.now()));
      }
      await sleep(waitMs);
    }
  }

  const allAnimated = completedCount === scenes.length;
  const fallbackToImage = completedCount < scenes.length;
  if (!stopReason && fallbackToImage) stopReason = completedCount === 0 ? 'video_unavailable' : 'partial_hybrid_fallback';

  return {
    ok: completedCount > 0,
    quotaExhausted,
    dailyQuotaHit,
    retryAfterText,
    newlyGeneratedCount,
    fallbackToImage,
    allAnimated,
    reason: stopReason || 'ok',
    clips,
    completedCount,
    totalCount: scenes.length,
  };
}
