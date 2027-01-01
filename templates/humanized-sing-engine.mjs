#!/usr/bin/env node
/**
 * humanized-sing-engine.mjs — 活人感唱歌引擎（点歌翻唱 + 原创哼唱双模式）
 *
 * 核心链路：
 *   [翻唱模式] B站官方原唱检索(自动避坑翻唱/合集) -> Paraformer 歌词打点截取黄金 45s
 *   [原创模式] ACE-Step 生成完整旋律与人声
 *       ↓
 *   Demucs htdemucs_ft 零漏音分轨 (vocals.wav + other.wav)
 *       ↓
 *   Praat F0 基频测算 (女声原调 0 / 男声自动升八度 +12，伴奏零变调无损)
 *       ↓
 *   [Pre-RVC] vocal-humanizer.py 注入真人微瑕 (慢漂移/起音懒滑/尾音下坠/高音吃力/1~2处小跑调/微松弛)
 *       ↓
 *   Replicate RVC v2 (rmvpe) 用宠物专属声模换声 (自动检测并 curl 续传 24h 过期声模)
 *       ↓ (与同声纹 TTS 前后碎碎念并行合成)
 *   [Post-RVC] vocal-humanizer.py 注入防叠加柔换气/偷换气 + 手机近麦/房间外放/KTV声学 + 口白无缝拼接
 *       ↓
 *   24kHz 单声道 WAV (压在 58s 内单条 QQ 语音直发) + 自动销毁临时目录零磁盘残留
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

// ── 可通过环境变量覆写的路径配置（零硬编码敏感信息） ─────────────────────────
const CONFIG = {
  replicateTokenFile: process.env.REPLICATE_TOKEN_FILE || '/opt/qq-cover/replicate_token.txt',
  dashscopeKeyFile: process.env.DASHSCOPE_KEY_FILE || '/opt/qq-tts/apikey.txt',
  hfTokenFile: process.env.HF_TOKEN_FILE || '/opt/qq-cover/hf_token.txt',
  rvcModelJson: process.env.RVC_MODEL_JSON || '/opt/qq-cover/voice-model.json',
  rvcSlimZip: process.env.RVC_SLIM_ZIP || '/opt/qq-cover/slim.zip',
  vcEngine: String(process.env.SING_VC_ENGINE || 'auto').trim().toLowerCase(),
  modalSvcUrl: String(process.env.MODAL_SVC_URL || '').trim().replace(/\/+$/, ''),
  modalSvcUrlFile: process.env.MODAL_SVC_URL_FILE || '/opt/qq-cover/modal_svc_url.txt',
  modalSepUrl: String(process.env.MODAL_SEP_URL || '').trim().replace(/\/+$/, ''),
  modalSepUrlFile: process.env.MODAL_SEP_URL_FILE || '/opt/qq-cover/modal_sep_url.txt',
  modalSvcTokenFile: process.env.MODAL_SVC_TOKEN_FILE || '/opt/qq-cover/modal_svc_token.txt',
  yingMusicRefAudio: process.env.YINGMUSIC_REF_AUDIO || '/opt/qq-cover/xjj_studio_warm_ref.flac',
  yingMusicCfgRate: Number(process.env.YINGMUSIC_CFG_RATE ?? 0.68),
  modalDereverb: process.env.MODAL_DEREVERB !== 'false',
  deoperaStrengthStudio: Number(process.env.SING_DEOPERA_STUDIO ?? 0.65),
  deoperaStrengthFast: Number(process.env.SING_DEOPERA_FAST ?? 0.55),
  defaultDuetMode: String(process.env.SING_DUET_MODE || 'auto').trim().toLowerCase(),
  seedVcUrl: String(process.env.SEED_VC_URL || 'https://plachta-seed-vc.hf.space').trim().replace(/\/+$/, ''),
  seedVcFallbackUrls: String(process.env.SEED_VC_FALLBACK_URLS || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean),
  seedVcRefAudio: process.env.SEED_VC_REF_AUDIO || '/opt/qq-cover/seedvc-ref-xiaojingjing.flac',
  seedVcStepsStudio: Number(process.env.SEED_VC_STEPS_STUDIO || 30),
  seedVcStepsFast: Number(process.env.SEED_VC_STEPS_FAST || 25),
  seedVcCfgRate: Number(process.env.SEED_VC_CFG_RATE || 0.7),
  workRoot: process.env.SING_WORK_ROOT || '/opt/qq-cover/work',
  songCacheDir: process.env.SING_CACHE_DIR || '/opt/qq-bridge/audio/song-cache',
  songCacheMax: Number(process.env.SING_CACHE_MAX || 60),
  curatedCatalogPath: process.env.SING_CURATED_CATALOG || '/opt/qq-cover/curated-songs-catalog.json',
  humanizerPy: process.env.HUMANIZER_PY || '/opt/qq-cover/venv/bin/python',
  humanizerScript: process.env.HUMANIZER_SCRIPT || '/opt/qq-cover/vocal-humanizer.py',
  ttsBaseUrl: (process.env.TTS_BASE_URL || 'http://127.0.0.1:3210').replace(/\/+$/, ''),
  ffmpegBin: process.env.FFMPEG_BIN || 'ffmpeg',
  ffprobeBin: process.env.FFPROBE_BIN || 'ffprobe',
  replicateProxy: String(process.env.REPLICATE_PROXY || '').trim(),
  seedVcProxy: String(process.env.SEED_VC_PROXY || process.env.REPLICATE_PROXY || '').trim(),
  modalProxy: (() => {
    const raw = process.env.MODAL_PROXY !== undefined
      ? String(process.env.MODAL_PROXY)
      : String(process.env.REPLICATE_PROXY || '');
    const v = raw.trim();
    return /^(none|direct|off|false)$/i.test(v) ? '' : v;
  })(),
  modalTimeoutSec: Math.max(120, Number(process.env.MODAL_TIMEOUT_SEC || 540)),
};

function isReplicateUrl(url) {
  return /^https?:\/\/([^/]+\.)?replicate\.(com|delivery)\//i.test(String(url || ''));
}

const BILI_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

// ── 工具函数 ──────────────────────────────────────────────────────────────────
function getReplicateToken() {
  if (process.env.REPLICATE_API_TOKEN) return process.env.REPLICATE_API_TOKEN.trim();
  return fs.readFileSync(CONFIG.replicateTokenFile, 'utf8').trim();
}

function getDashscopeKey() {
  if (process.env.DASHSCOPE_API_KEY) return process.env.DASHSCOPE_API_KEY.trim();
  try { return fs.readFileSync(CONFIG.dashscopeKeyFile, 'utf8').trim(); } catch { return ''; }
}

function getHfToken() {
  if (process.env.HF_TOKEN) return process.env.HF_TOKEN.trim();
  try { return fs.readFileSync(CONFIG.hfTokenFile, 'utf8').trim(); } catch { return ''; }
}

function getModalSvcConfig() {
  const svcUrl = CONFIG.modalSvcUrl || (() => { try { return fs.readFileSync(CONFIG.modalSvcUrlFile, 'utf8').trim(); } catch { return ''; } })();
  const sepUrl = CONFIG.modalSepUrl || (() => { try { return fs.readFileSync(CONFIG.modalSepUrlFile, 'utf8').trim(); } catch { return ''; } })();
  const token = String(process.env.MODAL_SVC_TOKEN || '').trim() || (() => { try { return fs.readFileSync(CONFIG.modalSvcTokenFile, 'utf8').trim(); } catch { return ''; } })();
  return { svcUrl: svcUrl.replace(/\/+$/, ''), sepUrl: sepUrl.replace(/\/+$/, ''), token };
}

function resolveYingMusicRefAudio() {
  const cands = [
    CONFIG.yingMusicRefAudio,
    '/opt/qq-cover/xjj_studio_warm_ref.flac',
    '/opt/qq-cover/bright_ref_12s.flac',
    CONFIG.seedVcRefAudio,
    '/opt/qq-cover/seedvc-ref-xiaojingjing.flac',
  ].filter(Boolean);
  for (const p of cands) {
    if (fs.existsSync(p) && fs.statSync(p).size > 20 * 1024) return p;
  }
  return '';
}

/**
 * 通过 curl（优先走 MODAL_PROXY / REPLICATE_PROXY 代理）向 Modal Web Endpoint 发送大体积 JSON POST，
 * 并流式落盘接收大体积 JSON 响应（避免 Node fetch 国内直连美东大包卡死、避免 --data-raw 撞 ARG_MAX、
 * 避免 maxBuffer 溢出、避免 -X POST + -L 破坏 Modal >150s 的 303 See Other 轮询重定向，且绝不吞异常）。
 */
async function modalPostJson(url, payload, workDir, {
  label = 'Modal',
  timeoutSec = CONFIG.modalTimeoutSec,
  log = console.error,
} = {}) {
  const reqTag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const reqFile = path.join(workDir, `modal-${reqTag}-req.json`);
  const respFile = path.join(workDir, `modal-${reqTag}-resp.json`);
  const proxy = CONFIG.modalProxy;
  const maxSec = Math.max(60, Math.round(Number(timeoutSec) || 540));

  const runCurl = (useProxy) => new Promise((resolve) => {
    const t0 = Date.now();
    try { fs.unlinkSync(respFile); } catch {}
    const viaProxy = Boolean(useProxy && proxy);
    const args = [
      '-sS',
      '-L', // 配合 --data-binary 且绝不加 -X POST，确保 Modal >150s 返回 303 时按规范切 GET 轮询
      '--compressed',
      '--connect-timeout', '25',
      '--keepalive-time', '20',
      '--max-time', String(maxSec),
      ...(viaProxy ? ['-x', proxy] : ['--noproxy', '*']),
      '-H', 'Content-Type: application/json',
      '-H', 'Expect:',
      '--data-binary', `@${reqFile}`,
      '-o', respFile,
      '-w', '__CURL_META__:%{http_code}|%{time_total}|%{size_download}|%{speed_download}',
      String(url),
    ];
    execFile('curl', args, { maxBuffer: 2 * 1024 * 1024, timeout: (maxSec + 30) * 1000 }, (err, stdout, stderr) => {
      const outStr = String(stdout || '');
      const marker = '__CURL_META__:';
      const idx = outStr.lastIndexOf(marker);
      let status = 0;
      let elapsedSec = (Date.now() - t0) / 1000;
      let downloadBytes = 0;
      let speedBps = 0;
      if (idx >= 0) {
        const parts = outStr.slice(idx + marker.length).trim().split('|');
        const c = Number(parts[0]);
        const t = Number(parts[1]);
        const sz = Number(parts[2]);
        const sp = Number(parts[3]);
        if (Number.isFinite(c)) status = c;
        if (Number.isFinite(t) && t > 0) elapsedSec = t;
        if (Number.isFinite(sz) && sz >= 0) downloadBytes = sz;
        if (Number.isFinite(sp) && sp >= 0) speedBps = sp;
      }
      if (downloadBytes === 0 && fs.existsSync(respFile)) {
        try { downloadBytes = fs.statSync(respFile).size; } catch {}
      }
      const errMsg = err
        ? String(stderr || err.message || err).trim().slice(-320)
        : '';
      resolve({ ok: !err, status, elapsedSec, downloadBytes, speedBps, viaProxy, errMsg });
    });
  });

  try {
    fs.writeFileSync(reqFile, JSON.stringify(payload), 'utf8');
    let attempt = await runCurl(Boolean(proxy));
    // 仅在代理握手阶段即刻失败（<20s 且未拿到 HTTP 状态码）时自动回退直连，绝不对已跑 GPU 的长任务重复扣费
    if (!attempt.ok && attempt.viaProxy && attempt.status === 0 && attempt.elapsedSec < 20) {
      log(`[sing-engine] ⚠️ ${label} 代理连接异常 (${attempt.errMsg.slice(0, 140)})，改用直连重试一次…`);
      attempt = await runCurl(false);
    }

    const via = attempt.viaProxy ? 'proxy' : 'direct';
    const dlMb = (attempt.downloadBytes / 1048576).toFixed(1);
    if (!attempt.ok) {
      throw new Error(`${label} 请求失败 (via=${via}, http=${attempt.status}, ${attempt.elapsedSec.toFixed(1)}s, dl=${dlMb}MB): ${attempt.errMsg}`);
    }
    if (!fs.existsSync(respFile) || fs.statSync(respFile).size === 0) {
      throw new Error(`${label} HTTP ${attempt.status} 返回空响应体 (via=${via}, ${attempt.elapsedSec.toFixed(1)}s)`);
    }

    const rawText = fs.readFileSync(respFile, 'utf8');
    let data = null;
    try {
      data = JSON.parse(rawText);
    } catch (e) {
      const preview = rawText.slice(0, 220).replace(/\s+/g, ' ');
      throw new Error(`${label} HTTP ${attempt.status} JSON解析失败 (via=${via}, ${attempt.elapsedSec.toFixed(1)}s, len=${rawText.length}, err=${e.message}): ${preview}`);
    }

    if (attempt.status < 200 || attempt.status >= 300 || !data?.ok) {
      const detail = data?.detail || data?.error || '';
      throw new Error(detail
        ? `${label} HTTP ${attempt.status} (via=${via}, ${attempt.elapsedSec.toFixed(1)}s): ${detail}`
        : `${label} HTTP ${attempt.status} 响应异常 (via=${via}, ${attempt.elapsedSec.toFixed(1)}s, keys=${Object.keys(data || {}).join(',')})`);
    }
    return { data, ...attempt };
  } finally {
    try { fs.unlinkSync(reqFile); } catch {}
    try { fs.unlinkSync(respFile); } catch {}
  }
}

/**
 * Modal L40S 2-Stage 干声分离（BS-RoFormer 人声/伴奏 + Mel-Band-RoFormer Karaoke 主唱/和声），
 * 仅在配置 MODAL_SEP_URL 时启用，失败自动无感回退 Replicate Demucs。
 */
export async function separateStemsWithModalRoformer(clipWav, workDir, { twoStage = true, log = console.error } = {}) {
  const { sepUrl, token } = getModalSvcConfig();
  if (!sepUrl) return null;
  const srcM4a = path.join(workDir, 'modal-sep-in.m4a');
  await ff(['-i', clipWav, '-c:a', 'aac', '-b:a', '256k', srcM4a], 90000);
  const audioB64 = fs.readFileSync(srcM4a).toString('base64');
  log(`[sing-engine] 🎛️ Modal L40S ${twoStage ? (CONFIG.modalDereverb ? '3-Stage BS-RoFormer+Karaoke+DeReverb' : '2-Stage BS-RoFormer+Karaoke') : 'BS-RoFormer'} 分离人声/伴奏 (via=${CONFIG.modalProxy ? 'proxy' : 'direct'})…`);
  const res = await modalPostJson(
    sepUrl,
    { token, audio_b64: audioB64, two_stage: Boolean(twoStage), dereverb: Boolean(CONFIG.modalDereverb) },
    workDir,
    { label: 'Modal RoFormer', timeoutSec: CONFIG.modalTimeoutSec, log }
  );
  const { data } = res;
  if (!data?.lead_b64 || !data?.bgm_b64) {
    throw new Error(`Modal RoFormer HTTP ${res.status} 缺少音轨字段 (keys=${Object.keys(data || {}).join(',')})`);
  }
  const leadExt = String(data.lead_ext || 'flac').replace(/[^a-z0-9]/gi, '') || 'flac';
  const bgmExt = String(data.bgm_ext || 'flac').replace(/[^a-z0-9]/gi, '') || 'flac';
  const backExt = String(data.back_ext || 'flac').replace(/[^a-z0-9]/gi, '') || 'flac';
  const leadSrc = path.join(workDir, `modal-lead.${leadExt}`);
  const bgmSrc = path.join(workDir, `modal-bgm.${bgmExt}`);
  const backSrc = path.join(workDir, `modal-back.${backExt}`);
  fs.writeFileSync(leadSrc, Buffer.from(data.lead_b64, 'base64'));
  fs.writeFileSync(bgmSrc, Buffer.from(data.bgm_b64, 'base64'));
  const leadWav = path.join(workDir, 'vocals.wav');
  const bgmWav = path.join(workDir, 'other.wav');
  let backWav = '';
  const tasks = [
    ff(['-i', leadSrc, '-c:a', 'pcm_s16le', leadWav], 90000),
    ff(['-i', bgmSrc, '-c:a', 'pcm_s16le', bgmWav], 90000),
  ];
  if (data.back_b64) {
    fs.writeFileSync(backSrc, Buffer.from(data.back_b64, 'base64'));
    backWav = path.join(workDir, 'uvr-backing.wav');
    tasks.push(ff(['-i', backSrc, '-c:a', 'pcm_s16le', backWav], 90000));
  }
  let stage1RmsPath = '';
  if (data.full_rms_50hz_b64 || data.polyphony_50hz_b64) {
    stage1RmsPath = path.join(workDir, 'modal-stage1-rms.json');
    fs.writeFileSync(stage1RmsPath, JSON.stringify({
      full_rms_50hz_b64: data.full_rms_50hz_b64 || '',
      polyphony_50hz_b64: data.polyphony_50hz_b64 || '',
      sep_stats: data.sep_stats || {},
    }));
  }
  await Promise.all(tasks);
  const st = data.sep_stats || {};
  const stHint = st.smart_blend
    ? `, smart(drop=${st.karaoke_drop_pct ?? '?'}%, rescue=${st.rescue_pct ?? '?'}%, cov=${st.smart_coverage_pct ?? '?'}%, bleed_cut=${st.bleed_muted_sec ?? 0}s${st.dereverb ? `, dereverb=${st.dereverb_reverb_ratio ?? 'on'}` : ''})`
    : '';
  log(`[sing-engine] ✅ Modal RoFormer 分离完成 (gpu=${data.sec || '?'}s, total=${res.elapsedSec.toFixed(1)}s, dl=${(res.downloadBytes / 1048576).toFixed(1)}MB, via=${res.viaProxy ? 'proxy' : 'direct'}, lead+bgm${backWav ? '+back' : ''}${stHint})`);
  return { leadWav, bgmWav, backWav, stage1RmsPath, sepStats: st };
}

/**
 * Modal L40S YingMusic-SVC v29（频谱子谐波八度守卫 + 神经去戏腔/去颤音 + 男女混唱可选八度统一）
 */
export async function convertVocalWithYingMusicSvc(vocalPreHum, workDir, dstWav, {
  pitchChange = 0,
  isStudio = false,
  duetMode = 'auto',
  deoperaStrength = null,
  onStats = null,
  log = console.error,
} = {}) {
  const { svcUrl, token } = getModalSvcConfig();
  if (!svcUrl) throw new Error('未配置 MODAL_SVC_URL');
  const refPath = resolveYingMusicRefAudio();
  if (!refPath) throw new Error('找不到 YingMusic-SVC 小鲸鲸参考音');

  const srcFlac = path.join(workDir, 'ymsvc-in.flac');
  await ff(['-i', vocalPreHum, '-ac', '1', '-ar', '44100', '-c:a', 'flac', srcFlac], 60000);
  const srcDur = await probeDuration(vocalPreHum);
  const steps = isStudio ? 50 : 40;
  const deopera = (deoperaStrength !== null && deoperaStrength !== undefined && String(deoperaStrength).trim() !== '' && Number.isFinite(Number(deoperaStrength)))
    ? Number(deoperaStrength)
    : (isStudio ? CONFIG.deoperaStrengthStudio : CONFIG.deoperaStrengthFast);
  const autoDuet = String(duetMode || CONFIG.defaultDuetMode).toLowerCase() === 'duet'
    || (String(duetMode || CONFIG.defaultDuetMode).toLowerCase() === 'auto' && pitchChange === 0);

  const cfgRate = Number.isFinite(CONFIG.yingMusicCfgRate) ? CONFIG.yingMusicCfgRate : 0.68;
  log(`[sing-engine] 🐳 YingMusic-SVC L40S 神经换声 (steps=${steps}, cfg=${cfgRate}, ref=${path.basename(refPath)}, deopera=${deopera}, duet=${autoDuet}, shift=${pitchChange >= 0 ? '+' : ''}${pitchChange}, dur=${srcDur.toFixed(1)}s, via=${CONFIG.modalProxy ? 'proxy' : 'direct'})…`);
  const res = await modalPostJson(
    svcUrl,
    {
      token,
      vocal_b64: fs.readFileSync(srcFlac).toString('base64'),
      ref_b64: fs.readFileSync(refPath).toString('base64'),
      diffusion_steps: steps,
      cfg_rate: cfgRate,
      semi_tone_shift: Number(pitchChange) || 0,
      deopera_strength: deopera,
      auto_duet_octave: Boolean(autoDuet),
    },
    workDir,
    { label: 'Modal YingMusic-SVC', timeoutSec: CONFIG.modalTimeoutSec, log }
  );
  const { data } = res;
  if (!data?.flac_b64) {
    throw new Error(`Modal YingMusic-SVC HTTP ${res.status} 缺少 flac_b64 字段 (keys=${Object.keys(data || {}).join(',')})`);
  }
  const outFlac = path.join(workDir, 'ymsvc-out.flac');
  fs.writeFileSync(outFlac, Buffer.from(data.flac_b64, 'base64'));
  await ff(['-i', outFlac, '-af', 'apad', '-t', srcDur.toFixed(6), '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le', dstWav], 60000);
  log(`[sing-engine] ✅ YingMusic-SVC 完成 (gpu=${data.sec || '?'}s, total=${res.elapsedSec.toFixed(1)}s, dl=${(res.downloadBytes / 1048576).toFixed(1)}MB, via=${res.viaProxy ? 'proxy' : 'direct'}, stats=${JSON.stringify(data.duet_stats || {})})`);
  if (typeof onStats === 'function') {
    try { onStats(data.duet_stats || {}); } catch {}
  }
  return dstWav;
}

function resolveSeedVcRefAudio() {
  const cands = [
    CONFIG.seedVcRefAudio,
    '/opt/qq-cover/seedvc-ref-xiaojingjing.wav',
    '/opt/qq-cover/rvc-dataset/xiaojingjing/long_000.wav',
  ].filter(Boolean);
  for (const p of cands) {
    if (fs.existsSync(p) && fs.statSync(p).size > 20 * 1024) return p;
  }
  return '';
}

function seedVcCurlBaseArgs() {
  const args = ['-sS'];
  const proxy = CONFIG.seedVcProxy || CONFIG.replicateProxy;
  if (proxy) args.push('-x', proxy);
  const hfTok = getHfToken();
  if (hfTok) args.push('-H', `Authorization: Bearer ${hfTok}`);
  return args;
}

async function seedVcUploadFile(baseUrl, filePath) {
  const { stdout } = await execAsync('curl', [
    ...seedVcCurlBaseArgs(),
    '--max-time', '90',
    '-X', 'POST', `${baseUrl}/gradio_api/upload`,
    '-F', `files=@${filePath}`,
  ], { timeout: 100000 });
  const arr = JSON.parse(stdout);
  if (!Array.isArray(arr) || !arr[0]) {
    throw new Error(`Seed-VC 上传返回异常: ${stdout.slice(0, 180)}`);
  }
  return String(arr[0]);
}

async function seedVcConvertClip(baseUrl, srcFile, refRemotePath, dstWav, {
  pitchShift = 0,
  diffusionSteps = 25,
  cfgRate = 0.7,
} = {}) {
  const srcRemote = await seedVcUploadFile(baseUrl, srcFile);
  const payload = {
    data: [
      { path: srcRemote, meta: { _type: 'gradio.FileData' } },
      { path: refRemotePath, meta: { _type: 'gradio.FileData' } },
      Number(diffusionSteps) || 25,
      1.0,
      Number.isFinite(Number(cfgRate)) ? Number(cfgRate) : 0.7,
      true,   // f0_condition: 歌声模式（F0 精确锁音高 + 44.1kHz BigVGAN）
      false,  // auto_f0_adjust: 禁用自动漂移，严格使用我方测算半音偏移
      Number(pitchShift) || 0,
    ],
  };
  const { stdout: callOut } = await execAsync('curl', [
    ...seedVcCurlBaseArgs(),
    '--max-time', '60',
    '-X', 'POST', `${baseUrl}/gradio_api/call/predict_1`,
    '-H', 'Content-Type: application/json',
    '-d', JSON.stringify(payload),
  ], { timeout: 70000 });
  const eventId = JSON.parse(callOut)?.event_id;
  if (!eventId) throw new Error(`Seed-VC 发起预测失败: ${callOut.slice(0, 180)}`);

  const { stdout: sse } = await execAsync('curl', [
    ...seedVcCurlBaseArgs(),
    '--max-time', '240',
    `${baseUrl}/gradio_api/call/predict_1/${eventId}`,
  ], { timeout: 250000 });

  let lastEvent = '';
  let completeData = null;
  let errorDetail = '';
  for (const rawLine of sse.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('event:')) {
      lastEvent = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      const body = line.slice(5).trim();
      if (lastEvent === 'error') {
        errorDetail = body;
      } else if (lastEvent === 'complete') {
        try { completeData = JSON.parse(body); } catch {}
      }
    }
  }
  if (errorDetail && !completeData) {
    throw new Error(`Seed-VC 推理报错: ${errorDetail.slice(0, 220)}`);
  }
  if (!completeData) {
    throw new Error(`Seed-VC 未返回 complete 事件: ${sse.slice(-260)}`);
  }
  const items = Array.isArray(completeData) ? completeData : [completeData];
  let fileObj = items.find((it) => it && typeof it === 'object' && it.is_stream === false && (it.url || it.path));
  if (!fileObj) {
    fileObj = [...items].reverse().find((it) => it && typeof it === 'object' && (it.url || it.path));
  }
  if (!fileObj) throw new Error(`Seed-VC 结果不含音频链接: ${JSON.stringify(completeData).slice(0, 220)}`);
  const audioUrl = fileObj.url || `${baseUrl}/gradio_api/file=${fileObj.path}`;

  const rawTmp = `${dstWav}.dl.wav`;
  try { fs.unlinkSync(rawTmp); } catch {}
  let dlErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await execAsync('curl', [
        ...seedVcCurlBaseArgs(),
        '-L', '-C', '-', '--max-time', '180',
        '-o', rawTmp, audioUrl,
      ], { timeout: 190000 });
      if (fs.existsSync(rawTmp) && fs.statSync(rawTmp).size > 16 * 1024) {
        dlErr = null;
        break;
      }
      dlErr = new Error('Seed-VC 下载音频文件过小');
    } catch (e) {
      dlErr = e;
      if (attempt < 2) await new Promise((r) => setTimeout(r, 1500));
    }
  }
  if (dlErr) throw new Error(`Seed-VC 音频下载失败: ${dlErr.message}`);

  await ff(['-i', rawTmp, '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le', dstWav], 60000);
  try { fs.unlinkSync(rawTmp); } catch {}
  if (!fs.existsSync(dstWav) || fs.statSync(dstWav).size < 16 * 1024) {
    throw new Error('Seed-VC 输出 WAV 校验失败');
  }
  return dstWav;
}

