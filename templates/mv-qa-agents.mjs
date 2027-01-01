#!/usr/bin/env node
/**
 * mv-qa-agents.mjs — 成片终审多 Agent 质检委员会（3 个独立专业检查 Agent + 1 个终审门禁总控 Agent）
 *
 * 解决痛点：
 *   旧版质检只在“干声刚出 / 静态原图刚画 / LRC 初版刚对齐”阶段做前置抽查，
 *   对最终合成后的 MP4（混音 BGM + 口播 + Seedance 动态变形 + 字幕烧录 + 封面）完全盲审。
 *
 * 架构（并行执行，全程 ~15~25 秒，单次成本 < ¥0.02）：
 *   1. Audio QA Agent     (`runAudioQaAgent`)    — 核验最终 MP4 音轨物理指标（ffprobe/ebur128/volumedetect/silencedetect 响度、削波、静音断唱、音画时长差）+ 上游人声跑调/覆盖度指标 + LLM 审音裁决
 *   2. Visual QA Agent    (`runVisualQaAgent`)   — 从最终 MP4 均匀抽取 8 帧（Seedance 动画与渲染成片后）+ 最终封面，客观检测黑屏/冻结重复帧 + 严格 VLM 审片官检查角色一致性、动画崩坏、物理常识、违禁红框/乱码与封面美观度
 *   3. Subtitle QA Agent  (`runSubtitleQaAgent`) — 核验最终 LRC 结构/上游 ASR 精度 + 从最终 MP4 精准截取 6 个句中时间点底部字幕带，用 VLM「盲读 OCR」独立抄录画面实显字幕并与预期歌词比对，抓出缺字幕、乱码、错歌、整段偏移
 *   4. Release Gatekeeper (`runFinalMvQaCommittee`) — 三大 Agent 全票通过才放行（任意 1 票否决即拦截），生成结构化评分卡写入 `<video>.qa.json`，供 mv-maker / bili-studio / QQ `/bili qa` 强制卡点
 *
 * CLI 独立运行：
 *   node mv-qa-agents.mjs --video /path/to/mv.mp4 [--lrc /path/to/song.lrc] [--cover /path/to/cover.jpg] [--meta /path/to/mv.bili.json]
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PYTHON_BIN = process.env.MV_PYTHON_BIN
  || (fs.existsSync('/opt/qq-cover/venv/bin/python') ? '/opt/qq-cover/venv/bin/python' : 'python3');
const DASHSCOPE_KEY_FILE = process.env.DASHSCOPE_KEY_FILE || '/opt/qq-tts/apikey.txt';
const REF_LEAD_IMAGE = process.env.MV_REF_LEAD_IMAGE
  || (fs.existsSync('/opt/qq-cover/ref_xiaojingjing_clean.jpg')
    ? '/opt/qq-cover/ref_xiaojingjing_clean.jpg'
    : '/opt/qq-cover/ref_xiaojingjing_face.jpg');

function readDashscopeKey() {
  if (process.env.DASHSCOPE_API_KEY) return String(process.env.DASHSCOPE_API_KEY).trim();
  try { return fs.readFileSync(DASHSCOPE_KEY_FILE, 'utf8').trim(); } catch { return ''; }
}

function execFileAsync(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 12 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        const e = new Error(String(stderr || stdout || err.message || err).trim().slice(0, 600));
        e.stdout = stdout;
        e.stderr = stderr;
        e.code = err.code;
        return reject(e);
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function fmtTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return `${m}:${r < 10 ? '0' : ''}${r.toFixed(1)}`;
}

function parseLrcRows(rawText = '') {
  const rows = [];
  const lines = String(rawText || '').split(/\r?\n/);
  for (const ln of lines) {
    const m = ln.match(/^\[(\d{1,2}):(\d{2}(?:\.\d+)?)\](.*)$/);
    if (!m) continue;
    const start = Number(m[1]) * 60 + Number(m[2]);
    let text = String(m[3] || '').trim();
    if (!text) continue;
    // 双语歌词 "日文 || 中文" 取完整文本便于匹配任意一行
    text = text.replace(/\s*\|\|\s*/g, ' ').trim();
    if (/^(作词|作曲|编曲|混音|制作人|演唱|原唱|词|曲)\s*[:：]/.test(text)) continue;
    rows.push({ start, text });
  }
  rows.sort((a, b) => a.start - b.start);
  for (let i = 0; i < rows.length; i++) {
    const nextStart = rows[i + 1]?.start;
    rows[i].end = Number.isFinite(nextStart) && nextStart > rows[i].start
      ? Math.min(nextStart, rows[i].start + 12)
      : rows[i].start + 4.5;
  }
  return rows;
}

function normalizeTextForMatch(s = '') {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]/gu, '')
    .trim();
}

function charOverlapSimilarity(aRaw = '', bRaw = '') {
  const a = normalizeTextForMatch(aRaw);
  const b = normalizeTextForMatch(bRaw);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) {
    const shortLen = Math.min(a.length, b.length);
    const longLen = Math.max(a.length, b.length);
    if (shortLen >= 3) return Math.min(1, 0.72 + 0.28 * (shortLen / longLen));
  }
  // 字符频次交集（Dice / Sorensen，对中文字幕偶发 1~2 字 OCR 误差非常稳健）
  const freq = new Map();
  for (const ch of a) freq.set(ch, (freq.get(ch) || 0) + 1);
  let common = 0;
  for (const ch of b) {
    const cnt = freq.get(ch) || 0;
    if (cnt > 0) {
      common += 1;
      freq.set(ch, cnt - 1);
    }
  }
  const dice = (2 * common) / (a.length + b.length);
  const containment = common / Math.max(1, Math.min(a.length, b.length));
  return Math.max(dice, containment * 0.85);
}

async function probeMediaStreams(mediaPath) {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    mediaPath,
  ], { timeout: 20000 });
  const j = JSON.parse(stdout || '{}');
  const streams = Array.isArray(j.streams) ? j.streams : [];
  const vStream = streams.find((s) => s.codec_type === 'video') || null;
  const aStream = streams.find((s) => s.codec_type === 'audio') || null;
  const fmtDur = Number(j?.format?.duration) || 0;
  const vDur = Number(vStream?.duration) || fmtDur;
  const aDur = Number(aStream?.duration) || fmtDur;
  let fps = 0;
  if (vStream?.r_frame_rate && String(vStream.r_frame_rate).includes('/')) {
    const [num, den] = String(vStream.r_frame_rate).split('/').map(Number);
    if (num > 0 && den > 0) fps = Number((num / den).toFixed(2));
  }
  return {
    durationSec: Number(fmtDur.toFixed(2)),
    sizeBytes: Number(j?.format?.size) || 0,
    video: vStream ? {
      codec: vStream.codec_name || '',
      width: Number(vStream.width) || 0,
      height: Number(vStream.height) || 0,
      fps,
      durationSec: Number(vDur.toFixed(2)),
    } : null,
    audio: aStream ? {
      codec: aStream.codec_name || '',
      sampleRate: Number(aStream.sample_rate) || 0,
      channels: Number(aStream.channels) || 0,
      bitRate: Number(aStream.bit_rate) || 0,
      durationSec: Number(aDur.toFixed(2)),
    } : null,
  };
}

async function callDashscopeJson({ model = 'qwen-plus-latest', messages, maxTokens = 900, temperature = 0.1, timeoutMs = 45000 }) {
  const key = readDashscopeKey();
  if (!key) return null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const body = {
        model,
        temperature,
        max_tokens: maxTokens,
        messages,
      };
      if (model.startsWith('qwen-plus')) body.enable_thinking = false;
      const resp = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) continue;
      const j = await resp.json();
      let raw = String(j?.choices?.[0]?.message?.content || '').trim();
      raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
      const s = raw.indexOf('{');
      const e = raw.lastIndexOf('}');
      if (s < 0 || e <= s) continue;
      return JSON.parse(raw.slice(s, e + 1));
    } catch {}
  }
  return null;
}

