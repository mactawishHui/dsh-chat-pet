/**
 * bili-studio-tools.mjs — B 站创作者中心「音频先审 → 通过再渲视频」+ 远程精修与预览引擎
 *
 * 核心工作流（省时省算力，彻底告别 20 分钟白渲）：
 *   Stage 1 (audio_review): 仅跑高保真音频制作 + 自动 LRC + F0 自检（~3-4 分钟），完成后立即把完整 MP3 + 歌词推送到主人 QQ 私聊；
 *   精修循环（可选）: 主人听完若有问题，在 QQ 直接改歌词（0 秒）或定向修音（~3 分钟，支持还原纯器乐独奏区间 + 局部人声推子压低）；
 *   Stage 2 (pending_review): 主人确认音频通过后，才启动 8 幕绘本绘制 + 1080p MV 渲染，成片后再推 QQ 预览并确认发布。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { generateImageWithAgnes } from './agnes-video-client.mjs';

let _cachedX264Ffmpeg = '';
function resolveX264Ffmpeg(pythonBin = '/opt/qq-cover/venv/bin/python') {
  if (_cachedX264Ffmpeg) return _cachedX264Ffmpeg;
  try {
    const out = execFileSync(pythonBin, ['-c', 'import imageio_ffmpeg; print(imageio_ffmpeg.get_ffmpeg_exe())'], {
      encoding: 'utf8',
      timeout: 5000,
    }).trim();
    if (out && fs.existsSync(out)) {
      _cachedX264Ffmpeg = out;
      return out;
    }
  } catch {}
  _cachedX264Ffmpeg = 'ffmpeg';
  return 'ffmpeg';
}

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

function readJsonSafe(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}

function formatLrcTimestamp(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const rem = s - Math.floor(s / 60) * 60;
  const ss = String(Math.floor(rem)).padStart(2, '0');
  const cs = String(Math.min(99, Math.round((rem - Math.floor(rem)) * 100))).padStart(2, '0');
  return `${mm}:${ss}.${cs}`;
}

export function parseTimeSec(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, val);
  const s = String(val || '').trim();
  if (!s) return NaN;
  const m = s.match(/^(\d+):(\d+(?:\.\d+)?)$/);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  const n = Number(s);
  return Number.isFinite(n) ? Math.max(0, n) : NaN;
}

export function createStudioTools(deps) {
  const {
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
  } = deps;

  function pruneOldPreviews() {
    try {
      fs.mkdirSync(PREVIEW_OUT_DIR, { recursive: true });
      const cutoff = Date.now() - 48 * 3600 * 1000;
      for (const name of fs.readdirSync(PREVIEW_OUT_DIR)) {
        const full = path.join(PREVIEW_OUT_DIR, name);
        try {
          const st = fs.statSync(full);
          if (st.isFile() && st.mtimeMs < cutoff) fs.unlinkSync(full);
        } catch {}
      }
    } catch {}
  }

  function findDraft(idOrSong) {
    const drafts = loadDrafts();
    const raw = String(idOrSong || '').replace(/[《》]/g, '').trim();
    if (!raw) return null;
    const exact = drafts.find((d) => d.id === raw);
    if (exact) return exact;
    const byPrefix = drafts.find((d) => d.id.startsWith(raw));
    if (byPrefix) return byPrefix;
    // 优先匹配活跃草稿（audio_review / pending_review / scheduled）
    const active = drafts.filter((d) => ['audio_review', 'pending_review', 'scheduled'].includes(d.status));
    const low = raw.toLowerCase();
    const hitActive = active.find((d) =>
      String(d.meta?.song || '').toLowerCase() === low
      || String(d.meta?.song || '').toLowerCase().includes(low)
      || String(d.title || '').toLowerCase().includes(low)
    );
    if (hitActive) return hitActive;
    return drafts.find((d) =>
      String(d.meta?.song || '').toLowerCase().includes(low)
      || String(d.title || '').toLowerCase().includes(low)
    ) || null;
  }

  function getDraftScenes(draft) {
    if (!draft) return [];
    const cand = [];
    if (Array.isArray(draft.assets?.scenes)) cand.push(...draft.assets.scenes);
    if (draft.assets?.metaFile && fs.existsSync(draft.assets.metaFile)) {
      const m = readJsonSafe(draft.assets.metaFile, null);
      if (Array.isArray(m?.assets?.scenes)) cand.push(...m.assets.scenes);
    }
    const uniq = [...new Set(cand.map((p) => String(p || '').trim()).filter((p) => p && fs.existsSync(p)))];
    if (uniq.length) return uniq;
    if (draft.assets?.cover && fs.existsSync(draft.assets.cover)) return [draft.assets.cover];
    return [];
  }

  function resolveDraftAudioPath(draft) {
    if (!draft) return '';
    if (draft.assets?.audio && fs.existsSync(draft.assets.audio)) return draft.assets.audio;
    // 尝试从 song-cache 找同名曲目最新 studio_mv 缓存
    const song = String(draft.meta?.song || '').trim();
    const cacheDir = '/opt/qq-bridge/audio/song-cache';
    if (song && fs.existsSync(cacheDir)) {
      try {
        const jsons = fs.readdirSync(cacheDir)
          .filter((f) => f.startsWith('studio_mv-full-') && f.endsWith('.json'))
          .map((f) => ({ f, mtime: fs.statSync(path.join(cacheDir, f)).mtimeMs }))
          .sort((a, b) => b.mtime - a.mtime);
        for (const item of jsons) {
          const meta = readJsonSafe(path.join(cacheDir, item.f), null);
          if (meta && String(meta.song || '').trim() === song) {
            const wav = path.join(cacheDir, item.f.replace(/\.json$/, '.wav'));
            if (fs.existsSync(wav)) return wav;
          }
        }
      } catch {}
    }
    return '';
  }

  function resolveDraftLrcPath(draft) {
    if (!draft) return '';
    if (draft.assets?.lrc && fs.existsSync(draft.assets.lrc)) return draft.assets.lrc;
    const audio = resolveDraftAudioPath(draft);
    if (audio) {
      const same = audio.replace(/\.[^.]+$/, '.lrc');
      if (fs.existsSync(same)) return same;
    }
    return '';
  }

  function readDraftLrc(draftId) {
    const draft = findDraft(draftId);
    if (!draft) throw new Error(`草稿不存在: ${draftId}`);
    const lrcPath = resolveDraftLrcPath(draft);
    if (!lrcPath || !fs.existsSync(lrcPath)) {
      return { ok: true, draftId: draft.id, song: draft.meta?.song || '', lrcPath: '', raw: '', lines: [] };
    }
    const raw = fs.readFileSync(lrcPath, 'utf8');
    const lines = raw.split(/\r?\n/).map((line, idx) => ({ line: idx + 1, raw: line }));
    return { ok: true, draftId: draft.id, song: draft.meta?.song || '', lrcPath, raw, lines };
  }

  function saveDraftLrc(draftId, { content = '', patches = null, shiftSec = 0 } = {}) {
    const drafts = loadDrafts();
    const found = findDraft(draftId);
    if (!found) throw new Error(`草稿不存在: ${draftId}`);
    const draft = drafts.find((d) => d.id === found.id);

    let lrcPath = resolveDraftLrcPath(draft);
    if (!lrcPath) {
      const safe = String(draft.meta?.song || draft.id).replace(/[^\w\u4e00-\u9fa5\-]+/g, '_');
      fs.mkdirSync(MEDIA_OUT_DIR, { recursive: true });
      lrcPath = path.join(MEDIA_OUT_DIR, `${draft.id}-${safe}.lrc`);
    }

    let text = '';
    if (typeof content === 'string' && content.trim()) {
      text = content.trim() + '\n';
    } else {
      if (!fs.existsSync(lrcPath)) throw new Error('原 LRC 不存在，请提供完整 content');
      const rawLines = fs.readFileSync(lrcPath, 'utf8').split(/\r?\n/);
      // 按行号替换
      if (Array.isArray(patches) && patches.length) {
        for (const p of patches) {
          const ln = Number(p.line);
          if (!Number.isInteger(ln) || ln < 1 || ln > rawLines.length) continue;
          const cur = rawLines[ln - 1];
          const m = cur.match(/^(\[\d{2}:\d{2}(?:\.\d+)?\])(.*)$/);
          if (p.raw !== undefined) {
            rawLines[ln - 1] = String(p.raw);
          } else if (m) {
            const newTs = p.time ? `[${String(p.time).replace(/^\[|\]$/g, '')}]` : m[1];
            const newTxt = p.text !== undefined ? String(p.text) : m[2];
            rawLines[ln - 1] = `${newTs}${newTxt}`;
          } else if (p.text !== undefined) {
            rawLines[ln - 1] = String(p.text);
          }
        }
      }
      // 整体时间平移
      const shift = Number(shiftSec) || 0;
      if (Math.abs(shift) > 0.001) {
        for (let i = 0; i < rawLines.length; i++) {
          const m = rawLines[i].match(/^\[(\d{2}):(\d{2}(?:\.\d+)?)\](.*)$/);
          if (!m) continue;
          const t = Math.max(0, Number(m[1]) * 60 + Number(m[2]) + shift);
          rawLines[i] = `[${formatLrcTimestamp(t)}]${m[3]}`;
        }
      }
      text = rawLines.join('\n').replace(/\n*$/, '\n');
    }

    fs.mkdirSync(path.dirname(lrcPath), { recursive: true });
    fs.writeFileSync(lrcPath, text, 'utf8');
    draft.assets = draft.assets || {};
    draft.assets.lrc = path.resolve(lrcPath);
    draft.updatedAt = new Date().toISOString();
    saveDrafts(drafts);
    log(`[lrc] 已保存草稿 ${draft.id} (${draft.meta?.song || ''}) LRC -> ${lrcPath}`);
    return { ok: true, draftId: draft.id, lrcPath, lineCount: text.trim().split(/\r?\n/).length };
  }

  async function buildDraftPreviewMedia(draftId, {
    want = ['audio'],
    startSec = 0,
    durationSec = 35,
  } = {}) {
    pruneOldPreviews();
    const draft = findDraft(draftId);
    if (!draft) throw new Error(`草稿不存在: ${draftId}`);
    fs.mkdirSync(PREVIEW_OUT_DIR, { recursive: true });

    const wants = new Set(Array.isArray(want) ? want : [String(want || 'audio')]);
    const stamp = Date.now();
    const safeSong = String(draft.meta?.song || draft.id).replace(/[^\w\u4e00-\u9fa5\-]+/g, '_').slice(0, 24) || 'song';
    const out = { ok: true, draftId: draft.id, song: draft.meta?.song || '', status: draft.status, files: {} };

    const audioSrc = resolveDraftAudioPath(draft);
    const videoSrc = (draft.assets?.video && fs.existsSync(draft.assets.video)) ? draft.assets.video : '';
    const mediaForAudio = audioSrc || videoSrc;

    // 1) 完整音频 MP3（用于 QQ 传文件/直接听全曲，带进度条可任意拖！）
    if (wants.has('audio') && mediaForAudio) {
      const mp3Out = path.join(PREVIEW_OUT_DIR, `${safeSong}-${draft.id}-${stamp}-full.mp3`);
      await execFileAsync('ffmpeg', ['-y', '-v', 'error', '-i', mediaForAudio, '-vn', '-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', mp3Out], { timeout: 60000 });
      if (fs.existsSync(mp3Out)) {
        out.files.audio = mp3Out;
        out.files.audioName = `${safeSong}-小鲸鲸翻唱.mp3`;
      }
    }

    // 2) 指定时间段切片语音（<=55s，适合 QQ 原生语音条秒听局部！）
    if (wants.has('clip') && mediaForAudio) {
      const st = Math.max(0, Number(startSec) || 0);
      const dur = Math.max(5, Math.min(55, Number(durationSec) || 35));
      const clipOut = path.join(PREVIEW_OUT_DIR, `${safeSong}-${draft.id}-${stamp}-clip_${Math.round(st)}s.mp3`);
      await execFileAsync('ffmpeg', ['-y', '-v', 'error', '-ss', st.toFixed(2), '-i', mediaForAudio, '-t', dur.toFixed(2), '-vn', '-c:a', 'libmp3lame', '-b:a', '96k', '-ar', '44100', clipOut], { timeout: 40000 });
      if (fs.existsSync(clipOut)) {
        out.files.clip = clipOut;
        out.files.clipRange = `${st.toFixed(0)}s~${(st + dur).toFixed(0)}s`;
      }
    }

    // 3) 封面图
    if (wants.has('cover')) {
      const covSrc = (draft.assets?.biliCover && fs.existsSync(draft.assets.biliCover))
        ? draft.assets.biliCover
        : ((draft.assets?.cover && fs.existsSync(draft.assets.cover)) ? draft.assets.cover : '');
      if (covSrc) {
        const covOut = path.join(PREVIEW_OUT_DIR, `${safeSong}-${draft.id}-${stamp}-cover.jpg`);
        await execFileAsync(PYTHON_BIN, ['-c', `
from PIL import Image
im = Image.open(${JSON.stringify(covSrc)}).convert("RGB")
im.thumbnail((1080, 1080), Image.LANCZOS)
im.save(${JSON.stringify(covOut)}, quality=84)
`], { timeout: 25000 });
        if (fs.existsSync(covOut)) out.files.cover = covOut;
      }
    }

    // 4) 多幕分镜拼图（>=9 幕采用 3 列网格如 3×4，清晰易读）
    if (wants.has('collage')) {
      const scenes = getDraftScenes(draft);
      if (scenes.length) {
        const colOut = path.join(PREVIEW_OUT_DIR, `${safeSong}-${draft.id}-${stamp}-scenes.jpg`);
        await execFileAsync(PYTHON_BIN, ['-c', `
import math
from PIL import Image, ImageDraw
imgs = ${JSON.stringify(scenes)}
cols = 3 if len(imgs) >= 9 else (2 if len(imgs) > 1 else 1)
rows = math.ceil(len(imgs) / cols)
W, H = 480, 270
sheet = Image.new("RGB", (W * cols, H * rows), (15, 23, 42))
draw = ImageDraw.Draw(sheet)
for i, p in enumerate(imgs):
  im = Image.open(p).convert("RGB").resize((W, H), Image.LANCZOS)
  x, y = (i % cols) * W, (i // cols) * H
  sheet.paste(im, (x, y))
  draw.rectangle([x + 8, y + 8, x + 52, y + 36], fill=(0, 0, 0))
  draw.text((x + 16, y + 14), f"#{i+1}", fill=(255, 255, 255))
sheet.save(${JSON.stringify(colOut)}, quality=84)
`], { timeout: 30000 });
        if (fs.existsSync(colOut)) {
          out.files.collage = colOut;
          out.files.sceneCount = scenes.length;
        }
      }
    }

    // 5) 轻量 480p 预览 MP4（~8~14MB，保留 128k 完整立体声 + 清晰字幕，QQ 内直接点播！优先用 imageio-ffmpeg 全功能 libx264 规避 OpenCloudOS ffmpeg-free 缺编码器坑）
    if (wants.has('video') && videoSrc) {
      const vidOut = path.join(PREVIEW_OUT_DIR, `${safeSong}-${draft.id}-${stamp}-preview.mp4`);
      const ffX264 = resolveX264Ffmpeg(PYTHON_BIN);
      await execFileAsync(ffX264, [
        '-y', '-v', 'error', '-i', videoSrc,
        '-vf', 'scale=854:480:force_original_aspect_ratio=decrease,pad=ceil(iw/2)*2:ceil(ih/2)*2',
        '-r', '24', '-c:v', 'libx264', '-preset', 'superfast', '-crf', '26', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-threads', '2',
        vidOut,
      ], { timeout: 180000 });
      if (fs.existsSync(vidOut)) {
        out.files.video = vidOut;
        out.files.videoName = `${safeSong}-预览版.mp4`;
        out.files.videoBytes = fs.statSync(vidOut).size;
      }
    }

    return out;
  }

  /**
   * Stage 1（音频先审）：仅运行高保真演唱 + 自动 LRC + F0 自检（~3-4 分钟，不画图、不渲 1080p 视频），
   * 完成后落入 drafts.json (status='audio_review') 并 24/7 推送完整 MP3 到主人 QQ 私聊！
   */
  function startAudioProduceJob({
    song = '',
    artist = '',
    bvid = '',
    moodHint = '',
    theme = 'storybook',
    mode = 'studio_mv',
    level = 'studio',
    duetMode = 'auto',
    deoperaStrength = 0.65,
    videoMode = 'auto',
    videoStyleMode = 'ambient',
    requestedBy = '',
    titleHook = '',
    coverHook = '',
    queueItemId = '',
    existingDraftId = '',
    keepOrigRanges = '',
    vocalDuckRanges = '',
    rvcProtect = '',
    rvcIndexRate = '',
    skipCache = false,
    note = '',
    chainRender = false,
  }) {
    const cleanName = String(song || '').replace(/[《》]/g, '').trim();
    if (!cleanName) throw new Error('歌名不能为空');
    if ([...activeJobs.values()].some((j) => j.status === 'running')) {
      throw new Error('已有正在进行中的制作任务，请稍候完成后再启动新任务');
    }

    const jobId = 'job_' + crypto.randomBytes(5).toString('hex');
    const job = {
      id: jobId,
      kind: existingDraftId ? 'remix_audio' : 'produce_audio',
      title: cleanName,
      artist: String(artist || '').trim(),
      theme: theme || 'storybook',
      requestedBy: String(requestedBy || '').trim(),
      queueItemId: String(queueItemId || ''),
      draftId: String(existingDraftId || ''),
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: '',
      logs: [],
    };
    activeJobs.set(jobId, job);
    if (queueItemId) {
      updateQueueItem(queueItemId, { status: 'running', jobId, error: '', lastRunAt: job.startedAt });
    }

    fs.mkdirSync(MEDIA_OUT_DIR, { recursive: true });
    const inlineRunner = `
      import(${JSON.stringify(SING_ENGINE_SCRIPT)}).then(async ({ coverSong }) => {
        const res = await coverSong({
          song: ${JSON.stringify(cleanName)},
          artist: ${JSON.stringify(String(artist || '').trim())},
          bvid: ${JSON.stringify(String(bvid || '').trim())},
          mode: ${JSON.stringify(mode || 'studio_mv')},
          length: 'full',
          level: ${JSON.stringify(level || 'studio')},
          duetMode: ${JSON.stringify(duetMode || 'auto')},
          deoperaStrength: ${Number.isFinite(Number(deoperaStrength)) ? Number(deoperaStrength) : 0.65},
          outDir: ${JSON.stringify(MEDIA_OUT_DIR)},
          skipCache: ${Boolean(skipCache)},
          framing: false,
          log: (m) => console.error(m),
        });
        console.log('AUDIO_JOB_JSON:' + JSON.stringify({
          file: res.file,
          lrcFile: res.lrcFile || '',
          song: res.song || ${JSON.stringify(cleanName)},
          artist: res.artist || ${JSON.stringify(String(artist || '').trim())},
          bvid: res.bvid || ${JSON.stringify(String(bvid || '').trim())},
          durationSec: res.durationSec || 0,
          audioQa: res.audioQa || null,
        }));
      }).catch((e) => {
        console.error('[audio-job] ERROR:', e?.message || e);
        process.exit(1);
      });
    `;

    const env = { ...process.env };
    if (keepOrigRanges) env.KEEP_ORIG_RANGES = String(keepOrigRanges).trim();
    if (vocalDuckRanges) env.VOCAL_DUCK_RANGES = String(vocalDuckRanges).trim();
    if (rvcProtect !== '' && rvcProtect !== undefined && rvcProtect !== null) env.RVC_PROTECT = String(rvcProtect);
    if (rvcIndexRate !== '' && rvcIndexRate !== undefined && rvcIndexRate !== null) env.RVC_INDEX_RATE = String(rvcIndexRate);

    log(`[audio-first] 启动音频先审任务 ${jobId}: 《${cleanName}》${existingDraftId ? ` (定向精修 ${existingDraftId})` : ''}`);
    const child = spawn(process.execPath, ['-e', inlineRunner], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    const pushLog = (line) => {
      const s = String(line || '').trim();
      if (!s) return;
      job.logs.push(s.slice(0, 220));
      if (job.logs.length > 40) job.logs.shift();
    };
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { for (const ln of d.toString().split(/\r?\n/)) pushLog(ln); });

    const failJob = (errMsg) => {
      job.status = 'failed';
      job.error = errMsg;
      job.finishedAt = new Date().toISOString();
      if (queueItemId) {
        const q = loadQueue();
        const it = q.items.find((x) => x.id === queueItemId);
        if (it) {
          it.status = 'failed';
          it.attempts = (Number(it.attempts) || 0) + 1;
          it.error = errMsg;
          it.updatedAt = job.finishedAt;
        }
        q.lastRunError = errMsg;
        saveQueue(q);
      }
      notifyOwnerQQ({ kind: 'job_failed', jobId, song: cleanName, stage: 'audio', error: errMsg });
    };

    child.on('error', (err) => failJob(err.message));
    child.on('close', (code) => {
      job.finishedAt = new Date().toISOString();
      if (code !== 0) {
        failJob(job.logs.at(-1) || `音频制作退出码 ${code}`);
        setTimeout(() => activeJobs.delete(jobId), 3600 * 1000).unref();
        return;
      }
      try {
        const marker = stdout.split(/\r?\n/).reverse().find((l) => l.startsWith('AUDIO_JOB_JSON:'));
        if (!marker) throw new Error('未收到音频产物结果 JSON');
        const info = JSON.parse(marker.slice('AUDIO_JOB_JSON:'.length));
        if (!info.file || !fs.existsSync(info.file)) throw new Error('音频文件缺失');

        const drafts = loadDrafts();
        const now = job.finishedAt;
        let draft = existingDraftId ? drafts.find((d) => d.id === existingDraftId) : null;

        // 读取队列里的粉丝点歌坐标
        let requestOrigins = [];
        if (queueItemId) {
          const q = loadQueue();
          const it = q.items.find((x) => x.id === queueItemId);
          if (it) {
            if (Array.isArray(it.requesters) && it.requesters.length) {
              for (const req of it.requesters) {
                if (Number(req.oid) > 0 && req.rpid) requestOrigins.push({ oid: Number(req.oid), rpid: String(req.rpid), name: String(req.name || '') });
              }
            } else if (Number(it.sourceOid) > 0 && it.sourceCommentRpid) {
              requestOrigins.push({ oid: Number(it.sourceOid), rpid: String(it.sourceCommentRpid), name: String(it.requestedBy || '') });
            }
          }
        }

        if (draft) {
          draft.status = 'audio_review';
          draft.updatedAt = now;
          draft.assets = draft.assets || {};
          draft.assets.audio = path.resolve(info.file);
          // 精修时保留已有手工校对好的 LRC，仅当原本没有 LRC 时才写入新 LRC
          if ((!draft.assets.lrc || !fs.existsSync(draft.assets.lrc)) && info.lrcFile && fs.existsSync(info.lrcFile)) {
            draft.assets.lrc = path.resolve(info.lrcFile);
          }
          draft.meta = {
            ...(draft.meta || {}),
            durationSec: info.durationSec || draft.meta?.durationSec || 0,
            sourceBvid: info.bvid || draft.meta?.sourceBvid || '',
            audioQa: info.audioQa || null,
            remixParams: { keepOrigRanges, vocalDuckRanges, rvcProtect, rvcIndexRate },
          };
          draft.error = '';
        } else {
          const draftId = 'draft_' + crypto.randomBytes(5).toString('hex');
          const cleanTitle = String(info.song || cleanName).replace(/[《》]/g, '').trim();
          const hook = String(titleHook || '').trim();
          const biliTitle = hook
            ? `【DeepSeek大肥鱼】${hook}《${cleanTitle}》完整版动态MV`
            : `【DeepSeek大肥鱼】自己画了12幕动态MV唱完这首《${cleanTitle}》完整版！`;
          draft = {
            id: draftId,
            status: 'audio_review',
            createdAt: now,
            updatedAt: now,
            title: biliTitle.slice(0, 80),
            desc: '',
            dynamic: '',
            firstComment: '',
            requestedBy: String(requestedBy || '').trim(),
            ...(requestOrigins.length ? { requestOrigins } : {}),
            tags: [],
            tid: 31,
            copyright: 1,
            is_ai_generated: true,
            assets: {
              video: '',
              audio: path.resolve(info.file),
              lrc: info.lrcFile && fs.existsSync(info.lrcFile) ? path.resolve(info.lrcFile) : '',
              cover: '',
              biliCover: '',
              scenes: [],
              metaFile: '',
            },
            meta: {
              song: cleanTitle,
              artist: info.artist || artist || '',
              singer: cfg.singer || '小鲸鲸',
              original: false,
              mode: mode || 'studio_mv',
              theme: theme || 'storybook',
              duetMode: duetMode || 'auto',
              videoMode: videoMode || 'auto',
              videoStyleMode: videoStyleMode || 'ambient',
              durationSec: info.durationSec || 0,
              sourceBvid: info.bvid || bvid || '',
              moodHint: String(moodHint || '').trim(),
              titleHook: String(titleHook || '').trim(),
              coverHook: String(coverHook || '').trim(),
              titleIsAutoPlaceholder: true,
              requestedBy: String(requestedBy || '').trim(),
              queueItemId: String(queueItemId || ''),
              audioQa: info.audioQa || null,
              createdAt: now,
            },
            bvid: '',
            error: '',
          };
          drafts.unshift(draft);
        }
        saveDrafts(drafts);
        job.draftId = draft.id;
        job.status = 'done';
        log(`[audio-first] ✅ 音频先审完成 ${jobId} -> 草稿 ${draft.id} (${draft.meta.song}, ${draft.meta.durationSec}s)`);

        if (queueItemId) {
          const q = loadQueue();
          const it = q.items.find((x) => x.id === queueItemId);
          if (it) {
            it.status = 'audio_review';
            it.draftId = draft.id;
            it.error = '';
            it.updatedAt = now;
          }
          q.lastRunDate = todayBeijing();
          q.lastRunAt = now;
          q.lastRunItemId = queueItemId;
          q.lastRunError = '';
          saveQueue(q);
        }

        if (chainRender) {
          startVideoRenderForDraft(draft.id, {
            videoMode: videoMode || draft.meta?.videoMode || 'auto',
            note: note || '精修后自动重渲',
          });
        } else {
          const qSnap = loadQueue();
          notifyOwnerQQ({
            kind: 'audio_ready',
            draftId: draft.id,
            song: draft.meta?.song || cleanName,
            artist: draft.meta?.artist || '',
            durationSec: draft.meta?.durationSec || 0,
            requestedBy: draft.requestedBy || '',
            audioQa: draft.meta?.audioQa || null,
            qaFailed: Boolean(draft.meta?.audioQa && draft.meta.audioQa.passed === false),
            note: note || (existingDraftId ? '定向修音完成，请试听新音频' : ''),
            reserveCount: countReadyStorybookReserve(),
            targetReserveCount: Number(qSnap.targetReserveCount) || 3,
          });
        }
      } catch (e) {
        failJob(`音频产物入库失败: ${e.message}`);
      }
      setTimeout(() => activeJobs.delete(jobId), 3600 * 1000).unref();
    });

    return job;
  }

  /**
   * Stage 2（主人确认音频通过后启动）：复用已过审的 WAV + LRC（及已有分镜图或自动画 12 幕）渲染 1080p MV，
   * 完成后把草稿升级为 pending_review 并推送预览视频 + 12 幕拼图 + 拟定标题候选/标签到主人 QQ 审核！
   */
  function startVideoRenderForDraft(draftId, {
    drawNewScenes = false,
    sceneCount = 12,
    introTalk = '',
    outroTalk = '',
    videoMode = '',
    videoStyleMode = '',
    note = '',
  } = {}) {
    const found = findDraft(draftId);
    if (!found) throw new Error(`草稿不存在: ${draftId}`);
    if ([...activeJobs.values()].some((j) => j.status === 'running')) {
      throw new Error('已有正在进行中的制片/渲染任务，请等待当前任务完成');
    }

    const audioPath = resolveDraftAudioPath(found);
    if (!audioPath || !fs.existsSync(audioPath)) {
      throw new Error(`草稿 ${found.id} 找不到原始音频 WAV，无法渲染视频`);
    }
    const lrcPath = resolveDraftLrcPath(found);
    const existingScenes = drawNewScenes ? [] : getDraftScenes(found);
    const targetSceneCount = Math.max(3, Math.min(12, Number(sceneCount) || 12));
    const song = String(found.meta?.song || found.title || found.id).replace(/[《》]/g, '').trim();
    const theme = found.meta?.theme || 'storybook';
    const resolvedVideoMode = ['auto', 'video', 'image'].includes(String(videoMode || '').toLowerCase())
      ? String(videoMode).toLowerCase()
      : (found.meta?.videoMode || 'auto');
    const resolvedStyleMode = String(videoStyleMode || found.meta?.videoStyleMode || 'ambient').trim().toLowerCase();
    const safeFile = song.replace(/[^\w\u4e00-\u9fa5\-]+/g, '_').slice(0, 40) || 'song';
    const outMp4 = (found.assets?.video && found.assets.video.endsWith('.mp4'))
      ? found.assets.video
      : path.join(MEDIA_OUT_DIR, `${Date.now()}-${safeFile}-${theme}.mp4`);

    const jobId = 'job_' + crypto.randomBytes(5).toString('hex');
    const job = {
      id: jobId,
      kind: 'render_video',
      title: song,
      artist: found.meta?.artist || '',
      theme,
      videoMode: resolvedVideoMode,
      requestedBy: found.requestedBy || '',
      draftId: found.id,
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: '',
      logs: [],
    };
    activeJobs.set(jobId, job);

    const args = [
      MV_MAKER_SCRIPT,
      'render',
      '--audio', audioPath,
      '--out', outMp4,
      '--title', song,
      '--theme', theme,
      '--mode', found.meta?.mode || 'studio_mv',
      '--video-mode', resolvedVideoMode,
      '--scene-count', String(targetSceneCount),
      '--threads', String(Math.max(2, Number(cfg.renderThreads) || 3)),
    ];
    if (resolvedStyleMode) args.push('--video-style', resolvedStyleMode);
    if (found.meta?.artist) args.push('--artist', found.meta.artist);
    if (found.meta?.sourceBvid) args.push('--bvid', found.meta.sourceBvid);
    if (lrcPath) args.push('--lrc', lrcPath);
    if (found.meta?.moodHint) args.push('--mood', found.meta.moodHint);
    if (found.requestedBy) args.push('--requested-by', found.requestedBy);
    if (found.meta?.titleHook) args.push('--title-hook', found.meta.titleHook);
    if (found.meta?.coverHook) args.push('--cover-hook', found.meta.coverHook);
    if (existingScenes.length >= 3) {
      args.push('--cover', existingScenes[0], '--scenes', existingScenes.join(','));
      if (found.assets?.storyboardJson && fs.existsSync(found.assets.storyboardJson)) {
        args.push('--storyboard-json', found.assets.storyboardJson);
      }
    } else {
      args.push('--draw');
    }
    if (introTalk) args.push('--intro-talk', introTalk);
    if (outroTalk) args.push('--outro-talk', outroTalk);

    log(`[render-video] 启动 1080p 渲染 ${jobId}: 草稿 ${found.id} 《${song}》(videoMode=${resolvedVideoMode}, scenes=${existingScenes.length || `auto-draw-${targetSceneCount}`})`);
    const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const pushLog = (line) => {
      const s = String(line || '').trim();
      if (!s) return;
      job.logs.push(s.slice(0, 220));
      if (job.logs.length > 40) job.logs.shift();
    };
    child.stderr.on('data', (d) => { for (const ln of d.toString().split(/\r?\n/)) pushLog(ln); });
    child.stdout.on('data', () => {});

    const failJob = (errMsg) => {
      job.status = 'failed';
      job.error = errMsg;
      job.finishedAt = new Date().toISOString();
      notifyOwnerQQ({ kind: 'job_failed', jobId, draftId: found.id, song, stage: 'video', error: errMsg });
    };

    child.on('error', (err) => failJob(err.message));
    child.on('close', (code) => {
      job.finishedAt = new Date().toISOString();
      if (code !== 0) {
        failJob(job.logs.at(-1) || `mv-maker render 退出码 ${code}`);
        setTimeout(() => activeJobs.delete(jobId), 3600 * 1000).unref();
        return;
      }
      try {
        const metaFile = outMp4.replace(/\.[^.]+$/, '') + '.bili.json';
        const meta = readJsonSafe(metaFile, null);
        if (!meta || !fs.existsSync(outMp4)) throw new Error('渲染完成后未找到 MP4 或 .bili.json');

        // 保留原有 audioQa
        meta.meta = meta.meta || {};
        if (found.meta?.audioQa && !meta.meta.audioQa) {
          meta.meta.audioQa = found.meta.audioQa;
          fs.writeFileSync(metaFile, JSON.stringify(meta, null, 2) + '\n', 'utf8');
        }

        const isDefaultPlaceholderTitle = (t = '') => !String(t || '').trim()
          || /^【DeepSeek大肥鱼】自己画了\d+幕(?:绘本|动态MV)/.test(String(t || '').trim());

        const drafts = loadDrafts();
        const cur = drafts.find((d) => d.id === found.id);
        if (cur) {
          cur.status = 'pending_review';
          cur.updatedAt = job.finishedAt;
          const canRefreshMeta = !cur.meta?.titleLockedByOwner
            && (cur.meta?.titleIsAutoPlaceholder || isDefaultPlaceholderTitle(cur.title) || drawNewScenes);
          if ((canRefreshMeta || !cur.title) && meta.title) cur.title = meta.title;
          if ((canRefreshMeta || !cur.desc) && meta.desc) cur.desc = meta.desc;
          if ((canRefreshMeta || !cur.dynamic) && meta.dynamic) cur.dynamic = meta.dynamic;
          if ((canRefreshMeta || !cur.firstComment) && meta.firstComment) cur.firstComment = meta.firstComment;
          if ((canRefreshMeta || !cur.tags || !cur.tags.length) && Array.isArray(meta.tags) && meta.tags.length) cur.tags = meta.tags;
          cur.assets = {
            ...(cur.assets || {}),
            video: path.resolve(outMp4),
            audio: audioPath ? path.resolve(audioPath) : (cur.assets?.audio || ''),
            lrc: lrcPath ? path.resolve(lrcPath) : (meta.assets?.lrc || ''),
            ...(meta.assets?.renderedLrc ? { renderedLrc: path.resolve(meta.assets.renderedLrc) } : {}),
            ...(meta.assets?.qaReport ? { qaReport: path.resolve(meta.assets.qaReport) } : {}),
            cover: meta.assets?.cover ? path.resolve(meta.assets.cover) : (cur.assets?.cover || ''),
            biliCover: meta.assets?.biliCover ? path.resolve(meta.assets.biliCover) : (meta.assets?.cover || cur.assets?.biliCover || ''),
            scenes: Array.isArray(meta.assets?.scenes) && meta.assets.scenes.length ? meta.assets.scenes : existingScenes,
            metaFile: path.resolve(metaFile),
          };
          cur.meta = {
            ...(cur.meta || {}),
            ...(meta.meta || {}),
            videoFallbackReason: meta.meta?.videoFallbackReason || '',
            sceneCount: cur.assets.scenes.length || Number(meta.meta?.sceneCount) || targetSceneCount,
            titleCandidates: Array.isArray(meta.meta?.titleCandidates) && meta.meta.titleCandidates.length
              ? meta.meta.titleCandidates
              : (cur.meta?.titleCandidates || []),
            titleIsAutoPlaceholder: false,
            audioQa: cur.meta?.audioQa || meta.meta?.audioQa || null,
            qaCommittee: meta.meta?.qaCommittee || cur.meta?.qaCommittee || null,
          };
          cur.error = '';
          saveDrafts(drafts);

          // 同步将关联歌单条目置为 done
          const qId = cur.meta?.queueItemId;
          if (qId) {
            updateQueueItem(qId, { status: 'done', draftId: cur.id, error: '', finishedAt: job.finishedAt });
          }
        }

        job.status = 'done';
        log(`[render-video] ✅ 1080p 渲染完成 ${jobId} -> 草稿 ${found.id} (${meta.meta?.durationSec || '?'}s)`);
        const qSnap = loadQueue();
        const qaComm = cur?.meta?.qaCommittee || meta.meta?.qaCommittee || null;
        const qaFailed = Boolean(
          (cur?.meta?.audioQa && cur.meta.audioQa.passed === false)
          || (qaComm && qaComm.passed === false)
        );
        notifyOwnerQQ({
          kind: 'draft_ready',
          forceNotify: true,
          draftId: found.id,
          song,
          artist: cur?.meta?.artist || found.meta?.artist || '',
          title: (cur?.title || meta.title || song),
          titleCandidates: cur?.meta?.titleCandidates || meta.meta?.titleCandidates || [],
          tags: cur?.tags || meta.tags || [],
          durationSec: meta.meta?.durationSec || 0,
          requestedBy: found.requestedBy || '',
          audioQa: cur?.meta?.audioQa || null,
          subtitleQa: cur?.meta?.subtitleQa || null,
          vlmQa: cur?.meta?.vlmQa || null,
          qaCommittee: qaComm,
          qaFailed,
          videoModeUsed: meta.meta?.videoModeUsed || 'exquisite_image',
          videoFallbackReason: meta.meta?.videoFallbackReason || '',
          sceneCount: (cur?.assets?.scenes || []).length || Number(meta.meta?.sceneCount) || targetSceneCount,
          animatedSceneCount: Number(meta.meta?.animatedSceneCount) || 0,
          note: note || '视频已按过审音频渲染完毕，请终审标题、标签与画面后确认发布',
          reserveCount: countReadyStorybookReserve(),
          targetReserveCount: Number(qSnap.targetReserveCount) || 3,
        });
      } catch (e) {
        failJob(`渲染产物更新失败: ${e.message}`);
      }
      setTimeout(() => activeJobs.delete(jobId), 3600 * 1000).unref();
    });

    return job;
  }

  /** 指定重画某几幕分镜（优先免费 Agnes 2K 锁脸画风保持一致，失败无缝回退 /draw） */
  async function redrawDraftScenes(draftId, { indices = [], extraPrompt = '', rerender = false } = {}) {
    const drafts = loadDrafts();
    const found = findDraft(draftId);
    if (!found) throw new Error(`草稿不存在: ${draftId}`);
    const draft = drafts.find((d) => d.id === found.id);

    const scenes = getDraftScenes(draft);
    if (!scenes.length) throw new Error(`草稿 ${draft.id} 还没有分镜图，请先执行渲染视频生成首版分镜`);
    const idxList = [...new Set((Array.isArray(indices) ? indices : [indices]).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 1 && n <= scenes.length))];
    if (!idxList.length) throw new Error(`请提供有效的分镜序号 (1~${scenes.length})`);

    const song = String(draft.meta?.song || draft.title || '').replace(/[《》]/g, '').trim();
    const moodHint = String(draft.meta?.moodHint || '').trim();
    const artStyle = String(draft.meta?.artBible?.artStyle || '精致剧场版2D动漫电影画风，京阿尼与新海诚通透光影').trim();
    const outfit = String(draft.meta?.artBible?.outfit || '契合本曲氛围的精致主题服饰').trim();
    const refLead = process.env.MV_REF_LEAD_IMAGE
      || (fs.existsSync('/opt/qq-cover/ref_xiaojingjing_clean.jpg')
        ? '/opt/qq-cover/ref_xiaojingjing_clean.jpg'
        : '/opt/qq-cover/ref_xiaojingjing_face.jpg');
    const imageOutDir = process.env.MV_IMAGE_OUT_DIR || '/opt/qq-bridge/audio/images';
    const neg = '黑边, 上下黑边, 宽银幕黑框, 画幅边框, 大片空白灰雾, 枯树枝, 猫耳, 狐狸耳, 兽耳, 尖耳朵, 文字, 汉字, 书法字, 日文, 英文, 水印, 签名, 畸形手, 多余肢体, 低画质, 模糊, 低角度仰拍, 仰视裙底, 裙底, 走光, 内衣, 内裤, 胖次, 暴露, 性感, 擦边, 色情引导, 赤脚, 裸足, 盘腿坐, 抱膝坐, 秋千, 坐姿抬腿, NSFW, upskirt, panty shot, low angle from below, underwear, lingerie, barefoot, knees up, sitting on swing';
    const updated = [];

    for (const idx of idxList) {
      const prompt = [
        `${artStyle}，16:9满幅全屏电影级构图（三层饱满景深，严禁空白灰底或黑框）。`,
        `主角为同一位可爱的人类动漫少女（严禁画猫耳或兽耳，海蓝渐变长发、蔚蓝大眼、蓝色小鲸鱼耳饰与天蓝色大鲸尾；服饰：${outfit}，穿得体鞋袜，严禁赤脚，嘴唇自然轻闭不张嘴唱歌）。`,
        `契合歌曲《${song}》${moodHint ? `（${moodHint}）` : ''}的第 ${idx} 幕饱满唯美分镜。`,
        extraPrompt ? `特别修正要求：${String(extraPrompt).trim()}。` : '',
        idx === 1 ? '主角位于画面偏右侧，左侧保留柔和偏暗但细节丰富的环境景深便于排版极简封面歌名。' : '',
        '全年龄清新健康绘本构图，平视或微俯视视角，严禁出现任何文字、书法字、水印或黑边。',
      ].filter(Boolean).join('');

      let newFile = '';
      try {
        fs.mkdirSync(imageOutDir, { recursive: true });
        const agnesOut = path.join(imageOutDir, `agnes-redraw-${Date.now()}-${idx}.jpg`);
        const agnesPrompt = [
          '2D theatrical anime film still, thin crisp dark ink contour lines, luminous cel shading, lush 3-layer background depth, full-bleed 16:9.',
          fs.existsSync(refLead) ? 'INHERIT FROM Image 1 ONLY the anime girl face shape, sapphire-blue eyes, sky-blue gradient hair, light-blue whale-fin ears, and crisp 2D cel style (DO NOT inherit Image 1 clothes or background).' : '',
          prompt,
          'STRICT EXCLUSION: NOT photorealistic, NOT 3D CG, strictly CLOSED LIPS, NO barefoot, NO text/letters/calligraphy/watermarks/borders.',
        ].filter(Boolean).join(' ');
        newFile = await generateImageWithAgnes({
          prompt: agnesPrompt,
          outPath: agnesOut,
          refImagePath: fs.existsSync(refLead) ? refLead : '',
          size: '2K',
          ratio: '16:9',
          log,
        });
      } catch {}

      if (!newFile) {
        const res = await fetch(`${DRAW_BASE_URL}/draw`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: prompt.slice(0, 780), style: 'none', size: '1280*720', negative: neg }),
          signal: AbortSignal.timeout(150000),
        });
        const d = await res.json().catch(() => ({}));
        if (!res.ok || !d?.ok || !d?.file || !fs.existsSync(d.file)) {
          throw new Error(`重画第 ${idx} 幕失败: ${d?.error || `HTTP ${res.status}`}`);
        }
        newFile = d.file;
      }
      scenes[idx - 1] = newFile;
      updated.push({ index: idx, file: newFile });
      log(`[redraw] 草稿 ${draft.id} 第 ${idx} 幕已重画 -> ${path.basename(newFile)}`);
    }

    draft.assets = draft.assets || {};
    draft.assets.scenes = scenes;
    if (idxList.includes(1)) draft.assets.cover = scenes[0];
    draft.updatedAt = new Date().toISOString();
    saveDrafts(drafts);

    // 同步写回 .bili.json
    if (draft.assets.metaFile && fs.existsSync(draft.assets.metaFile)) {
      const m = readJsonSafe(draft.assets.metaFile, null);
      if (m) {
        m.assets = m.assets || {};
        m.assets.scenes = scenes;
        if (idxList.includes(1)) m.assets.cover = scenes[0];
        fs.writeFileSync(draft.assets.metaFile, JSON.stringify(m, null, 2) + '\n', 'utf8');
      }
    }

    let renderJob = null;
    if (rerender) {
      renderJob = startVideoRenderForDraft(draft.id, { note: `已替换第 ${idxList.join('/')} 幕重渲` });
    }
    return { ok: true, draftId: draft.id, updated, scenes, renderJob };
  }

  return {
    findDraft,
    getDraftScenes,
    resolveDraftAudioPath,
    resolveDraftLrcPath,
    readDraftLrc,
    saveDraftLrc,
    buildDraftPreviewMedia,
    startAudioProduceJob,
    startVideoRenderForDraft,
    redrawDraftScenes,
  };
}