/**
 * Seed-VC（扩散歌声转换 DiT + BigVGAN 44kHz，零样本直连小鲸鲸原声参考轨）：
 *   - 短曲/QQ 浅唱（<=58s）：单次直跑（25 步，约 15 秒完成）；
 *   - 完整 MV 长曲（>58s）：静音谷底切分为 ~48s 分段 + 自动跳过纯器乐静音段 + 重叠余弦窗 0.00ms 漂移无痕拼回。
 */
async function convertVocalWithSeedVc(vocalPreHum, workDir, dstWav, {
  pitchChange = 0,
  isStudio = false,
  log = console.error,
} = {}) {
  const refPath = resolveSeedVcRefAudio();
  if (!refPath) throw new Error(`找不到 Seed-VC 小鲸鲸参考音: ${CONFIG.seedVcRefAudio}`);
  const endpoints = [CONFIG.seedVcUrl, ...CONFIG.seedVcFallbackUrls].filter(Boolean);
  if (!endpoints.length) throw new Error('未配置 SEED_VC_URL');

  const steps = isStudio ? CONFIG.seedVcStepsStudio : CONFIG.seedVcStepsFast;
  const cfgRate = CONFIG.seedVcCfgRate;
  const srcDur = await probeDuration(vocalPreHum);
  let lastErr = null;

  for (const baseUrl of endpoints) {
    try {
      log(`[sing-engine] 🌊 Seed-VC 扩散歌声转换 (${isStudio ? 'studio' : 'fast'}/${steps}步, pitch=${pitchChange >= 0 ? '+' : ''}${pitchChange}, dur=${srcDur.toFixed(1)}s) -> ${baseUrl}`);
      const refRemote = await seedVcUploadFile(baseUrl, refPath);

      if (srcDur <= 58.0) {
        const srcFlac = path.join(workDir, 'seedvc-single-src.flac');
        await ff(['-i', vocalPreHum, '-ac', '1', '-ar', '44100', '-c:a', 'flac', srcFlac], 60000);
        const rawOut = path.join(workDir, 'seedvc-single-out.wav');
        let ok = false;
        let clipErr = null;
        for (let t = 0; t < 2; t++) {
          try {
            await seedVcConvertClip(baseUrl, srcFlac, refRemote, rawOut, {
              pitchShift: pitchChange,
              diffusionSteps: steps,
              cfgRate,
            });
            ok = true;
            break;
          } catch (e) {
            clipErr = e;
            if (/quota|exceeded|rate limit/i.test(String(e?.message || ''))) break;
            if (t === 0) await new Promise((r) => setTimeout(r, 2000));
          }
        }
        if (!ok) throw clipErr || new Error('Seed-VC 单段转换失败');
        // 严格对齐原始干声时长（零偏移）
        await ff(['-i', rawOut, '-af', 'apad', '-t', srcDur.toFixed(6), '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le', dstWav], 60000);
        return dstWav;
      }

      // 长曲：在自然换气/静音谷底切分 ~48s 分段，逐段推理并无痕余弦拼回
      const chunkDir = path.join(workDir, 'seedvc-chunks');
      const { stdout: splitOut } = await execAsync(CONFIG.humanizerPy, [
        CONFIG.humanizerScript,
        '--stage', 'split_vc_chunks',
        '--vocal', vocalPreHum,
        '--out', chunkDir,
      ], { timeout: 120000 });
      const manifest = JSON.parse(splitOut.trim().split('\n').at(-1) || '{}');
      const chunks = Array.isArray(manifest.chunks) ? manifest.chunks : [];
      const activeChunks = chunks.filter((c) => !c.silent && c.file);
      log(`[sing-engine] ✂️ Seed-VC 长曲静音谷底切分：共 ${chunks.length} 段（有效演唱 ${activeChunks.length} 段，跳过纯静音/器乐 ${chunks.length - activeChunks.length} 段）`);

      let doneCount = 0;
      for (const ch of chunks) {
        if (ch.silent || !ch.file) continue;
        doneCount += 1;
        const convWav = path.join(chunkDir, `vc_conv_${String(ch.idx).padStart(2, '0')}.wav`);
        log(`[sing-engine] 🌊 Seed-VC 分段 ${doneCount}/${activeChunks.length} (${ch.dur_sec}s)…`);
        let ok = false;
        let clipErr = null;
        for (let t = 0; t < 2; t++) {
          try {
            await seedVcConvertClip(baseUrl, ch.file, refRemote, convWav, {
              pitchShift: pitchChange,
              diffusionSteps: steps,
              cfgRate,
            });
            ok = true;
            break;
          } catch (e) {
            clipErr = e;
            if (/quota|exceeded|rate limit/i.test(String(e?.message || ''))) break;
            if (t === 0) await new Promise((r) => setTimeout(r, 2500));
          }
        }
        if (!ok) throw clipErr || new Error(`Seed-VC 分段 ${doneCount} 失败`);
        ch.converted_file = convWav;
      }

      const manPath = manifest.manifest_path || path.join(chunkDir, 'vc_manifest.json');
      fs.writeFileSync(manPath, JSON.stringify(manifest, null, 2));
      await execAsync(CONFIG.humanizerPy, [
        CONFIG.humanizerScript,
        '--stage', 'stitch_vc_chunks',
        '--vocal', vocalPreHum,
        '--manifest', manPath,
        '--out', dstWav,
      ], { timeout: 120000 });
      log(`[sing-engine] ✅ Seed-VC 长曲 ${chunks.length} 段无痕拼回完成 -> ${path.basename(dstWav)}`);
      return dstWav;
    } catch (e) {
      lastErr = e;
      log(`[sing-engine] ⚠️ Seed-VC 节点失败 (${baseUrl}): ${e.message}`);
    }
  }
  throw lastErr || new Error('Seed-VC 所有节点均不可用');
}

function loadWsClass() {
  for (const cand of ['ws', '/opt/qq-tts/node_modules/ws', '/opt/qq-bridge/node_modules/ws']) {
    try { return require(cand); } catch {}
  }
  return globalThis.WebSocket || null;
}

function execAsync(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 16 * 1024 * 1024, timeout: 300000, ...opts }, (err, stdout, stderr) => {
      if (err) {
        const detail = String(stderr || stdout || err.message).trim().slice(-400);
        reject(new Error(`${path.basename(bin)} failed: ${detail}`));
        return;
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

async function ff(args, timeout = 180000) {
  await execAsync(CONFIG.ffmpegBin, ['-y', '-loglevel', 'error', ...args], { timeout });
}

async function probeDuration(file) {
  try {
    const { stdout } = await execAsync(
      CONFIG.ffprobeBin,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file],
      { timeout: 20000 }
    );
    const n = Number(stdout.trim());
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

async function jfetch(url, opts = {}, tries = 4) {
  const useReplicateCurl = Boolean(CONFIG.replicateProxy && isReplicateUrl(url) && typeof opts.body !== 'object');
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      if (useReplicateCurl) {
        const proxyArgs = i < tries - 1 ? ['-x', CONFIG.replicateProxy] : ['--noproxy', '*'];
        const method = String(opts.method || 'GET').toUpperCase();
        const headerArgs = [];
        for (const [k, v] of Object.entries(opts.headers || {})) {
          if (v !== undefined && v !== null && String(v) !== '') headerArgs.push('-H', `${k}: ${v}`);
        }
        const args = [
          '-sS', '--max-time', String(Math.ceil((opts.timeoutMs || 60000) / 1000)),
          '--connect-timeout', '15',
          ...proxyArgs,
          '-X', method,
          ...headerArgs,
        ];
        if (typeof opts.body === 'string' && opts.body.length > 0) {
          args.push('--data-raw', opts.body);
        }
        args.push('-w', '\n__HTTP_CODE__:%{http_code}', String(url));
        const { stdout } = await execAsync('curl', args, { timeout: (opts.timeoutMs || 60000) + 10000 });
        const marker = '\n__HTTP_CODE__:';
        const idx = stdout.lastIndexOf(marker);
        const status = idx >= 0 ? Number(stdout.slice(idx + marker.length).trim()) : 200;
        const text = idx >= 0 ? stdout.slice(0, idx) : stdout;
        let body = null;
        try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 240) }; }
        return { ok: status >= 200 && status < 300, status, body };
      }
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(opts.timeoutMs || 120000) });
      const text = await res.text();
      let body = null;
      try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text.slice(0, 240) }; }
      return { ok: res.ok, status: res.status, body };
    } catch (e) {
      last = e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw new Error(`HTTP 请求失败: ${last?.message ?? last}`);
}