// ============================================================================
// Agent 1: Audio QA Inspector Agent (最终成片音频物理检测 + Omni 实听审音 + 人声指标 Agent)
// ============================================================================
export async function runAudioQaAgent({
  videoPath,
  audioPath = '',
  lrcPath = '',
  renderedLrcPath = '',
  subtitleShiftSec = 0,
  songTitle = '',
  isHighlight = false,
  upstreamAudioQa = null,
  probe = null,
  log = console.error,
}) {
  const t0 = Date.now();
  const blockers = [];
  const warnings = [];
  let score = 10.0;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-qa-aud-'));

  try {
    if (!videoPath || !fs.existsSync(videoPath)) {
      return {
        agent: 'audio',
        label: '音质检查Agent',
        passed: false,
        score: 0,
        blockers: ['视频文件不存在，无法检测音轨'],
        warnings: [],
        metrics: {},
        summary: 'FAIL (视频缺失)',
        elapsedMs: Date.now() - t0,
      };
    }

    const info = probe || await probeMediaStreams(videoPath);
    if (!info.audio) {
      return {
        agent: 'audio',
        label: '音质检查Agent',
        passed: false,
        score: 0,
        blockers: ['最终 MP4 缺失音轨 (no audio stream)'],
        warnings: [],
        metrics: { durationSec: info.durationSec },
        summary: 'FAIL (无音轨)',
        elapsedMs: Date.now() - t0,
      };
    }

    const dur = info.durationSec || info.audio.durationSec || 0;
    const effHighlight = Boolean(isHighlight || (dur > 0 && dur <= 85));
    const avSyncDiffSec = info.video && info.audio
      ? Number(Math.abs(info.video.durationSec - info.audio.durationSec).toFixed(2))
      : 0;

    const minValidDur = effHighlight ? 18 : 45;
    if (dur < minValidDur) {
      blockers.push(`成片时长异常偏短 (${dur}s < ${minValidDur}s)`);
      score -= 4.0;
    }
    if (avSyncDiffSec > 2.5) {
      blockers.push(`音画轨道时长严重错配 (差值 ${avSyncDiffSec}s > 2.5s)`);
      score -= 3.5;
    } else if (avSyncDiffSec > 1.2) {
      warnings.push(`音画时长略有偏差 (${avSyncDiffSec}s)`);
      score -= 0.4;
    }
    if (info.audio.sampleRate && info.audio.sampleRate < 32000) {
      warnings.push(`音频采样率偏低 (${info.audio.sampleRate}Hz)`);
      score -= 0.6;
    }

    // 1) 在最终 MP4 音轨上运行一次性 ffmpeg 声学全检（ebur128 + volumedetect + silencedetect）
    let meanVolumeDb = null;
    let maxVolumeDb = null;
    let integratedLufs = null;
    let loudnessRangeLu = null;
    let truePeakDbtp = null;
    const silenceSegments = [];

    try {
      const { stderr } = await execFileAsync('ffmpeg', [
        '-hide_banner', '-nostats', '-i', videoPath,
        '-vn',
        '-af', 'ebur128=peak=true,volumedetect,silencedetect=noise=-42dB:d=4.5',
        '-f', 'null', '-',
      ], { timeout: 60000 });

      const meanM = stderr.match(/mean_volume:\s*([-\d.]+)\s*dB/i);
      const maxM = stderr.match(/max_volume:\s*([-\d.]+)\s*dB/i);
      if (meanM) meanVolumeDb = Number(meanM[1]);
      if (maxM) maxVolumeDb = Number(maxM[1]);

      const sumIdx = stderr.lastIndexOf('Summary:');
      const sumText = sumIdx >= 0 ? stderr.slice(sumIdx) : stderr;
      const iM = sumText.match(/I:\s*([-\d.]+)\s*LUFS/i);
      const lraM = sumText.match(/LRA:\s*([-\d.]+)\s*LU/i);
      const tpM = sumText.match(/Peak:\s*([-\d.]+)\s*dBFS/i);
      if (iM) integratedLufs = Number(iM[1]);
      if (lraM) loudnessRangeLu = Number(lraM[1]);
      if (tpM) truePeakDbtp = Number(tpM[1]);

      let curStart = null;
      for (const ln of stderr.split(/\r?\n/)) {
        const sm = ln.match(/silence_start:\s*([-\d.]+)/);
        if (sm) {
          curStart = Number(sm[1]);
          continue;
        }
        const em = ln.match(/silence_end:\s*([-\d.]+)\s*\|\s*silence_duration:\s*([-\d.]+)/);
        if (em) {
          const end = Number(em[1]);
          const sDur = Number(em[2]);
          const start = curStart !== null ? curStart : Math.max(0, end - sDur);
          silenceSegments.push({ start: Number(start.toFixed(1)), end: Number(end.toFixed(1)), duration: Number(sDur.toFixed(1)) });
          curStart = null;
        }
      }
      if (curStart !== null && dur > curStart + 4.5) {
        silenceSegments.push({ start: Number(curStart.toFixed(1)), end: Number(dur.toFixed(1)), duration: Number((dur - curStart).toFixed(1)) });
      }
    } catch (e) {
      warnings.push(`最终 MP4 声学扫描异常(${String(e.message).slice(0, 60)})`);
    }

    if (meanVolumeDb !== null && meanVolumeDb < -44) {
      blockers.push(`成片音轨几乎完全静音 (mean=${meanVolumeDb}dB)`);
      score -= 6.0;
    }
    if (integratedLufs !== null) {
      if (integratedLufs < -26.0) {
        blockers.push(`成片整体响度过低 (${integratedLufs} LUFS < -26 LUFS)`);
        score -= 3.5;
      } else if (integratedLufs > -7.0) {
        blockers.push(`成片响度严重过曝爆音 (${integratedLufs} LUFS > -7 LUFS)`);
        score -= 3.0;
      } else if (integratedLufs < -21.0 || integratedLufs > -9.5) {
        warnings.push(`成片响度略偏离 B 站推荐区间 (${integratedLufs} LUFS)`);
        score -= 0.5;
      }
    }
    if (truePeakDbtp !== null && truePeakDbtp > 1.8) {
      blockers.push(`成片音频存在严重削波失真 (TruePeak=${truePeakDbtp} dBFS)`);
      score -= 2.5;
    } else if (truePeakDbtp !== null && truePeakDbtp > 0.5) {
      warnings.push(`真峰值略高 (${truePeakDbtp} dBFS)`);
      score -= 0.3;
    }

    const midSilences = silenceSegments.filter((s) => s.start >= 12 && s.end <= Math.max(20, dur - 14));
    const longestMidSilence = midSilences.reduce((m, s) => Math.max(m, s.duration), 0);
    const totalSilenceSec = silenceSegments.reduce((acc, s) => acc + s.duration, 0);
    const silenceRatio = dur > 0 ? totalSilenceSec / dur : 0;

    if (longestMidSilence >= 18.0) {
      const worst = midSilences.find((s) => s.duration === longestMidSilence);
      blockers.push(`歌曲中段出现长时间无声断轨 (${fmtTime(worst.start)}~${fmtTime(worst.end)}, ${worst.duration}s)`);
      score -= 4.5;
    } else if (longestMidSilence >= 11.0) {
      const worst = midSilences.find((s) => s.duration === longestMidSilence);
      warnings.push(`中段存在较长安静片段 (${fmtTime(worst.start)}~${fmtTime(worst.end)}, ${worst.duration}s)`);
      score -= 0.8;
    }
    if (silenceRatio > 0.30) {
      blockers.push(`全片静音占比过高 (${(silenceRatio * 100).toFixed(1)}% > 30%)`);
      score -= 4.0;
    }

    // 1.5) 高潮精剪短 MV 专属门禁：严禁中段出现长段无人声纯伴奏冷场（由 LRC 句间跨度直接测算）
    let maxHighlightVocalGapSec = 0;
    let highlightGapRange = '';
    if (effHighlight) {
      const checkLrcPath = (renderedLrcPath && fs.existsSync(renderedLrcPath))
        ? renderedLrcPath
        : ((lrcPath && fs.existsSync(lrcPath)) ? lrcPath : '');
      if (checkLrcPath) {
        const hlShift = (renderedLrcPath && checkLrcPath === renderedLrcPath) ? 0 : (Number(subtitleShiftSec) || 0);
        const hlRows = parseLrcRows(fs.readFileSync(checkLrcPath, 'utf8'))
          .map((r) => ({ ...r, start: r.start + hlShift, end: r.end + hlShift }))
          .filter((r) => r.start >= 0 && r.start <= dur + 0.5);
        for (let i = 0; i < hlRows.length - 1; i++) {
          const cur = hlRows[i];
          const nxt = hlRows[i + 1];
          const estDur = Math.min(3.6, Math.max(1.2, String(cur.text || '').replace(/\s+/g, '').length * 0.28));
          const gapStart = cur.start + estDur;
          const estGap = Math.max(0, nxt.start - gapStart);
          if (estGap > maxHighlightVocalGapSec) {
            maxHighlightVocalGapSec = Number(estGap.toFixed(1));
            highlightGapRange = `${fmtTime(gapStart)}~${fmtTime(nxt.start)}`;
          }
        }
        if (maxHighlightVocalGapSec >= 6.0) {
          blockers.push(`高潮精剪短MV中段存在无人声间奏空档 (${highlightGapRange}, 约 ${maxHighlightVocalGapSec}s >= 6s)，高潮版严禁中段冷场`);
          score -= 3.5;
        } else if (maxHighlightVocalGapSec >= 4.8) {
          warnings.push(`高潮精剪中段有轻微停顿 (${highlightGapRange}, 约 ${maxHighlightVocalGapSec}s)`);
          score -= 0.4;
        }
      }
    }

    // 2) 融合上游 vocal-humanizer 人声音准/八度跳变/空唱漏唱硬指标
    const uq = upstreamAudioQa && typeof upstreamAudioQa === 'object' ? upstreamAudioQa : null;
    if (uq) {
      if (uq.passed === false) {
        blockers.push(`上游干声唱功硬门禁未过 (${uq.summary || '跑调/跳频/漏唱'})`);
        score -= 3.5;
      }
      const oct = Number(uq.octave_glitch_pct);
      const jmp = Number(uq.excess_jump_pct);
      const badW = Number(uq.bad_wins);
      const cov = Number(uq.vocal_coverage_pct);
      const phan = Number(uq.phantom_windows);
      if (Number.isFinite(oct) && oct > 10.0) {
        blockers.push(`八度跳变异常偏高 (${oct.toFixed(1)}% > 10%)`);
        score -= 2.5;
      } else if (Number.isFinite(oct) && oct > 5.0) {
        warnings.push(`存在轻微八度抖动 (${oct.toFixed(1)}%)`);
        score -= 0.6;
      }
      if (Number.isFinite(jmp) && jmp > 8.0) {
        blockers.push(`音高突变跳频偏高 (${jmp.toFixed(1)}% > 8%)`);
        score -= 2.0;
      } else if (Number.isFinite(jmp) && jmp > 4.0) {
        warnings.push(`存在轻微音高毛刺 (${jmp.toFixed(1)}%)`);
        score -= 0.4;
      }
      if (Number.isFinite(badW) && badW >= 3) {
        blockers.push(`异常唱段窗口过多 (bad_wins=${badW})`);
        score -= 2.5;
      }
      if (Number.isFinite(cov) && cov > 0 && cov < 55.0) {
        blockers.push(`人声有效覆盖率过低，疑似大段漏唱 (${cov.toFixed(1)}% < 55%)`);
        score -= 3.5;
      } else if (Number.isFinite(cov) && cov > 0 && cov < 72.0) {
        warnings.push(`人声覆盖率偏低 (${cov.toFixed(1)}%)`);
        score -= 0.7;
      }
      if (Number.isFinite(phan) && phan >= 3) {
        blockers.push(`检测到多处间奏幽灵杂音/无意义叫声 (phantom_windows=${phan})`);
        score -= 2.0;
      }
    } else {
      warnings.push('缺少上游干声 F0 质检元数据，仅依据成片 MP4 混音轨与实听判定');
      score -= 0.4;
    }

    // 3) Omni 真耳实听抽检（qwen3-omni-flash input_audio）：从最终 MP4 拼接前/中/后 3×12s 实唱选段
    //    精准检测客观可验证听感翻车：违和男声说唱混入、怪叫破音电音炸裂、无声断唱、以及实唱歌词与 LRC 严重脱节！
    let omniListening = null;
    if (dur >= 36 && readDashscopeKey()) {
      try {
        const effLrc = (renderedLrcPath && fs.existsSync(renderedLrcPath))
          ? renderedLrcPath
          : ((lrcPath && fs.existsSync(lrcPath)) ? lrcPath : '');
        const effShift = (renderedLrcPath && fs.existsSync(renderedLrcPath)) ? 0 : (Number(subtitleShiftSec) || 0);
        const lrcRows = effLrc
          ? parseLrcRows(fs.readFileSync(effLrc, 'utf8')).map((r) => ({ ...r, start: r.start + effShift, end: r.end + effShift }))
          : [];

        const isShortCut = dur < 68;
        const segLen = dur < 54 ? 10 : (isShortCut ? 9 : 12);
        const minEdge = dur < 68 ? 2.0 : 6.0;
        const minGap = isShortCut ? segLen + 1.5 : segLen + 3;
        // 避开纯乐器间奏/尾奏：在目标分位附近挑选窗口内「有效歌词字数最多且句数>=2」的实唱密集窗口
        const scoreWindowDensity = (st) => {
          const inWin = lrcRows.filter((r) => r.start >= st - 0.5 && r.start <= st + segLen - 1.2);
          const chars = inWin.reduce((acc, r) => acc + normalizeTextForMatch(r.text).length, 0);
          return { count: inWin.length, chars };
        };
        const pickWinStart = (frac, fallbackSec, usedStarts = []) => {
          if (lrcRows.length >= 4) {
            const centerIdx = Math.min(lrcRows.length - 1, Math.floor(lrcRows.length * frac));
            let bestStart = null;
            let bestScore = -1;
            const radius = Math.max(3, Math.floor(lrcRows.length * 0.18));
            for (let off = 0; off <= radius; off++) {
              for (const sign of (off === 0 ? [0] : [-1, 1])) {
                const idx = centerIdx + sign * off;
                if (idx < 0 || idx >= lrcRows.length) continue;
                const cand = lrcRows[idx];
                if (!cand || cand.start < minEdge || cand.start > dur - segLen - minEdge) continue;
                if (usedStarts.some((u) => Math.abs(u - cand.start) < minGap)) continue;
                const d = scoreWindowDensity(cand.start);
                // 优先选 >=2 句且字数密集的连续实唱窗口，避免踩进副歌后的纯吉他/钢琴间奏
                const sc = (d.count >= 2 ? 100 : 0) + Math.min(60, d.chars) - off * 2.5;
                if (sc > bestScore) {
                  bestScore = sc;
                  bestStart = Number(cand.start.toFixed(1));
                }
              }
            }
            if (bestStart !== null) return bestStart;
          }
          return Number(Math.max(minEdge, Math.min(dur - segLen - minEdge, fallbackSec)).toFixed(1));
        };
        const segStarts = [];
        if (dur < 54) {
          segStarts.push(pickWinStart(0.18, dur * 0.18, segStarts));
          segStarts.push(pickWinStart(0.62, dur * 0.62, segStarts));
        } else {
          segStarts.push(pickWinStart(0.16, dur * 0.16, segStarts));
          segStarts.push(pickWinStart(0.46, dur * 0.46, segStarts));
          segStarts.push(pickWinStart(0.76, dur * 0.76, segStarts));
        }
        const stitchPath = path.join(tmpDir, 'qa_listen_stitch.mp3');
        const filterParts = [];
        const concatInputs = [];
        segStarts.forEach((st, i) => {
          filterParts.push(`[0:a]atrim=start=${st}:duration=${segLen},asetpts=PTS-STARTPTS,aformat=sample_fmts=fltp:sample_rates=16000:channel_layouts=mono[a${i + 1}]`);
          concatInputs.push(`[a${i + 1}]`);
          if (i < segStarts.length - 1) {
            filterParts.push(`aevalsrc=0:c=mono:s=16000:d=0.45[g${i + 1}]`);
            concatInputs.push(`[g${i + 1}]`);
          }
        });
        filterParts.push(`${concatInputs.join('')}concat=n=${concatInputs.length}:v=0:a=1[out]`);
        const filterStr = filterParts.join(';');
        await execFileAsync('ffmpeg', [
          '-y', '-v', 'error', '-i', videoPath, '-vn',
          '-filter_complex', filterStr,
          '-map', '[out]', '-c:a', 'libmp3lame', '-b:a', '64k', stitchPath,
        ], { timeout: 30000 });

        if (fs.existsSync(stitchPath) && fs.statSync(stitchPath).size > 4000) {
          const b64 = fs.readFileSync(stitchPath).toString('base64');
          const omniRes = await callDashscopeJson({
            model: 'qwen3-omni-flash',
            maxTokens: 450,
            temperature: 0.08,
            timeoutMs: 45000,
            messages: [{
              role: 'user',
              content: [
                { type: 'input_audio', input_audio: { data: `data:;base64,${b64}`, format: 'mp3' } },
                {
                  type: 'text',
                  text: [
                    `你是二次元 AI 少女翻唱成片的「客观听感异常检测官」，正在审听《${songTitle || path.basename(videoPath)}》共 ${segStarts.length} 段各 ${segLen} 秒的拼接抽样（中间有 0.45 秒静音隔开）。`,
                    '第一步：逐段如实听写你实际听到的人声歌词内容（无声写 "[无人声]"，含糊听不清写 "[含糊]"，若听到粗犷男声说唱/英文Rap/喊麦/无意义怪叫请如实写出）。',
                    '第二步：仅针对以下 4 个「客观硬故障」给出布尔判定（注意：轻微 AI 合成音色/轻柔气息属于正常二次元翻唱特性，绝不要因为“像AI声线”而标 true！）：',
                    '1. hasDiscordantRapOrMaleVoice: 是否混入了违和的粗犷男声、生硬电音说唱/Rap、或突然变回原唱低沉男声？',
                    '2. hasSevereGlitchOrScream: 是否存在刺耳怪叫、无意义乱喊、严重电音破音/爆音撕裂、或严重鬼畜卡顿？',
                    `3. hasSevereVocalDropout: 是否有整段 ${segLen} 秒明显只有伴奏完全听不到人声唱歌（且不是正常间奏）？`,
                    '4. hasSevereOffKey: 是否出现大面积严重走音/明显升降八度变调导致旋律完全崩坏？',
                    '严格只输出一行合法 JSON（不要 markdown 代码块，不要填写示例假词）：',
                    `{"heard":[${segStarts.map((_, i) => `"<段${i + 1}实听文字>"`).join(',')}],"hasDiscordantRapOrMaleVoice":<true|false>,"hasSevereGlitchOrScream":<true|false>,"hasSevereVocalDropout":<true|false>,"hasSevereOffKey":<true|false>,"evidence":"<若任一项为true，用<=30字说明具体哪段听到了什么故障；全false则写正常>"}`,
                  ].join('\n'),
                },
              ],
            }],
          });

          if (omniRes && typeof omniRes === 'object') {
            const heardArr = Array.isArray(omniRes.heard) ? omniRes.heard.map((s) => String(s || '').trim()) : [];
            // 交叉核验：把实听歌词与对应 12 秒窗口内（宽容 ±6s 适配旧版口播平移）的预期 LRC 歌词比对
            const segChecks = segStarts.map((st, idx) => {
              const h = heardArr[idx] || '';
              const inWinRows = lrcRows.filter((r) => r.start >= st - 6 && r.start <= st + segLen + 6);
              const winExpected = inWinRows.map((r) => r.text).join(' ');
              const denseExpected = lrcRows.filter((r) => r.start >= st - 0.5 && r.start <= st + segLen - 1.5).length >= 2;
              const isSilentTag = !h || /^\[?\s*(无人声|纯伴奏|间奏|无声)\s*\]?$/.test(h);
              const sim = (!isSilentTag && winExpected) ? Number(charOverlapSimilarity(h, winExpected).toFixed(2)) : null;
              return { startSec: st, heard: h.slice(0, 48), expectedLen: winExpected.length, denseExpected, isSilentTag, sim };
            });

            const validSims = segChecks.filter((c) => c.sim !== null && c.expectedLen >= 10);
            const avgHeardSim = validSims.length
              ? Number((validSims.reduce((a, b) => a + b.sim, 0) / validSims.length).toFixed(2))
              : null;

            // 上游干声人声覆盖率已证实极健康（>=85% 且 miss_wins=0）时，单一抽样段听到 [无人声] 属于踩中乐器间奏，不算故障
            const upstreamCovHealthy = Boolean(
              uq && uq.passed === true && Number(uq.vocal_coverage_pct || 0) >= 85.0 && Number(uq.miss_wins || 0) === 0
            );
            const rawDropout = omniRes.hasSevereVocalDropout === true;
            const effectiveVocalDropout = rawDropout && !upstreamCovHealthy;

            omniListening = {
              segStarts,
              segChecks,
              avgHeardSim,
              hasDiscordantRapOrMaleVoice: omniRes.hasDiscordantRapOrMaleVoice === true,
              hasSevereGlitchOrScream: omniRes.hasSevereGlitchOrScream === true,
              hasSevereVocalDropout: effectiveVocalDropout,
              hasSevereOffKey: omniRes.hasSevereOffKey === true,
              evidence: effectiveVocalDropout ? String(omniRes.evidence || '').trim() : (rawDropout ? '抽样踩中乐器间奏（上游覆盖率健康，已忽略）' : String(omniRes.evidence || '').trim()),
            };

            if (omniListening.hasDiscordantRapOrMaleVoice) {
              blockers.push(`AI 实听检测到违和男声/电音说唱混入 (${omniListening.evidence || heardArr[0]?.slice(0, 24) || '声线割裂'})`);
              score -= 3.2;
            }
            if (omniListening.hasSevereGlitchOrScream) {
              blockers.push(`AI 实听检测到刺耳怪叫/电音破音瑕疵 (${omniListening.evidence || '听感异常'})`);
              score -= 3.2;
            }
            if (omniListening.hasSevereVocalDropout) {
              warnings.push(`AI 实听提示某抽样段疑似人声极弱/空唱 (${omniListening.evidence || ''})`);
              score -= 0.8;
            }
            if (omniListening.hasSevereOffKey) {
              // 避免单一模型对清甜 AI 声线过度敏感：若上游 F0 指标也有异常则硬拦截，否则降分告警
              const f0HasHint = Boolean(uq && ((Number(uq.octave_glitch_pct) || 0) >= 2.0 || (Number(uq.excess_jump_pct) || 0) >= 2.0 || (Number(uq.bad_wins) || 0) >= 1));
              if (f0HasHint || !uq) {
                blockers.push(`AI 实听与声学指标共同指向明显跑调/变调 (${omniListening.evidence || ''})`);
                score -= 3.0;
              } else {
                warnings.push(`AI 实听提示局部音准波动（上游 F0 正常，建议人工复听确认: ${omniListening.evidence || ''}）`);
                score -= 0.7;
              }
            }
            if (avgHeardSim !== null && validSims.length >= 2 && avgHeardSim < 0.22) {
              blockers.push(`成片实听歌词与本曲歌词严重不符/吐字极度含糊 (实听重合度 ${(avgHeardSim * 100).toFixed(0)}%)`);
              score -= 3.0;
            } else if (avgHeardSim !== null && avgHeardSim < 0.34) {
              warnings.push(`成片实听歌词清晰度偏低 (重合度 ${(avgHeardSim * 100).toFixed(0)}%)`);
              score -= 0.5;
            }
          }
        }
      } catch (e) {
        warnings.push(`Omni 音频实听抽检跳过(${String(e.message).slice(0, 60)})`);
      }
    }

    score = Math.max(0, Math.min(10, Number(score.toFixed(1))));

    const metrics = {
      durationSec: dur,
      avSyncDiffSec,
      sampleRate: info.audio.sampleRate,
      channels: info.audio.channels,
      integratedLufs,
      loudnessRangeLu,
      truePeakDbtp,
      meanVolumeDb,
      maxVolumeDb,
      silenceCount: silenceSegments.length,
      longestMidSilenceSec: longestMidSilence,
      silenceRatioPct: Number((silenceRatio * 100).toFixed(1)),
      ...(effHighlight ? { maxHighlightVocalGapSec, highlightGapRange } : {}),
      upstreamAudioQa: uq ? {
        passed: uq.passed,
        octave_glitch_pct: uq.octave_glitch_pct,
        excess_jump_pct: uq.excess_jump_pct,
        bad_wins: uq.bad_wins,
        vocal_coverage_pct: uq.vocal_coverage_pct,
        phantom_windows: uq.phantom_windows,
        summary: uq.summary,
      } : null,
      omniListening,
    };

    // 4) 审音总评 LLM（融合声学物理数据 + 上游 F0 + Omni 实听证据；当全部物理/F0/实听硬门禁清零时禁止越权误杀）
    const hardAllClean = Boolean(
      blockers.length === 0
      && (!uq || uq.passed === true)
      && !omniListening?.hasDiscordantRapOrMaleVoice
      && !omniListening?.hasSevereGlitchOrScream
      && !omniListening?.hasSevereOffKey
      && !omniListening?.hasSevereVocalDropout
    );
    let llmOpinion = '';
    const llmRes = await callDashscopeJson({
      model: 'qwen-plus-latest',
      maxTokens: 280,
      temperature: 0.1,
      timeoutMs: 25000,
      messages: [
        {
          role: 'system',
          content: '你是客观公正的 B 站音乐区成片审音质检官（Audio QA Agent）。请基于客观声学指标、上游唱功指标与 Omni 实听检测结果输出中文评语与分数。重要纪律：注意同音字听写误差（如实听相似度 0.40~0.95 均属正常可辨，且单段踩中乐器间奏不代表人声缺失）；若「已触发硬拦截」为空且上游 F0 与 Omni 硬故障均为正常，不得凭主观想象否定成片！只输出严格 JSON。',
        },
        {
          role: 'user',
          content: [
            `待检歌曲：《${songTitle || path.basename(videoPath)}》`,
            `全维度音频检测数据：${JSON.stringify(metrics)}`,
            `已触发硬拦截：${blockers.length ? blockers.join('；') : '无'}`,
            `已触发告警：${warnings.length ? warnings.join('；') : '无'}`,
            '请严格只输出一行 JSON（不要 markdown）：{"pass":<true|false>,"score":<0.0-10.0>,"comment":"<一句话真实审音结论，<=36字>"}',
          ].join('\n'),
        },
      ],
    });

    let llmPass = true;
    if (llmRes && typeof llmRes === 'object') {
      if (llmRes.pass === false && !hardAllClean) llmPass = false;
      if (Number.isFinite(Number(llmRes.score))) {
        const boundedLlmScore = hardAllClean
          ? Math.max(7.5, Math.min(10, Number(llmRes.score)))
          : Math.max(0, Math.min(10, Number(llmRes.score)));
        score = Number(Math.min(score, boundedLlmScore).toFixed(1));
      }
      llmOpinion = String(llmRes.comment || '').trim();
    }

    const passed = blockers.length === 0 && llmPass && score >= 7.0;
    const earTag = omniListening
      ? ` | 实听${omniListening.avgHeardSim !== null ? `${Math.round(omniListening.avgHeardSim * 100)}%` : 'OK'}`
      : '';
    const summary = passed
      ? `PASS (${score}/10 | ${integratedLufs !== null ? `${integratedLufs}LUFS` : '音轨正常'}${earTag}${uq?.octave_glitch_pct !== undefined ? ` | 跳频${uq.octave_glitch_pct}%` : ''}${llmOpinion ? ` | ${llmOpinion}` : ''})`
      : `FAIL (${score}/10 | ${blockers[0] || llmOpinion || '音质未达标'})`;

    const needsLoudnorm = Boolean(
      (integratedLufs !== null && (integratedLufs < -22.5 || integratedLufs > -8.5))
      || (truePeakDbtp !== null && truePeakDbtp > 1.2)
    );
    const needsResing = Boolean(
      (uq && uq.passed === false)
      || omniListening?.hasDiscordantRapOrMaleVoice
      || omniListening?.hasSevereGlitchOrScream
      || (omniListening?.avgHeardSim !== null && omniListening?.avgHeardSim !== undefined && omniListening.avgHeardSim < 0.20)
      || longestMidSilence >= 18.0
      || (effHighlight && maxHighlightVocalGapSec >= 6.0)
    );
    const repairHints = {
      needsLoudnorm,
      needsResing,
      canRemasterInPlace: needsLoudnorm && !needsResing && avSyncDiffSec <= 2.5,
      suspectSegments: (omniListening?.segChecks || [])
        .filter((s) => s.sim !== null && s.sim < 0.25)
        .map((s) => ({ startSec: s.startSec, endSec: s.startSec + 12, heard: s.heard })),
    };

    log(`[qa-audio] ${passed ? '✅' : '🚫'} ${summary}`);
    return {
      agent: 'audio',
      label: '音质检查Agent',
      passed,
      score,
      blockers,
      warnings,
      comment: llmOpinion,
      repairHints,
      metrics,
      summary,
      elapsedMs: Date.now() - t0,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

// ============================================================================
// Agent 2: Visual & Animation QA Inspector Agent (成片画面/Seedance动画/封面 VLM 审片官)
// ============================================================================
export async function runVisualQaAgent({
  videoPath,
  coverPath = '',
  songTitle = '',
  sceneCount = 12,
  artBible = null,
  upstreamVlmQa = null,
  probe = null,
  log = console.error,
}) {
  const t0 = Date.now();
  const blockers = [];
  const warnings = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-qa-vis-'));

  try {
    if (!videoPath || !fs.existsSync(videoPath)) {
      return {
        agent: 'visual',
        label: '画面检查Agent',
        passed: false,
        score: 0,
        blockers: ['视频文件不存在'],
        warnings: [],
        metrics: {},
        summary: 'FAIL (视频缺失)',
        elapsedMs: Date.now() - t0,
      };
    }

    const info = probe || await probeMediaStreams(videoPath);
    if (!info.video) {
      return {
        agent: 'visual',
        label: '画面检查Agent',
        passed: false,
        score: 0,
        blockers: ['MP4 缺失视频流'],
        warnings: [],
        metrics: {},
        summary: 'FAIL (无视频轨)',
        elapsedMs: Date.now() - t0,
      };
    }

    const dur = info.durationSec || info.video.durationSec || 0;
    if (info.video.width < 1280 || info.video.height < 720) {
      blockers.push(`成片分辨率过低 (${info.video.width}x${info.video.height} < 720p)`);
    }
    if (info.video.fps > 0 && info.video.fps < 18) {
      blockers.push(`成片帧率偏低 (${info.video.fps} fps)`);
    }

    // 覆盖全片每一幕（12 幕完整版抽 12 帧，6 幕高潮精剪短 MV 抽 6 帧，取每幕前中段 35% 处避开转场淡入与末尾运镜漂移，彻底杜绝漏检单幕！）
    const targetFrameCount = Math.max(4, Math.min(12, Number(sceneCount) || 12));
    const sampleTimes = Array.from({ length: targetFrameCount }, (_, i) => {
      const frac = i === 0
        ? Math.max(0.05, 0.35 / targetFrameCount)
        : (i === targetFrameCount - 1
          ? Math.min(0.95, (i + 0.45) / targetFrameCount)
          : (i + 0.35) / targetFrameCount);
      return Number(Math.max(3.0, Math.min(Math.max(4.0, dur - 4.0), dur * frac)).toFixed(1));
    });
    const framePaths = [];
    for (let i = 0; i < sampleTimes.length; i++) {
      const fp = path.join(tmpDir, `f_${i + 1}.jpg`);
      try {
        await execFileAsync('ffmpeg', [
          '-y', '-loglevel', 'error',
          '-ss', String(sampleTimes[i]),
          '-i', videoPath,
          '-frames:v', '1',
          '-q:v', '3',
          fp,
        ], { timeout: 20000 });
        if (fs.existsSync(fp) && fs.statSync(fp).size > 2000) {
          framePaths.push({ idx: i + 1, t: sampleTimes[i], path: fp });
        }
      } catch {}
    }

    if (framePaths.length < Math.min(6, Math.ceil(targetFrameCount * 0.5))) {
      blockers.push(`最终 MP4 抽帧失败 (仅抽出 ${framePaths.length}/${targetFrameCount} 帧)`);
      return {
        agent: 'visual',
        label: '画面检查Agent',
        passed: false,
        score: 1.0,
        blockers,
        warnings,
        metrics: { extractedFrames: framePaths.length },
        summary: `FAIL (${blockers[0]})`,
        elapsedMs: Date.now() - t0,
      };
    }

    // 用 venv Pillow 拼接带时间戳标签的 2×4 审片长卷 + 客观检测黑屏/纯白/卡死重复帧
    const sheetPath = path.join(tmpDir, 'visual_sheet.jpg');
    const coverThumbPath = path.join(tmpDir, 'cover_thumb.jpg');
    const refThumbPath = path.join(tmpDir, 'ref_thumb.jpg');
    const pyScript = `
import json, math, os, sys
from PIL import Image, ImageDraw, ImageStat, ImageChops

payload = json.loads(sys.argv[1])
frames = payload["frames"]
sheet_out = payload["sheetOut"]
cover_in = payload.get("coverIn") or ""
cover_out = payload.get("coverOut") or ""
ref_in = payload.get("refIn") or ""
ref_out = payload.get("refOut") or ""

W, H = 480, 270
cols = 4
rows = math.ceil(len(frames) / cols)
sheet = Image.new("RGB", (W * cols, H * rows), (12, 16, 28))
draw = ImageDraw.Draw(sheet)

smalls = []
black_frames = []
blown_frames = []
lumas = []

for i, f in enumerate(frames):
    im = Image.open(f["path"]).convert("RGB")
    thumb = im.resize((W, H), Image.LANCZOS)
    x, y = (i % cols) * W, (i // cols) * H
    sheet.paste(thumb, (x, y))
    lbl = f"#{f['idx']} {f['label']}"
    draw.rectangle([x + 6, y + 6, x + 132, y + 30], fill=(0, 0, 0))
    draw.text((x + 12, y + 11), lbl, fill=(255, 255, 255))

    g = im.convert("L").resize((96, 54), Image.BILINEAR)
    mean_l = float(ImageStat.Stat(g).mean[0])
    lumas.append(round(mean_l, 1))
    if mean_l < 12.0:
        black_frames.append(f["idx"])
    elif mean_l > 246.0:
        blown_frames.append(f["idx"])
    smalls.append((f["idx"], g))

dup_pairs = []
for i in range(len(smalls)):
    for j in range(i + 1, len(smalls)):
        diff = ImageChops.difference(smalls[i][1], smalls[j][1])
        mad = float(ImageStat.Stat(diff).mean[0])
        if mad < 4.5:
            dup_pairs.append([smalls[i][0], smalls[j][0], round(mad, 2)])

sheet.save(sheet_out, quality=86)

has_cover = False
if cover_in and os.path.exists(cover_in):
    cim = Image.open(cover_in).convert("RGB")
    cim.thumbnail((960, 540), Image.LANCZOS)
    cim.save(cover_out, quality=86)
    has_cover = True

has_ref = False
if ref_in and os.path.exists(ref_in):
    rim = Image.open(ref_in).convert("RGB")
    rim.thumbnail((420, 420), Image.LANCZOS)
    rim.save(ref_out, quality=85)
    has_ref = True

print(json.dumps({
    "lumas": lumas,
    "blackFrames": black_frames,
    "blownFrames": blown_frames,
    "dupPairs": dup_pairs,
    "hasCover": has_cover,
    "hasRef": has_ref,
}))
`;

    const pyInput = JSON.stringify({
      frames: framePaths.map((f) => ({ idx: f.idx, path: f.path, label: fmtTime(f.t) })),
      sheetOut: sheetPath,
      coverIn: coverPath && fs.existsSync(coverPath) ? coverPath : '',
      coverOut: coverThumbPath,
      refIn: REF_LEAD_IMAGE && fs.existsSync(REF_LEAD_IMAGE) ? REF_LEAD_IMAGE : '',
      refOut: refThumbPath,
    });

    const { stdout: pyOut } = await execFileAsync(PYTHON_BIN, ['-c', pyScript, pyInput], { timeout: 30000 });
    const stats = JSON.parse(pyOut.trim().split('\n').at(-1) || '{}');

    const blackFrames = Array.isArray(stats.blackFrames) ? stats.blackFrames : [];
    const blownFrames = Array.isArray(stats.blownFrames) ? stats.blownFrames : [];
    const dupPairs = Array.isArray(stats.dupPairs) ? stats.dupPairs : [];

    if (blackFrames.length >= 2) {
      blockers.push(`成片存在多处黑屏画面 (帧 #${blackFrames.join(', #')})`);
    } else if (blackFrames.length === 1) {
      warnings.push(`抽帧中出现 1 处极暗/黑帧 (#${blackFrames[0]})`);
    }
    if (blownFrames.length >= 2) {
      blockers.push(`成片存在多处过曝白屏 (帧 #${blownFrames.join(', #')})`);
    }
    if (dupPairs.length >= Math.max(6, Math.round(framePaths.length * 0.65))) {
      blockers.push(`成片画面高度冻结或严重重复 (${dupPairs.length} 组几乎完全雷同)`);
    } else if (dupPairs.length >= Math.max(4, Math.round(framePaths.length * 0.4))) {
      warnings.push(`部分抽帧画面重复度偏高 (${dupPairs.length} 组相似)`);
    }

    if (upstreamVlmQa && upstreamVlmQa.enabled && upstreamVlmQa.passed === false) {
      blockers.push(`上游分镜 VLM 质检已不通过 (${upstreamVlmQa.passedCount ?? 0}/${upstreamVlmQa.totalAudited ?? 0})`);
    }

    // 呼叫多模态 VLM 审片官直接审查「成片全 12 幕长卷 + 封面 + 标准主角基准图」
    const frameN = framePaths.length;
    const msgContent = [];
    let imgCursor = 1;
    const imgRoles = [];
    if (stats.hasRef && fs.existsSync(refThumbPath)) {
      msgContent.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${fs.readFileSync(refThumbPath).toString('base64')}` } });
      imgRoles.push(`第${imgCursor++}张图：【标准主角基准图】（可爱2D二次元海蓝渐变长发少女 + 天蓝小鲸鳍耳饰）`);
    }
    if (stats.hasCover && fs.existsSync(coverThumbPath)) {
      msgContent.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${fs.readFileSync(coverThumbPath).toString('base64')}` } });
      imgRoles.push(`第${imgCursor++}张图：【最终 B 站视频封面海报】`);
    }
    if (fs.existsSync(sheetPath)) {
      msgContent.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${fs.readFileSync(sheetPath).toString('base64')}` } });
      imgRoles.push(`第${imgCursor++}张图：【最终渲染 MP4 覆盖全部 ${frameN} 幕抽取的长卷（#1~#${frameN} 含时间戳与烧录字幕）】`);
    }

    const frameNoteSchema = framePaths.map((f) => `"#${f.idx}<简述>"`).join(',');
    const vlmPrompt = [
      `你是 B 站精品动画 MV 终审视觉质检 Agent（Visual QA Inspector），正在对《${songTitle || path.basename(videoPath)}》的最终成片做上线前最后一关严格把关。`,
      ...imgRoles,
      artBible?.artStyle ? `本片设定画风：${artBible.artStyle}` : '',
      artBible?.outfit ? `本片设定服装：${artBible.outfit}` : '',
      '',
      '请以“宁缺毋滥、严防次品发到 B 站”的标准逐项核查：',
      '1. 【人物形象一致性与 Seedance 动画防崩坏】：有主角出镜的帧里，主角是否明显是同一位海蓝/天蓝长发二次元少女？若出现以下严重问题必须给 pass:false 且写入 criticalDefects 与 badFrames：融脸/无脸/五官错位、诡异张大嘴唱歌、多手臂/严重畸形手、画风突然裂变成写实油画或黑发/棕发路人。',
      `2. 【画面多样性与构图审美】：这 ${frameN} 帧是否有丰富的景别与场景推进？若 5 帧以上几乎是同一个视角同一张脸复制粘贴反复出现，必须写进 criticalDefects。`,
      '3. 【物理常识与防恐怖悬空/穿墙红线（最高优先级一票否决！）】：有主角或人物出现的每一帧，必须检查站位是否符合重力与建筑物理——严禁人物诡异悬空漂浮、贴在楼房外墙/高楼窗框外站立、双脚悬空吊挂在窗沿/半空、或身体穿墙/嵌进墙体中（如纸片人贴外墙般吓人的构图一经发现必须立刻 pass:false、写入 criticalDefects 并把对应帧号列入 badFrames！）；同时严禁鲸鱼跑在马路/陆地上、蓝精灵人形怪宠、双胞胎克隆分身、赤脚擦边、多宫格套娃裂图、画面内混入乱码英文/违禁红框贴纸/花屏黑屏。',
      '4. 【封面与成片字幕排版】：封面是否干净高级（无红框/无杂乱大段副标题贴纸/无文字裁切），成片底部字幕是否清晰美观无乱码方块(□□□)无遮挡人脸。',
      '',
      `注意：不要因为正常二次元风格微调、远景/空镜/背影帧没有正脸而误杀！只对肉眼可见的真实缺陷扣分或否决。请先如实逐帧描述你在 #1~#${frameN} 和封面上实际看到了什么（frameNotes、coverNote），再基于证据独立给出真实分数（绝不要套用固定数字！），若有不合格帧请务必把编号写入 badFrames、封面不合格标 badCover:true，并写明可执行的 fixDirective 供 AutoResearch 自动定点修复。`,
      '严格只输出一行合法 JSON（不要 markdown 代码块或多余文字）：',
      `{"frameNotes":[${frameNoteSchema}],"coverNote":"<封面简述>","badFrames":[],"badCover":<true|false>,"isAnimationDefect":<true|false>,"fixDirective":"<无缺陷留空，有缺陷写英文或中文修复指令>","characterConsistency":<0-10>,"sceneVariety":<0-10>,"coverQuality":<0-10>,"criticalDefects":[],"warnings":[],"score":<0.0-10.0>,"pass":<true|false>,"comment":"<一句话客观视觉审片结论(<=40字)>"}`,
    ].filter(Boolean).join('\n');

    msgContent.push({ type: 'text', text: vlmPrompt });

    let score = 8.5;
    let vlmPass = true;
    let vlmComment = '';
    let subScores = {};
    let vlmBadFrames = [];
    let vlmBadCover = false;
    let vlmIsAnimDefect = false;
    let vlmFixDirective = '';

    const vlmRes = await callDashscopeJson({
      model: 'qwen3-omni-flash',
      maxTokens: 1150,
      temperature: 0.1,
      timeoutMs: 65000,
      messages: [{ role: 'user', content: msgContent }],
    });

    if (vlmRes && typeof vlmRes === 'object') {
      if (Number.isFinite(Number(vlmRes.score))) {
        score = Math.max(0, Math.min(10, Number(vlmRes.score)));
      }
      if (vlmRes.pass === false) vlmPass = false;
      if (Array.isArray(vlmRes.badFrames)) {
        vlmBadFrames = vlmRes.badFrames
          .map((n) => Number(String(n).replace(/[^\d]/g, '')))
          .filter((n) => Number.isInteger(n) && n >= 1 && n <= framePaths.length);
      }
      vlmBadCover = vlmRes.badCover === true;
      vlmIsAnimDefect = vlmRes.isAnimationDefect === true;
      vlmFixDirective = String(vlmRes.fixDirective || '').trim();
      if (Array.isArray(vlmRes.criticalDefects)) {
        for (const d of vlmRes.criticalDefects) {
          const s = String(d || '').trim();
          if (s) blockers.push(s);
        }
      }
      if (Array.isArray(vlmRes.warnings)) {
        for (const w of vlmRes.warnings) {
          const s = String(w || '').trim();
          if (s) warnings.push(s);
        }
      }
      vlmComment = String(vlmRes.comment || '').trim();
      subScores = {
        characterConsistency: Number(vlmRes.characterConsistency) || null,
        sceneVariety: Number(vlmRes.sceneVariety) || null,
        coverQuality: Number(vlmRes.coverQuality) || null,
      };
    } else {
      warnings.push('VLM 视觉终审接口超时或未返回，仅完成客观视频流与黑帧/冻结帧检测');
      score = blockers.length ? 4.0 : 7.5;
    }

    if (blockers.length > 0 && score >= 7.0) {
      score = Math.min(score, 6.2);
    }
    score = Number(score.toFixed(1));
    const passed = blockers.length === 0 && vlmPass && score >= 7.2;

    // 把存在问题的抽帧编号映射回精确的 1..sceneCount 分镜幕号（供 AutoResearch 定点重画或关闭该幕变形动画）
    const totalSc = Math.max(1, Number(sceneCount) || 12);
    const badFramesMerged = [...new Set([...vlmBadFrames, ...blackFrames, ...blownFrames])].sort((a, b) => a - b);
    const badSceneIndices = [...new Set(badFramesMerged.map((fIdx) => {
      const fObj = framePaths.find((f) => f.idx === fIdx);
      const t = fObj ? fObj.t : ((fIdx - 0.5) / framePaths.length) * dur;
      const scIdx = Math.min(totalSc, Math.max(1, Math.floor((t / Math.max(1, dur)) * totalSc) + 1));
      return scIdx;
    }))].sort((a, b) => a - b);

    const repairHints = {
      badFrames: badFramesMerged,
      badSceneIndices,
      badCover: vlmBadCover || (subScores.coverQuality !== null && subScores.coverQuality <= 6),
      isAnimationDefect: vlmIsAnimDefect || /(融脸|变形|张嘴|张大嘴|口型|模糊|花屏|拖影)/.test(blockers.join(' ')),
      fixDirective: vlmFixDirective || blockers.join('; '),
    };

    const summary = passed
      ? `PASS (${score}/10 | ${info.video.width}x${info.video.height}@${info.video.fps}fps${vlmComment ? ` | ${vlmComment}` : ''})`
      : `FAIL (${score}/10 | ${blockers[0] || vlmComment || '画面未过审'})`;

    log(`[qa-visual] ${passed ? '✅' : '🚫'} ${summary}`);
    return {
      agent: 'visual',
      label: '画面检查Agent',
      passed,
      score,
      blockers,
      warnings,
      comment: vlmComment,
      repairHints,
      metrics: {
        width: info.video.width,
        height: info.video.height,
        fps: info.video.fps,
        extractedFrames: framePaths.length,
        blackFrames,
        blownFrames,
        dupPairCount: dupPairs.length,
        hasCoverChecked: Boolean(stats.hasCover),
        subScores,
      },
      summary,
      elapsedMs: Date.now() - t0,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

// ============================================================================
// Agent 3: Subtitle & A/V Alignment QA Inspector Agent (字幕对齐 + 盲读 OCR 核验 Agent)
// ============================================================================
export async function runSubtitleQaAgent({
  videoPath,
  lrcPath = '',
  renderedLrcPath = '',
  subtitleShiftSec = 0,
  songTitle = '',
  upstreamSubtitleQa = null,
  probe = null,
  log = console.error,
}) {
  const t0 = Date.now();
  const blockers = [];
  const warnings = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-qa-sub-'));

  try {
    if (!videoPath || !fs.existsSync(videoPath)) {
      return {
        agent: 'subtitle',
        label: '字幕检查Agent',
        passed: false,
        score: 0,
        blockers: ['视频文件不存在'],
        warnings: [],
        metrics: {},
        summary: 'FAIL (视频缺失)',
        elapsedMs: Date.now() - t0,
      };
    }

    const info = probe || await probeMediaStreams(videoPath);
    const dur = info.durationSec || 0;

    // 上游 Paraformer ASR 对齐结果优先校验
    const usq = upstreamSubtitleQa && typeof upstreamSubtitleQa === 'object' ? upstreamSubtitleQa : null;
    if (usq && usq.passed === false) {
      blockers.push(`上游 Paraformer 字幕时间轴对齐未过 (${usq.summary || '歌词漂移'})`);
    }

    const effectiveLrc = (renderedLrcPath && fs.existsSync(renderedLrcPath))
      ? renderedLrcPath
      : ((lrcPath && fs.existsSync(lrcPath)) ? lrcPath : '');
    const usingExactRenderedLrc = Boolean(renderedLrcPath && fs.existsSync(renderedLrcPath));
    const appliedShift = usingExactRenderedLrc ? 0 : (Number(subtitleShiftSec) || 0);

    if (!effectiveLrc) {
      blockers.push('缺失 LRC 歌词文件，无法核验字幕对齐');
      return {
        agent: 'subtitle',
        label: '字幕检查Agent',
        passed: false,
        score: 2.0,
        blockers,
        warnings,
        metrics: { lrcLines: 0 },
        summary: `FAIL (${blockers[0]})`,
        elapsedMs: Date.now() - t0,
      };
    }

    const rawLrc = fs.readFileSync(effectiveLrc, 'utf8');
    if (rawLrc.includes('\uFFFD')) {
      blockers.push('LRC 歌词文件包含 UTF-8 乱码字符 (\\uFFFD)');
    }
    const rows = parseLrcRows(rawLrc).map((r) => ({
      start: Number((r.start + appliedShift).toFixed(2)),
      end: Number((r.end + appliedShift).toFixed(2)),
      text: r.text,
    }));

    const minLines = dur >= 90 ? 8 : 4;
    if (rows.length < minLines) {
      blockers.push(`有效歌词行数过少 (${rows.length} 行 < ${minLines} 行)`);
    }

    // LRC 文本洁净度扫描（揪出未拆分的超长粘连字幕、时间标签泄漏、或异常占位字如 "爱你口别的情话"）
    const leakedTsLines = rows.filter((r) => /\[\d{1,2}:\d{2}/.test(r.text)).length;
    const ultraLongLines = rows.filter((r) => r.text.replace(/\s+/g, '').length >= 26).length;
    const weirdGlyphLines = rows.filter((r) => /[\u4e00-\u9fff]{3,}口[\u4e00-\u9fff]{3,}/.test(r.text) && !/(一口|门口|路口|伤口|借口|开口|胸口|胃口|松口|住口|闭口|顺口|脱口|进口|出口|港口|海口|河口|渡口|巷口|街口|窗口|缺口|刀口|枪口|风口|谷口|洞口|山口|壶口|瓶口|杯口|袖口|领口|袋口|虎口|关口|隘口|渡口|口口|口碑|口吻|口味|口红|口哨|口琴|口信|口福|口才|口头|口气|口音|口粮|口号|口令|口供|口角|口舌|口实|口算|口译|口径|口岸|口技|口语|口述|口腔|口渴|口水|口吃|口诀|口试)/.test(r.text));
    if (leakedTsLines >= 2) {
      blockers.push(`LRC 正文中泄漏了 ${leakedTsLines} 处原始时间标签 [mm:ss]`);
    }
    if (ultraLongLines >= 4) {
      warnings.push(`存在 ${ultraLongLines} 句超长粘连歌词 (>=26字，易导致单行字幕拥挤)`);
    }
    if (weirdGlyphLines.length >= 1) {
      warnings.push(`歌词疑似包含异常占位/识别错字: 「${weirdGlyphLines[0].text.slice(0, 22)}」`);
    }

    if (rows.length >= 2 && dur > 30) {
      const span = rows.at(-1).start - rows[0].start;
      if (span < dur * 0.35) {
        blockers.push(`歌词时间跨度异常偏短 (${span.toFixed(1)}s / 视频 ${dur.toFixed(1)}s)`);
      }
      const outOfBounds = rows.filter((r) => r.start > dur + 2.5).length;
      if (outOfBounds >= 3) {
        blockers.push(`存在 ${outOfBounds} 句歌词时间戳超出视频总时长 (${dur.toFixed(1)}s)`);
      }
    }

    // 挑选 6 句跨全曲、停留时间充足、字数 >= 4 的代表性歌词，到成片 MP4 对应时刻截取底部字幕带做「盲读 OCR」
    const eligible = rows
      .map((r, idx) => ({
        idx,
        start: r.start,
        end: r.end,
        dur: Math.max(0.5, r.end - r.start),
        text: r.text,
        normLen: normalizeTextForMatch(r.text).length,
      }))
      .filter((r) => r.normLen >= 4 && r.dur >= 1.5 && r.start >= 4.0 && r.start <= Math.max(8, dur - 6.0));

    const targetFractions = [0.12, 0.27, 0.43, 0.59, 0.75, 0.89];
    const picked = [];
    const usedIdx = new Set();
    for (const frac of targetFractions) {
      if (!eligible.length) break;
      const targetPos = Math.floor(eligible.length * frac);
      let best = null;
      let bestDist = 9999;
      for (let i = 0; i < eligible.length; i++) {
        if (usedIdx.has(eligible[i].idx)) continue;
        const d = Math.abs(i - targetPos);
        if (d < bestDist) {
          bestDist = d;
          best = eligible[i];
        }
      }
      if (best) {
        usedIdx.add(best.idx);
        const sampleT = Number(Math.min(
          Math.max(2.0, dur - 2.0),
          best.start + Math.min(1.15, Math.max(0.40, best.dur * 0.44)),
        ).toFixed(2));
        picked.push({ ...best, sampleT });
      }
    }
    picked.sort((a, b) => a.sampleT - b.sampleT);

    // 提取 6 帧并把底部 32% 字幕带竖向拼成一张高清晰度长图，送给 VLM 做「盲读 OCR」（不泄题！）
    const extractAndOcr = async (sampleList, tag = 'pass1') => {
      const stripFrames = [];
      for (let i = 0; i < sampleList.length; i++) {
        const it = sampleList[i];
        const fp = path.join(tmpDir, `sub_${tag}_${i + 1}.jpg`);
        try {
          await execFileAsync('ffmpeg', [
            '-y', '-loglevel', 'error',
            '-ss', String(it.sampleT),
            '-i', videoPath,
            '-frames:v', '1',
            '-q:v', '2',
            fp,
          ], { timeout: 20000 });
          if (fs.existsSync(fp) && fs.statSync(fp).size > 2000) {
            stripFrames.push({ num: i + 1, sampleT: it.sampleT, label: fmtTime(it.sampleT), path: fp, item: it });
          }
        } catch {}
      }
      if (!stripFrames.length) return { ocrRows: [], tofuCount: 0 };

      const stripSheet = path.join(tmpDir, `strip_${tag}.jpg`);
      const stripPy = `
import json, sys
from PIL import Image, ImageDraw

payload = json.loads(sys.argv[1])
frames = payload["frames"]
out_path = payload["outPath"]
W, H = 1120, 190
sheet = Image.new("RGB", (W, H * len(frames)), (10, 12, 18))
draw = ImageDraw.Draw(sheet)

for i, f in enumerate(frames):
    im = Image.open(f["path"]).convert("RGB")
    iw, ih = im.size
    # 截取画面底部 30%（字幕渲染主区域），清晰保留字形
    crop = im.crop((0, int(ih * 0.68), iw, ih)).resize((W, H), Image.LANCZOS)
    y = i * H
    sheet.paste(crop, (0, y))
    draw.rectangle([8, y + 8, 152, y + 36], fill=(0, 0, 0))
    draw.text((14, y + 14), f"#{f['num']} {f['label']}", fill=(255, 235, 130))
    if i > 0:
        draw.line([(0, y), (W, y)], fill=(80, 120, 180), width=2)

sheet.save(out_path, quality=90)
print("OK")
`;
      await execFileAsync(PYTHON_BIN, ['-c', stripPy, JSON.stringify({
        frames: stripFrames.map((f) => ({ num: f.num, label: f.label, path: f.path })),
        outPath: stripSheet,
      })], { timeout: 25000 });

      const b64 = fs.readFileSync(stripSheet).toString('base64');
      const ocrPrompt = [
        `你是高精度的视频烧录字幕盲读 OCR 质检官。上图竖向拼了 ${stripFrames.length} 条从 MV 成片底部截取的字幕条（每条左上角标有 #1 ~ #${stripFrames.length} 和时间戳）。`,
        '请逐条「严格按你真实看到的画面文字」如实抄录每条中最大、最醒目、正在演唱的那一行主歌词字幕原文：',
        '- 若某条同时显示上一句/下一句较小或半透明预告字幕，只抄录居中最大最亮的那一句主歌词；',
        '- 若该条画面里完全没有歌词字幕（空白或只有纯画面），text 必须输出空字符串 ""，绝不要猜测或编造；',
        '- 若看到方块乱码（□□□）、明显截断出界或文字重叠糊成一团，把 defect 标为对应问题（否则为 ""）。',
        `严格只输出一行 JSON（不要 markdown 代码块），rows 必须恰好有 ${stripFrames.length} 项：`,
        `{"rows":[${stripFrames.map((f) => `{"num":${f.num},"text":"","defect":""}`).join(',')}]}`,
      ].join('\n');

      const vlm = await callDashscopeJson({
        model: 'qwen3-omni-flash',
        maxTokens: 700,
        temperature: 0.05,
        timeoutMs: 50000,
        messages: [{
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } },
            { type: 'text', text: ocrPrompt },
          ],
        }],
      });

      const rawRows = Array.isArray(vlm?.rows) ? vlm.rows : [];
      let tofuCount = 0;
      const ocrRows = stripFrames.map((sf, i) => {
        const hit = rawRows.find((r) => Number(r?.num) === sf.num) || rawRows[i] || {};
        const ocrText = String(hit.text || '').trim();
        const defect = String(hit.defect || '').trim();
        if (/[□]/.test(ocrText) || /(乱码|方块|截断|重叠)/.test(defect)) tofuCount += 1;
        return {
          num: sf.num,
          sampleT: sf.sampleT,
          expectedIdx: sf.item.idx,
          expectedStart: sf.item.start,
          expectedText: sf.item.text,
          ocrText,
          defect,
        };
      });
      return { ocrRows, tofuCount, vlmOk: rawRows.length > 0 };
    };

    const evaluateOcrMatches = (ocrRows, allRows) => {
      let exactMatched = 0;
      let neighborMatched = 0;
      let emptyCount = 0;
      const detectedOffsets = [];
      const details = [];

      for (const r of ocrRows) {
        if (!normalizeTextForMatch(r.ocrText)) {
          emptyCount += 1;
          details.push({ ...r, status: 'empty', sim: 0 });
          continue;
        }
        const exactSim = charOverlapSimilarity(r.ocrText, r.expectedText);
        if (exactSim >= 0.48) {
          exactMatched += 1;
          details.push({ ...r, status: 'exact', sim: Number(exactSim.toFixed(2)) });
          continue;
        }
        // 检查相邻 ±1 句（容忍极微小 ~0.5s 边界切句，但如果全部偏 ±1 句说明全局平移！）
        const prevRow = allRows[r.expectedIdx - 1];
        const nextRow = allRows[r.expectedIdx + 1];
        const prevSim = prevRow ? charOverlapSimilarity(r.ocrText, prevRow.text) : 0;
        const nextSim = nextRow ? charOverlapSimilarity(r.ocrText, nextRow.text) : 0;
        if (Math.max(prevSim, nextSim) >= 0.55) {
          neighborMatched += 1;
          const nbRow = prevSim >= nextSim ? prevRow : nextRow;
          const dt = Number((r.sampleT - (nbRow.start + Math.min(1.0, (nbRow.end - nbRow.start) * 0.4))).toFixed(2));
          detectedOffsets.push(dt);
          details.push({ ...r, status: 'neighbor', sim: Number(Math.max(prevSim, nextSim).toFixed(2)), matchedLrcText: nbRow.text, estShiftSec: dt });
          continue;
        }
        // 在全曲 LRC 中搜寻实际匹配的句子以定位全局偏移量
        let bestAny = null;
        let bestAnySim = 0;
        for (const cand of allRows) {
          const s = charOverlapSimilarity(r.ocrText, cand.text);
          if (s > bestAnySim) {
            bestAnySim = s;
            bestAny = cand;
          }
        }
        if (bestAny && bestAnySim >= 0.55) {
          const dt = Number((r.sampleT - (bestAny.start + Math.min(1.0, (bestAny.end - bestAny.start) * 0.4))).toFixed(2));
          detectedOffsets.push(dt);
          details.push({ ...r, status: 'shifted', sim: Number(bestAnySim.toFixed(2)), matchedLrcText: bestAny.text, estShiftSec: dt });
        } else {
          details.push({ ...r, status: 'mismatch', sim: Number(exactSim.toFixed(2)) });
        }
      }
      return { exactMatched, neighborMatched, emptyCount, detectedOffsets, details };
    };

    let ocrChecked = 0;
    let exactMatched = 0;
    let neighborMatched = 0;
    let tofuCount = 0;
    let inferredIntroShiftSec = 0;
    let sampleDetails = [];
    let vlmOcrRan = false;

    if (picked.length >= 3) {
      const p1 = await extractAndOcr(picked, 'p1');
      vlmOcrRan = p1.vlmOk;
      tofuCount = p1.tofuCount;
      ocrChecked = p1.ocrRows.length;

      if (vlmOcrRan) {
        const eval1 = evaluateOcrMatches(p1.ocrRows, rows);
        exactMatched = eval1.exactMatched;
        neighborMatched = eval1.neighborMatched;
        sampleDetails = eval1.details;

        // 兼容历史旧草稿（未保存 .rendered.lrc 且未记录 subtitleShiftSec，但视频实际前置了开场口播平移了 +3s~+12s）：
        // 若检测到全部失配样本呈现高度一致的恒定正平移（极差 <= 2.4s），按该平移二次抽帧复核！
        if (!usingExactRenderedLrc && appliedShift === 0 && exactMatched < Math.ceil(ocrChecked * 0.5) && eval1.detectedOffsets.length >= 2) {
          const sortedOff = [...eval1.detectedOffsets].sort((a, b) => a - b);
          const medOff = sortedOff[Math.floor(sortedOff.length / 2)];
          const spread = sortedOff.at(-1) - sortedOff[0];
          if (medOff >= 1.8 && medOff <= 12.5 && spread <= 2.8) {
            inferredIntroShiftSec = Number(medOff.toFixed(2));
            const shiftedRows = rows.map((r) => ({
              ...r,
              start: Number((r.start + inferredIntroShiftSec).toFixed(2)),
              end: Number((r.end + inferredIntroShiftSec).toFixed(2)),
            }));
            const picked2 = picked.slice(0, 4).map((p) => ({
              ...p,
              start: Number((p.start + inferredIntroShiftSec).toFixed(2)),
              end: Number((p.end + inferredIntroShiftSec).toFixed(2)),
              sampleT: Number(Math.min(Math.max(2.0, dur - 2.0), p.sampleT + inferredIntroShiftSec).toFixed(2)),
            }));
            const p2 = await extractAndOcr(picked2, 'p2');
            if (p2.vlmOk) {
              const eval2 = evaluateOcrMatches(p2.ocrRows, shiftedRows);
              if (eval2.exactMatched >= Math.ceil(picked2.length * 0.75)) {
                exactMatched = eval2.exactMatched;
                neighborMatched = eval2.neighborMatched;
                ocrChecked = picked2.length;
                tofuCount = Math.max(tofuCount, p2.tofuCount);
                sampleDetails = eval2.details;
                warnings.push(`旧版草稿未保存口播平移量，已自动反推开场口播平移 +${inferredIntroShiftSec}s 并复核烧录字幕一致 (${exactMatched}/${ocrChecked})`);
              }
            }
          }
        }

        if (tofuCount > 0) {
          blockers.push(`成片烧录字幕出现 ${tofuCount} 处乱码/方块字或排版截断重叠`);
        }

        const effectiveHit = exactMatched + Math.min(1, neighborMatched);
        const matchRatio = ocrChecked > 0 ? exactMatched / ocrChecked : 0;
        if (eval1.emptyCount >= Math.ceil(p1.ocrRows.length * 0.6) && exactMatched < 2) {
          blockers.push(`成片画面疑似漏烧录字幕 (${eval1.emptyCount}/${p1.ocrRows.length} 句歌词时刻未检测到字幕)`);
        } else if (matchRatio < 0.5 && effectiveHit < Math.ceil(ocrChecked * 0.65)) {
          const sampleErrs = sampleDetails
            .filter((d) => d.status !== 'exact')
            .slice(0, 2)
            .map((d) => `${fmtTime(d.sampleT)}期望「${d.expectedText.slice(0, 10)}」实见「${(d.ocrText || '空').slice(0, 10)}」`)
            .join('；');
          blockers.push(`成片烧录字幕与时间轴不匹配 (${exactMatched}/${ocrChecked} 精准命中；${sampleErrs || '存在显著偏移或错词'})`);
        } else if (exactMatched < ocrChecked - 1) {
          warnings.push(`个别时刻烧录字幕略有边界偏差 (${exactMatched}/${ocrChecked} 精准命中)`);
        }
      } else {
        warnings.push('VLM 字幕盲读 OCR 暂不可用，仅基于 LRC 结构与上游 Paraformer ASR 判定');
      }
    }

    let score = 10.0;
    if (blockers.length > 0) {
      score = Math.max(1.0, 5.5 - blockers.length * 1.5);
    } else {
      if (vlmOcrRan && ocrChecked > 0) {
        score -= (1 - exactMatched / ocrChecked) * 2.5;
      } else {
        score -= 1.0;
      }
      if (usq && Number.isFinite(Number(usq.p90ErrSec))) {
        if (usq.p90ErrSec > 1.5) score -= 0.7;
        else if (usq.p90ErrSec > 1.0) score -= 0.3;
      } else if (!usq) {
        warnings.push('缺少上游 Paraformer ASR 时间轴校验记录');
        score -= 0.5;
      }
      score -= Math.min(1.5, warnings.length * 0.3);
    }
    score = Number(Math.max(0, Math.min(10, score)).toFixed(1));
    const passed = blockers.length === 0 && score >= 7.0;

    const offsetPool = sampleDetails
      .map((d) => d.estShiftSec)
      .filter((x) => Number.isFinite(Number(x)))
      .sort((a, b) => a - b);
    let detectedGlobalShiftSec = 0;
    if (offsetPool.length >= 2) {
      const spread = offsetPool.at(-1) - offsetPool[0];
      const med = offsetPool[Math.floor(offsetPool.length / 2)];
      if (spread <= 3.5 && Math.abs(med) >= 1.2 && Math.abs(med) <= 15.0) {
        detectedGlobalShiftSec = Number(med.toFixed(2));
      }
    }
    const repairHints = {
      detectedGlobalShiftSec,
      hasDirtyLrcText: Boolean(leakedTsLines >= 2 || ultraLongLines >= 4 || weirdGlyphLines.length >= 1),
      missingBurnedSubtitles: Boolean(ocrChecked > 0 && sampleDetails.filter((d) => d.status === 'empty').length >= Math.ceil(ocrChecked * 0.6)),
      tofuCount,
    };

    const summary = passed
      ? `PASS (${score}/10 | 烧录OCR ${vlmOcrRan ? `${exactMatched}/${ocrChecked}命中` : '跳过'}${usq?.p90ErrSec !== undefined ? ` | ASR p90=${usq.p90ErrSec}s` : ''})`
      : `FAIL (${score}/10 | ${blockers[0] || '字幕对齐未通过'})`;

    log(`[qa-subtitle] ${passed ? '✅' : '🚫'} ${summary}`);
    return {
      agent: 'subtitle',
      label: '字幕检查Agent',
      passed,
      score,
      blockers,
      warnings,
      repairHints,
      metrics: {
        lrcLines: rows.length,
        usedRenderedLrc: usingExactRenderedLrc,
        subtitleShiftSec: appliedShift || inferredIntroShiftSec,
        ocrRan: vlmOcrRan,
        ocrChecked,
        exactMatched,
        neighborMatched,
        tofuCount,
        upstreamSubtitleQa: usq || null,
        samples: sampleDetails.map((d) => ({
          t: d.sampleT,
          expected: d.expectedText.slice(0, 20),
          ocr: d.ocrText.slice(0, 20),
          status: d.status,
          sim: d.sim,
        })),
      },
      summary,
      elapsedMs: Date.now() - t0,
    };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

// ============================================================================
// Agent 4: Final Release Gatekeeper (多 Agent 终审委员会总控)
// ============================================================================
export async function runFinalMvQaCommittee({
  videoPath,
  audioPath = '',
  lrcPath = '',
  renderedLrcPath = '',
  subtitleShiftSec = 0,
  coverPath = '',
  songTitle = '',
  sceneCount = 12,
  isHighlight = false,
  artBible = null,
  upstreamAudioQa = null,
  upstreamSubtitleQa = null,
  upstreamVlmQa = null,
  repairHistory = [],
  writeReportFile = true,
  log = console.error,
}) {
  const t0 = Date.now();
  const absVideo = videoPath ? path.resolve(videoPath) : '';
  const title = String(songTitle || (absVideo ? path.basename(absVideo, path.extname(absVideo)) : '未命名')).trim();
  log(`[qa-committee] 🔍 启动成片 3+1 终审检查 Agent 委员会: 《${title}》`);

  let probe = null;
  if (absVideo && fs.existsSync(absVideo)) {
    try {
      probe = await probeMediaStreams(absVideo);
    } catch (e) {
      log(`[qa-committee] ffprobe 失败: ${e.message}`);
    }
  }

  // 三大专业质检 Agent 并行审查
  const [audio, visual, subtitle] = await Promise.all([
    runAudioQaAgent({
      videoPath: absVideo,
      audioPath,
      lrcPath,
      renderedLrcPath,
      subtitleShiftSec,
      songTitle: title,
      isHighlight: Boolean(isHighlight || sceneCount <= 8),
      upstreamAudioQa,
      probe,
      log,
    }),
    runVisualQaAgent({
      videoPath: absVideo,
      coverPath,
      songTitle: title,
      sceneCount,
      artBible,
      upstreamVlmQa,
      probe,
      log,
    }),
    runSubtitleQaAgent({
      videoPath: absVideo,
      lrcPath,
      renderedLrcPath,
      subtitleShiftSec,
      songTitle: title,
      upstreamSubtitleQa,
      probe,
      log,
    }),
  ]);

  const blockers = [
    ...audio.blockers.map((b) => `[音频] ${b}`),
    ...visual.blockers.map((b) => `[画面] ${b}`),
    ...subtitle.blockers.map((b) => `[字幕] ${b}`),
  ];
  const warnings = [
    ...audio.warnings.map((w) => `[音频] ${w}`),
    ...visual.warnings.map((w) => `[画面] ${w}`),
    ...subtitle.warnings.map((w) => `[字幕] ${w}`),
  ];

  const overallScore = Number((audio.score * 0.40 + visual.score * 0.35 + subtitle.score * 0.25).toFixed(1));
  // 严苛全票门禁：音质 / 画面 / 字幕 三个检查 Agent 必须全部通过，且综合分 >= 7.5，一票否决！
  const passed = Boolean(audio.passed && visual.passed && subtitle.passed && blockers.length === 0 && overallScore >= 7.5);
  const verdict = passed ? 'APPROVE' : 'REJECT';
  const summary = passed
    ? `✅ 终审通过 (${overallScore}/10 | 音${audio.score} 画${visual.score} 字${subtitle.score})`
    : `🚫 终审拦截 (${overallScore}/10 | 音${audio.passed ? '✅' : '❌'}${audio.score} 画${visual.passed ? '✅' : '❌'}${visual.score} 字${subtitle.passed ? '✅' : '❌'}${subtitle.score} | ${blockers[0] || '综合分不足'})`;

  const report = {
    version: 1,
    checkedAt: new Date().toISOString(),
    elapsedMs: Date.now() - t0,
    song: title,
    videoPath: absVideo,
    passed,
    verdict,
    overallScore,
    agents: {
      audio,
      visual,
      subtitle,
    },
    repairHints: {
      audio: audio.repairHints || {},
      visual: visual.repairHints || {},
      subtitle: subtitle.repairHints || {},
    },
    ...(Array.isArray(repairHistory) && repairHistory.length ? { repairHistory } : {}),
    blockers,
    warnings,
    summary,
  };

  let reportPath = '';
  if (writeReportFile && absVideo) {
    try {
      reportPath = absVideo.replace(/\.[^.]+$/, '') + '.qa.json';
      fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
      report.reportPath = reportPath;
    } catch {}
  }

  log(`[qa-committee] ${summary} (${(report.elapsedMs / 1000).toFixed(1)}s)`);
  return report;
}

/** 生成适合写入 draft.meta / QQ 推送的精简版 qaCommittee 摘要 */
export function summarizeQaCommittee(report) {
  if (!report || typeof report !== 'object') return null;
  const a = report.agents?.audio || {};
  const v = report.agents?.visual || {};
  const s = report.agents?.subtitle || {};
  const rh = Array.isArray(report.repairHistory) ? report.repairHistory : [];
  return {
    version: report.version || 1,
    checkedAt: report.checkedAt || new Date().toISOString(),
    passed: Boolean(report.passed),
    verdict: report.verdict || (report.passed ? 'APPROVE' : 'REJECT'),
    overallScore: Number(report.overallScore) || 0,
    summary: report.summary || '',
    reportPath: report.reportPath || '',
    blockers: Array.isArray(report.blockers) ? report.blockers.slice(0, 6) : [],
    warnings: Array.isArray(report.warnings) ? report.warnings.slice(0, 6) : [],
    ...(rh.length ? { repairHistory: rh.slice(0, 6), repairRounds: Math.max(0, rh.length - 1) } : {}),
    agents: {
      audio: { passed: Boolean(a.passed), score: Number(a.score) || 0, summary: a.summary || '', blockers: (a.blockers || []).slice(0, 3) },
      visual: { passed: Boolean(v.passed), score: Number(v.score) || 0, summary: v.summary || '', blockers: (v.blockers || []).slice(0, 3) },
      subtitle: { passed: Boolean(s.passed), score: Number(s.score) || 0, summary: s.summary || '', blockers: (s.blockers || []).slice(0, 3) },
    },
  };
}

// ── CLI 独立测试入口 ──────────────────────────────────────────────────────────
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      const k = args[i].slice(2);
      const v = args[i + 1] && !args[i + 1].startsWith('--') ? args[++i] : 'true';
      flags[k] = v;
    }
  }

  const videoPath = flags.video || '';
  if (!videoPath) {
    console.error('用法: node mv-qa-agents.mjs --video <mv.mp4> [--lrc <song.lrc>] [--cover <cover.jpg>] [--meta <mv.bili.json>]');
    process.exit(2);
  }

  let metaObj = null;
  const metaPath = flags.meta || videoPath.replace(/\.[^.]+$/, '') + '.bili.json';
  if (fs.existsSync(metaPath)) {
    try { metaObj = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch {}
  }

  const res = await runFinalMvQaCommittee({
    videoPath,
    audioPath: flags.audio || metaObj?.assets?.audio || '',
    lrcPath: flags.lrc || metaObj?.assets?.lrc || '',
    renderedLrcPath: flags['rendered-lrc'] || metaObj?.assets?.renderedLrc || '',
    subtitleShiftSec: Number(flags.shift ?? metaObj?.meta?.subtitleShiftSec ?? 0) || 0,
    coverPath: flags.cover || metaObj?.assets?.biliCover || metaObj?.assets?.cover || (fs.existsSync(videoPath.replace(/\.[^.]+$/, '') + '.cover.jpg') ? videoPath.replace(/\.[^.]+$/, '') + '.cover.jpg' : ''),
    songTitle: flags.title || metaObj?.meta?.song || metaObj?.title || path.basename(videoPath, path.extname(videoPath)),
    artBible: metaObj?.meta?.artBible || null,
    upstreamAudioQa: metaObj?.meta?.audioQa || null,
    upstreamSubtitleQa: metaObj?.meta?.subtitleQa || null,
    upstreamVlmQa: metaObj?.meta?.vlmQa || null,
    writeReportFile: flags['no-write'] !== 'true',
  });

  console.log(JSON.stringify(res, null, 2));
  process.exit(res.passed ? 0 : 1);
}