async function downloadFile(url, dest, headers = {}, tries = 4) {
  const headerArgs = [];
  for (const [k, v] of Object.entries(headers || {})) {
    if (v !== undefined && v !== null && String(v) !== '') {
      headerArgs.push('-H', `${k}: ${v}`);
    }
  }
  const useProxyFirst = Boolean(CONFIG.replicateProxy && isReplicateUrl(url));
  let last;
  for (let i = 0; i < tries; i++) {
    // 针对 Replicate 国际 CDN：前几次优先走可选 REPLICATE_PROXY 加速，最后一次兜底直连；国内源（B站等）强制直连
    const proxyArgs = (useProxyFirst && i < tries - 1)
      ? ['-x', CONFIG.replicateProxy]
      : ['--noproxy', '*'];
    try {
      // 支持 -C - 断点续传与 420s 长传输上限（完整 5 分钟全曲无损 FLAC/WAV 达 55MB+，避免 180s 断链白下！）
      const resumeArgs = (fs.existsSync(dest) && fs.statSync(dest).size > 0) ? ['-C', '-'] : [];
      await execAsync('curl', [
        '-fsSL', '--max-time', '420', '--connect-timeout', '20',
        ...resumeArgs,
        ...proxyArgs,
        ...headerArgs,
        '-o', dest,
        String(url),
      ], { timeout: 440000 });
      if (!fs.existsSync(dest) || fs.statSync(dest).size < 16) {
        throw new Error('下载内容为空');
      }
      return dest;
    } catch (e) {
      last = e;
      // 仅当远端不支持 Range(33/416) 或末次失败时删掉半成品，其余重试直接断点续传
      const msg = String(e?.message || '');
      if (i === tries - 1 || /\b(33|416)\b/.test(msg)) {
        try { fs.unlinkSync(dest); } catch {}
      }
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw new Error(`下载失败(${tries}次): ${last?.message ?? last}`);
}

// ── Replicate 声模自动续期 + 文件上传 + 模型预测 ──────────────────────────────
let _modelRefreshLock = null;

export async function ensureRvcModelUrl(log = console.error) {
  if (_modelRefreshLock) return _modelRefreshLock;
  _modelRefreshLock = (async () => {
    const tok = getReplicateToken();
    const H = { authorization: `Bearer ${tok}` };

    // 1. 先查缓存文件，距离过期 >30 分钟且 curl HEAD 存活（支持可选 REPLICATE_PROXY）直接复用，杜绝误判重传 51MB 声模！
    try {
      const cached = JSON.parse(fs.readFileSync(CONFIG.rvcModelJson, 'utf8'));
      const url = String(cached?.url || '').trim();
      const expMs = cached?.expires_at ? Date.parse(cached.expires_at) : 0;
      const notExpired = !expMs || expMs - Date.now() > 30 * 60 * 1000;
      if (url && notExpired) {
        const checkHead = async (useProxy) => {
          const pArgs = useProxy && CONFIG.replicateProxy ? ['-x', CONFIG.replicateProxy] : ['--noproxy', '*'];
          const { stdout } = await execAsync('curl', [
            '-sS', '-I', '-o', '/dev/null', '-w', '%{http_code}',
            '--max-time', '15', '--connect-timeout', '10',
            ...pArgs,
            '-H', `Authorization: Bearer ${tok}`,
            url,
          ], { timeout: 20000 });
          return Number(stdout.trim()) || 0;
        };
        let code = await checkHead(true).catch(() => 0);
        if (!code && CONFIG.replicateProxy) code = await checkHead(false).catch(() => 0);
        if (code >= 200 && code < 400) return url;
        // 若只是瞬时网络抖动(code=0)且离过期还有 >2 小时，沿用缓存链接避免白传 51MB
        if (!code && expMs && expMs - Date.now() > 2 * 3600 * 1000) return url;
      }
    } catch {}

    // 2. 过期或失效：用 curl 稳定上传 51MB slim.zip（避免小带宽下 Node fetch 超时）
    if (!fs.existsSync(CONFIG.rvcSlimZip)) {
      throw new Error(`找不到 RVC 声模包: ${CONFIG.rvcSlimZip}`);
    }
    log(`[sing-engine] RVC 声模链接已过期，正在通过 curl 重新上传 ${path.basename(CONFIG.rvcSlimZip)}…`);
    const proxyArgs = CONFIG.replicateProxy ? ['-x', CONFIG.replicateProxy] : [];
    const { stdout } = await execAsync('curl', [
      '-sS', '--max-time', '600',
      ...proxyArgs,
      '-X', 'POST', 'https://api.replicate.com/v1/files',
      '-H', `Authorization: Bearer ${tok}`,
      '-F', `content=@${CONFIG.rvcSlimZip};type=application/zip`,
    ], { timeout: 620000 });
    const parsed = JSON.parse(stdout);
    const newUrl = parsed?.urls?.get;
    if (!newUrl) throw new Error(`声模上传失败: ${stdout.slice(0, 200)}`);

    const record = {
      url: newUrl,
      id: parsed.id || '',
      expires_at: parsed.expires_at || new Date(Date.now() + 20 * 3600 * 1000).toISOString(),
      updated_at: new Date().toISOString(),
    };
    fs.writeFileSync(CONFIG.rvcModelJson, JSON.stringify(record, null, 2));
    log(`[sing-engine] RVC 声模已续期，有效期至 ${record.expires_at}`);
    return newUrl;
  })().finally(() => {
    _modelRefreshLock = null;
  });
  return _modelRefreshLock;
}

async function uploadToReplicate(filePath, mime = 'audio/wav', tries = 3) {
  const tok = getReplicateToken();
  let lastErr;
  for (let i = 0; i < tries; i++) {
    const proxyArgs = (CONFIG.replicateProxy && i < tries - 1)
      ? ['-x', CONFIG.replicateProxy]
      : ['--noproxy', '*'];
    try {
      // 使用 curl 稳定流式上传（支持可选 REPLICATE_PROXY 加速，避免低带宽云主机多 MB 断链）
      const { stdout } = await execAsync('curl', [
        '-sS', '--max-time', '420', '--connect-timeout', '20',
        ...proxyArgs,
        '-X', 'POST', 'https://api.replicate.com/v1/files',
        '-H', `Authorization: Bearer ${tok}`,
        '-F', `content=@${filePath};type=${mime}`,
      ], { timeout: 440000 });
      const parsed = JSON.parse(stdout || '{}');
      const url = parsed?.urls?.get;
      if (!url) throw new Error(`Replicate 上传返回异常: ${String(stdout || '').slice(0, 180)}`);
      return url;
    } catch (e) {
      lastErr = e;
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw new Error(`Replicate 上传失败(${tries}次): ${lastErr?.message ?? lastErr}`);
}

async function runReplicateModel(model, input, label, maxPolls = 200) {
  const tok = getReplicateToken();
  const H = { authorization: `Bearer ${tok}` };
  const meta = (await jfetch(`https://api.replicate.com/v1/models/${model}`, { headers: H })).body || {};
  const version = meta.latest_version?.id;
  if (!version) throw new Error(`${label}: 无法获取模型版本`);
  let pred = (await jfetch('https://api.replicate.com/v1/predictions', {
    method: 'POST',
    headers: { ...H, 'content-type': 'application/json' },
    body: JSON.stringify({ version, input }),
  })).body || {};
  if (!pred.id) throw new Error(`${label}: 创建任务失败 ${JSON.stringify(pred).slice(0, 180)}`);

  for (let i = 0; i < maxPolls; i++) {
    await new Promise((r) => setTimeout(r, 2500));
    pred = (await jfetch(`https://api.replicate.com/v1/predictions/${pred.id}`, { headers: H })).body || pred;
    if (['succeeded', 'failed', 'canceled'].includes(pred.status)) break;
  }
  if (pred.status !== 'succeeded') {
    throw new Error(`${label} 失败(${pred.status}): ${JSON.stringify(pred.error || '').slice(0, 180)}`);
  }
  return pred.output;
}

// ── B 站原唱精准搜索与纯音频拉取 ──────────────────────────────────────────────
function parseBiliDuration(durStr) {
  if (typeof durStr === 'number') return durStr;
  const parts = String(durStr || '').split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return parts[0] || 0;
}

function lookupCuratedBvid(cleanSong, cleanArtist = '') {
  try {
    if (!CONFIG.curatedCatalogPath || !fs.existsSync(CONFIG.curatedCatalogPath)) return null;
    const raw = JSON.parse(fs.readFileSync(CONFIG.curatedCatalogPath, 'utf8'));
    const list = Array.isArray(raw?.songs) ? raw.songs : (Array.isArray(raw) ? raw : []);
    const norm = (s) => String(s || '').toLowerCase().replace(/[\s《》【】"'.,!?，。！？\-—_]/g, '');
    const targetSong = norm(cleanSong);
    const targetArtist = norm(cleanArtist);
    if (!targetSong) return null;
    const matches = list.filter((it) => it && it.bvid && it.qaStatus !== 'rejected' && norm(it.song) === targetSong);
    if (!matches.length) return null;
    if (targetArtist) {
      const exactArtist = matches.find((it) => norm(it.artist).includes(targetArtist) || targetArtist.includes(norm(it.artist)));
      if (exactArtist) return exactArtist;
    }
    return matches[0];
  } catch {
    return null;
  }
}

export async function searchAndDownloadBilibiliSong({ song, artist = '', bvid: explicitBvid = '', destPath, log = console.error }) {
  const cleanSong = String(song || '').replace(/[《》"'【】]/g, '').trim();
  const cleanArtist = String(artist || '').trim();
  if (!cleanSong) throw new Error('歌名不能为空');

  // 1. 拉取新鲜 buvid3 会话 Cookie（彻底避开 HTTP 412）
  const home = await fetch('https://www.bilibili.com/', {
    headers: { 'user-agent': BILI_UA },
    signal: AbortSignal.timeout(15000),
  });
  const setCookies = home.headers.getSetCookie?.() || [home.headers.get('set-cookie') || ''];
  const cookie = setCookies.map((c) => c.split(';')[0]).filter(Boolean).join('; ');
  const H = { 'user-agent': BILI_UA, referer: 'https://www.bilibili.com/', cookie };

  // 1.5 优先命中显式 --bvid 或预筛纯净金曲目录（curated-songs-catalog.json），失败则自动回退实时检索
  const preferredBvid = String(explicitBvid || '').trim() || (lookupCuratedBvid(cleanSong, cleanArtist)?.bvid || '');
  const tryDownloadBvid = async (cand) => {
    const view = await jfetch(`https://api.bilibili.com/x/web-interface/view?bvid=${cand.bvid}`, { headers: H }, 2);
    const vData = view.body?.data;
    const cid = vData?.cid;
    if (!cid) return null;
    const play = await jfetch(
      `https://api.bilibili.com/x/player/playurl?bvid=${cand.bvid}&cid=${cid}&fnval=16`,
      { headers: H },
      2
    );
    const audios = (play.body?.data?.dash?.audio || []).sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
    if (!audios.length) return null;
    const streamUrl = audios[0].baseUrl || audios[0].base_url || audios[0].backupUrl?.[0];
    if (!streamUrl) return null;
    try {
      await downloadFile(streamUrl, destPath, H, 3);
      const st = fs.statSync(destPath);
      if (st.size > 50 * 1024) {
        return {
          bvid: cand.bvid,
          title: cand.title || String(vData?.title || cleanSong).trim(),
          author: cand.author || String(vData?.owner?.name || '').trim(),
          dur: cand.dur || Number(vData?.duration) || 0,
          play: cand.play || Number(vData?.stat?.view) || 0,
          score: cand.score ?? 99,
          bytes: st.size,
          bandwidth: audios[0].bandwidth || 0,
        };
      }
    } catch {}
    return null;
  };

  if (/^BV[0-9A-Za-z]{10}$/.test(preferredBvid)) {
    const direct = await tryDownloadBvid({ bvid: preferredBvid, title: '', author: '', dur: 0, play: 0, score: 100 });
    if (direct) {
      log(`[sing-engine] 命中精选直连原唱: ${direct.bvid} | ${direct.title} (UP: ${direct.author}, ${direct.dur}s, ${(direct.bytes / 1048576).toFixed(2)}MB)`);
      return direct;
    }
    log(`[sing-engine] 精选 BVID(${preferredBvid}) 拉取失败，自动回退 B 站实时检索…`);
  }

  // 2. 检索原唱（优先官方 MV / 无损，带干净兜底词防止多词过严漏掉歌曲）
  const queries = cleanArtist
    ? [`${cleanArtist} ${cleanSong} 官方MV 无损`, `${cleanArtist} ${cleanSong} 原唱`, `${cleanArtist} ${cleanSong}`]
    : [`${cleanSong} 官方MV 原唱 无损`, `${cleanSong} 原唱 完整版`, `${cleanSong} MV`];

  // 严防外放录屏音箱试听（满屏房间大混响）、AMV 混剪、翻唱、多人大合唱、DJ/琴谱/KTV
  const badRe = /翻唱|cover|男声版|女声版|伴奏|纯音乐|练唱|教程|吉他谱|琴谱|光遇|翻弹|串烧|合集|歌单|reaction|解析|教学|ai翻唱|dj版|dj\b|变速|升调|降调|0\.8x|1\.2x|群星|合唱|大合唱|男女对唱|对唱|多人|声乐团|钢琴版|唢呐|二胡|古筝版|录音棚大声听|专业录音棚听|百万豪装|百万级|录音棚试听|音响试听|音箱试听|耳机试听|车载音响|沉浸式试听|此时此刻|amv|mad|混剪|踩点|高燃|剪辑|鬼畜|日文版|日语版|韩文版|ktv|mtv|左耳.*右耳|毕业歌会/i;
  const badAuthorsRe = /jlrs-?leofm/i;
  const goodRe = /官方mv|官方版|原唱|hi-?res|无损|flac|4k|唱片|太合|索尼|环球|华纳|杰威尔|滚石|福茂|英皇|相信音乐|放映员|完整版|单曲|歌词/i;
  const userWantedBad = badRe.test(`${cleanSong} ${cleanArtist}`);

  let candidates = [];
  for (const kw of queries) {
    const url = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(kw)}`;
    const r = await jfetch(url, { headers: H, timeoutMs: 20000 }, 2);
    const list = r.body?.data?.result || [];
    for (const item of list) {
      const bvid = item.bvid;
      if (!bvid || candidates.some((c) => c.bvid === bvid)) continue;
      const title = String(item.title || '').replace(/<[^>]+>/g, '').trim();
      const author = String(item.author || '').trim();
      const dur = parseBiliDuration(item.duration);
      if (dur < 80 || dur > 420) continue; // 过滤短视频与几小时合集

      const lowTitle = title.toLowerCase();
      const songTokens = cleanSong.toLowerCase().split(/[\s\-—_/]+/).filter((t) => t.length >= 1);
      if (!songTokens.every((tok) => lowTitle.includes(tok))) continue;

      let score = Math.log10(Math.max(10, Number(item.play) || 10)) * 2.0;
      if (cleanArtist && (title.includes(cleanArtist) || author.includes(cleanArtist))) score += 9;
      if (goodRe.test(title) || goodRe.test(author)) score += 6;
      if (/无损|hi-?res|flac|16\/44|完整版|单曲|歌词|中文字幕/i.test(title)) score += 4;
      if (/官方mv|官方版/i.test(title)) score += 4;
      // 影视片段 MV（如「【电影名】MV」）常在前奏/间奏穿插电影人物对白，权重略低于纯音频无损源
      if (/^【[^】]{2,12}】\s*mv|电影mv|剧情版|影视mv/i.test(title)) score -= 5;
      if (/[-—《》]/.test(title)) score += 2; // 规范歌曲标题格式（歌手-歌名 / 《歌名》）
      if (!userWantedBad && (badRe.test(title) || badAuthorsRe.test(author))) score -= 32;
      if (/live|现场|演唱会|音乐节/i.test(title) && !/live|现场/i.test(cleanSong)) score -= 6;

      candidates.push({ bvid, title, author, dur, play: Number(item.play) || 0, score });
    }
    if (candidates.some((c) => c.score >= 15)) break;
  }

  candidates.sort((a, b) => b.score - a.score);
  if (!candidates.length) {
    throw new Error(`B 站未找到《${cleanSong}》合适的原唱音频`);
  }

  // 3. 按得分依次尝试拉取 DASH 高码率纯音频流
  let picked = null;
  for (const cand of candidates.slice(0, 4)) {
    const view = await jfetch(`https://api.bilibili.com/x/web-interface/view?bvid=${cand.bvid}`, { headers: H }, 2);
    const cid = view.body?.data?.cid;
    if (!cid) continue;
    const play = await jfetch(
      `https://api.bilibili.com/x/player/playurl?bvid=${cand.bvid}&cid=${cid}&fnval=16`,
      { headers: H },
      2
    );
    const audios = (play.body?.data?.dash?.audio || []).sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0));
    if (!audios.length) continue;
    const streamUrl = audios[0].baseUrl || audios[0].base_url || audios[0].backupUrl?.[0];
    if (!streamUrl) continue;
    try {
      await downloadFile(streamUrl, destPath, H, 3);
      const st = fs.statSync(destPath);
      if (st.size > 50 * 1024) {
        picked = { ...cand, bytes: st.size, bandwidth: audios[0].bandwidth || 0 };
        break;
      }
    } catch {}
  }

  if (!picked) throw new Error(`《${cleanSong}》音频流下载失败`);
  log(`[sing-engine] 命中原唱: ${picked.bvid} | ${picked.title} (UP: ${picked.author}, ${picked.dur}s, ${(picked.bytes / 1048576).toFixed(2)}MB)`);
  return picked;
}

// ── Paraformer 歌词精确打点（支持中/英/日多语种识别、任意起点与全曲扫描） ───────
export async function transcribeTimestamps(audioPath, { startSec = 0, maxSec = 120, languageHints = ['zh', 'en', 'ja'] } = {}) {
  const key = getDashscopeKey();
  const WS = loadWsClass();
  if (!key || !WS) return [];

  const pcmPath = `${audioPath}.asr16k.${Date.now()}.wav`;
  try {
    const ssArgs = startSec > 0.05 ? ['-ss', String(startSec.toFixed(2))] : [];
    await ff([...ssArgs, '-i', audioPath, '-t', String(maxSec), '-ac', '1', '-ar', '16000', pcmPath], 90000);
    const pcm = fs.readFileSync(pcmPath).subarray(44);
    if (pcm.length < 3200) return [];
    const sentences = [];
    let prevSentenceEnd = -999;
    const taskId = `sing_asr_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;

    await new Promise((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      const timerGuard = setTimeout(done, Math.max(45000, Math.round(maxSec * 450)));
      const ws = new WS('wss://dashscope.aliyuncs.com/api-ws/v1/inference/', {
        headers: { Authorization: `Bearer ${key}` },
      });
      let sendTimer = null;
      ws.on('open', () => {
        ws.send(JSON.stringify({
          header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
          payload: {
            task_group: 'audio', task: 'asr', function: 'recognition',
            model: 'paraformer-realtime-v2',
            parameters: {
              format: 'pcm',
              sample_rate: 16000,
              ...(Array.isArray(languageHints) && languageHints.length ? { language_hints: languageHints } : {}),
            },
            input: {},
          },
        }));
      });
      ws.on('message', (raw) => {
        let m;
        try { m = JSON.parse(raw.toString()); } catch { return; }
        const ev = m.header?.event;
        if (ev === 'task-started') {
          let off = 0;
          sendTimer = setInterval(() => {
            if (off >= pcm.length) {
              clearInterval(sendTimer);
              sendTimer = null;
              try {
                ws.send(JSON.stringify({ header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' }, payload: { input: {} } }));
              } catch {}
              return;
            }
            try { ws.send(pcm.subarray(off, off + 6400)); } catch {}
            off += 6400;
          }, 12);
        } else if (ev === 'result-generated') {
          const s = m.payload?.output?.sentence;
          if (s?.sentence_end && s.text && String(s.text).trim().length >= 1) {
            const words = Array.isArray(s.words) ? s.words : [];
            const rawBegin = startSec + (Number(s.begin_time) || 0) / 1000;
            const rawEnd = startSec + (Number(s.end_time) || 0) / 1000;
            const sentenceSpan = Number(Math.max(0.1, rawEnd - rawBegin).toFixed(2));
            const isReliableStart = prevSentenceEnd < 0 || (rawBegin - prevSentenceEnd) >= 0.35;
            prevSentenceEnd = Math.max(prevSentenceEnd, rawEnd);
            // 利用 Paraformer 原生词级时间戳，在句号/长分句逗号/明显气口处把 15~25s 粘连大段拆分，
            // 同时严格标记 VAD 静音边界句首 (isSentenceStart) 与原句跨度 (sentenceSpan)，
            // 避免后续把 Paraformer 句内均匀插值的伪词时间戳误当成可靠锚点！
            if (words.length >= 4 && (rawEnd - rawBegin) >= 6.5) {
              const suffixLens = new Array(words.length).fill(0);
              for (let k = words.length - 1; k >= 0; k--) {
                const wl = String(words[k]?.text || '').trim().length;
                suffixLens[k] = wl + (k + 1 < words.length ? suffixLens[k + 1] : 0);
              }
              let chunkWords = [];
              let chunkChars = 0;
              let chunkIdx = 0;
              const flushChunk = () => {
                if (!chunkWords.length) return;
                const cBegin = startSec + (Number(chunkWords[0].begin_time) || 0) / 1000;
                const cEnd = startSec + (Number(chunkWords.at(-1).end_time) || 0) / 1000;
                const cText = chunkWords.map((w) => `${w.text || ''}${w.punctuation || ''}`).join('').trim();
                if (cText) {
                  sentences.push({
                    begin: Number(cBegin.toFixed(3)),
                    end: Number(Math.max(cBegin + 0.3, cEnd).toFixed(3)),
                    text: cText,
                    isSentenceStart: chunkIdx === 0 ? isReliableStart : false,
                    sentenceSpan,
                  });
                  chunkIdx += 1;
                }
                chunkWords = [];
                chunkChars = 0;
              };
              for (let k = 0; k < words.length; k++) {
                const w = words[k];
                const prev = chunkWords.at(-1);
                const gapSec = prev ? ((Number(w.begin_time) || 0) - (Number(prev.end_time) || 0)) / 1000 : 0;
                const remChars = suffixLens[k];
                if (chunkWords.length && gapSec >= 0.55 && chunkChars >= 4 && remChars >= 4) {
                  flushChunk();
                }
                chunkWords.push(w);
                chunkChars += String(w.text || '').trim().length;
                const punc = String(w.punctuation || '');
                const nextRem = k + 1 < words.length ? suffixLens[k + 1] : 0;
                const isStrongStop = /[。！？.!?]/.test(punc) && chunkChars >= 4 && nextRem >= 4;
                const isClauseStop = /[，,；;]/.test(punc) && chunkChars >= 6 && nextRem >= 5;
                if (isStrongStop || isClauseStop) {
                  flushChunk();
                }
              }
              flushChunk();
            } else {
              sentences.push({
                begin: Number(rawBegin.toFixed(3)),
                end: Number(Math.max(rawBegin + 0.3, rawEnd).toFixed(3)),
                text: String(s.text).trim(),
                isSentenceStart: isReliableStart,
                sentenceSpan,
              });
            }
          }
        } else if (ev === 'task-finished' || ev === 'task-failed') {
          if (sendTimer) clearInterval(sendTimer);
          clearTimeout(timerGuard);
          try { ws.close(); } catch {}
          done();
        }
      });
      ws.on('error', () => { if (sendTimer) clearInterval(sendTimer); clearTimeout(timerGuard); done(); });
      ws.on('close', () => { if (sendTimer) clearInterval(sendTimer); clearTimeout(timerGuard); done(); });
    });
    return sentences;
  } catch {
    return [];
  } finally {
    try { fs.unlinkSync(pcmPath); } catch {}
  }
}

// ── 歌词时间轴规范化与标准 LRC 序列化/解析（供 MV 渲染器直读） ────────────────
function cleanLyricSegmentText(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .replace(/^[，。、；：,.!?\-—~\s]+/, '')
    .replace(/[。，、；：,\s]+$/, '')
    .trim();
}

function splitLongLyricLine(item, maxChars = 22) {
  const clean = cleanLyricSegmentText(item.text);
  if (!clean) return [];
  const start = Number(item.start);
  const end = Math.max(start + 0.35, Number(item.end));
  if (clean.length <= maxChars) return [{ start, end, text: clean }];

  // 按标点或空白切分成自然乐句，再按字数比例分配起止时间
  const parts = clean
    .split(/(?<=[，。、；！？,!?])|\s{2,}/)
    .map((p) => cleanLyricSegmentText(p))
    .filter(Boolean);

  if (parts.length <= 1) return [{ start, end, text: clean }];

  const merged = [];
  for (const p of parts) {
    if (merged.length && (merged[merged.length - 1].length + p.length + 1) <= maxChars) {
      merged[merged.length - 1] = `${merged[merged.length - 1]} ${p}`;
    } else {
      merged.push(p);
    }
  }
  if (merged.length <= 1) return [{ start, end, text: clean }];

  const totalChars = merged.reduce((sum, s) => sum + Math.max(1, s.length), 0);
  const dur = end - start;
  let cursor = start;
  return merged.map((seg, idx) => {
    const share = idx === merged.length - 1
      ? Math.max(0.3, end - cursor)
      : Math.max(0.3, dur * (Math.max(1, seg.length) / totalChars));
    const segStart = cursor;
    const segEnd = idx === merged.length - 1 ? end : Math.min(end, cursor + share);
    cursor = segEnd;
    return {
      start: Number(segStart.toFixed(3)),
      end: Number(Math.max(segStart + 0.25, segEnd).toFixed(3)),
      text: seg,
    };
  });
}

function buildAlignedLyrics({
  asrSents = [],
  trimRelStart = 0,
  trimRelEnd = 0,
  introShift = 0.10,
  finalDur = 0,
  rawLyrics = '',
  skipPreSplit = false,
} = {}) {
  const rows = [];
  const upperBound = trimRelEnd > trimRelStart ? trimRelEnd + 0.20 : Infinity;

  if (Array.isArray(asrSents) && asrSents.length > 0) {
    for (const s of asrSents) {
      const b = Number(s.begin ?? s.start);
      const e = Number(s.end ?? (b + 2.5));
      if (!Number.isFinite(b) || !Number.isFinite(e)) continue;
      if (e < trimRelStart + 0.05 || b > upperBound) continue;
      const shiftedStart = Math.max(0, b - trimRelStart + introShift);
      const shiftedEnd = Math.min(finalDur > 0 ? finalDur : Infinity, Math.max(shiftedStart + 0.35, e - trimRelStart + introShift));
      if (finalDur > 0 && shiftedStart >= finalDur - 0.15) continue;
      if (skipPreSplit) {
        const clean = cleanLyricSegmentText(s.text);
        if (clean) {
          rows.push({
            start: Number(shiftedStart.toFixed(3)),
            end: Number(shiftedEnd.toFixed(3)),
            text: clean,
            isSentenceStart: Boolean(s.isSentenceStart),
            sentenceSpan: Number(s.sentenceSpan) || 0,
          });
        }
      } else {
        const pieces = splitLongLyricLine({ start: shiftedStart, end: shiftedEnd, text: s.text });
        pieces.forEach((piece, pIdx) => {
          rows.push({
            ...piece,
            isSentenceStart: pIdx === 0 ? Boolean(s.isSentenceStart) : false,
            sentenceSpan: Number(s.sentenceSpan) || 0,
          });
        });
      }
    }
  } else if (rawLyrics && finalDur > 2) {
    // 原创歌曲无 Paraformer 凭据时的优雅兜底：过滤 [verse]/[chorus] 结构标签并均匀映射时间轴
    const plainLines = String(rawLyrics)
      .split(/\r?\n/)
      .map((l) => l.replace(/\[[^\]]*\]/g, '').trim())
      .filter((l) => l.length >= 1);
    if (plainLines.length) {
      const usableStart = Math.min(finalDur * 0.15, introShift + 1.2);
      const usableEnd = Math.max(usableStart + 2.0, finalDur - 1.5);
      const weights = plainLines.map((l) => Math.max(4, l.length));
      const wSum = weights.reduce((a, b) => a + b, 0);
      let cursor = usableStart;
      plainLines.forEach((line, idx) => {
        const span = (usableEnd - usableStart) * (weights[idx] / wSum);
        const segEnd = idx === plainLines.length - 1 ? usableEnd : cursor + span;
        rows.push({
          start: Number(cursor.toFixed(3)),
          end: Number(Math.max(cursor + 0.4, segEnd).toFixed(3)),
          text: line,
        });
        cursor = segEnd;
      });
    }
  }

  return rows
    .filter((r) => r.text && Number.isFinite(r.start))
    .sort((a, b) => a.start - b.start)
    .map((r, i, arr) => {
      const nextStart = arr[i + 1]?.start;
      const clampedEnd = Number.isFinite(nextStart)
        ? Math.min(r.end, Math.max(r.start + 0.25, nextStart - 0.04))
        : r.end;
      return {
        start: Number(r.start.toFixed(3)),
        end: Number(Math.max(r.start + 0.25, clampedEnd).toFixed(3)),
        text: r.text,
        ...(r.isSentenceStart !== undefined ? { isSentenceStart: Boolean(r.isSentenceStart) } : {}),
        ...(r.sentenceSpan !== undefined ? { sentenceSpan: Number(r.sentenceSpan) || 0 } : {}),
      };
    });
}

function formatLrcTimestamp(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const mins = Math.floor(s / 60);
  const rem = s - mins * 60;
  const whole = Math.floor(rem);
  const cs = Math.min(99, Math.round((rem - whole) * 100));
  return `[${String(mins).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${String(cs).padStart(2, '0')}]`;
}

export function formatLrc(lyrics = [], { title = '', artist = '', by = '小鲸鲸' } = {}) {
  const header = [];
  if (title) header.push(`[ti:${title}]`);
  if (artist) header.push(`[ar:${artist}]`);
  if (by) header.push(`[by:${by}]`);
  const body = (Array.isArray(lyrics) ? lyrics : [])
    .filter((l) => l && l.text && Number.isFinite(Number(l.start)))
    .map((l) => `${formatLrcTimestamp(l.start)}${String(l.text).trim()}`);
  return [...header, ...body].join('\n') + (body.length ? '\n' : '');
}

export function parseLrc(lrcText = '') {
  const rows = [];
  const tagRe = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g;
  for (const rawLine of String(lrcText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const times = [];
    let m;
    tagRe.lastIndex = 0;
    while ((m = tagRe.exec(line)) !== null) {
      const mm = Number(m[1]);
      const ss = Number(m[2]);
      const fracStr = m[3] || '0';
      const frac = Number(fracStr) / Math.pow(10, fracStr.length);
      times.push(mm * 60 + ss + frac);
    }
    if (!times.length) continue;
    const text = line.replace(tagRe, '').trim();
    if (!text) continue;
    for (const t of times) {
      rows.push({ start: Number(t.toFixed(3)), end: Number((t + 4.0).toFixed(3)), text });
    }
  }
  rows.sort((a, b) => a.start - b.start);
  for (let i = 0; i < rows.length - 1; i++) {
    // 若下一行是同一时间戳的双语翻译行，跳过截断，沿用下一句起点
    let nextDistinct = null;
    for (let j = i + 1; j < rows.length; j++) {
      if (rows[j].start - rows[i].start > 0.06) {
        nextDistinct = rows[j].start;
        break;
      }
    }
    if (nextDistinct !== null) {
      rows[i].end = Number(Math.max(rows[i].start + 0.3, nextDistinct - 0.05).toFixed(3));
    }
  }
  return rows;
}

function stripLyricPunct(text) {
  return String(text || '').replace(/[\s，。、；：！？,.!?\-—~"'「」『』()（）\[\]【】]/g, '');
}

function lyricTimingWeight(text) {
  const s = String(text || '').trim();
  if (!s) return 1;
  const cjk = (s.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g) || []).length;
  const latinWords = s.match(/[A-Za-z0-9]+/g) || [];
  const latinWeight = latinWords.reduce((acc, w) => acc + Math.max(1, Math.round(w.length * 0.45)), 0);
  return Math.max(2, cjk + latinWeight);
}

function distributeLinesInAnchor(anchor, rawLines = []) {
  const start = Number(anchor.start);
  const end = Math.max(start + 0.35, Number(anchor.end));
  const dur = end - start;
  let lines = rawLines.map((l) => cleanLyricSegmentText(l)).filter(Boolean);
  if (!lines.length) return [];
  if (lines.length === 1) {
    return [{ start: Number(start.toFixed(3)), end: Number(end.toFixed(3)), text: lines[0] }];
  }

  // 防止在极短锚点里拆出过碎闪现字幕（每句至少预留 ~0.45s）
  while (lines.length > 1 && dur / lines.length < 0.45) {
    let bestIdx = 0;
    let bestLen = Infinity;
    for (let i = 0; i < lines.length - 1; i++) {
      const comb = lines[i].length + lines[i + 1].length;
      if (comb < bestLen) {
        bestLen = comb;
        bestIdx = i;
      }
    }
    lines.splice(bestIdx, 2, `${lines[bestIdx]} ${lines[bestIdx + 1]}`);
  }
  if (lines.length === 1) {
    return [{ start: Number(start.toFixed(3)), end: Number(end.toFixed(3)), text: lines[0] }];
  }

  const weights = lines.map((l) => lyricTimingWeight(l));
  const totalW = weights.reduce((a, b) => a + b, 0);
  let cursor = start;
  return lines.map((text, idx) => {
    const segStart = cursor;
    const isLast = idx === lines.length - 1;
    const rawEnd = isLast ? end : start + dur * (weights.slice(0, idx + 1).reduce((a, b) => a + b, 0) / totalW);
    const maxAllowedEnd = isLast ? end : Math.max(segStart + 0.24, end - 0.24 * (lines.length - 1 - idx));
    const segEnd = isLast ? end : Math.min(maxAllowedEnd, Math.max(segStart + 0.24, rawEnd));
    cursor = segEnd;
    return {
      start: Number(segStart.toFixed(3)),
      end: Number(Math.max(segStart + 0.2, isLast ? end : segEnd - 0.04).toFixed(3)),
      text,
    };
  });
}

function distributeBilingualPairsInAnchor(anchor, rawPairs = []) {
  const cleanPairs = [];
  for (const p of (Array.isArray(rawPairs) ? rawPairs : [])) {
    if (!Array.isArray(p) || p.length < 1) continue;
    const ja = cleanLyricSegmentText(p[0]);
    const zh = cleanLyricSegmentText(p[1] || '');
    if (ja) cleanPairs.push([ja, zh]);
  }
  if (!cleanPairs.length) return [];
  const distributedJa = distributeLinesInAnchor(anchor, cleanPairs.map((p) => p[0]));
  // 若 distributeLinesInAnchor 因时长极短合并了相邻句，对应中文翻译也保持单句回退
  if (distributedJa.length !== cleanPairs.length) {
    const start = Number(anchor.start);
    const end = Math.max(start + 0.35, Number(anchor.end));
    const mergedJa = cleanPairs.map((p) => p[0]).join(' ');
    const mergedZh = cleanPairs.map((p) => p[1]).filter(Boolean).join(' ');
    const rows = [{ start: Number(start.toFixed(3)), end: Number(end.toFixed(3)), text: mergedJa }];
    if (mergedZh) rows.push({ start: Number(start.toFixed(3)), end: Number(end.toFixed(3)), text: mergedZh });
    return rows;
  }
  const rows = [];
  for (let i = 0; i < distributedJa.length; i++) {
    const slot = distributedJa[i];
    const [ja, zh] = cleanPairs[i];
    rows.push({ start: slot.start, end: slot.end, text: ja });
    if (zh) rows.push({ start: slot.start, end: slot.end, text: zh });
  }
  return rows;
}

function fallbackSplitAnchors(anchors = []) {
  return anchors.flatMap((a) => splitLongLyricLine(a));
}

function calcCharOverlapRatio(asrText, refText) {
  const a = stripLyricPunct(asrText).toLowerCase();
  const b = stripLyricPunct(refText).toLowerCase();
  if (a.length < 12 || b.length < 12) return 0;
  const refSet = new Set(b);
  let hit = 0;
  for (const ch of a) {
    if (refSet.has(ch)) hit += 1;
  }
  return hit / a.length;
}

function lcsLength(a = '', b = '') {
  const n = a.length;
  const m = b.length;
  if (!n || !m) return 0;
  let prev = new Array(m + 1).fill(0);
  let curr = new Array(m + 1).fill(0);
  for (let i = 1; i <= n; i++) {
    const ca = a[i - 1];
    for (let j = 1; j <= m; j++) {
      curr[j] = ca === b[j - 1]
        ? prev[j - 1] + 1
        : (prev[j] >= curr[j - 1] ? prev[j] : curr[j - 1]);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
    curr.fill(0);
  }
  return prev[m];
}

function calcAnchorOfficialSimilarity(asrText, offText, offNextText = '') {
  const a = stripLyricPunct(asrText).toLowerCase();
  const b0 = stripLyricPunct(offText).toLowerCase();
  const b1 = stripLyricPunct(offNextText).toLowerCase();
  if (a.length < 3 || b0.length < 3) return 0;

  const headK = Math.min(5, a.length, b0.length);
  const headLcs = lcsLength(a.slice(0, headK), b0.slice(0, Math.min(b0.length, headK + 2)));
  // 防止把官方长句的后半段错误锚定到该句起点
  if (b0.length >= 6 && headLcs < 1) return 0;
  const headScore = headLcs / headK;

  const aSelf = a.slice(0, Math.min(a.length, b0.length + 2, 22));
  const bSelf = b0.slice(0, 22);
  const selfScore = lcsLength(aSelf, bSelf) / Math.max(1, Math.min(aSelf.length, bSelf.length));

  const cmpLen = Math.min(22, Math.max(6, b0.length));
  const aSlice = a.slice(0, Math.min(a.length, cmpLen));
  const bWin = (b0 + b1).slice(0, Math.min((b0 + b1).length, Math.max(aSlice.length + 3, b0.length), 26));
  const bodyScore = lcsLength(aSlice, bWin) / Math.max(1, Math.min(aSlice.length, b0.length));

  return 0.45 * headScore + 0.35 * selfScore + 0.20 * bodyScore;
}

/**
 * 轻量联网检索官方标准参考歌词（同时保留精确逐句 LRC 与双语译词 tlyric）：
 *  - 通过与 Paraformer ASR 实唱文本的字符重合度校验，彻底避免同名异曲误匹配；
 *  - 返回结构化 { text, timedRows, transRows, label, score }，供下方「静音锚点分段线性对齐器」使用！
 */
async function fetchOfficialReferenceLyrics(songTitle, artist = '', asrJoinedText = '', log = console.error, expectedSpanSec = 0) {
  const title = String(songTitle || '').replace(/[《》]/g, '').trim();
  if (!title) return null;
  const creditRe = /^(作词|作曲|词曲|编曲|制作人|演唱|歌手|原唱|词|曲|混音|母带|母带工程|录音|录音室|配唱|人声|吉他|钢琴|贝斯|鼓|弦乐|弦乐团|古筝|琵琶|二胡|笛子|萧|箫|和声|合声|出品|发行|监制|策划|企划|统筹|文案|封面|鸣谢|版权|制作|编曲人|混音师|录音师|歌曲|专辑|OP|SP|Lyricist|Composer|Arranger|Producer|Vocal|Piano|Guitar|Bass|Drums|Strings|Mix|Master)\s*[:：]/i;
  const titleEsc = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const titleHeaderRe = new RegExp(`^${titleEsc}\\s*[-—–/:：]`, 'i');
  const isNonLyricLine = (rawText, sec = 999) => {
    const t = String(rawText || '').replace(/\s+/g, ' ').trim();
    if (!t) return true;
    if (creditRe.test(t)) return true;
    if (/^(纯音乐|此歌曲为没有填词|LRC|QQ音乐|网易云音乐|——+|---+)/i.test(t)) return true;
    if (sec < 16 && (titleHeaderRe.test(t) || t === title)) return true;
    return false;
  };
  const cleanNeteasePlain = (lrcStr) => String(lrcStr || '')
    .split(/\r?\n/)
    .map((l) => l.replace(/\[[^\]]*\]/g, '').replace(/\s+/g, ' ').trim())
    .filter((l) => !isNonLyricLine(l, 999))
    .join('\n');
  const parseNeteaseTimed = (lrcStr) => parseLrc(lrcStr || '')
    .map((r) => ({
      start: r.start,
      end: r.end,
      text: cleanLyricSegmentText(String(r.text || '').replace(/…+$/g, '').replace(/\.{3,}$/g, '')),
    }))
    .filter((r) => r.text && !isNonLyricLine(r.text, r.start));

  const queries = [...new Set([`${title} ${String(artist || '').trim()}`.trim(), title].filter(Boolean))];
  let best = { score: 0, rawScore: 0, text: '', timedRows: [], transRows: [], label: '' };

  for (const qStr of queries) {
    try {
      const r1 = await fetch(`https://music.163.com/api/search/get/web?s=${encodeURIComponent(qStr)}&type=1&limit=6`, {
        headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://music.163.com/' },
        signal: AbortSignal.timeout(7000),
      });
      if (!r1.ok) continue;
      const j1 = await r1.json();
      const songs = (j1?.result?.songs || []).filter((s) => !/(伴奏|instrumental|karaoke|纯音乐|消音)/i.test(String(s?.name || '')));
      for (const s of songs.slice(0, 6)) {
        try {
          const r2 = await fetch(`https://music.163.com/api/song/lyric?id=${s.id}&lv=1&kv=1&tv=1`, {
            headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://music.163.com/' },
            signal: AbortSignal.timeout(7000),
          });
          if (!r2.ok) continue;
          const j2 = await r2.json();
          const rawLrc = j2?.lrc?.lyric || '';
          const plain = cleanNeteasePlain(rawLrc);
          if (plain.length < 40) continue;
          const score = calcCharOverlapRatio(asrJoinedText, plain);
          const revScore = calcCharOverlapRatio(plain, asrJoinedText);
          const f1Score = (score > 0 && revScore > 0) ? ((2 * score * revScore) / (score + revScore)) : score;
          const timedRows = parseNeteaseTimed(rawLrc);
          const transRows = parseNeteaseTimed(j2?.tlyric?.lyric || '');
          const artistStr = (s.artists || []).map((a) => a.name).join('/');
          const songNameStr = String(s?.name || '');
          const isLiveOrCut = /(\(|（)(?:live|现场|片段|剪辑|节选|纯享|铃声|dj|加速|降调)[^)）]*(\)|）)|\blive\b/i.test(songNameStr);
          const candDurSec = Number(s?.duration || 0) / 1000;
          const lastLyricTs = timedRows.length ? Number(timedRows[timedRows.length - 1].start || 0) : 0;
          const effectiveCandSpan = Math.max(candDurSec, lastLyricTs);
          const shortCutPenalty = (expectedSpanSec >= 90 && effectiveCandSpan > 0 && effectiveCandSpan < expectedSpanSec * 0.65)
            ? -0.32
            : 0;
          const livePenalty = isLiveOrCut ? -0.08 : 0;
          const artistBonus = (artist && artistStr.includes(artist.replace(/\s+/g, ''))) ? 0.05 : 0;
          const timedBonus = timedRows.length >= 6 ? 0.03 : 0;
          const coverageBonus = Math.min(0.04, timedRows.length / 800);
          const totalScore = f1Score + artistBonus + timedBonus + coverageBonus + livePenalty + shortCutPenalty;
          if (score >= 0.35 && totalScore > best.score) {
            const tPlain = cleanNeteasePlain(j2?.tlyric?.lyric || '');
            const combined = tPlain.length >= 40 ? `${plain}\n\n[参考中文译词]\n${tPlain}` : plain;
            best = {
              score: totalScore,
              rawScore: score,
              text: combined,
              timedRows,
              transRows,
              label: `${s.name}-${artistStr} (id=${s.id}, match=${(score * 100).toFixed(0)}%, f1=${(f1Score * 100).toFixed(0)}%, timed=${timedRows.length})`,
            };
          }
        } catch {}
      }
      if (best.score >= 0.78 && best.timedRows.length >= 10) break;
    } catch {}
  }

  if (best.text) {
    log(`[sing-engine] 📖 命中官方参考歌词: ${best.label}`);
    return {
      text: best.text,
      timedRows: best.timedRows,
      transRows: best.transRows,
      label: best.label,
      score: best.rawScore,
    };
  }
  return null;
}

/**
 * 永久根治字幕漂移的核心对齐器：官方逐句 LRC × Paraformer 静音句首锚点分段线性翘曲 (Piecewise Linear Warp)
 *  - 彻底避开 Paraformer 在连续 30~60s 无气口乐段内按字数均匀插值导致的 1.5~3s 字幕滞后；
 *  - 仅采信 VAD 静音边界句首 (isSentenceStart) 或短句 (sentenceSpan <= 7.5s) 作为可靠时间锚点；
 *  - 通过全局偏置聚类 + 单调动态规划 (DP) 自动免疫副歌重复误配，并精确吸收不同前奏/间奏长度差；
 *  - 通过局部语速校验 ([0.94, 1.06]) 自动拒绝对变速 DJ / 改编版强行套用原曲 LRC，无缝回退 LLM 校对。
 */
export function alignOfficialTimedLrcToAsr(officialRows = [], transRows = [], anchors = [], { isJapanese = false, log = console.error } = {}) {
  if (!Array.isArray(officialRows) || officialRows.length < 4 || !Array.isArray(anchors) || anchors.length < 3) {
    return null;
  }

  // Paraformer 流式起音识别普遍存在 ~0.20s 固有延迟，补偿后与真实音节起音 (faster-whisper DTW) 误差 < 0.10s
  const ASR_ONSET_LEAD = 0.20;

  const reliable = anchors
    .map((a, idx) => ({
      ...a,
      origIdx: idx,
      asrT: Math.max(0, Number(a.start) - ASR_ONSET_LEAD),
      dur: Math.max(0.2, Number(a.end) - Number(a.start)),
    }))
    .filter((a) => a.isSentenceStart || (a.sentenceSpan > 0 && a.sentenceSpan <= 7.5) || (!a.sentenceSpan && a.dur <= 6.0));

  if (reliable.length < 3) {
    log(`[sing-engine] ℹ️ 可靠静音锚点不足 (${reliable.length})，跳过官方时间轴翘曲`);
    return null;
  }

  // 1. 生成 (reliableAnchor, officialRow) 候选匹配对
  const candidates = [];
  for (let ai = 0; ai < reliable.length; ai++) {
    const aText = reliable[ai].text;
    const aCompactLen = stripLyricPunct(aText).length;
    if (aCompactLen < 3) continue;
    for (let oi = 0; oi < officialRows.length; oi++) {
      const oText = officialRows[oi].text;
      const oNext = officialRows[oi + 1]?.text || '';
      const minLen = Math.min(aCompactLen, stripLyricPunct(oText).length);
      if (minLen < 3) continue;
      const sim = calcAnchorOfficialSimilarity(aText, oText, oNext);
      const minSim = minLen <= 4 ? 0.58 : 0.46;
      if (sim >= minSim) {
        candidates.push({
          ai,
          oi,
          sim,
          asrT: reliable[ai].asrT,
          offT: Number(officialRows[oi].start),
          dt: reliable[ai].asrT - Number(officialRows[oi].start),
        });
      }
    }
  }
  if (candidates.length < 3) {
    log(`[sing-engine] ℹ️ 官方 LRC 锚点候选不足 (${candidates.length})，回退 LLM 校对`);
    return null;
  }

  // 2. 全局偏置聚类（±4.5s 窗内加权得票最高，天然区分真位置与重复副歌）
  let bestGlobalOffset = 0;
  let bestClusterWeight = -1;
  for (const c of candidates) {
    const bestByAi = new Map();
    for (const o of candidates) {
      if (Math.abs(o.dt - c.dt) <= 4.5) {
        const prev = bestByAi.get(o.ai) || 0;
        if (o.sim > prev) bestByAi.set(o.ai, o.sim);
      }
    }
    let w = 0;
    for (const v of bestByAi.values()) w += v;
    if (w > bestClusterWeight) {
      bestClusterWeight = w;
      bestGlobalOffset = c.dt;
    }
  }

  // 3. 单调动态规划 (DP) 选出全局最优、时间一致的锚点链（支持跨间奏长度差，彻底根治如《旅行的意义》副歌/二段间奏差 7s 导致跳过整段锚点的错位 Bug！）
  const filtered = candidates
    .filter((c) => Math.abs(c.dt - bestGlobalOffset) <= 26.0)
    .sort((x, y) => (x.ai - y.ai) || (x.oi - y.oi));
  if (filtered.length < 3) {
    log('[sing-engine] ℹ️ 官方 LRC 偏置簇内候选不足，回退 LLM 校对');
    return null;
  }

  const maxGapBetweenOfficial = (oiA, oiB) => {
    let maxG = 0;
    for (let g = oiA; g < oiB; g++) {
      const gap = Number(officialRows[g + 1]?.start || 0) - Number(officialRows[g]?.start || 0);
      if (gap > maxG) maxG = gap;
    }
    return maxG;
  };

  const n = filtered.length;
  const dp = new Array(n).fill(-1e9);
  const parent = new Array(n).fill(-1);
  for (let i = 0; i < n; i++) {
    const c = filtered[i];
    const base = c.sim * 2.2 - 0.025 * Math.min(26, Math.abs(c.dt - bestGlobalOffset));
    dp[i] = base;
    for (let j = 0; j < i; j++) {
      const p = filtered[j];
      if (p.ai >= c.ai || p.oi >= c.oi) continue;
      const dOff = c.offT - p.offT;
      const dAsr = c.asrT - p.asrT;
      if (dOff < 1.0 || dAsr < 0.8) continue;
      const deltaDt = Math.abs(c.dt - p.dt);
      const ratio = dAsr / dOff;
      const interludeGap = maxGapBetweenOfficial(p.oi, c.oi);
      // 只要两句间跨过 >=5.0s 的间奏/段落空隙，允许原曲与翻唱伴奏存在最多 18s 的间奏时长差！
      const ok = interludeGap >= 5.0
        ? (deltaDt <= 18.0 && dAsr >= 3.5)
        : (dOff < 15.0
          ? (ratio >= 0.88 && ratio <= 1.12 && deltaDt <= 1.35)
          : (ratio >= 0.82 && ratio <= 1.20 && deltaDt <= Math.min(12.0, dOff * 0.18)));
      if (!ok) continue;
      const jumpPenalty = interludeGap >= 5.0 ? 0.06 * deltaDt : 0.35 * deltaDt;
      const candScore = dp[j] + base - jumpPenalty;
      if (candScore > dp[i]) {
        dp[i] = candScore;
        parent[i] = j;
      }
    }
  }

  let bestEnd = 0;
  for (let i = 1; i < n; i++) {
    if (dp[i] > dp[bestEnd]) bestEnd = i;
  }
  const chain = [];
  for (let cur = bestEnd; cur >= 0; cur = parent[cur]) {
    chain.push(filtered[cur]);
  }
  chain.reverse();

  // 4. 离群锚点修剪（剔除单点起音毛刺）
  let changed = true;
  while (changed && chain.length >= 3) {
    changed = false;
    for (let k = 1; k < chain.length - 1; k++) {
      const prev = chain[k - 1];
      const cur = chain[k];
      const next = chain[k + 1];
      if (Math.abs(next.dt - prev.dt) < 0.70) {
        const u = (cur.offT - prev.offT) / Math.max(0.1, next.offT - prev.offT);
        const interpDt = prev.dt + u * (next.dt - prev.dt);
        if (Math.abs(cur.dt - interpDt) > 0.90) {
          chain.splice(k, 1);
          changed = true;
          break;
        }
      }
    }
    if (changed) continue;
    if (chain.length >= 3 && (chain[1].offT - chain[0].offT) < 15.0 && Math.abs(chain[0].dt - chain[1].dt) > 1.15) {
      chain.shift();
      changed = true;
      continue;
    }
    const L = chain.length;
    if (L >= 3 && (chain[L - 1].offT - chain[L - 2].offT) < 15.0 && Math.abs(chain[L - 1].dt - chain[L - 2].dt) > 1.15) {
      chain.pop();
      changed = true;
    }
  }

  // 5. 严格验收门禁（覆盖度 + 局部语速比校验，杜绝变速 DJ / 异版错配）
  const asrSpan = Math.max(1, anchors[anchors.length - 1].start - anchors[0].start);
  const minReq = asrSpan >= 60 ? 4 : 3;
  if (chain.length < minReq) {
    log(`[sing-engine] ℹ️ 官方 LRC 验证锚点不足 (${chain.length}/${minReq})，回退 LLM 校对`);
    return null;
  }
  const coveredSpan = chain[chain.length - 1].asrT - chain[0].asrT;
  const minCover = Math.min(asrSpan * 0.38, Math.max(18, asrSpan - 28));
  if (coveredSpan < minCover && chain.length < 6) {
    log(`[sing-engine] ℹ️ 官方 LRC 锚点覆盖跨度不足 (${coveredSpan.toFixed(1)}s/${asrSpan.toFixed(1)}s)，回退 LLM 校对`);
    return null;
  }

  const localRatios = [];
  for (let k = 0; k < chain.length - 1; k++) {
    const dOff = chain[k + 1].offT - chain[k].offT;
    const dAsr = chain[k + 1].asrT - chain[k].asrT;
    if (dOff >= 3.0 && dOff <= 28.0) {
      localRatios.push(dAsr / dOff);
    }
  }
  if (localRatios.length >= 2) {
    localRatios.sort((x, y) => x - y);
    const medRatio = localRatios[Math.floor(localRatios.length / 2)];
    if (medRatio < 0.94 || medRatio > 1.06) {
      log(`[sing-engine] ℹ️ 检测到显著变速/改编 (tempoRatio=${medRatio.toFixed(3)})，回退 LLM 校对`);
      return null;
    }
  }

  // 6. 间奏感知分段线性时间翘曲 (Interlude-Aware Piecewise Linear Warp)
  // 若两锚点间存在 >=7.5s 间奏且偏置跳变 >0.55s（例如 B 站版比网易云版少 0.9s 间奏），
  // 间奏前沿用前锚点常量偏置、间奏后切到后锚点常量偏置，零拉伸失真！
  const segments = [];
  for (let k = 0; k < chain.length - 1; k++) {
    const A = chain[k];
    const B = chain[k + 1];
    let splitAfterOffIdx = -1;
    if (Math.abs(B.dt - A.dt) > 0.55) {
      let maxGap = 0;
      let maxGapIdx = -1;
      for (let g = A.oi; g < B.oi; g++) {
        const gap = Number(officialRows[g + 1].start) - Number(officialRows[g].start);
        if (gap > maxGap) {
          maxGap = gap;
          maxGapIdx = g;
        }
      }
      if (maxGap >= 5.0) {
        splitAfterOffIdx = maxGapIdx;
      }
    }
    segments.push({ A, B, splitAfterOffIdx });
  }

  const warpRowTime = (oi, tOff) => {
    if (oi <= chain[0].oi) return tOff + chain[0].dt;
    if (oi >= chain[chain.length - 1].oi) return tOff + chain[chain.length - 1].dt;
    for (const seg of segments) {
      if (oi >= seg.A.oi && oi <= seg.B.oi) {
        if (seg.splitAfterOffIdx >= 0) {
          return oi <= seg.splitAfterOffIdx ? (tOff + seg.A.dt) : (tOff + seg.B.dt);
        }
        const span = Math.max(0.1, seg.B.offT - seg.A.offT);
        const u = (tOff - seg.A.offT) / span;
        return seg.A.asrT + u * (seg.B.asrT - seg.A.asrT);
      }
    }
    return tOff + chain[0].dt;
  };

  // 7. 裁剪到当前音频实际唱段窗口（完美兼容全曲、半首、浅唱切片）并自动配对双语译词
  const clipMinT = Math.max(0.05, anchors[0].start - 2.2);
  const clipMaxT = anchors[anchors.length - 1].end + 2.2;
  const hasBilingualTrans = Array.isArray(transRows) && transRows.length >= 3 && (
    isJapanese || (() => {
      const sampleOrig = officialRows.slice(0, 8).map((r) => r.text).join('');
      const sampleTrans = transRows.slice(0, 8).map((r) => r.text).join('');
      return calcCharOverlapRatio(sampleOrig, sampleTrans) < 0.45;
    })()
  );

  const warpedBase = [];
  for (let oi = 0; oi < officialRows.length; oi++) {
    const r = officialRows[oi];
    const tWarped = warpRowTime(oi, Number(r.start));
    if (tWarped < clipMinT || tWarped > clipMaxT) continue;
    let matchedTrans = '';
    if (hasBilingualTrans) {
      let bestTr = null;
      let bestDiff = 0.26;
      for (const tr of transRows) {
        const diff = Math.abs(Number(tr.start) - Number(r.start));
        if (diff < bestDiff) {
          bestDiff = diff;
          bestTr = tr;
        }
      }
      if (bestTr && bestTr.text && stripLyricPunct(bestTr.text) !== stripLyricPunct(r.text)) {
        matchedTrans = bestTr.text;
      }
    }
    warpedBase.push({
      start: Number(Math.max(0.05, tWarped).toFixed(3)),
      text: r.text,
      trans: matchedTrans,
    });
  }

  const warpedChars = warpedBase.reduce((sum, r) => sum + stripLyricPunct(r.text).length, 0);
  const asrChars = anchors.reduce((sum, a) => sum + stripLyricPunct(a.text).length, 0);
  if (warpedBase.length < 3 || (warpedBase.length < Math.floor(anchors.length * 0.22) && warpedChars < asrChars * 0.45)) {
    log(`[sing-engine] ℹ️ 官方 LRC 窗口裁剪后覆盖偏少 (${warpedBase.length}句, ${warpedChars}/${asrChars}字)，回退 LLM 校对`);
    return null;
  }

  // 8. 硬字幕同步复核门禁：拿对齐后的 LRC 逐句反查实唱 ASR 锚点，若仍有 >=2 句漂移 >2.2s 或 p90 误差 >2.2s，直接拒用官方 LRC 并回退实唱锁死时间轴！
  const syncQa = verifyLrcAlignmentAgainstAsr(warpedBase, reliable);
  if (syncQa.checkedAnchors >= 3 && !syncQa.passed) {
    log(`[sing-engine] ⚠️ 官方 LRC 分段对齐复核未过硬门禁 (${syncQa.summary})，立即弃用并回退实唱 ASR 锁死时间轴！`);
    return null;
  }

  const outRows = [];
  for (let i = 0; i < warpedBase.length; i++) {
    const cur = warpedBase[i];
    const nxt = warpedBase[i + 1];
    const end = nxt
      ? Number(Math.min(cur.start + 7.5, Math.max(cur.start + 0.35, nxt.start - 0.04)).toFixed(3))
      : Number((cur.start + 4.5).toFixed(3));
    outRows.push({ start: cur.start, end, text: cur.text });
    if (cur.trans) {
      outRows.push({ start: cur.start, end, text: cur.trans });
    }
  }

  const dtMin = Math.min(...chain.map((c) => c.dt));
  const dtMax = Math.max(...chain.map((c) => c.dt));
  const interludeJumps = segments.filter((s) => s.splitAfterOffIdx >= 0).length;
  log(
    `[sing-engine] 🎯 官方逐句 LRC × 静音锚点分段对齐成功: ${chain.length}/${reliable.length} 可靠锚点命中 -> ${warpedBase.length} 句`
    + ` (偏置范围 ${dtMin >= 0 ? '+' : ''}${dtMin.toFixed(2)}s~${dtMax >= 0 ? '+' : ''}${dtMax.toFixed(2)}s`
    + `${interludeJumps ? `, 自动吸收 ${interludeJumps} 处间奏长度差` : ''}`
    + `${hasBilingualTrans ? ', 含官方双语译词' : ''})`
  );
  return { rows: outRows, lineCount: warpedBase.length, hasTransCount: warpedBase.filter((x) => x.trans).length };
}

/**
 * 字幕-实唱同步硬质检门禁：
 * 用 Paraformer 实唱静音句首锚点逐句核验最终 LRC 时间轴，揪出任何整段提前/滞后 >2.2s 的错位字幕！
 */
export function verifyLrcAlignmentAgainstAsr(lrcRows = [], asrAnchors = []) {
  const rows = (Array.isArray(lrcRows) ? lrcRows : [])
    .filter((r) => r && r.text && Number.isFinite(Number(r.start)));
  const anchors = (Array.isArray(asrAnchors) ? asrAnchors : [])
    .map((a) => ({
      asrT: Math.max(0, Number(a?.asrT ?? (Number(a?.start ?? a?.begin) - 0.20))),
      text: cleanLyricSegmentText(a?.text || ''),
      isSentenceStart: a?.isSentenceStart !== false,
      dur: Math.max(0.2, Number(a?.end || 0) - Number(a?.start ?? a?.begin ?? 0)),
    }))
    .filter((a) => stripLyricPunct(a.text).length >= 3 && Number.isFinite(a.asrT) && (a.isSentenceStart || a.dur <= 7.5));

  if (rows.length < 3 || anchors.length < 3) {
    return {
      passed: rows.length >= 3,
      checkedAnchors: 0,
      medianErrSec: 0,
      p90ErrSec: 0,
      maxErrSec: 0,
      driftedLines: 0,
      driftedSamples: [],
      summary: rows.length >= 3 ? `PASS (skip_few_anchors, rows=${rows.length})` : `FAIL (no_lyrics, rows=${rows.length})`,
    };
  }

  const errs = [];
  const driftedSamples = [];
  for (const anc of anchors) {
    let bestRow = null;
    let bestScore = -1;
    let bestErr = 999;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const dt = Math.abs(Number(r.start) - anc.asrT);
      if (dt > 18.0) continue; // 避免跨副歌匹配到另一段重复副歌
      const nextText = rows[i + 1]?.text || '';
      const sim = calcAnchorOfficialSimilarity(anc.text, r.text, nextText);
      if (sim < 0.48) continue;
      const score = sim * 2.5 - dt * 0.05;
      if (score > bestScore) {
        bestScore = score;
        bestRow = r;
        bestErr = dt;
      }
    }
    if (bestRow) {
      errs.push(bestErr);
      if (bestErr > 2.2) {
        driftedSamples.push({
          asrSec: Number(anc.asrT.toFixed(1)),
          lrcSec: Number(Number(bestRow.start).toFixed(1)),
          errSec: Number(bestErr.toFixed(2)),
          text: String(bestRow.text).slice(0, 18),
        });
      }
    }
  }

  if (errs.length < 3) {
    // 堵住静默放水漏洞：中文歌词锚点充足（>=5）却匹配不到 3 句时，大概率为错歌、整段偏移 >18s 或严重漏唱，严禁返回 passed: true！
    const cjkRowCount = rows.filter((r) => /[\u4e00-\u9fff]{2,}/.test(String(r.text || ''))).length;
    const matchTooLow = anchors.length >= 5 && cjkRowCount >= 5;
    return {
      passed: !matchTooLow,
      checkedAnchors: errs.length,
      medianErrSec: 0,
      p90ErrSec: 0,
      maxErrSec: 0,
      driftedLines: matchTooLow ? anchors.length : 0,
      driftedSamples: [],
      summary: matchTooLow
        ? `FAIL (asr_match_too_low: matched=${errs.length}/${anchors.length}, suspected_wrong_song_or_global_offset)`
        : `PASS (matched=${errs.length}/${anchors.length})`,
    };
  }

  errs.sort((a, b) => a - b);
  const med = errs[Math.floor(errs.length * 0.5)];
  const p90 = errs[Math.min(errs.length - 1, Math.floor(errs.length * 0.9))];
  const mx = errs[errs.length - 1];
  const driftRatio = driftedSamples.length / errs.length;
  // 严格门禁：p90 <= 2.2s 且严重错位句数 <= 1（或占比 < 12% 且无 >= 4.0s 离谱错位）
  const passed = (p90 <= 2.2) && (driftedSamples.length <= 1 || (driftRatio <= 0.12 && mx < 4.0));
  const driftTag = driftedSamples.length
    ? ` [drift:${driftedSamples.slice(0, 3).map((d) => `${d.asrSec}s vs ${d.lrcSec}s`).join(',')}]`
    : '';
  return {
    passed,
    checkedAnchors: errs.length,
    medianErrSec: Number(med.toFixed(2)),
    p90ErrSec: Number(p90.toFixed(2)),
    maxErrSec: Number(mx.toFixed(2)),
    driftedLines: driftedSamples.length,
    driftedSamples: driftedSamples.slice(0, 5),
    summary: `${passed ? 'PASS' : 'FAIL'} (checked=${errs.length}, med=${med.toFixed(2)}s, p90=${p90.toFixed(2)}s, max=${mx.toFixed(2)}s, drifted=${driftedSamples.length}${driftTag})`,
  };
}

/**
 * AutoResearch 字幕时间轴自修复器：
 * 利用 Paraformer 实唱静音句首锚点，对超差（>1.2s）的歌词句执行定向时间吸附（并平滑微调 ±2 邻句以保持严格单调），
 * 可选先执行全局中位偏移校正，专治官方 LRC 与实际翻唱局部停顿/慢拍差 2~3 秒导致的误杀。
 */
function repairLrcBySnappingToAsr(lrcRows = [], asrAnchors = [], { globalShiftFirst = false } = {}) {
  const rows = (Array.isArray(lrcRows) ? lrcRows : [])
    .filter((r) => r && r.text && Number.isFinite(Number(r.start)))
    .map((r) => ({ ...r, start: Number(r.start), end: Number(r.end || (Number(r.start) + 3.0)) }));
  if (rows.length < 3) return rows;

  const anchors = (Array.isArray(asrAnchors) ? asrAnchors : [])
    .map((a) => ({
      asrT: Math.max(0, Number(a?.asrT ?? (Number(a?.start ?? a?.begin) - 0.20))),
      text: cleanLyricSegmentText(a?.text || ''),
      isSentenceStart: a?.isSentenceStart !== false,
      dur: Math.max(0.2, Number(a?.end || 0) - Number(a?.start ?? a?.begin ?? 0)),
    }))
    .filter((a) => stripLyricPunct(a.text).length >= 3 && Number.isFinite(a.asrT) && (a.isSentenceStart || a.dur <= 7.5));
  if (anchors.length < 3) return rows;

  // 合并双语同时间戳行分组，保证主句与译句同步移动
  const groups = [];
  for (let i = 0; i < rows.length; i++) {
    const prev = groups[groups.length - 1];
    if (prev && Math.abs(rows[i].start - prev.origStart) <= 0.05) {
      prev.indices.push(i);
    } else {
      groups.push({ origStart: rows[i].start, start: rows[i].start, text: rows[i].text, indices: [i] });
    }
  }

  const findMatches = (grpList) => {
    const matches = new Map(); // groupIdx -> { asrT, signedDelta, absErr, sim }
    for (const anc of anchors) {
      let bestGi = -1;
      let bestScore = -1;
      let bestDelta = 0;
      let bestSim = 0;
      for (let gi = 0; gi < grpList.length; gi++) {
        const g = grpList[gi];
        const signed = anc.asrT - g.start;
        const dt = Math.abs(signed);
        if (dt > 18.0) continue;
        const nextText = grpList[gi + 1]?.text || '';
        const sim = calcAnchorOfficialSimilarity(anc.text, g.text, nextText);
        if (sim < 0.48) continue;
        const sc = sim * 2.5 - dt * 0.05;
        if (sc > bestScore) {
          bestScore = sc;
          bestGi = gi;
          bestDelta = signed;
          bestSim = sim;
        }
      }
      if (bestGi >= 0) {
        const prev = matches.get(bestGi);
        if (!prev || bestSim > prev.sim) {
          matches.set(bestGi, { asrT: anc.asrT, signedDelta: bestDelta, absErr: Math.abs(bestDelta), sim: bestSim });
        }
      }
    }
    return matches;
  };

  if (globalShiftFirst) {
    const m0 = findMatches(groups);
    const deltas = [...m0.values()].map((v) => v.signedDelta).sort((a, b) => a - b);
    if (deltas.length >= 3) {
      const medShift = deltas[Math.floor(deltas.length * 0.5)];
      if (Math.abs(medShift) >= 0.30 && Math.abs(medShift) <= 12.0) {
        for (const g of groups) {
          g.start = Math.max(0, Number((g.start + medShift).toFixed(3)));
        }
      }
    }
  }

  const m1 = findMatches(groups);
  const locked = new Set();
  const neighborDeltas = new Map();

  for (const [gi, info] of m1.entries()) {
    if (info.absErr > 1.15 && info.absErr <= 14.0) {
      // 直接将超差句吸附回实唱 Paraformer 锚点，并记录邻句温和衰减传播
      groups[gi].start = Math.max(0, Number(info.asrT.toFixed(3)));
      locked.add(gi);
      for (const offset of [-2, -1, 1, 2]) {
        const nb = gi + offset;
        if (nb < 0 || nb >= groups.length) continue;
        const w = Math.abs(offset) === 1 ? 0.55 : 0.25;
        const cur = neighborDeltas.get(nb) || { sum: 0, wsum: 0 };
        cur.sum += info.signedDelta * w;
        cur.wsum += w;
        neighborDeltas.set(nb, cur);
      }
    } else if (info.absErr <= 0.85) {
      locked.add(gi);
    }
  }

  for (const [gi, acc] of neighborDeltas.entries()) {
    if (locked.has(gi) || acc.wsum <= 0) continue;
    const shift = acc.sum / acc.wsum;
    groups[gi].start = Math.max(0, Number((groups[gi].start + shift).toFixed(3)));
  }

  // 严格保持单调递增并回写每句 start / end
  for (let gi = 1; gi < groups.length; gi++) {
    if (groups[gi].start < groups[gi - 1].start + 0.18) {
      groups[gi].start = Number((groups[gi - 1].start + 0.18).toFixed(3));
    }
  }

  const out = rows.map((r) => ({ ...r }));
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    const nextStart = groups[gi + 1]?.start;
    const end = Number.isFinite(nextStart) && nextStart > g.start + 0.25
      ? Number(Math.min(nextStart - 0.04, g.start + 10.0).toFixed(3))
      : Number((g.start + 4.0).toFixed(3));
    for (const idx of g.indices) {
      out[idx].start = g.start;
      out[idx].end = Math.max(g.start + 0.30, end);
    }
  }
  return out;
}

function isBetterSubtitleQa(cand, best) {
  if (!cand) return false;
  if (!best) return true;
  if (cand.passed !== best.passed) return Boolean(cand.passed);
  const cAnch = Number(cand.checkedAnchors) || 0;
  const bAnch = Number(best.checkedAnchors) || 0;
  if ((cAnch >= 3) !== (bAnch >= 3)) return cAnch >= 3;
  const cP90 = Number(cand.p90ErrSec ?? 99);
  const bP90 = Number(best.p90ErrSec ?? 99);
  if (Math.abs(cP90 - bP90) > 0.05) return cP90 < bP90;
  const cDrift = Number(cand.driftedLines ?? 99);
  const bDrift = Number(best.driftedLines ?? 99);
  if (cDrift !== bDrift) return cDrift < bDrift;
  return (Number(cand.maxErrSec ?? 99)) < (Number(best.maxErrSec ?? 99));
}

function calcDryAudioQaFitness(qa) {
  if (!qa) return -999;
  const base = qa.passed ? 100 : 0;
  const oct = Number(qa.octave_glitch_pct) || 0;
  const jmp = Number(qa.excess_jump_pct) || 0;
  const badW = Number(qa.bad_wins) || 0;
  const cov = Number.isFinite(Number(qa.vocal_coverage_pct)) ? Number(qa.vocal_coverage_pct) : 80;
  const phan = Number(qa.phantom_windows) || 0;
  return Number((base - oct * 4.0 - jmp * 4.0 - badW * 8.0 - Math.max(0, 80 - cov) * 1.5 - phan * 3.0).toFixed(2));
}

/**
 * 歌唱 ASR 同音错字与合并句「锚点锁死零时间戳」LLM 校对器：
 *  - 严禁 LLM 自行生成/修改任何时间戳！所有 Paraformer 原生 [start, end] 句锚点不可变；
 *  - 自动检索官方标准歌词文本（仅作文字校对参考，经实唱重合度校验防同名误配），彻底消除同音错字；
 *  - LLM 仅按锚点编号 id 输出严格 JSON 纠错与自然拆句（或输出空数组丢弃纯哼唱/杂音锚点）；
 *  - 程序在每个锚点自身的 [start, end] 区间内按音节/字数权重确定性插值，数学上彻底根绝跳掉间奏或中后段歌词脱轨！
 */
export async function proofreadLyricsWithLlm(lyrics = [], { songTitle = '', artist = '', isOriginal = false, rawLyrics = '', skipOfficialTimedLrc = false, log = console.error } = {}) {
  if (!Array.isArray(lyrics) || lyrics.length === 0) return [];
  const anchors = lyrics
    .map((r, idx) => {
      const start = Number(r?.start ?? r?.begin);
      const rawEnd = Number(r?.end);
      const nextStart = Number(lyrics[idx + 1]?.start ?? lyrics[idx + 1]?.begin);
      let end = Number.isFinite(rawEnd) && rawEnd > start + 0.25
        ? rawEnd
        : (Number.isFinite(nextStart) && nextStart > start + 0.35 ? nextStart - 0.05 : start + 3.0);
      if (Number.isFinite(nextStart) && nextStart > start + 0.30) {
        end = Math.min(end, nextStart - 0.04);
      }
      const text = cleanLyricSegmentText(r?.text);
      return {
        id: idx + 1,
        start: Number(start.toFixed(3)),
        end: Number(Math.max(start + 0.35, end).toFixed(3)),
        text,
        isSentenceStart: Boolean(r?.isSentenceStart),
        sentenceSpan: Number(r?.sentenceSpan) || 0,
      };
    })
    .filter((a) => a.text && Number.isFinite(a.start));

  const key = getDashscopeKey();
  if (anchors.length < 3 || (!songTitle && !rawLyrics)) {
    return fallbackSplitAnchors(anchors);
  }

  try {
    const joinedText = anchors.map((a) => a.text).join('\n');
    const kanaCount = (joinedText.match(/[\u3040-\u30ff]/g) || []).length;
    const hanCount = (joinedText.match(/[\u4e00-\u9fff]/g) || []).length;
    const isJapanese = (kanaCount >= 15 && kanaCount / Math.max(1, kanaCount + hanCount) >= 0.18)
      || /[\u3040-\u30ff]|樋口|米津|ヨルシカ|YOASOBI|Aimer|LiSA|宇多田|RADWIMPS|Official髭男|进击的巨人|恶魔之子/i.test(`${songTitle} ${artist}`);

    let officialRefObj = null;
    const asrSpanSec = anchors.length
      ? Math.max(0, ...anchors.map((a) => Number(a?.end || a?.start || 0)))
      : 0;
    if (!isOriginal && !rawLyrics && songTitle) {
      officialRefObj = await fetchOfficialReferenceLyrics(songTitle, artist, joinedText, log, asrSpanSec);
    }

    // 优先策略（Tier 1）：用「官方逐句 LRC × Paraformer 静音句首锚点分段翘曲」直接生成 ±0.15s 级精准歌词，
    // 彻底消除 Paraformer 在 30~60s 连续唱段里按字数均匀分摊导致的 2~3 秒字幕滞后！
    if (!skipOfficialTimedLrc && officialRefObj?.timedRows?.length >= 4) {
      const aligned = alignOfficialTimedLrcToAsr(officialRefObj.timedRows, officialRefObj.transRows, anchors, { isJapanese, log });
      if (aligned && aligned.rows.length >= 3) {
        // 若为日文歌且网易云未提供 tlyric 译词，补一次纯文字翻译（绝不触碰任何时间戳！）
        if (isJapanese && key && aligned.hasTransCount < Math.ceil(aligned.lineCount * 0.4)) {
          try {
            const baseLines = aligned.rows.filter((r, i, arr) => i === 0 || Math.abs(r.start - arr[i - 1].start) > 0.05);
            const trRes = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
              method: 'POST',
              headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
              body: JSON.stringify({
                model: 'qwen-plus-latest',
                temperature: 0.1,
                max_tokens: 3200,
                enable_thinking: false,
                response_format: { type: 'json_object' },
                messages: [
                  { role: 'system', content: '你是专业日文歌词翻译。只返回严格 JSON：{"translations":["中文译句1",...]}，长度必须与输入完全一致。' },
                  { role: 'user', content: `请逐句翻译歌曲《${songTitle}》的以下 ${baseLines.length} 句日文歌词为优美简洁中文：\n` + baseLines.map((r, idx) => `${idx + 1}. ${r.text}`).join('\n') },
                ],
              }),
              signal: AbortSignal.timeout(45000),
            });
            if (trRes.ok) {
              const trData = await trRes.json();
              const trRaw = String(trData?.choices?.[0]?.message?.content || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
              const trParsed = JSON.parse(trRaw);
              const trArr = Array.isArray(trParsed?.translations) ? trParsed.translations : [];
              if (trArr.length === baseLines.length) {
                const bilingual = [];
                baseLines.forEach((r, idx) => {
                  bilingual.push(r);
                  const zh = cleanLyricSegmentText(trArr[idx]);
                  if (zh) bilingual.push({ start: r.start, end: r.end, text: zh });
                });
                log(`[sing-engine] 🈯 已为官方精准日文时间轴补全 ${baseLines.length} 句中文译词（零时间戳修改）`);
                return bilingual;
              }
            }
          } catch {}
        }
        return aligned.rows;
      }
    }

    if (!key) {
      return fallbackSplitAnchors(anchors);
    }

    // 兜底策略（Tier 2，原创歌/未收录曲/变速 DJ）：先补偿 Paraformer ~0.18s 流式起音延迟再做 LLM 锚点校对
    const compensatedAnchors = [];
    for (const a of anchors) {
      const shifted = Math.max(0, Number((a.start - 0.18).toFixed(3)));
      const prevStart = compensatedAnchors.length ? compensatedAnchors[compensatedAnchors.length - 1].start : -1;
      const safeStart = compensatedAnchors.length ? Math.max(prevStart + 0.25, shifted) : shifted;
      compensatedAnchors.push({ ...a, start: Number(safeStart.toFixed(3)), end: Number(Math.max(safeStart + 0.35, a.end - 0.08).toFixed(3)) });
    }

    const officialRef = officialRefObj?.text || '';
    const anchorLines = compensatedAnchors.map((a) => {
      const dur = (a.end - a.start).toFixed(1);
      return `${a.id} | [${formatLrcTimestamp(a.start).slice(1, -1)}-${formatLrcTimestamp(a.end).slice(1, -1)}, ${dur}s] ${a.text}`;
    }).join('\n');

    const refBlock = isOriginal && rawLyrics
      ? `原创作词参考：\n${String(rawLyrics).slice(0, 2200)}`
      : (officialRef
        ? `歌曲信息：《${songTitle}》${artist ? `（原唱：${artist}）` : ''}\n\n官方标准歌词参考（请严格以此标准歌词修正下方各锚点的 ASR 同音误字！）：\n${officialRef.slice(0, 2600)}`
        : `歌曲信息：《${songTitle}》${artist ? `（原唱：${artist}）` : ''}`);

    const prompt = [
      refBlock,
      '',
      '以下是纯净人声轨语音识别得到的编号歌词锚点（每行开头的数字是不可变锚点 id，括号里是真实演唱起止时间供你判断语速和句数）：',
      anchorLines,
      '',
      ...(isJapanese
        ? [
            '请严格输出一个 JSON 对象，格式为：',
            '{"items":[{"id":1,"pairs":[["修正后的日文单句","对应优美中文翻译"]]}]}',
            '硬性规则（违反会导致字幕错位）：',
            `1. 必须按升序完整覆盖 id = 1 到 ${anchors.length}，每个 id 出现且仅出现一次，严禁输出任何时间戳；`,
            '2. 每个 id 只能校对、拆分该 id 自身原文中实际唱出的词句，严禁把相邻 id 的歌词挪进当前 id，也严禁凭空编造未唱出的整段歌词；',
            '3. 若某长锚点粘连了 2~4 句自然乐句，在当前 id 的 pairs 数组里拆成多条 ["日文单句","中文翻译"]；',
            '4. 若某 id 仅是无意义哼唱/杂音（如 啊啊、嗯、Yeah 且非原词），输出 "pairs": [] 予以丢弃；',
            '5. 务必彻底对照官方标准歌词，按发音对应把所有高音/拖音 ASR 误听替换为真实原词。只输出合法 JSON，不要代码块或解释。',
          ]
        : [
            '请严格输出一个 JSON 对象，格式为：',
            '{"items":[{"id":1,"lines":["修正后的自然单句1","修正后的自然单句2"]}]}',
            '硬性规则（违反会导致字幕错位）：',
            `1. 必须按升序完整覆盖 id = 1 到 ${anchors.length}，每个 id 出现且仅出现一次，严禁输出任何时间戳；`,
            '2. 每个 id 只能对应其自身所唱到的那部分歌词，严禁跨 id 挪动歌词、严禁合并不同 id（哪怕某锚点横跨主歌尾句和副歌首句也绝不能移到下一个 id！每个 id 输出总字数必须与原文总字数基本一致），也严禁补写音频中未唱到的整段歌词；',
            '3. 高音和混响会导致 ASR 出现严重同音误听（例如把“还在夜里看月亮”听成“爱在夜里看爹娘”），请务必严格对照上方官方标准歌词，把每个锚点里的同音/近音错字彻底替换成准确的原曲标准词句（若句尾因吐字轻被 ASR 吞掉 1~2 个收尾字如“答案”，对照原词补全）；',
            '4. 若某长锚点（如 8~15s）粘连了 2~4 句自然乐句，在当前 id 的 lines 数组里按原曲自然乐句拆成单句（每句约 4~18 字，去掉句末标点）；',
            '5. 若某 id 仅是纯哼唱/叹气/无意义杂字（如 啊啊、嗯、哦哦、呜呜、Yeah 且非原词），输出 "lines": [] 予以丢弃。只输出合法 JSON，不要代码块或解释。',
          ]),
    ].join('\n');

    const res = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen-plus-latest',
        temperature: 0.1,
        max_tokens: isJapanese ? 4500 : 3200,
        enable_thinking: false,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: '你是专业音乐歌词校对师。你只做按锚点 id 对应的精准文字纠错与自然断句，绝不输出时间戳，只返回严格 JSON。' },
          { role: 'user', content: prompt },
        ],
      }),
      signal: AbortSignal.timeout(90000),
    });
    if (!res.ok) return fallbackSplitAnchors(anchors);

    const data = await res.json();
    let raw = String(data?.choices?.[0]?.message?.content || '').trim();
    raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const sIdx = raw.indexOf('{');
    const eIdx = raw.lastIndexOf('}');
    if (sIdx < 0 || eIdx <= sIdx) {
      log('[sing-engine] ⚠️ LLM 歌词校对未返回 JSON，回退原始锚点切分');
      return fallbackSplitAnchors(anchors);
    }

    const parsed = JSON.parse(raw.slice(sIdx, eIdx + 1));
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    if (!items.length) {
      log('[sing-engine] ⚠️ LLM 歌词校对 items 为空，回退原始锚点切分');
      return fallbackSplitAnchors(anchors);
    }

    const byId = new Map();
    for (const it of items) {
      const id = Number(it?.id);
      if (Number.isInteger(id) && id >= 1 && id <= anchors.length && !byId.has(id)) {
        byId.set(id, it);
      }
    }

    let matchedAnchors = 0;
    let droppedAnchors = 0;
    let guardedAnchors = 0;
    const outRows = [];

    for (const anchor of compensatedAnchors) {
      const it = byId.get(anchor.id);
      if (!it) {
        guardedAnchors += 1;
        outRows.push(...splitLongLyricLine(anchor));
        continue;
      }
      matchedAnchors += 1;
      const origCompact = stripLyricPunct(anchor.text);

      if (isJapanese) {
        const rawPairs = Array.isArray(it.pairs)
          ? it.pairs
          : (Array.isArray(it.lines) ? it.lines.map((l) => [l, '']) : null);
        if (!Array.isArray(rawPairs)) {
          guardedAnchors += 1;
          outRows.push(...splitLongLyricLine(anchor));
          continue;
        }
        if (rawPairs.length === 0) {
          if (origCompact.length >= 10) {
            guardedAnchors += 1;
            outRows.push(...splitLongLyricLine(anchor));
          } else {
            droppedAnchors += 1;
          }
          continue;
        }
        const jaCompact = stripLyricPunct(rawPairs.map((p) => (Array.isArray(p) ? p[0] : '')).join(''));
        if (origCompact.length >= 4 && jaCompact.length > Math.max(origCompact.length * 2.6 + 12, 52)) {
          guardedAnchors += 1;
          outRows.push(...splitLongLyricLine(anchor));
          continue;
        }
        outRows.push(...distributeBilingualPairsInAnchor(anchor, rawPairs));
      } else {
        const rawLines = Array.isArray(it.lines)
          ? it.lines
          : (typeof it.text === 'string' ? [it.text] : null);
        if (!Array.isArray(rawLines)) {
          guardedAnchors += 1;
          outRows.push(...splitLongLyricLine(anchor));
          continue;
        }
        const cleanLines = rawLines.map((l) => cleanLyricSegmentText(l)).filter(Boolean);
        if (cleanLines.length === 0) {
          if (origCompact.length >= 10) {
            guardedAnchors += 1;
            outRows.push(...splitLongLyricLine(anchor));
          } else {
            droppedAnchors += 1;
          }
          continue;
        }
        const newCompact = stripLyricPunct(cleanLines.join(''));
        const tooExpanded = origCompact.length >= 6 && newCompact.length > Math.max(origCompact.length * 1.65 + 6, 30);
        const tooShrunk = origCompact.length >= 12 && newCompact.length < origCompact.length * 0.60;
        if (tooExpanded || tooShrunk) {
          guardedAnchors += 1;
          outRows.push(...splitLongLyricLine(anchor));
          continue;
        }
        outRows.push(...distributeLinesInAnchor(anchor, cleanLines));
      }
    }

    if (outRows.length < 3 || matchedAnchors < Math.ceil(anchors.length * 0.5) || droppedAnchors > Math.floor(anchors.length * 0.45)) {
      log(`[sing-engine] ⚠️ LLM 锚点覆盖不足 (matched=${matchedAnchors}/${anchors.length}, dropped=${droppedAnchors})，回退原始锚点切分`);
      return fallbackSplitAnchors(anchors);
    }

    log(
      `[sing-engine] ✨ LLM 锚点锁死歌词校对完成: ${anchors.length} 锚点 -> ${outRows.length} 句`
      + ` (丢弃杂音 ${droppedAnchors}, 单点护栏回退 ${guardedAnchors}, 零时间轴漂移)`
    );
    return outRows;
  } catch (err) {
    log(`[sing-engine] 歌词 LLM 校对跳过(${err?.message || err})`);
    return fallbackSplitAnchors(anchors);
  }
}

function resolveLengthSpec(length = 'half', seconds = null) {
  const norm = String(length || '').toLowerCase().trim();
  if (norm === 'highlight' || norm === 'chorus' || norm === 'hook' || norm === 'short_mv' || norm === '高潮' || norm === '精剪' || norm === '短版') {
    return { length: 'highlight', coarseDur: 225, minDur: 30, targetDur: 48, maxDur: 72, maxInternalGap: 4.2, compactInterludes: true, keepGapSec: 1.9 };
  }
  if (norm === 'snippet' || norm === 'short' || norm === '浅唱') {
    return { length: 'snippet', coarseDur: 78, minDur: 22, targetDur: 45, maxDur: 55.5 };
  }
  if (norm === 'full' || norm === 'complete' || norm === '整首' || norm === '完整') {
    return { length: 'full', coarseDur: 360, minDur: 85, targetDur: 340, maxDur: 360 };
  }
  if (norm === 'continue' || norm === 'next' || norm === '继续') {
    return { length: 'continue', coarseDur: 155, minDur: 22, targetDur: 96, maxDur: 148 };
  }
  if (norm === 'half' || norm === '半首') {
    return { length: 'half', coarseDur: 138, minDur: 50, targetDur: 92, maxDur: 124 };
  }
  // 兼容旧调用仅传 seconds 时自动推断档位
  if (seconds !== null && seconds !== undefined && Number.isFinite(Number(seconds)) && Number(seconds) > 0) {
    const s = Number(seconds);
    if (s <= 56) return { length: 'snippet', coarseDur: 78, minDur: 22, targetDur: Math.min(52, Math.max(28, s)), maxDur: 55.5 };
    if (s >= 135) return { length: 'full', coarseDur: Math.min(260, s + 25), minDur: 85, targetDur: Math.min(225, s), maxDur: Math.min(255, s + 20) };
    return { length: 'half', coarseDur: 138, minDur: 50, targetDur: s, maxDur: Math.min(126, s + 24) };
  }
  return { length: 'half', coarseDur: 138, minDur: 50, targetDur: 92, maxDur: 124 };
}

async function locateSongWindow(audioPath, {
  start = null,
  continueFromSec = null,
  length = 'half',
  seconds = null,
  coarse = true,
  log = console.error,
} = {}) {
  const totalDur = await probeDuration(audioPath);
  const spec = resolveLengthSpec(length, seconds);

  if (start !== null && start !== undefined && Number.isFinite(Number(start)) && Number(start) >= 0) {
    const s = Number(start);
    const reqDur = Number(seconds) > 0 ? Number(seconds) : spec.targetDur;
    const dur = totalDur > 0 ? Math.min(reqDur, Math.max(10, totalDur - s)) : reqDur;
    return { start: s, duration: dur, totalDur, spec, reason: 'explicit', exactTrim: false };
  }

  // 续唱模式（“继续唱”）：从上一首结束处往后扫描，自动跳过 15~30s 纯音乐间奏直奔下一完整乐段！
  if (continueFromSec !== null && continueFromSec !== undefined && Number.isFinite(Number(continueFromSec)) && Number(continueFromSec) > 1) {
    const baseFrom = Number(continueFromSec);
    if (totalDur > 0 && baseFrom >= totalDur - 11) {
      throw new Error('这首歌刚才已经唱到最后一句啦，没有后面的段落了');
    }
    const scanMax = totalDur > 0 ? Math.min(120, Math.ceil(totalDur - baseFrom)) : 120;
    const sentences = await transcribeTimestamps(audioPath, { startSec: baseFrom, maxSec: scanMax });
    const first = sentences.find((s) => s.end - s.begin >= 0.6 && s.text.length >= 2) || sentences[0];
    const winStart = first ? Math.max(baseFrom, first.begin - 2.6) : baseFrom;
    const maxAvail = totalDur > 0 ? Math.max(12, totalDur - winStart) : spec.coarseDur;
    const dur = Math.min(spec.coarseDur, maxAvail);
    log(`[sing-engine] 续唱定位(from=${baseFrom.toFixed(1)}s) 命中 ${sentences.length} 句 -> 粗切 ${winStart.toFixed(1)}s ~ ${(winStart + dur).toFixed(1)}s (${dur.toFixed(1)}s)`);
    return { start: winStart, duration: dur, totalDur, spec, reason: 'continue-coarse', exactTrim: coarse };
  }

  if (totalDur > 0 && totalDur <= spec.minDur + 12) {
    return { start: 0, duration: totalDur, totalDur, spec, reason: 'short-source', exactTrim: coarse };
  }

  // 完整整首模式（length='full'）：保留原曲从头到尾的完整结构（含前奏、间奏、二段主副歌与自然尾奏，最长支持 6 分钟），绝不腰斩成半首！
  if (spec.length === 'full') {
    const startSec = 0;
    const dur = totalDur > 0 ? Math.min(spec.coarseDur, totalDur) : spec.coarseDur;
    log(`[sing-engine] 完整全曲模式(full): 0.0s ~ ${dur.toFixed(1)}s（完整保留全曲起止，不截半首）`);
    return { start: startSec, duration: dur, totalDur, spec, reason: 'full-complete', exactTrim: false };
  }

  // 两阶段锁句/锁段裁剪·阶段 A：
  // 混音版 Paraformer 在轻声吉他前奏（如《晴天》“故事的小黄花”）常漏掉最前 10~15s 才识别到第一句！
  // 因此 half 直接从 0s 起切（把完整前奏+主歌1+副歌1 交给 Demucs，再在零伴奏纯净人声轨上精准锁第一句），
  // snippet 也向前足足倒退 12s，彻底根绝切丢歌曲真正第一句！
  if (coarse && (spec.length === 'half' || spec.length === 'highlight')) {
    const startSec = 0;
    const coarseCap = spec.length === 'highlight' ? 225 : 155;
    const coarseDur = Math.min(coarseCap, totalDur || coarseCap);
    const dur = totalDur > 0 ? Math.min(coarseDur, totalDur) : coarseDur;
    log(`[sing-engine] 阶段 A 全开场粗切(${spec.length}): 0.0s ~ ${dur.toFixed(1)}s (${dur.toFixed(1)}s，后续在纯净人声轨锁${spec.length === 'highlight' ? '副歌高潮精剪段' : '完整乐段'})`);
    return { start: startSec, duration: dur, totalDur, spec, reason: spec.length === 'highlight' ? 'highlight-head-coarse' : 'full-head-coarse', exactTrim: true };
  }

  const coarseDur = coarse ? spec.coarseDur : spec.targetDur;
  const sentences = await transcribeTimestamps(audioPath, { startSec: 0, maxSec: Math.min(120, Math.ceil(totalDur || 120)) });
  if (sentences.length >= 1) {
    const first = sentences.find((s) => s.end - s.begin >= 0.7 && s.text.length >= 2) || sentences[0];
    const winStart = Math.max(0, first.begin - (coarse ? 12.0 : 1.2));
    const maxAvail = totalDur > 0 ? Math.max(20, totalDur - winStart) : coarseDur;
    const dur = Math.min(coarseDur, maxAvail);
    log(`[sing-engine] Paraformer 粗定位(${spec.length})命中 ${sentences.length} 句 -> 粗切 ${winStart.toFixed(1)}s ~ ${(winStart + dur).toFixed(1)}s (${dur.toFixed(1)}s，后续按纯净人声轨锁完整乐段)`);
    return { start: winStart, duration: dur, totalDur, spec, reason: 'paraformer-coarse', exactTrim: coarse };
  }

  const fallbackStart = totalDur > 85 ? 14 : 0;
  const fallbackDur = totalDur > 0 ? Math.min(coarseDur, Math.max(20, totalDur - fallbackStart)) : coarseDur;
  log(`[sing-engine] 歌词打点未命中(${spec.length})，粗切 ${fallbackStart}s ~ ${(fallbackStart + fallbackDur).toFixed(1)}s`);
  return { start: fallbackStart, duration: fallbackDur, totalDur, spec, reason: 'fallback-coarse', exactTrim: coarse };
}

/**
 * 阶段 B-2：在 Demucs 分离后的 100% 纯净人声轨上跑 Paraformer 歌词识别，
 * 再交由极速 LLM 按音乐段落（完整四句联 / 完整主歌+副歌 / 进间奏前收尾）选出最完整的起止句号与多段切分点！
 */
async function pickStanzaWindowWithLlm({
  vocalRaw,
  phrasesDetail,
  totalClipDur,
  songTitle = '',
  spec,
  asrOut = null,
  log = console.error,
}) {
  const key = getDashscopeKey();
  if (!key || !Array.isArray(phrasesDetail) || phrasesDetail.length < 3) return null;

  const asrSents = await transcribeTimestamps(vocalRaw, { startSec: 0, maxSec: Math.min(265, Math.ceil(totalClipDur + 2)) });
  if (Array.isArray(asrOut) && Array.isArray(asrSents) && asrSents.length) {
    asrOut.push(...asrSents);
  }
  if (!asrSents || asrSents.length < 2) return null;

  // 将纯净人声 ASR 歌词按时间重叠对齐到精确声学乐句 phrasesDetail 上
  const annotated = phrasesDetail.map((p) => {
    const texts = [];
    for (const s of asrSents) {
      const ov = Math.min(p.end, s.end) - Math.max(p.start, s.begin);
      const sDur = Math.max(0.15, s.end - s.begin);
      const pDur = Math.max(0.15, p.end - p.start);
      if (ov >= Math.min(0.25, sDur * 0.35, pDur * 0.35)) {
        texts.push(s.text);
      }
    }
    return { ...p, text: texts.join(' ').trim() };
  });

  const nonEmptyCount = annotated.filter((x) => x.text.length >= 2).length;
  if (nonEmptyCount < 2) return null;

  const isHighlight = spec.length === 'highlight';
  const maxHighlightGap = Number(spec.maxInternalGap) || 4.2;
  const compactInterludes = Boolean(isHighlight && spec.compactInterludes);
  const keepGapSec = Number(spec.keepGapSec) || 1.9;

  // 为高潮精剪版预先标出「连续唱段岛」，方便评估剪短中间纯伴奏间奏后的有效实唱时长
  const highlightIslands = [];
  if (isHighlight) {
    let islStart = 0;
    for (let i = 0; i < annotated.length - 1; i++) {
      const gap = Math.max(0, annotated[i + 1].start - annotated[i].end);
      if (gap > maxHighlightGap) {
        highlightIslands.push({
          startIdx: islStart,
          endIdx: i,
          start: annotated[islStart].start,
          end: annotated[i].end,
          dur: Math.max(0, annotated[i].end - annotated[islStart].start),
        });
        islStart = i + 1;
      }
    }
    highlightIslands.push({
      startIdx: islStart,
      endIdx: annotated.length - 1,
      start: annotated[islStart].start,
      end: annotated[annotated.length - 1].end,
      dur: Math.max(0, annotated[annotated.length - 1].end - annotated[islStart].start),
    });
  }

  const firstSingStart = annotated[0]?.start || 0;
  const linesText = annotated
    .map((p, i) => {
      const cumSec = Math.max(0, p.end - firstSingStart);
      const trueGapAfter = i + 1 < annotated.length ? Math.max(0, annotated[i + 1].start - p.end) : p.gap_after;
      const gapWarn = (isHighlight && i + 1 < annotated.length && trueGapAfter > maxHighlightGap)
        ? (compactInterludes
          ? `, ✂️可自动节拍剪短间奏${trueGapAfter.toFixed(1)}s→~${keepGapSec.toFixed(1)}s`
          : `, ⚠️超长无人声间奏${trueGapAfter.toFixed(1)}s-高潮版严禁跨越!`)
        : '';
      return `[${p.idx}] ${p.start.toFixed(1)}s-${p.end.toFixed(1)}s (自首唱累计${cumSec.toFixed(0)}s, 后停${trueGapAfter.toFixed(1)}s${p.chaotic ? ',多人合唱/混沌' : ''}${gapWarn}) ${p.text || '(哼唱/长音)'}`;
    })
    .join('\n');

  const islandsSummary = isHighlight && highlightIslands.length
    ? `\n本曲各连续唱段分布（系统会在保留前后逻辑的前提下，自动将中间 >${maxHighlightGap.toFixed(1)}s 的纯伴奏间奏按节拍无痕剪短至 ~${keepGapSec.toFixed(1)}s）:\n` + highlightIslands
      .filter((x) => x.dur >= 6.0)
      .map((x, idx) => `  段${idx + 1}: [${x.startIdx}..${x.endIdx}] ${x.start.toFixed(1)}s~${x.end.toFixed(1)}s (连续纯唱 ${x.dur.toFixed(1)}s)`)
      .join('\n')
    : '';

  const modeHint = isHighlight
    ? (compactInterludes
      ? `【B站高潮精剪短MV（剪短间奏后净时长 32~65 秒 · 情绪逻辑完整 + 全程高能无冷场）】跳过漫长纯前奏，选出全曲起承转合最抓耳的「起势铺垫（主歌精华/预副歌）+ 核心副歌高潮」（或双遍副歌连唱）！允许中间跨过 1~2 段纯伴奏间奏——系统会自动按节拍无痕剪掉中间不唱歌的间奏（仅留 ~${keepGapSec.toFixed(1)}s 自然过渡拍），**不要为了躲间奏把前段铺垫整段砍成十几秒短片**，请按「剪掉长间奏后的净时长约 35~62 秒」选出逻辑最自然、情绪递进最顺滑的完整高潮组合！`
      : '【B站高潮精剪短MV（30~72秒专攻完播率·全程密集人声零冷场）】跳过漫长前奏与一切纯伴奏间奏！直接定位全曲最抓耳、情绪最饱满的「单段连续无间奏高潮」')
    : spec.length === 'snippet'
      ? '【浅唱一段】选 1 个完整乐段（约 30~54 秒，如完整 4 句主歌或完整副歌），确保单条 58 秒语音装得下'
      : spec.length === 'full'
        ? '【唱完整一首】从全曲第 1 个完整唱段一直唱到全曲最后 1 句完整收尾（尽量覆盖全曲）'
        : spec.length === 'continue'
          ? '【续唱后半首】从紧接上文的下一个完整乐段第 1 句开始，唱完完整一大段或一直唱到全曲结尾'
          : '【唱半首（默认）】选完整的前半首——把「完整主歌 + 导歌 + 完整第一遍副歌」唱完，在进间奏/副歌彻底收束处干净结束（约 65~118 秒；若歌曲本身较短则唱完完整一大段）';

  const prompt = [
    `以下是歌曲${songTitle ? `《${songTitle}》` : ''}纯净人声轨的逐句时间戳、句后停顿时长与识别歌词：`,
    linesText,
    islandsSummary,
    '',
    `演唱目标：${modeHint}。参考净时长区间 ${spec.minDur.toFixed(0)}~${spec.maxDur.toFixed(0)} 秒（目标约 ${spec.targetDur.toFixed(0)} 秒）。`,
    '请严格遵守以下音乐段落铁律，选出起止句号 startIdx、endIdx：',
    '1. 起点 startIdx 必须是完整乐段的第 1 句（跳过开头 <0.2s 残句或电影念白对白）；',
    '2. 终点 endIdx **必须落在完整音乐段落/四句联/副歌最后一句的句尾**（语义完整、韵脚收束，优先选后停顿较长或进间奏前的自然段落尾），**严禁停在四句段落的第 2 或第 3 句、严禁停在问答/排比未完的上句！** 宁可比目标多唱 6~10 秒把最后一句唱完，也绝不腰斩段落；',
    isHighlight
      ? (compactInterludes
        ? `3. 【高潮精剪逻辑铁律】允许跨 1~2 段标有「✂️可自动节拍剪短间奏」的纯伴奏（系统会自动把不唱歌的间奏剪短至 ~${keepGapSec.toFixed(1)}s），因此优先选「预副歌/前段起势 + 完整副歌高潮」或「完整高潮双副歌」，让剪完后的净时长落在 32~65 秒、情绪递进顺滑完整（绝不要只挑十几秒的孤立短副歌，也不要跨超过 2 段间奏导致太碎）！`
        : `3. 【高潮版死命令】startIdx..endIdx 之间绝不允许出现任何 > ${maxHighlightGap.toFixed(1)} 秒的无人声纯伴奏间奏；`)
      : '3. 若尾部出现标注「多人合唱/混沌」的杂乱段落，尽量在其之前一完整乐段收尾；',
    '4. 如果你选出的总时长超过 55 秒（需要自动拆成多条 ≤55 秒的 QQ 语音条），请同时给出切分句号数组 splitAfter（每个元素 s 表示在第 s 句结束后的停顿处切一刀，切分点也必须落在完整乐句/小段结尾，确保切出的每一段都 ≤55 秒且 ≥16 秒；不需要拆分则给空数组 []）。',
    '严格只输出一行 JSON，不要任何解释：{"startIdx": 0, "endIdx": 11, "splitAfter": [5], "reason": "简短说明起止段落"}',
  ].join('\n');

  try {
    const res = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'qwen-plus-latest',
        temperature: 0.1,
        max_tokens: 260,
        enable_thinking: false,
        messages: [
          { role: 'system', content: '你是专业华语声乐制作人与音乐结构编辑，擅长按完整乐段（四句联/主歌/副歌）精准定剪歌曲。只输出严格 JSON。' },
          { role: 'user', content: prompt },
        ],
      }),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const data = await res.json();
    let raw = String(data?.choices?.[0]?.message?.content || '').trim();
    raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    const s = raw.indexOf('{');
    const e = raw.lastIndexOf('}');
    if (s < 0 || e <= s) return null;
    const parsed = JSON.parse(raw.slice(s, e + 1));

    let startIdx = Number(parsed.startIdx);
    let endIdx = Number(parsed.endIdx);
    if (!Number.isInteger(startIdx) || !Number.isInteger(endIdx)) return null;
    if (startIdx < 0 || endIdx >= annotated.length || endIdx < startIdx) return null;

    // 高潮精剪校验：
    //   - 开启 compactInterludes 时，允许跨 <=2 段长间奏（稍后自动节拍无痕剪短至 ~1.9s），按剪后净时长校验；
    //   - 关闭 compactInterludes 时，强制单连续岛无长间奏。
    let plannedInterludeSaved = 0;
    let plannedInterludeCuts = 0;
    if (isHighlight) {
      let maxInternalGap = 0;
      for (let i = startIdx; i < endIdx; i++) {
        const g = Math.max(0, annotated[i + 1].start - annotated[i].end);
        maxInternalGap = Math.max(maxInternalGap, g);
        if (g > maxHighlightGap) {
          plannedInterludeCuts += 1;
          plannedInterludeSaved += Math.max(0, g - keepGapSec);
        }
      }
      if (compactInterludes) {
        if (plannedInterludeCuts > 2) {
          log(`[sing-engine] ⚠️ LLM 高潮选段跨了 ${plannedInterludeCuts} 段长间奏(>2，过碎)，交由 Python 确定性高潮算法重选`);
          return null;
        }
      } else {
        const rawSpan = Math.max(1, annotated[endIdx].end - annotated[startIdx].start);
        let activeVocal = 0;
        for (let i = startIdx; i <= endIdx; i++) activeVocal += Math.max(0, annotated[i].end - annotated[i].start);
        const vRatio = activeVocal / rawSpan;
        if (maxInternalGap > maxHighlightGap || vRatio < 0.54) {
          log(`[sing-engine] ⚠️ LLM 高潮选段 [${startIdx}..${endIdx}] 含 ${maxInternalGap.toFixed(1)}s 无人声间奏，交由 Python 声学高潮算法接管`);
          return null;
        }
      }
    }

    // 映射回 10ms 精确声学边界（严守 trimEnd <= next_start - 0.16s，数学上绝不漏下句半个字！）
    const pFirst = annotated[startIdx];
    const prevEnd = startIdx > 0 ? annotated[startIdx - 1].end : 0.0;
    const gapBefore = Math.max(0, pFirst.start - prevEnd);
    const maxLeadPad = isHighlight ? 0.55 : 0.95;
    let leadPad = startIdx === 0 ? Math.min(maxLeadPad, gapBefore) : Math.min(maxLeadPad, Math.max(0.20, gapBefore * 0.55));
    if (startIdx > 0 && pFirst.start - leadPad < prevEnd + 0.18) {
      leadPad = Math.max(0.05, pFirst.start - (prevEnd + 0.18));
    }
    const trimStart = Math.max(0, pFirst.start - leadPad);

    const pLast = annotated[endIdx];
    const nextStart = endIdx + 1 < annotated.length ? annotated[endIdx + 1].start : totalClipDur;
    const gapAfter = Math.max(0, nextStart - pLast.end);
    const tailPad = Math.min(1.15, Math.max(0.18, gapAfter * 0.55));
    const trimEnd = endIdx + 1 < annotated.length
      ? Math.min(pLast.end + tailPad, Math.max(pLast.end + 0.04, nextStart - 0.16))
      : Math.min(totalClipDur, pLast.end + 1.05);

    const dur = trimEnd - trimStart;
    const effDur = compactInterludes ? Math.max(0, dur - plannedInterludeSaved) : dur;
    const totalVocalSum = highlightIslands.reduce((acc, x) => acc + x.dur, 0);
    const minAllowed = isHighlight
      ? (totalVocalSum >= 32.0 ? Math.max(26.0, spec.minDur * 0.85) : 16.0)
      : Math.max(14, Math.min(spec.minDur * 0.72, totalClipDur * 0.55));
    const maxAllowed = spec.length === 'snippet' ? 56.5 : spec.maxDur + 12.0;
    if (!Number.isFinite(effDur) || effDur < minAllowed || effDur > maxAllowed) {
      log(`[sing-engine] LLM 乐段净时长越界 (raw=${dur.toFixed(1)}s, eff=${effDur.toFixed(1)}s, 允许 ${minAllowed.toFixed(0)}~${maxAllowed.toFixed(0)}s)，回退声学锁段`);
      return null;
    }

    const rawSplits = Array.isArray(parsed.splitAfter) ? parsed.splitAfter.map(Number).filter((x) => Number.isInteger(x) && x >= startIdx && x < endIdx) : [];
    const reason = String(parsed.reason || '').slice(0, 60);
    return {
      start: Number(trimStart.toFixed(3)),
      end: Number(trimEnd.toFixed(3)),
      dur: Number(dur.toFixed(3)),
      start_idx: startIdx,
      end_idx: endIdx,
      phrases: endIdx - startIdx + 1,
      total_phrases: annotated.length,
      splitAfter: [...new Set(rawSplits)].sort((a, b) => a - b),
      reason,
      annotated,
    };
  } catch (err) {
    log(`[sing-engine] LLM 乐段识别回退(${err?.message ?? err})`);
    return null;
  }
}

/**
 * 为超过单条 QQ 语音上限（>56.5s）的长音频计算精确的「乐句/乐段静音缝切分点」（相对修剪后 0..dur 的秒数），
 * 确保每条 QQ 语音都 <=55.5s 且绝不在歌词字中间硬切！
 */
function computeStanzaSplitPoints({ phrasesDetail = [], startIdx = 0, endIdx = -1, trimStart = 0, totalDur = 0, llmSplitAfter = [], maxPartSec = 55.0 }) {
  if (totalDur <= 56.8) return [];
  const slice = (phrasesDetail || []).slice(startIdx, endIdx >= startIdx ? endIdx + 1 : undefined);
  const candidates = [];
  for (let i = 0; i < slice.length - 1; i++) {
    const cur = slice[i];
    const nxt = slice[i + 1];
    const gap = Math.max(0, nxt.start - cur.end);
    const mid = cur.end + Math.min(gap * 0.5, Math.max(0.06, gap - 0.12)) - trimStart;
    if (mid > 8 && mid < totalDur - 8) {
      candidates.push({
        origIdx: cur.idx,
        sec: Number(mid.toFixed(3)),
        gap,
        isLlmPick: llmSplitAfter.includes(cur.idx),
      });
    }
  }

  // 先检验 LLM 建议的切分点是否本身已经满足每段 <= maxPartSec 且 >= 12s
  if (llmSplitAfter.length) {
    const llmSecs = candidates.filter((c) => c.isLlmPick).map((c) => c.sec).sort((a, b) => a - b);
    const bounds = [0, ...llmSecs, totalDur];
    const allOk = bounds.slice(1).every((b, idx) => (b - bounds[idx]) <= maxPartSec && (b - bounds[idx]) >= 10);
    if (llmSecs.length && allOk) return llmSecs;
  }

  // 否则按最优静音大缝贪心切分：尽量落在 34~54.5s 范围内停顿最长（优先乐段缝）的位置
  const splits = [];
  let cursor = 0;
  while (totalDur - cursor > 56.5) {
    const minCut = cursor + 22.0;
    const maxCut = cursor + maxPartSec;
    const inWin = candidates.filter((c) => c.sec >= minCut && c.sec <= maxCut && (totalDur - c.sec) >= 10.0);
    if (inWin.length) {
      // 优先 LLM 推荐点 + 大停顿（段落缝） + 不要切得太早导致后面多出一条
      const best = inWin.reduce((a, b) => {
        const sa = (a.isLlmPick ? 40 : 0) + Math.min(4.0, a.gap) * 18 + (a.sec - cursor) * 0.35;
        const sb = (b.isLlmPick ? 40 : 0) + Math.min(4.0, b.gap) * 18 + (b.sec - cursor) * 0.35;
        return sb > sa ? b : a;
      });
      splits.push(best.sec);
      cursor = best.sec;
    } else {
      const fallback = Number(Math.min(totalDur - 10, cursor + 53.0).toFixed(3));
      if (fallback <= cursor + 8) break;
      splits.push(fallback);
      cursor = fallback;
    }
  }
  return splits;
}

/**
 * 将长成品 WAV 按精确乐段切分点拆成多条 ≤56s 的无缝 QQ 语音分段（带 50ms 柔淡入淡出防爆音）
 */
async function sliceWavBySplitPoints(wavFile, splitPointsSec = [], outPrefix = '') {
  if (!Array.isArray(splitPointsSec) || !splitPointsSec.length) return [wavFile];
  const totalDur = await probeDuration(wavFile);
  if (totalDur <= 57.5) return [wavFile];
  const pts = splitPointsSec.filter((t) => Number.isFinite(t) && t > 5 && t < totalDur - 5).sort((a, b) => a - b);
  if (!pts.length) return [wavFile];
  const bounds = [0, ...pts, totalDur];
  const base = outPrefix || wavFile.replace(/\.wav$/i, '');
  const segFiles = [];
  for (let i = 0; i < bounds.length - 1; i++) {
    const s = bounds[i];
    const d = Math.max(1.0, bounds[i + 1] - s);
    const dst = `${base}-p${i + 1}.wav`;
    const fades = [];
    if (i > 0) fades.push('afade=t=in:st=0:d=0.05');
    if (i < bounds.length - 2) fades.push(`afade=t=out:st=${Math.max(0.1, d - 0.06).toFixed(3)}:d=0.06`);
    const afArgs = fades.length ? ['-af', fades.join(',')] : [];
    await ff(['-ss', s.toFixed(3), '-i', wavFile, '-t', d.toFixed(3), ...afArgs, '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', dst], 60000);
    segFiles.push(dst);
  }
  return segFiles;
}

// ── 同声纹口白生成（自然随机池，避免每次一模一样） ───────────────────────────
function pickFramingLines({ mode, songTitle, isOriginal, introText, outroText }) {
  const titleBit = songTitle ? `《${songTitle}》` : '这首歌';
  const acapIntros = [
    `行吧，那我给你清唱一段${titleBit}，跑调了不许笑啊。`,
    `清唱是吧，我先找找调哈，给你唱几句${titleBit}。`,
    `咳咳，清唱有点考验人啊，那我试着给你哼一段${titleBit}。`,
  ];
  const bgmIntros = [
    `来来来，我把伴奏外放出来跟着唱两句${titleBit}，高音可能有点悬哈。`,
    `行，我放着伴奏给你唱一段${titleBit}，唱得不好别嫌弃啊。`,
    `好嘞，伴奏开起来了，我跟着哼两句${titleBit}。`,
  ];
  const ktvIntros = [
    `麦我拿好了哈，给你来一段KTV感觉的${titleBit}。`,
    `行，那我当在KTV给你唱一段${titleBit}，高音凑合听啊。`,
  ];
  const origIntros = [
    '刚随手瞎哼出来几句小调，我唱给你听听看。',
    '好嘞，现编了一小段词和调，唱得有点随意别笑话我哈。',
  ];
  const outros = [
    '诶，最后那句气差点没接上，凑合听吧。',
    '呼，唱完了，是不是还挺像那么回事儿的。',
    '好啦就唱到这儿，后面高音我先撤了哈哈。',
    '唱完啦，有没有稍微跑一点调，不许打分啊。',
  ];
  const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
  const intro = introText !== undefined
    ? String(introText || '').trim()
    : (isOriginal ? pick(origIntros) : pick(mode === 'acappella' ? acapIntros : mode === 'ktv' ? ktvIntros : bgmIntros));
  const outro = outroText !== undefined ? String(outroText || '').trim() : pick(outros);
  return { intro, outro };
}

async function synthesizeTtsClip(text, destWav) {
  if (!text) return '';
  try {
    const r = await jfetch(`${CONFIG.ttsBaseUrl}/tts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
      timeoutMs: 30000,
    }, 2);
    const src = r.body?.absPath || r.body?.file;
    if (!r.ok || !src || !fs.existsSync(src)) return '';
    // 用 ffmpeg 规范化成干净 44.1kHz 单声道 WAV（消除 DashScope 流式 WAV 头占位长度）
    await ff(['-i', src, '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le', destWav], 30000);
    return destWav;
  } catch {
    return '';
  }
}

// ── 共享核心：Demucs htdemucs_ft -> F0 自动定调 -> Pre-RVC -> RVC -> Post-RVC ──
function mapLevels(level, mode = 'bedroom_bgm') {
  if (String(level || '') === 'studio' || mode === 'studio_mv') {
    // B 站 MV 录音棚高保真档：零破坏性 Pre-RVC 变调微瑕，彻底消除高音电音/撕裂，保留自然轻换气
    return { pre: 'studio', post: 'studio' };
  }
  switch (String(level || 'natural')) {
    case 'casual': return { pre: 'casual', post: 'casual' };
    case 'offkey': return { pre: 'offkey', post: 'casual' };
    case 'subtle':
    case 'natural':
    default:
      // 升级后的 QQ 聊天默认自然档：全面对齐 studio 级零相位干声 + YingMusic-SVC 50步 + 无合成呼吸噪，
      // 仅在显式要求 casual/offkey 搞怪跑调模式时才启用 Praat TD-PSOLA 微瑕
      return { pre: 'studio', post: 'studio' };
  }
}

async function runHumanizedVocalPipeline({
  clipWav,
  workDir,
  outFile,
  mode = 'bedroom_bgm',
  level = 'natural',
  songTitle = '',
  artist = '',
  isOriginal = false,
  framing = false,
  exactPhraseTrim = false,
  lengthSpec = null,
  clipOriginSec = 0,
  targetSongSec = 92,
  introText,
  outroText,
  pitchOverride = null,
  duetMode = 'auto',
  deoperaStrength = null,
  exportLyrics = true,
  rawLyrics = '',
  log = console.error,
}) {
  const safeMode = ['acappella', 'bedroom_bgm', 'ktv', 'studio_mv'].includes(mode) ? mode : 'bedroom_bgm';
  const levels = mapLevels(level, safeMode);
  const seedBase = Math.floor(Date.now() % 100000);
  const spec = lengthSpec || resolveLengthSpec('half', targetSongSec);
  const hasExplicitIntro = introText !== undefined && String(introText || '').trim().length > 0;
  const hasExplicitOutro = outroText !== undefined && String(outroText || '').trim().length > 0;
  const useFraming = Boolean(framing === true || hasExplicitIntro || hasExplicitOutro);
  const replicateTimeout = spec.length === 'full' ? 480 : 260;
  const dspTimeout = spec.length === 'full' ? 300000 : 180000;

  // 1. 优先尝试 Modal L40S 2-Stage BS-RoFormer + Mel-Band-RoFormer Karaoke 分离（无损主唱/伴奏/和声）；
  //    若未配置 Modal 或服务不可用，自动无感回退 Replicate Demucs htdemucs_ft！
  let vocalRaw = path.join(workDir, 'vocals.wav');
  let instRaw = path.join(workDir, 'other.wav');
  let preSepBacking = '';
  let preSepBackingRatio = 0;
  let stage1RmsPath = '';
  let usedModalSep = false;
  if (process.env.SING_SEP_ENGINE !== 'demucs' && getModalSvcConfig().sepUrl) {
    try {
      const mSep = await separateStemsWithModalRoformer(clipWav, workDir, {
        twoStage: true,
        log,
      });
      if (mSep && fs.existsSync(mSep.leadWav)) {
        vocalRaw = mSep.leadWav;
        instRaw = mSep.bgmWav;
        preSepBacking = mSep.backWav || '';
        preSepBackingRatio = Number(mSep.sepStats?.backing_ratio) || (preSepBacking ? 0.16 : 0);
        stage1RmsPath = mSep.stage1RmsPath || '';
        usedModalSep = true;
      }
    } catch (e) {
      log(`[sing-engine] ⚠️ Modal BS-RoFormer 分离失败，自动回退 Demucs htdemucs_ft: ${e.message}`);
    }
  }

  if (!usedModalSep) {
    log(`[sing-engine] Demucs htdemucs_ft 分离人声与伴奏…`);
    let uploadClip = clipWav;
    let uploadMime = 'audio/wav';
    const clipM4a = path.join(workDir, 'clip.m4a');
    try {
      await ff(['-i', clipWav, '-c:a', 'aac', '-b:a', '256k', clipM4a], 90000);
      if (fs.existsSync(clipM4a) && fs.statSync(clipM4a).size > 20 * 1024) {
        uploadClip = clipM4a;
        uploadMime = 'audio/mp4';
      }
    } catch {}
    const clipUrl = await uploadToReplicate(uploadClip, uploadMime);
    const stems = await runReplicateModel('cjwbw/demucs', {
      audio: clipUrl,
      model_name: 'htdemucs_ft',
      stem: 'vocals',
      output_format: 'flac',
    }, 'Demucs(htdemucs_ft)', replicateTimeout);

    if (!stems?.vocals) throw new Error('Demucs 未产出人声轨');
    const vocalFlac = path.join(workDir, 'vocals.flac');
    const instFlac = path.join(workDir, 'other.flac');
    const needInst = safeMode !== 'acappella' && Boolean(stems.other);
    await Promise.all([
      downloadFile(stems.vocals, vocalFlac),
      needInst ? downloadFile(stems.other, instFlac) : Promise.resolve(),
    ]);
    await Promise.all([
      ff(['-i', vocalFlac, '-c:a', 'pcm_s16le', vocalRaw], 90000),
      needInst ? ff(['-i', instFlac, '-c:a', 'pcm_s16le', instRaw], 90000) : Promise.resolve(),
    ]);
  }

  // 1.5 两阶段锁段裁剪·阶段 B：先用声学乐句分析得到 10ms 精确边界与混沌段标记，
  // 再用纯净人声 Paraformer + LLM 锁定「完整四句/主副歌乐段」（绝不停在四句第 3 句，绝不漏唱下句半个字！）
  let trimRelStart = 0;
  let trimRelEnd = await probeDuration(vocalRaw);
  let splitPointsSec = [];
  let stanzaReason = '';
  let rawAsrSents = [];
  if (exactPhraseTrim) {
    try {
      const findWinArgs = [
        CONFIG.humanizerScript,
        '--stage', 'find_window',
        '--vocal', vocalRaw,
        '--min-dur', String(spec.minDur),
        '--target-dur', String(spec.targetDur),
        '--max-dur', String(spec.maxDur),
      ];
      if (Number(spec.maxInternalGap) > 0) {
        findWinArgs.push('--max-gap', String(spec.maxInternalGap));
      }
      if (spec.compactInterludes) {
        findWinArgs.push('--allow-compact-gaps');
      }
      const { stdout } = await execAsync(CONFIG.humanizerPy, findWinArgs, { timeout: 120000 });
      const pyWin = JSON.parse(stdout.trim().split('\n').at(-1) || '{}');
      let chosen = pyWin;
      let llmSplitAfter = [];

      // 阶段 B-2：在零伴奏纯净人声轨上识别歌词 + LLM 锁完整音乐段落（失败则无感回退声学乐段算法）
      if (Array.isArray(pyWin.phrases_detail) && pyWin.phrases_detail.length >= 3) {
        const llmWin = await pickStanzaWindowWithLlm({
          vocalRaw,
          phrasesDetail: pyWin.phrases_detail,
          totalClipDur: pyWin.total_dur || trimRelEnd,
          songTitle,
          spec,
          asrOut: rawAsrSents,
          log,
        });
        if (llmWin && Number.isFinite(llmWin.dur) && llmWin.dur >= 14) {
          chosen = { ...pyWin, ...llmWin };
          llmSplitAfter = llmWin.splitAfter || [];
          stanzaReason = llmWin.reason || '';
          log(`[sing-engine] 🎼 LLM 乐段锁边(${spec.length}): [${llmWin.start_idx}..${llmWin.end_idx}] ${llmWin.start.toFixed(2)}s~${llmWin.end.toFixed(2)}s (${llmWin.dur.toFixed(1)}s, ${llmWin.phrases}/${llmWin.total_phrases}句)${stanzaReason ? ` | ${stanzaReason}` : ''}`);
        }
      }

      if (Number.isFinite(chosen.start) && Number.isFinite(chosen.dur) && chosen.dur >= 14) {
        const vTrim = path.join(workDir, 'vocals-locked.wav');
        const iTrim = path.join(workDir, 'other-locked.wav');
        const bTrim = path.join(workDir, 'backing-locked.wav');
        await ff(['-ss', String(chosen.start.toFixed(3)), '-i', vocalRaw, '-t', String(chosen.dur.toFixed(3)), '-c:a', 'pcm_s16le', vTrim], 90000);
        if (fs.existsSync(instRaw)) {
          await ff(['-ss', String(chosen.start.toFixed(3)), '-i', instRaw, '-t', String(chosen.dur.toFixed(3)), '-c:a', 'pcm_s16le', iTrim], 90000);
          instRaw = iTrim;
        }
        if (preSepBacking && fs.existsSync(preSepBacking)) {
          await ff(['-ss', String(chosen.start.toFixed(3)), '-i', preSepBacking, '-t', String(chosen.dur.toFixed(3)), '-c:a', 'pcm_s16le', bTrim], 90000);
          preSepBacking = bTrim;
        }
        vocalRaw = vTrim;
        trimRelStart = chosen.start;
        trimRelEnd = chosen.end;
        if (!stanzaReason) {
          log(`[sing-engine] ✂️ 纯净人声精准锁段(${spec.length}): ${chosen.start.toFixed(2)}s ~ ${chosen.end.toFixed(2)}s (${chosen.dur.toFixed(1)}s, ${chosen.phrases}/${chosen.total_phrases}句, HNR=${chosen.avg_hnr}dB)`);
        }

        // 高潮精剪专属：节拍对齐无痕剪短中段 >4.2s 纯伴奏间奏（保留前段铺垫与后段高潮逻辑，消除冷场空唱！）
        if (spec.compactInterludes) {
          const vComp = path.join(workDir, 'vocals-compacted.wav');
          const iComp = path.join(workDir, 'other-compacted.wav');
          const bComp = path.join(workDir, 'backing-compacted.wav');
          try {
            const compArgs = [
              CONFIG.humanizerScript,
              '--stage', 'compact_interludes',
              '--vocal', vocalRaw,
              '--out', vComp,
              '--max-gap', String(Number(spec.maxInternalGap) || 4.2),
              '--keep-gap', String(Number(spec.keepGapSec) || 1.9),
            ];
            if (fs.existsSync(instRaw)) compArgs.push('--inst', instRaw, '--inst-out', iComp);
            if (preSepBacking && fs.existsSync(preSepBacking)) compArgs.push('--backing', preSepBacking, '--backing-out', bComp);
            const { stdout: compOut } = await execAsync(CONFIG.humanizerPy, compArgs, { timeout: 120000 });
            const compInfo = JSON.parse(compOut.trim().split('\n').at(-1) || '{}');
            if (compInfo.compacted && fs.existsSync(vComp)) {
              vocalRaw = vComp;
              if (compInfo.wrote_inst && fs.existsSync(iComp)) instRaw = iComp;
              if (compInfo.wrote_backing && fs.existsSync(bComp)) preSepBacking = bComp;
              // 时间轴已无缝压缩：清空旧 ASR 缓存与 Stage1 RMS，让下游歌词与质检 100% 对齐压缩后真实时间轴！
              rawAsrSents = [];
              stage1RmsPath = '';
              trimRelStart = 0;
              trimRelEnd = Number(compInfo.new_dur) || await probeDuration(vocalRaw);
              const cutDesc = (compInfo.cuts || []).map((c) => `${c.orig_gap}s→${c.kept_gap}s`).join(', ');
              log(`[sing-engine] ✂️ 节拍对齐无痕剪短间奏: ${compInfo.orig_dur}s -> ${compInfo.new_dur}s (BPM≈${compInfo.bpm}, 剪切 ${cutDesc}, 剪后最大停顿 ${compInfo.max_internal_gap_after}s)`);
            }
          } catch (ce) {
            log(`[sing-engine] ⚠️ 间奏无痕压缩跳过(${ce.message})`);
          }
        }

        // 为超单条 57s 的长曲计算精确的乐段/乐句静音缝切分点（供 QQ 聊天无缝分条发送，实时通话照常连续整段播）
        splitPointsSec = computeStanzaSplitPoints({
          phrasesDetail: pyWin.phrases_detail || [],
          startIdx: chosen.start_idx ?? 0,
          endIdx: chosen.end_idx ?? ((pyWin.phrases_detail?.length || 1) - 1),
          trimStart: chosen.start,
          totalDur: trimRelEnd - trimRelStart,
          llmSplitAfter,
        });
        if (splitPointsSec.length) {
          log(`[sing-engine] 📎 长曲乐段无痕切分点: [${splitPointsSec.map((x) => `${x.toFixed(1)}s`).join(', ')}] (共 ${splitPointsSec.length + 1} 段)`);
        }
      }
    } catch (e) {
      log(`[sing-engine] 精准锁段跳过(${e.message})，沿用粗切窗`);
    }
  }

  const isStudio = safeMode === 'studio_mv' || levels.pre === 'studio';

  // 1.8 UVR MDX-Net Karaoke 主唱/和声分离（studio_mv 全曲通用防雷核心！）：
  //     在完整原曲混音 (clipWav) 原生训练域上剥离多声部合唱、和声叠轨与叠加念白，
  //     送进单音轨 RVC 的是 100% 纯净单声部主唱；剥离出的纯净立体声和声层 (demucs_vocals - uvr_lead)
  //     在无移调原调女声曲中以 -10.5dB 柔和叠回伴奏，既杜绝八度塌陷/机械卡顿又保留电影级合唱氛围！
  let rvcSourceVocal = vocalRaw;
  let uvrBackingPath = preSepBacking;
  let uvrBackingRatio = preSepBacking ? preSepBackingRatio : 0;
  if (!usedModalSep && isStudio && !exactPhraseTrim && fs.existsSync(clipWav)) {
    const uvrLeadWav = path.join(workDir, 'uvr-lead.wav');
    const uvrBackWav = path.join(workDir, 'uvr-backing.wav');
    try {
      log('[sing-engine] 🎛️ UVR MDX-Net Karaoke 分离纯净主唱与立体声和声层…');
      const { stdout } = await execAsync(CONFIG.humanizerPy, [
        CONFIG.humanizerScript,
        '--stage', 'uvr_karaoke',
        '--full-mix', clipWav,
        '--vocal', vocalRaw,
        '--out', uvrLeadWav,
        '--backing-out', uvrBackWav,
      ], { timeout: Math.max(dspTimeout, 360000) });
      const uvrInfo = JSON.parse(stdout.trim().split('\n').at(-1) || '{}');
      if (uvrInfo.used_uvr && fs.existsSync(uvrLeadWav) && fs.statSync(uvrLeadWav).size > 40 * 1024) {
        rvcSourceVocal = uvrLeadWav;
        if (uvrInfo.wrote_backing && fs.existsSync(uvrBackWav)) {
          uvrBackingPath = uvrBackWav;
          uvrBackingRatio = Number(uvrInfo.backing_ratio) || 0;
        }
        log(`[sing-engine] ✅ UVR Karaoke 分离完成 (${uvrInfo.chunks || '?'}块, lead_rms=${uvrInfo.lead_rms}, backing_ratio=${uvrBackingRatio.toFixed(2)})`);
      } else if (uvrInfo.reason) {
        log(`[sing-engine] UVR Karaoke 未启用(${uvrInfo.reason})，沿用 Demucs 人声轨`);
      }
    } catch (e) {
      log(`[sing-engine] UVR Karaoke 分离跳过(${e.message})，沿用 Demucs 人声轨`);
    }
  }

  // 1.9 可选 UVR FoxJoy De-Reverb（CPU 耗时较长仅在显式开启 ENABLE_CPU_DEREVERB=1 时启用）
  if (process.env.ENABLE_CPU_DEREVERB === '1' && isStudio && !exactPhraseTrim && fs.existsSync(rvcSourceVocal)) {
    const dryLeadWav = path.join(workDir, 'uvr-lead-dry.wav');
    try {
      log('[sing-engine] 🧼 UVR FoxJoy De-Reverb 剥离人声湿混响（提升吐字清晰度）…');
      const { stdout } = await execAsync(CONFIG.humanizerPy, [
        CONFIG.humanizerScript,
        '--stage', 'uvr_dereverb',
        '--vocal', rvcSourceVocal,
        '--out', dryLeadWav,
      ], { timeout: Math.max(dspTimeout, 600000) });
      const revInfo = JSON.parse(stdout.trim().split('\n').at(-1) || '{}');
      if (revInfo.used_dereverb && fs.existsSync(dryLeadWav) && fs.statSync(dryLeadWav).size > 40 * 1024) {
        rvcSourceVocal = dryLeadWav;
        log(`[sing-engine] ✅ UVR De-Reverb 完成 (${revInfo.chunks || '?'}块, dry_rms=${revInfo.dry_rms}, reverb_ratio=${revInfo.reverb_ratio})`);
      } else if (revInfo.reason) {
        log(`[sing-engine] UVR De-Reverb 未启用(${revInfo.reason})，沿用当前主唱轨`);
      }
    } catch (e) {
      log(`[sing-engine] UVR De-Reverb 跳过(${e.message})，沿用当前主唱轨`);
    }
  }

  // 2. Praat F0 基频测算 + 贴合本人 268Hz 说话声线的智能定调（女声原调 0 / 流行男声 +3~+6 伴奏同步 rubberband 移调 / 低沉男声 +12 伴奏 0）
  let pitchChange = 0;
  let bgmPitchChange = 0;
  let f0Info = { median_hz: 0, suggested_pitch_shift: 0, bgm_pitch_shift: 0 };
  if (pitchOverride !== null && pitchOverride !== undefined && Number.isFinite(Number(pitchOverride))) {
    pitchChange = Number(pitchOverride);
    bgmPitchChange = (safeMode !== 'acappella' && Math.abs(pitchChange) > 0 && Math.abs(pitchChange) < 12) ? pitchChange : 0;
  } else {
    try {
      const { stdout } = await execAsync(CONFIG.humanizerPy, [
        CONFIG.humanizerScript, '--stage', 'measure_f0', '--vocal', rvcSourceVocal, '--mode', safeMode,
      ], { timeout: 90000 });
      f0Info = JSON.parse(stdout.trim().split('\n').at(-1) || '{}');
      pitchChange = Number(f0Info.suggested_pitch_shift) || 0;
      bgmPitchChange = Number(f0Info.bgm_pitch_shift) || 0;
    } catch {}
  }
  log(`[sing-engine] 原唱基频中位数=${f0Info.median_hz || '?'}Hz (p90=${f0Info.p90_hz || '?'}Hz) -> vocal_shift=${pitchChange >= 0 ? '+' : ''}${pitchChange}, bgm_shift=${bgmPitchChange >= 0 ? '+' : ''}${bgmPitchChange}`);

  // 2.5 若流行男声启用了非八度女声升调（+3~+6 半音），用 studio 级 rubberband 同步移调伴奏（原速零变味、和声 100% 锁死！）
  if (bgmPitchChange !== 0 && safeMode !== 'acappella' && fs.existsSync(instRaw)) {
    const ratio = Math.pow(2, bgmPitchChange / 12).toFixed(6);
    const instShifted = path.join(workDir, 'other-shifted.wav');
    await ff([
      '-i', instRaw,
      '-af', `rubberband=pitch=${ratio}:formant=preserved:pitchq=quality:transients=crisp:detector=compound:channels=together`,
      '-c:a', 'pcm_s16le',
      instShifted,
    ], dspTimeout);
    instRaw = instShifted;
    log(`[sing-engine] 🎹 伴奏同步移调 ${bgmPitchChange > 0 ? '+' : ''}${bgmPitchChange} 半音 (rubberband 保持原速零变味)`);
  }

  // 3. Pre-RVC: studio_mv 走零相位失真纯净居中主唱 + 95Hz 去嗡鸣 + 句间轻门限；
  //    若本次走本地 Demucs 兜底分离，额外传入 --inst 启动与 Modal 端完全一致的 VBR + 孤立间奏漏音门禁！
  const vocalPreHum = path.join(workDir, 'vocal-prehum.wav');
  const preArgs = [
    CONFIG.humanizerScript,
    '--stage', 'pre_rvc',
    '--vocal', rvcSourceVocal,
    '--mode', safeMode === 'studio_mv' ? 'studio_mv' : 'bedroom_bgm',
    '--level', levels.pre,
    '--seed', String(seedBase),
    '--out', vocalPreHum,
  ];
  if (!usedModalSep && safeMode !== 'acappella' && fs.existsSync(instRaw)) {
    preArgs.push('--inst', instRaw);
  }
  await execAsync(CONFIG.humanizerPy, preArgs, { timeout: dspTimeout });

  // 4. 歌声换声（QQ 与 B 站 MV 全线主用 Seed-VC 扩散歌声转换：直连小鲸鲸原声参考轨 + 44.1kHz BigVGAN，
  //    彻底消除原唱影子与唱转说声线断层；若 Seed-VC 偶发限流/不可用则自动无缝降级到 200-epoch RVC v2 兜底！）
  const lines = useFraming
    ? {
        intro: hasExplicitIntro ? String(introText).trim() : (framing === true ? pickFramingLines({ mode: safeMode, songTitle, isOriginal }).intro : ''),
        outro: hasExplicitOutro ? String(outroText).trim() : (framing === true ? pickFramingLines({ mode: safeMode, songTitle, isOriginal }).outro : ''),
      }
    : { intro: '', outro: '' };
  const introWav = path.join(workDir, 'intro.wav');
  const outroWav = path.join(workDir, 'outro.wav');
  let vcEngineUsed = 'seed_vc';

  const runRvcFallback = async (dst) => {
    const modelUrl = await ensureRvcModelUrl(log);
    let rvcUploadPath = vocalPreHum;
    let rvcUploadMime = 'audio/wav';
    const vocalPreFlac = path.join(workDir, 'vocal-prehum.flac');
    try {
      await ff(['-i', vocalPreHum, '-c:a', 'flac', vocalPreFlac], 90000);
      if (fs.existsSync(vocalPreFlac) && fs.statSync(vocalPreFlac).size > 20 * 1024) {
        rvcUploadPath = vocalPreFlac;
        rvcUploadMime = 'audio/flac';
      }
    } catch {}
    const vUrl = await uploadToReplicate(rvcUploadPath, rvcUploadMime);
    const envIdx = process.env.RVC_INDEX_RATE !== undefined ? Number(process.env.RVC_INDEX_RATE) : NaN;
    const envProt = process.env.RVC_PROTECT !== undefined ? Number(process.env.RVC_PROTECT) : NaN;
    const rvcInput = {
      input_audio: vUrl,
      rvc_model: 'CUSTOM',
      custom_rvc_model_download_url: modelUrl,
      pitch_change: pitchChange,
      f0_method: 'rmvpe',
      filter_radius: 3,
      protect: Number.isFinite(envProt) ? envProt : (isStudio ? 0.25 : 0.25),
      index_rate: Number.isFinite(envIdx) ? envIdx : 0.75,
      rms_mix_rate: 0.25,
      output_format: 'wav',
    };
    const out = await runReplicateModel('pseudoram/rvc-v2', rvcInput, 'RVC-v2(rmvpe)', replicateTimeout);
    const url = Array.isArray(out) ? out.at(-1) : out;
    await downloadFile(url, dst);
    return dst;
  };

  let svcDuetStats = null;
  const [rvcOut, gotIntro, gotOutro] = await Promise.all([
    (async () => {
      const dst = path.join(workDir, 'vocal-her.wav');
      const wantYmsvc = (CONFIG.vcEngine === 'auto' || CONFIG.vcEngine === 'yingmusic_svc') && Boolean(getModalSvcConfig().svcUrl);
      if (wantYmsvc) {
        try {
          vcEngineUsed = 'yingmusic_svc';
          return await convertVocalWithYingMusicSvc(vocalPreHum, workDir, dst, {
            pitchChange,
            isStudio,
            duetMode,
            deoperaStrength,
            onStats: (st) => { svcDuetStats = st; },
            log,
          });
        } catch (err) {
          log(`[sing-engine] ⚠️ YingMusic-SVC 转换失败，自动无缝降级至 Seed-VC: ${err.message}`);
        }
      }
      if (CONFIG.vcEngine !== 'rvc') {
        try {
          vcEngineUsed = 'seed_vc';
          return await convertVocalWithSeedVc(vocalPreHum, workDir, dst, {
            pitchChange,
            isStudio,
            log,
          });
        } catch (err) {
          log(`[sing-engine] ⚠️ Seed-VC 转换失败，自动无缝降级至 200-epoch RVC v2 兜底: ${err.message}`);
        }
      }
      vcEngineUsed = 'rvc_v2';
      return await runRvcFallback(dst);
    })(),
    lines.intro ? synthesizeTtsClip(lines.intro, introWav) : Promise.resolve(''),
    lines.outro ? synthesizeTtsClip(lines.outro, outroWav) : Promise.resolve(''),
  ]);
  log(`[sing-engine] 🎤 本次换声引擎: ${vcEngineUsed}`);

  // 4.5 自动 F0 + 人声完整度音质门禁自检 + AutoResearch 闭环自修复（上限 2 轮：调优参数重唱 -> 切备用换声引擎，择优保留！）
  const runDryVocalQa = async (vocalFile) => {
    try {
      const qaArgs = [
        CONFIG.humanizerScript,
        '--stage', 'qa_check',
        '--vocal', vocalFile,
        '--orig-vocal', vocalPreHum,
        '--pitch-shift', String(pitchChange),
      ];
      if (safeMode !== 'acappella' && fs.existsSync(instRaw)) {
        qaArgs.push('--inst', instRaw);
      }
      if (!exactPhraseTrim && stage1RmsPath && fs.existsSync(stage1RmsPath)) {
        qaArgs.push('--stage1-rms', stage1RmsPath);
      }
      const { stdout } = await execAsync(CONFIG.humanizerPy, qaArgs, { timeout: 90000 });
      return JSON.parse(stdout.trim().split('\n').at(-1) || 'null');
    } catch (e) {
      log(`[sing-engine] 音质自检跳过(${e.message})`);
      return null;
    }
  };

  let audioQa = null;
  if (isStudio) {
    audioQa = await runDryVocalQa(rvcOut);
    if (audioQa) {
      log(`[sing-engine] 🔎 自动音质自检(初版/${vcEngineUsed}): ${audioQa.summary}`);
      const audioRepairHistory = [{
        round: 0,
        strategy: `initial_${vcEngineUsed}`,
        passed: Boolean(audioQa.passed),
        fitness: calcDryAudioQaFitness(audioQa),
        summary: audioQa.summary,
        kept: true,
      }];

      if (audioQa.passed === false) {
        let bestVocalPath = rvcOut;
        let bestQa = audioQa;
        let bestFitness = calcDryAudioQaFitness(audioQa);
        const maxVocalRepairs = Math.max(0, Math.min(3, Number(process.env.QA_MAX_VOCAL_REPAIRS || 2)));

        const repairPlans = [];
        if (vcEngineUsed === 'yingmusic_svc') {
          const softerDeopera = Number(Math.max(0.25, Math.min(0.45, Number(deoperaStrength || 0.65) - 0.25)).toFixed(2));
          const altDuetMode = ((Number(audioQa.octave_glitch_pct) || 0) > 4.0 || (Number(audioQa.bad_wins) || 0) >= 2)
            ? (duetMode === 'solo' ? 'auto' : 'solo')
            : duetMode;
          repairPlans.push({
            strategy: `yingmusic_stabilize(deopera=${softerDeopera},duet=${altDuetMode})`,
            run: (dstPath) => convertVocalWithYingMusicSvc(vocalPreHum, workDir, dstPath, {
              pitchChange,
              isStudio,
              duetMode: altDuetMode,
              deoperaStrength: softerDeopera,
              onStats: (st) => { svcDuetStats = st; },
              log,
            }),
          });
          repairPlans.push({
            strategy: 'fallback_seed_vc',
            run: (dstPath) => convertVocalWithSeedVc(vocalPreHum, workDir, dstPath, { pitchChange, isStudio, log }),
          });
        } else if (vcEngineUsed === 'seed_vc') {
          repairPlans.push({
            strategy: 'fallback_rvc_v2',
            run: (dstPath) => runRvcFallback(dstPath),
          });
        }

        for (let rIdx = 0; rIdx < Math.min(maxVocalRepairs, repairPlans.length); rIdx++) {
          if (bestQa.passed) break;
          const plan = repairPlans[rIdx];
          const roundNum = rIdx + 1;
          const candPath = path.join(workDir, `rvc_repair_${roundNum}.wav`);
          log(`[sing-engine] 🔧 [AutoResearch 干声修复第 ${roundNum}/${maxVocalRepairs} 轮] 策略=${plan.strategy}…`);
          try {
            await plan.run(candPath);
            if (!fs.existsSync(candPath) || fs.statSync(candPath).size < 20 * 1024) continue;
            const candQa = await runDryVocalQa(candPath);
            if (!candQa) continue;
            const candFitness = calcDryAudioQaFitness(candQa);
            const improved = (candQa.passed && !bestQa.passed) || (candQa.passed === bestQa.passed && candFitness > bestFitness + 0.5);
            audioRepairHistory.push({
              round: roundNum,
              strategy: plan.strategy,
              passed: Boolean(candQa.passed),
              fitness: candFitness,
              summary: candQa.summary,
              kept: improved,
            });
            log(`[sing-engine]   ↳ 第 ${roundNum} 轮复检: ${candQa.summary} (fitness ${bestFitness} -> ${candFitness}, ${improved ? '✅ 保留新版' : '↩️ 保留旧版'})`);
            if (improved) {
              bestVocalPath = candPath;
              bestQa = candQa;
              bestFitness = candFitness;
            }
          } catch (e) {
            audioRepairHistory.push({
              round: roundNum,
              strategy: plan.strategy,
              passed: false,
              fitness: -999,
              summary: `error: ${String(e?.message || e).slice(0, 80)}`,
              kept: false,
            });
            log(`[sing-engine]   ↳ 第 ${roundNum} 轮干声修复异常(${e.message})`);
          }
        }

        if (bestVocalPath !== rvcOut && fs.existsSync(bestVocalPath)) {
          fs.copyFileSync(bestVocalPath, rvcOut);
        }
        audioQa = {
          ...bestQa,
          repaired: bestVocalPath !== rvcOut,
          repairRounds: audioRepairHistory.length - 1,
          repairHistory: audioRepairHistory,
        };
      }
    }
  }

  // 5. 若显式带口白且为单条浅唱模式，压在 58.8s 内；半首/全曲则保留完整长度并按乐段切分
  const [songDur, introDur, outroDur] = await Promise.all([
    probeDuration(rvcOut),
    gotIntro ? probeDuration(gotIntro) : Promise.resolve(0),
    gotOutro ? probeDuration(gotOutro) : Promise.resolve(0),
  ]);
  let useIntro = gotIntro;
  let useOutro = gotOutro;
  if (spec.length === 'snippet' && songDur + introDur + outroDur > 58.8) {
    useOutro = '';
    if (songDur + introDur > 58.8) useIntro = '';
  }

  // 6. Post-RVC: 柔膝动态压缩 + 去 RVC 高音毛刺 + 空间润色 + 前瞻真峰值限制器（零破音）
  const outSr = safeMode === 'studio_mv' ? '44100' : '24000';
  const postArgs = [
    CONFIG.humanizerScript,
    '--stage', 'post_rvc',
    '--vocal', rvcOut,
    '--mode', safeMode,
    '--level', levels.post,
    '--seed', String(seedBase + 101),
    '--out-sr', outSr,
    '--out', outFile,
  ];
  // 严禁默认将原唱人声混回成品（实测在《海底》等带宽声场混响/双轨和声的歌曲中会误触发并直接放出原唱！），
  // 翻唱必须 100% 为小鲸鲸 RVC 人声；仅显式设置 ENABLE_CHOIR_RESCUE=1 时才启用合唱护栏。
  if (process.env.ENABLE_CHOIR_RESCUE === '1' && isStudio && bgmPitchChange === 0 && fs.existsSync(vocalRaw)) {
    postArgs.push('--orig-vocal', vocalRaw);
  }
  // P2-B 清辅音瞬态保护旁路：向无伴奏移调模式传入去混响单声道干声（只提取无基频 4.2-12kHz 纯清辅音字头，0 串入原唱音色）
  if (bgmPitchChange === 0 && fs.existsSync(vocalPreHum)) {
    postArgs.push('--dry-source', vocalPreHum);
  }
  if (safeMode !== 'acappella' && fs.existsSync(instRaw)) {
    postArgs.push('--inst', instRaw);
  }
  // 当歌曲存在真实多声部合唱/念白叠轨（backing_ratio >= 0.15）且原调无移调时，把剥离的纯净立体声和声层以 -17dB 柔和叠回伴奏；
  // 但若男女对唱八度统一（duet_unified）实际触发了 ±12st 移调，则禁止回混原唱未移调的另一声部和声，彻底杜绝原唱高八度/男声鬼影串入！
  const duetOctaveShifted = String(svcDuetStats?.mode || '').startsWith('duet_unified')
    && ((Number(svcDuetStats?.kp12_pct) || 0) >= 5 || (Number(svcDuetStats?.km12_pct) || 0) >= 5);
  if (isStudio && pitchChange === 0 && bgmPitchChange === 0 && !duetOctaveShifted && uvrBackingPath && uvrBackingRatio >= 0.15 && fs.existsSync(uvrBackingPath)) {
    postArgs.push('--backing', uvrBackingPath, '--backing-gain', '0.14');
  } else if (duetOctaveShifted && uvrBackingPath) {
    log(`[sing-engine] 🔇 男女混唱已执行八度统一 (kp12=${svcDuetStats?.kp12_pct || 0}%, km12=${svcDuetStats?.km12_pct || 0}%)，自动关闭原唱伴唱叠轨防异调串声`);
  }
  if (isStudio && bgmPitchChange === 0 && process.env.KEEP_ORIG_RANGES && fs.existsSync(clipWav)) {
    postArgs.push('--full-mix', clipWav, '--keep-orig-ranges', process.env.KEEP_ORIG_RANGES);
  }
  if (isStudio && process.env.VOCAL_DUCK_RANGES) {
    postArgs.push('--vocal-duck-ranges', process.env.VOCAL_DUCK_RANGES);
  }
  if (isStudio && audioQa?.auto_mute_ranges) {
    postArgs.push('--auto-mute-ranges', String(audioQa.auto_mute_ranges));
    log(`[sing-engine] 🛡️ 自动静音间奏/尾奏漏音鬼叫区间: ${audioQa.auto_mute_ranges}`);
  }
  if (isStudio && process.env.ENABLE_ETHEREAL_HIGH === '1' && audioQa?.ethereal_high_ranges) {
    postArgs.push('--ethereal-ranges', String(audioQa.ethereal_high_ranges));
    log(`[sing-engine] ✨ 自动高音多声部空灵柔化区间: ${audioQa.ethereal_high_ranges}`);
  }
  if (useIntro) postArgs.push('--intro', useIntro);
  if (useOutro) postArgs.push('--outro', useOutro);

  await execAsync(CONFIG.humanizerPy, postArgs, { timeout: dspTimeout });
  const finalDur = await probeDuration(outFile);
  // 若有开场白或前导 0.10s 垫片，把切分点平移对齐到最终成品 WAV 时间轴
  const introShift = useIntro ? (introDur + (safeMode === 'acappella' ? 0.48 : 0.36)) : 0.10;
  const finalSplitPoints = splitPointsSec.map((t) => Number((t + introShift).toFixed(3)));
  const segments = (safeMode !== 'studio_mv' && finalDur > 57.5)
    ? await sliceWavBySplitPoints(outFile, finalSplitPoints.length ? finalSplitPoints : [Math.min(finalDur - 10, 52)])
    : [outFile];

  // 6.5 导出与最终成品 WAV 毫秒对齐的逐句歌词时间轴与标准 .lrc 文件（供 MV 渲染器直读），并跑硬字幕同步门禁！
  let lyrics = [];
  let lrcFile = '';
  let subtitleQa = null;
  if (exportLyrics) {
    let asrSource = rawAsrSents;
    let asrTrimStart = trimRelStart;
    let asrTrimEnd = trimRelEnd;
    if (!asrSource.length && fs.existsSync(vocalRaw)) {
      try {
        const trimmedDur = await probeDuration(vocalRaw);
        const extraAsr = await transcribeTimestamps(vocalRaw, { startSec: 0, maxSec: Math.min(365, Math.ceil(trimmedDur + 2)) });
        if (extraAsr.length) {
          asrSource = extraAsr;
          asrTrimStart = 0;
          asrTrimEnd = trimmedDur;
        }
      } catch {}
    }
    const willProofread = Boolean(asrSource.length > 0 && (songTitle || rawLyrics));
    const rawAnchorsForQa = buildAlignedLyrics({
      asrSents: asrSource,
      trimRelStart: asrTrimStart,
      trimRelEnd: asrTrimEnd,
      introShift,
      finalDur,
      rawLyrics,
      skipPreSplit: willProofread,
    });
    lyrics = rawAnchorsForQa;
    if (lyrics.length >= 3) {
      lyrics = await proofreadLyricsWithLlm(lyrics, { songTitle, artist, isOriginal, rawLyrics, log });
    } else if (willProofread && lyrics.length > 0) {
      lyrics = fallbackSplitAnchors(lyrics);
    }
    subtitleQa = verifyLrcAlignmentAgainstAsr(lyrics, rawAnchorsForQa);
    log(`[sing-engine] ⏱️ 字幕同步自检(初版): ${subtitleQa.summary}`);

    // AutoResearch 字幕时间轴自修复闭环（上限 3 轮：局部锚点吸附 -> 全局偏移+吸附 -> 放弃错版官方LRC退回原生ASR校对，择优保留！）
    if (subtitleQa && subtitleQa.passed === false && rawAnchorsForQa.length >= 3) {
      const maxSubRepairs = Math.max(0, Math.min(3, Number(process.env.QA_MAX_SUBTITLE_REPAIRS || 3)));
      let bestLyrics = lyrics;
      let bestSubQa = subtitleQa;
      let bestStrategy = 'initial';
      const subRepairHistory = [{
        round: 0,
        strategy: 'initial',
        passed: false,
        p90ErrSec: subtitleQa.p90ErrSec,
        driftedLines: subtitleQa.driftedLines,
        summary: subtitleQa.summary,
        kept: true,
      }];

      const subStrategies = [
        {
          name: 'local_asr_snap',
          run: async () => repairLrcBySnappingToAsr(bestLyrics, rawAnchorsForQa, { globalShiftFirst: false }),
        },
        {
          name: 'global_shift_and_snap',
          run: async () => repairLrcBySnappingToAsr(lyrics, rawAnchorsForQa, { globalShiftFirst: true }),
        },
        {
          name: 'asr_native_tier2_proofread',
          run: async () => await proofreadLyricsWithLlm(rawAnchorsForQa, {
            songTitle,
            artist,
            isOriginal,
            rawLyrics,
            skipOfficialTimedLrc: true,
            log,
          }),
        },
      ];

      for (let rIdx = 0; rIdx < Math.min(maxSubRepairs, subStrategies.length); rIdx++) {
        if (bestSubQa.passed) break;
        const st = subStrategies[rIdx];
        const roundNum = rIdx + 1;
        log(`[sing-engine] 🔧 [AutoResearch 字幕修复第 ${roundNum}/${maxSubRepairs} 轮] 策略=${st.name}…`);
        try {
          const candLyrics = await st.run();
          if (!Array.isArray(candLyrics) || candLyrics.length < 3) continue;
          const candQa = verifyLrcAlignmentAgainstAsr(candLyrics, rawAnchorsForQa);
          const improved = isBetterSubtitleQa(candQa, bestSubQa);
          subRepairHistory.push({
            round: roundNum,
            strategy: st.name,
            passed: Boolean(candQa.passed),
            p90ErrSec: candQa.p90ErrSec,
            driftedLines: candQa.driftedLines,
            summary: candQa.summary,
            kept: improved,
          });
          log(`[sing-engine]   ↳ 第 ${roundNum} 轮复检: ${candQa.summary} (${improved ? '✅ 保留新版' : '↩️ 保留旧版'})`);
          if (improved) {
            bestLyrics = candLyrics;
            bestSubQa = candQa;
            bestStrategy = st.name;
          }
        } catch (e) {
          subRepairHistory.push({
            round: roundNum,
            strategy: st.name,
            passed: false,
            summary: `error: ${String(e?.message || e).slice(0, 80)}`,
            kept: false,
          });
        }
      }

      lyrics = bestLyrics;
      subtitleQa = {
        ...bestSubQa,
        repaired: bestStrategy !== 'initial',
        repairStrategy: bestStrategy,
        repairRounds: subRepairHistory.length - 1,
        repairHistory: subRepairHistory,
      };
      log(`[sing-engine] ${subtitleQa.passed ? '✅' : '🚫'} AutoResearch 字幕闭环结论(${bestStrategy}): ${subtitleQa.summary}`);
    }
    if (lyrics.length) {
      const lrcPath = outFile.replace(/\.[^.]+$/, '') + '.lrc';
      try {
        fs.writeFileSync(lrcPath, formatLrc(lyrics, { title: songTitle, artist }), 'utf8');
        lrcFile = lrcPath;
        log(`[sing-engine] 📝 导出同步歌词时间轴: ${path.basename(lrcPath)} (${lyrics.length} 句)`);
      } catch {}
    }
  }

  log(`[sing-engine] 完成 ${path.basename(outFile)} | mode=${safeMode} len=${spec.length} vShift=${pitchChange} bShift=${bgmPitchChange} dur=${finalDur.toFixed(1)}s segs=${segments.length}`);
  return {
    file: outFile,
    lrcFile,
    syncedLyrics: lyrics,
    segments,
    splitPointsSec: finalSplitPoints,
    mode: safeMode,
    length: spec.length,
    level,
    pitchChange,
    bgmPitchChange,
    medianHz: f0Info.median_hz || 0,
    durationSec: Number(finalDur.toFixed(1)),
    songStartSec: Number((clipOriginSec + trimRelStart).toFixed(2)),
    songEndSec: Number((clipOriginSec + trimRelEnd).toFixed(2)),
    stanzaReason,
    audioQa,
    subtitleQa,
  };
}

// ── 曲库 LRU 秒唱缓存（上限 60 首，按 mode + length 分档隔离，v5 纯唱无固定废话口白） ─
function normalizeLengthKey(length = 'half') {
  const s = String(length || 'half').toLowerCase().trim();
  if (s === 'highlight' || s === 'chorus' || s === 'hook' || s === 'short_mv' || s === '高潮' || s === '精剪' || s === '短版') return 'highlight';
  if (s === 'snippet' || s === 'short' || s === '浅唱') return 'snippet';
  if (s === 'full' || s === 'complete' || s === '整首' || s === '完整') return 'full';
  return 'half';
}

function songCacheId(song, mode = 'bedroom_bgm', length = 'half') {
  const norm = String(song || '').toLowerCase().replace(/[\s《》【】"'.,!?，。！？\-—_]/g, '');
  if (!norm) return '';
  const safeMode = ['acappella', 'bedroom_bgm', 'ktv', 'studio_mv'].includes(mode) ? mode : 'bedroom_bgm';
  const safeLen = normalizeLengthKey(length);
  const cacheVer = safeLen === 'highlight' ? 'v10' : 'v8';
  const hash = crypto.createHash('sha1').update(`${norm}|${safeMode}|${safeLen}|${cacheVer}`).digest('hex').slice(0, 12);
  return `${safeMode}-${safeLen}-${cacheVer}-${hash}`;
}

export function findCachedSong({ song = '', mode = 'bedroom_bgm', length = 'half' } = {}) {
  const cid = songCacheId(song, mode, length);
  if (!cid || !fs.existsSync(CONFIG.songCacheDir)) return null;
  const wavPath = path.join(CONFIG.songCacheDir, `${cid}.wav`);
  const metaPath = path.join(CONFIG.songCacheDir, `${cid}.json`);
  try {
    const st = fs.statSync(wavPath);
    if (!st.isFile() || st.size < 40 * 1024) return null;
    const now = new Date();
    try { fs.utimesSync(wavPath, now, now); } catch {}
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch {}
    const lrcPath = path.join(CONFIG.songCacheDir, `${cid}.lrc`);
    return {
      file: wavPath,
      lrcFile: fs.existsSync(lrcPath) ? lrcPath : '',
      lyrics: Array.isArray(meta.lyrics) ? meta.lyrics : [],
      song: meta.song || song,
      artist: meta.artist || '',
      bvid: meta.bvid || '',
      mode: meta.mode || mode,
      length: meta.length || normalizeLengthKey(length),
      durationSec: Number(meta.durationSec) || 0,
      pitchChange: Number(meta.pitchChange) || 0,
      bgmPitchChange: Number(meta.bgmPitchChange) || 0,
      songStartSec: Number(meta.songStartSec) || 0,
      songEndSec: Number(meta.songEndSec) || 0,
      totalDurSec: Number(meta.totalDurSec) || 0,
      hasMoreAfter: Boolean(meta.hasMoreAfter),
      splitPointsSec: Array.isArray(meta.splitPointsSec) ? meta.splitPointsSec : [],
      stanzaReason: meta.stanzaReason || '',
      audioQa: meta.audioQa || null,
      subtitleQa: meta.subtitleQa || null,
      cached: true,
    };
  } catch {
    return null;
  }
}

function saveSongToCache({
  song,
  artist = '',
  bvid = '',
  mode = 'bedroom_bgm',
  length = 'half',
  wavFile,
  lrcFile = '',
  lyrics = [],
  durationSec = 0,
  pitchChange = 0,
  bgmPitchChange = 0,
  songStartSec = 0,
  songEndSec = 0,
  totalDurSec = 0,
  hasMoreAfter = false,
  splitPointsSec = [],
  stanzaReason = '',
  audioQa = null,
  subtitleQa = null,
}) {
  const cid = songCacheId(song, mode, length);
  if (!cid || !wavFile || !fs.existsSync(wavFile)) return;
  try {
    fs.mkdirSync(CONFIG.songCacheDir, { recursive: true });
    const dstWav = path.join(CONFIG.songCacheDir, `${cid}.wav`);
    const dstMeta = path.join(CONFIG.songCacheDir, `${cid}.json`);
    const dstLrc = path.join(CONFIG.songCacheDir, `${cid}.lrc`);
    fs.copyFileSync(wavFile, dstWav);
    if (lrcFile && fs.existsSync(lrcFile)) {
      try { fs.copyFileSync(lrcFile, dstLrc); } catch {}
    } else if (Array.isArray(lyrics) && lyrics.length) {
      try { fs.writeFileSync(dstLrc, formatLrc(lyrics, { title: song, artist }), 'utf8'); } catch {}
    }
    fs.writeFileSync(dstMeta, JSON.stringify({
      version: 5,
      song,
      artist,
      bvid,
      mode,
      length: normalizeLengthKey(length),
      durationSec,
      pitchChange,
      bgmPitchChange,
      songStartSec,
      songEndSec,
      totalDurSec,
      hasMoreAfter,
      splitPointsSec,
      stanzaReason,
      audioQa,
      subtitleQa,
      lyrics: Array.isArray(lyrics) ? lyrics : [],
      framing: false,
      savedAt: new Date().toISOString(),
    }, null, 2));

    // LRU 淘汰超出上限的最旧曲目，严格兜底磁盘占用
    const maxItems = Math.max(3, CONFIG.songCacheMax || 60);
    const entries = fs.readdirSync(CONFIG.songCacheDir)
      .filter((f) => f.endsWith('.wav'))
      .map((f) => {
        const fp = path.join(CONFIG.songCacheDir, f);
        return { base: f.slice(0, -4), mtimeMs: fs.statSync(fp).mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of entries.slice(maxItems)) {
      try { fs.unlinkSync(path.join(CONFIG.songCacheDir, `${old.base}.wav`)); } catch {}
      try { fs.unlinkSync(path.join(CONFIG.songCacheDir, `${old.base}.json`)); } catch {}
      try { fs.unlinkSync(path.join(CONFIG.songCacheDir, `${old.base}.lrc`)); } catch {}
    }
  } catch {}
}

// ── 进行中同曲并发合并（防止同一首歌被重复点歌时跑多份 Demucs + RVC 互相挤兑） ─
const INFLIGHT_COVERS = new Map();

// ── 公开入口 1：点歌翻唱已有歌曲（支持歌名检索 / 曲库秒唱缓存 / 半首·整首·浅唱·续唱 / 外部链接 / 本地音频） ─
export async function coverSong({
  song = '',
  artist = '',
  bvid = '',
  file = '',
  url = '',
  mode = 'bedroom_bgm',
  length = 'half',
  continueFromSec = null,
  level = 'natural',
  start = null,
  seconds = null,
  framing = false,
  useCache = true,
  skipCache = false,
  exportLyrics = true,
  intro,
  outro,
  pitchChange = null,
  duetMode = 'auto',
  deoperaStrength = null,
  outDir = '/opt/qq-bridge/audio/tts',
  log = console.error,
} = {}) {
  fs.mkdirSync(CONFIG.workRoot, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const safeMode = ['acappella', 'bedroom_bgm', 'ktv', 'studio_mv'].includes(mode) ? mode : 'bedroom_bgm';
  const resolvedTitle = String(song || '').replace(/[《》]/g, '').trim();
  const isContinue = String(length || '').toLowerCase() === 'continue' || (continueFromSec !== null && continueFromSec !== undefined && Number(continueFromSec) > 1);
  const spec = resolveLengthSpec(isContinue ? 'continue' : length, seconds);
  const wantsFraming = Boolean(framing === true || (intro && String(intro).trim()) || (outro && String(outro).trim()));
  const effectiveUseCache = Boolean(useCache && !skipCache);
  const canShareKey = Boolean(effectiveUseCache && resolvedTitle && !file && !url && !bvid && !isContinue && start === null && !wantsFraming);
  const inflightKey = canShareKey ? songCacheId(resolvedTitle, safeMode, spec.length) : '';

  // 0. 命中曲库秒唱缓存（仅按歌名翻唱且未指定自定义起止/口白/续唱时直接 0 秒返回！）
  if (canShareKey) {
    const hit = findCachedSong({ song: resolvedTitle, mode: safeMode, length: spec.length });
    if (hit) {
      const outFile = path.join(outDir, `cover-cached-${Date.now()}.wav`);
      fs.copyFileSync(hit.file, outFile);
      let lrcFile = '';
      if (exportLyrics) {
        const dstLrc = outFile.replace(/\.[^.]+$/, '') + '.lrc';
        if (hit.lrcFile && fs.existsSync(hit.lrcFile)) {
          try { fs.copyFileSync(hit.lrcFile, dstLrc); lrcFile = dstLrc; } catch {}
        } else if (Array.isArray(hit.lyrics) && hit.lyrics.length) {
          try { fs.writeFileSync(dstLrc, formatLrc(hit.lyrics, { title: resolvedTitle, artist: artist || hit.artist }), 'utf8'); lrcFile = dstLrc; } catch {}
        }
      }
      const segments = (safeMode !== 'studio_mv' && hit.durationSec > 57.5 && hit.splitPointsSec?.length)
        ? await sliceWavBySplitPoints(outFile, hit.splitPointsSec)
        : [outFile];
      log(`[sing-engine] ⚡ 命中曲库秒唱缓存(v6): 《${resolvedTitle}》(${safeMode}/${spec.length}, ${hit.durationSec}s, ${segments.length}段)`);
      return {
        file: outFile,
        lrcFile,
        syncedLyrics: hit.lyrics || [],
        segments,
        splitPointsSec: hit.splitPointsSec || [],
        mode: safeMode,
        length: spec.length,
        level,
        pitchChange: hit.pitchChange,
        bgmPitchChange: hit.bgmPitchChange || 0,
        durationSec: hit.durationSec,
        songStartSec: hit.songStartSec || 0,
        songEndSec: hit.songEndSec || 0,
        totalDurSec: hit.totalDurSec || 0,
        hasMoreAfter: Boolean(hit.hasMoreAfter),
        bvid: hit.bvid || '',
        stanzaReason: hit.stanzaReason || '',
        song: resolvedTitle,
        artist: artist || hit.artist,
        cached: true,
      };
    }
    // 0.5 并发去重：若完全相同的 (歌名, 模式, 档位) 正在渲染中，直接复用同一份 Promise 零重复开销！
    if (inflightKey && INFLIGHT_COVERS.has(inflightKey)) {
      log(`[sing-engine] 🔁 复用进行中的同曲渲染任务: 《${resolvedTitle}》(${safeMode}/${spec.length})`);
      const shared = await INFLIGHT_COVERS.get(inflightKey);
      const dupOut = path.join(outDir, `cover-shared-${Date.now()}.wav`);
      if (shared?.file && fs.existsSync(shared.file)) {
        fs.copyFileSync(shared.file, dupOut);
        const dupSegs = shared.durationSec > 57.5 && shared.splitPointsSec?.length
          ? await sliceWavBySplitPoints(dupOut, shared.splitPointsSec)
          : [dupOut];
        return { ...shared, file: dupOut, segments: dupSegs };
      }
      const hitAfter = findCachedSong({ song: resolvedTitle, mode: safeMode, length: spec.length });
      if (hitAfter) {
        fs.copyFileSync(hitAfter.file, dupOut);
        const dupSegs = hitAfter.durationSec > 57.5 && hitAfter.splitPointsSec?.length
          ? await sliceWavBySplitPoints(dupOut, hitAfter.splitPointsSec)
          : [dupOut];
        return { ...shared, file: dupOut, segments: dupSegs };
      }
      return shared;
    }
  }

  const runJob = async () => {
    const workDir = fs.mkdtempSync(path.join(CONFIG.workRoot, 'cover-'));
    try {
      let sourcePath = '';
      let matchedInfo = null;

      if (file && fs.existsSync(file)) {
        sourcePath = file;
      } else if (url) {
        sourcePath = path.join(workDir, 'source-url.bin');
        await downloadFile(String(url), sourcePath);
      } else if (resolvedTitle) {
        sourcePath = path.join(workDir, 'source.m4a');
        matchedInfo = await searchAndDownloadBilibiliSong({ song: resolvedTitle, artist, bvid, destPath: sourcePath, log });
      } else {
        throw new Error('请提供歌名(song)、音频文件(file)或音频链接(url)');
      }

      // 阶段 A：按档位宽裕粗切（浅唱 78s / 半首 138s / 整首 260s / 续唱 155s），待 Demucs 分出纯净人声轨后再按完整乐段锁边裁剪
      const win = await locateSongWindow(sourcePath, {
        start,
        continueFromSec: isContinue ? Number(continueFromSec) : null,
        length: spec.length,
        seconds,
        coarse: true,
        log,
      });
      const clipWav = path.join(workDir, 'clip.wav');
      await ff([
        '-ss', String(win.start.toFixed(2)),
        '-i', sourcePath,
        '-t', String(win.duration.toFixed(2)),
        '-ar', '44100', '-ac', '2',
        clipWav,
      ], 120000);

      const outFile = path.join(outDir, `cover-${Date.now()}.wav`);
      const res = await runHumanizedVocalPipeline({
        clipWav,
        workDir,
        outFile,
        mode: safeMode,
        level,
        songTitle: resolvedTitle,
        artist,
        isOriginal: false,
        framing: wantsFraming,
        exactPhraseTrim: Boolean(win.exactTrim),
        lengthSpec: win.spec || spec,
        clipOriginSec: win.start,
        targetSongSec: (win.spec || spec).targetDur,
        introText: intro,
        outroText: outro,
        pitchOverride: pitchChange,
        duetMode,
        deoperaStrength,
        exportLyrics,
        log,
      });
      const totalDurSec = Number((win.totalDur || 0).toFixed(1));
      const hasMoreAfter = totalDurSec > 0 && (totalDurSec - res.songEndSec) >= 16;
      const resolvedBvid = matchedInfo?.bvid || bvid || '';
      if (resolvedTitle && useCache && !isContinue && !wantsFraming) {
        saveSongToCache({
          song: resolvedTitle,
          artist,
          bvid: resolvedBvid,
          mode: safeMode,
          length: spec.length,
          wavFile: outFile,
          lrcFile: res.lrcFile || '',
          lyrics: res.syncedLyrics || [],
          durationSec: res.durationSec,
          pitchChange: res.pitchChange,
          bgmPitchChange: res.bgmPitchChange,
          songStartSec: res.songStartSec,
          songEndSec: res.songEndSec,
          totalDurSec,
          hasMoreAfter,
          splitPointsSec: res.splitPointsSec,
          stanzaReason: res.stanzaReason,
          audioQa: res.audioQa || null,
          subtitleQa: res.subtitleQa || null,
        });
      }
      return {
        ...res,
        song: resolvedTitle,
        artist,
        bvid: resolvedBvid,
        totalDurSec,
        hasMoreAfter,
        matched: matchedInfo,
        cached: false,
      };
    } finally {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
    }
  };

  if (!inflightKey) return runJob();
  const promise = runJob();
  INFLIGHT_COVERS.set(inflightKey, promise);
  try {
    return await promise;
  } finally {
    if (INFLIGHT_COVERS.get(inflightKey) === promise) {
      INFLIGHT_COVERS.delete(inflightKey);
    }
  }
}

// ── 公开入口 2：原创写词谱曲哼唱（ACE-Step + 同一套活人微瑕与声学引擎） ────────
export async function makeOriginalSong({
  lyrics,
  title = '',
  tags = 'chinese pop, cute sweet female vocal, light and fresh, acoustic guitar and ukulele, gentle, warm, 92bpm',
  duration = 46,
  mode = 'bedroom_bgm',
  level = 'natural',
  framing = false,
  exportLyrics = true,
  intro,
  outro,
  outDir = '/opt/qq-bridge/audio/tts',
  log = console.error,
} = {}) {
  const cleanLyrics = String(lyrics || '').trim();
  if (!cleanLyrics) throw new Error('lyrics 不能为空');
  fs.mkdirSync(CONFIG.workRoot, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  const workDir = fs.mkdtempSync(path.join(CONFIG.workRoot, 'orig-'));
  try {
    // 无固定口白时可放宽至 54s，单条 QQ 语音完美装下；MV 原创可指定更长（上限 180s）
    const genDur = Math.min(180, Math.max(22, Number(duration) || 46));
    log(`[sing-engine] ACE-Step 原创编曲生成 (${genDur}s)…`);
    const gen = await runReplicateModel('lucataco/ace-step', {
      lyrics: cleanLyrics,
      tags: String(tags),
      duration: genDur,
      number_of_steps: 32,
    }, 'ACE-Step');
    const genUrl = Array.isArray(gen) ? gen.at(-1) : gen;
    const rawMp3 = path.join(workDir, 'raw.mp3');
    await downloadFile(genUrl, rawMp3);

    const clipWav = path.join(workDir, 'clip.wav');
    await ff(['-i', rawMp3, '-ar', '44100', '-ac', '2', clipWav]);

    const outFile = path.join(outDir, `song-${Date.now()}.wav`);
    const res = await runHumanizedVocalPipeline({
      clipWav,
      workDir,
      outFile,
      mode,
      level,
      songTitle: String(title || '').trim(),
      artist: '小鲸鲸',
      isOriginal: true,
      framing,
      introText: intro,
      outroText: outro,
      pitchOverride: null,
      exportLyrics,
      rawLyrics: cleanLyrics,
      log,
    });
    return { ...res, title: String(title || '').trim(), tags, lyrics: cleanLyrics };
  } finally {
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch {}
  }
}

// ── CLI 调试入口（方便脱离服务直接单测） ──────────────────────────────────────
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const cmd = args[0];
  const flags = {};
  for (let i = 1; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      const k = args[i].slice(2);
      const v = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : 'true';
      flags[k] = v;
    }
  }
  try {
    if (cmd === 'cover') {
      const out = await coverSong({
        song: flags.song || '',
        artist: flags.artist || '',
        bvid: flags.bvid || '',
        file: flags.file || '',
        url: flags.url || '',
        mode: flags.mode || 'bedroom_bgm',
        length: flags.length || 'half',
        continueFromSec: flags['continue-from'] !== undefined ? Number(flags['continue-from']) : null,
        level: flags.level || 'natural',
        start: flags.start !== undefined ? Number(flags.start) : null,
        seconds: flags.seconds !== undefined ? Number(flags.seconds) : null,
        pitchChange: flags.pitch !== undefined ? Number(flags.pitch) : null,
        framing: flags.framing === 'true',
        useCache: flags.noCache !== 'true',
        exportLyrics: flags['no-lrc'] !== 'true',
        outDir: flags.outDir || os.tmpdir(),
      });
      console.log(JSON.stringify(out, null, 2));
    } else if (cmd === 'original') {
      const out = await makeOriginalSong({
        title: flags.title || '',
        lyrics: flags.lyrics || '[verse]\n晚风轻轻吹过窗台\n星星落进奶茶杯里\n[chorus]\n今天也要开开心心\n明天继续一起发呆',
        tags: flags.tags,
        duration: flags.duration ? Number(flags.duration) : 46,
        mode: flags.mode || 'bedroom_bgm',
        level: flags.level || 'natural',
        framing: flags.framing === 'true',
        exportLyrics: flags['no-lrc'] !== 'true',
        outDir: flags.outDir || os.tmpdir(),
      });
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.error('用法: node humanized-sing-engine.mjs cover --song 红色高跟鞋 --artist 蔡健雅 [--mode acappella|bedroom_bgm|ktv] [--length snippet|half|full|continue] | original --lyrics "..."');
      process.exit(2);
    }
  } catch (e) {
    console.error('[sing-engine] ERROR:', e.message);
    process.exit(1);
  }
}
