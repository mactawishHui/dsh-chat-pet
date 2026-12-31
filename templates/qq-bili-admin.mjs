/**
 * qq-bili-admin.mjs — 主人私聊专属 QQ 远程管理 B 站创作中心模块（Owner DM Only）
 *
 * 两大通道共享同一内核：
 *   1. `/bili ...` 快捷指令（在 bridge.js 管理员私聊层直接拦截，0.2s 秒回、零 LLM Token）；
 *   2. `qq_bili_studio` / `qq_bili_publish` 两个 Owner-Only MCP 工具（私聊自然语言指挥小鲸鲸修歌词/修音/重画/发片）；
 *   3. 24/7 主动推送 `/api/bili-admin/push`（无夜间免打扰：音频先审完成直发 MP3、视频渲染完成直发拼图+预览视频、评论区新粉丝点歌实时推送）。
 *
 * 硬安全边界：
 *   - 严格校死 `key === private:${cfg.ownerQQ}`，群聊与非主人账号一律物理拒绝；
 *   - 所有对外可见/破坏性写操作（立即投稿 / 定时发布 / 发动态 / 废弃草稿）强制走 4 位验证码二次确认（10 分钟有效期，单次消费）。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const BILI_STUDIO_BASE = (process.env.BILI_STUDIO_URL || 'http://127.0.0.1:3380').replace(/\/+$/, '');
const CONSOLE_TOKEN_PATH = process.env.CONSOLE_TOKEN_PATH || '/opt/qq-bridge/state/console-token';

function parseTimeSec(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return Math.max(0, val);
  const s = String(val || '').trim();
  if (!s) return NaN;
  const m = s.match(/^(\d+):(\d+(?:\.\d+)?)$/);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  const n = Number(s);
  return Number.isFinite(n) ? Math.max(0, n) : NaN;
}

function fmtDur(sec) {
  const n = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(n / 60);
  const s = String(n % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function statusBadge(st) {
  const map = {
    queued_publish: '✅待发队列',
    auto_rejected: '🚫质检拦截',
    audio_review: '🎧待审音频',
    pending_review: '🎬待审视频',
    uploading: '⬆️上传中',
    scheduled: '🕒定时发布',
    published: '✅已发布',
    rejected: '🗑️已废弃',
    cancelled_by_user: '🚫已取消',
  };
  return map[st] || st || '未知';
}

function qaBadge(qa) {
  if (!qa) return '未检';
  if (qa.passed === false) return `⚠️未过(${qa.summary || '异常'})`;
  return `✅PASS(${qa.octave_glitch_pct ?? 0}%/${qa.excess_jump_pct ?? 0}%)`;
}

function committeeBadge(comm) {
  if (!comm) return '';
  const a = comm.agents?.audio || {};
  const v = comm.agents?.visual || {};
  const s = comm.agents?.subtitle || {};
  const flag = comm.passed ? '✅通过' : '🚫拦截';
  const repTag = Number(comm.repairRounds) > 0 ? ` · 自修${comm.repairRounds}轮` : '';
  return `${flag} ${comm.overallScore ?? '-'}/10（音${a.passed ? '✅' : '❌'}${a.score ?? '-'} 画${v.passed ? '✅' : '❌'}${v.score ?? '-'} 字${s.passed ? '✅' : '❌'}${s.score ?? '-'}${repTag}）`;
}

function formatRepairSummary(event) {
  const notes = [];
  if (event?.audioQa?.repaired) {
    notes.push(`干声自修 ${event.audioQa.repairRounds || 1} 轮`);
  }
  if (event?.subtitleQa?.repaired) {
    notes.push(`字幕自修 ${event.subtitleQa.repairRounds || 1} 轮(${event.subtitleQa.repairStrategy || 'asr_snap'})`);
  }
  const rh = Array.isArray(event?.qaCommittee?.repairHistory) ? event.qaCommittee.repairHistory : [];
  if (rh.length > 1) {
    const first = rh[0];
    const keptRounds = rh.slice(1).filter((x) => x.kept);
    const last = keptRounds.at(-1) || rh.at(-1);
    const acts = rh.slice(1).flatMap((x) => x.actions || []).slice(0, 3).join(' + ');
    notes.push(`成片自修 ${rh.length - 1} 轮 (${first.overallScore} -> ${last.overallScore}/10${acts ? `：${acts}` : ''})`);
  }
  return notes.length ? `🔧 AutoResearch 闭环：${notes.join(' | ')}` : '';
}

function visualModeBadge(mode, animCount = 0, reason = '', totalScenes = 0) {
  const tot = Number(totalScenes) || 0;
  const ratio = tot > 0 ? `${animCount}/${tot}幕` : `${animCount || '全'}幕`;
  if (mode === 'seedance_video') return `🎬 Seedance 全动态 (${ratio})`;
  if (mode === 'hybrid_video_image') return `🎬 动静混排 (${ratio}动画 + 精美插画兜底)`;
  if (reason && reason !== 'user_requested_image_mode') return `🖼️ 精美插画模式 (${tot || 12}幕 · 视频无额度自动降级)`;
  return `🖼️ 精美插画模式 (${tot || 12}幕)`;
}

export function createQqBiliAdmin(deps) {
  const {
    cfg,
    log = console.log,
    sendToQQ,
    onebotHttpAction,
    sendVoiceV2,
    readConsoleToken,
  } = deps;

  /** @type {Map<string, { code: string, kind: string, payload: any, summary: string, expiresAt: number }>} */
  const pendingConfirms = new Map();
  let lastPushedDraftId = '';

  function getOwnerQQ() {
    return cfg?.ownerQQ ? String(cfg.ownerQQ).trim() : '';
  }

  function getOwnerKey() {
    const u = getOwnerQQ();
    return u ? `private:${u}` : '';
  }

  function isOwnerPrivateKey(key) {
    const ok = getOwnerKey();
    return Boolean(ok) && String(key || '').trim() === ok;
  }

  function consoleToken() {
    if (typeof readConsoleToken === 'function') {
      const t = readConsoleToken();
      if (t) return String(t).trim();
    }
    try { return fs.readFileSync(CONSOLE_TOKEN_PATH, 'utf8').trim(); } catch { return ''; }
  }

  async function studioApi(pathname, { method = 'GET', body = null, timeoutMs = 120000 } = {}) {
    const token = consoleToken();
    const headers = { 'content-type': 'application/json' };
    if (token) headers['x-console-token'] = token;
    const res = await fetch(`${BILI_STUDIO_BASE}${pathname}`, {
      method,
      headers,
      ...(body !== null ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data?.ok === false) {
      throw new Error(data?.error || `bili-studio HTTP ${res.status}`);
    }
    return data;
  }

  async function sendOwnerText(text) {
    const key = getOwnerKey();
    if (!key) throw new Error('未配置 ownerQQ，无法发送主人私聊');
    await sendToQQ(key, String(text || '').trim());
  }

  async function sendOwnerImage(filePath) {
    const ownerQQ = getOwnerQQ();
    if (!ownerQQ) throw new Error('未配置 ownerQQ');
    if (!filePath || !fs.existsSync(filePath)) return false;
    const buf = fs.readFileSync(filePath);
    await onebotHttpAction('send_private_msg', {
      user_id: Number(ownerQQ),
      message: [{ type: 'image', data: { file: 'base64://' + buf.toString('base64') } }],
    }, { timeoutMs: 45000 });
    return true;
  }

  async function sendOwnerVoice(filePath) {
    const key = getOwnerKey();
    if (!key || !filePath || !fs.existsSync(filePath)) return false;
    await sendVoiceV2(key, filePath, { guard: false, audit: false });
    return true;
  }

  async function sendOwnerFile(filePath, displayName = '') {
    const ownerQQ = getOwnerQQ();
    if (!ownerQQ || !filePath || !fs.existsSync(filePath)) return false;
    const fileUri = filePath.startsWith('file://') ? filePath : `file://${path.resolve(filePath)}`;
    await onebotHttpAction('upload_private_file', {
      user_id: Number(ownerQQ),
      file: fileUri,
      name: displayName || path.basename(filePath),
      upload_file: true,
    }, { timeoutMs: 120000 });
    return true;
  }

  async function sendOwnerVideo(filePath, fallbackName = '') {
    const ownerQQ = getOwnerQQ();
    if (!ownerQQ || !filePath || !fs.existsSync(filePath)) return false;
    const fileUri = filePath.startsWith('file://') ? filePath : `file://${path.resolve(filePath)}`;
    try {
      await onebotHttpAction('send_private_msg', {
        user_id: Number(ownerQQ),
        message: [{ type: 'video', data: { file: fileUri } }],
      }, { timeoutMs: 120000 });
      return { sentAs: 'video' };
    } catch (e) {
      log(`[bili-admin] 原生 video 消息发送回退私聊文件(${e?.message || e})`);
      await sendOwnerFile(filePath, fallbackName || path.basename(filePath));
      return { sentAs: 'file' };
    }
  }

  function pruneExpiredConfirms() {
    const now = Date.now();
    for (const [code, entry] of pendingConfirms.entries()) {
      if (entry.expiresAt <= now) pendingConfirms.delete(code);
    }
  }

  function createConfirm(kind, payload, summary) {
    pruneExpiredConfirms();
    const code = String(1000 + crypto.randomInt(9000));
    pendingConfirms.set(code, {
      code,
      kind,
      payload,
      summary,
      expiresAt: Date.now() + 10 * 60 * 1000,
    });
    return { code, summary };
  }

  async function resolveDraftRef(ref, { activeOnly = false } = {}) {
    const { drafts } = await studioApi('/api/bili/drafts');
    const activeStatuses = ['queued_publish', 'pending_review', 'audio_review', 'scheduled'];
    const sortedActive = drafts
      .filter((d) => activeStatuses.includes(d.status))
      .sort((a, b) => Date.parse(b.queuedPublishAt || b.updatedAt || b.createdAt || 0) - Date.parse(a.queuedPublishAt || a.updatedAt || a.createdAt || 0));
    const clean = String(ref || '').replace(/[《》「」]/g, '').trim();
    if (!clean) {
      if (lastPushedDraftId) {
        const hit = sortedActive.find((d) => d.id === lastPushedDraftId);
        if (hit) return hit;
      }
      return sortedActive[0] || (activeOnly ? null : (drafts[0] || null));
    }
    const low = clean.toLowerCase();
    const matchFn = (d) =>
      d.id === clean
      || d.id.startsWith(clean)
      || String(d.meta?.song || '').toLowerCase() === low
      || String(d.meta?.song || '').toLowerCase().includes(low)
      || String(d.title || '').toLowerCase().includes(low);
    const activeHit = sortedActive.find(matchFn);
    if (activeHit || activeOnly) return activeHit || null;
    return drafts.find(matchFn) || null;
  }

  async function resolveQueueItemRef(ref) {
    const { queue } = await studioApi('/api/bili/queue');
    const items = Array.isArray(queue?.items) ? queue.items : [];
    const clean = String(ref || '').replace(/[《》]/g, '').trim().toLowerCase();
    if (!clean) return null;
    return items.find((x) => x.id === clean || x.id.startsWith(clean))
      || items.find((x) => String(x.song || '').toLowerCase() === clean || String(x.song || '').toLowerCase().includes(clean))
      || null;
  }

  async function buildOverviewText() {
    const [st, qRes, dRes] = await Promise.all([
      studioApi('/api/bili/status'),
      studioApi('/api/bili/queue'),
      studioApi('/api/bili/drafts'),
    ]);
    const c = st.counts || {};
    const q = qRes.queue || {};
    const drafts = (dRes.drafts || []).filter((d) => ['queued_publish', 'audio_review', 'pending_review', 'uploading', 'scheduled'].includes(d.status));
    const running = (st.jobs || []).filter((j) => j.status === 'running');
    const pendingQ = (q.items || []).filter((x) => x.status === 'pending').slice(0, 5);
    const ds = c.dailyStats || q.dailyStats || {};

    const lines = [
      `📺 B 站全自动创作台（每日 ${q.scheduleTime || '10:00'} 自动出 ${q.dailyProduceTarget || 2} 首 · ${String(q.publishHour ?? 18).padStart(2, '0')}:${String(q.publishMinute ?? 0).padStart(2, '0')} 自动发 1 首）`,
      `• 待发队列：${c.queuedPublishDrafts ?? 0} 首（默认通过）| 今日已产 ${ds.produced ?? 0}/${q.dailyProduceTarget || 2} 首 | 今日已发：${c.publishedToday ? '是' : '否'}`,
      `• 静默模式：${q.quietMode !== false ? '开（推成品MV / 观众评论 / 质检拦截 / 断粮提醒）' : '关'} | 音频先审：${q.audioFirst === true ? '开' : '关'} | 已发稿件：${c.published ?? 0} 首`,
    ];
    if (running.length) {
      lines.push(`• 进行中任务：${running.map((j) => `《${j.title}》(${j.kind})`).join('、')}`);
    }
    if (drafts.length) {
      lines.push('', '【当前可审/待发草稿】');
      for (const d of drafts.slice(0, 6)) {
        lines.push(`- ${statusBadge(d.status)} 《${d.meta?.song || d.title}》(${fmtDur(d.meta?.durationSec)}, ${qaBadge(d.meta?.audioQa)}) [${d.id}]`);
      }
    }
    if (pendingQ.length) {
      lines.push('', '【待制作歌单 Top 5】');
      pendingQ.forEach((it, idx) => {
        const tag = it.priority === 'viewer_request' ? `⭐点歌(${it.requestedBy || '粉丝'})` : '默认';
        lines.push(`${idx + 1}. 《${it.song}》${it.artist ? `-${it.artist}` : ''} [${tag}]`);
      });
    }
    lines.push(
      '',
      '【常用快捷命令】',
      '/bili rec [舒适区|梗曲|全部]（或 /推歌） — 推荐歌单（含推荐理由/难度/梗出处）',
      '/做歌 <歌名> [原唱/BV号] [short|full] — 《琵琶曲》黄金基准（加 short/高潮 出 60 秒 6 幕高潮精剪短 MV）',
      '/高潮做歌 <歌名> [原唱/BV号] — 直奔副歌的 45~80 秒高潮精剪短 MV（6 幕快节奏专攻完播率）',
      '/经典做歌 <歌名> [原唱/BV号] [full] — 原版经典风格（宽银幕字幕台+同声纹开场/片尾口播+静态精美绘本）',
      '/剧情做歌 <歌名> [原唱/BV号] [full] — 剧情运镜实验版（更大胆镜头调度与微表演）',
      '/bili audio <歌名> — 发完整 MP3 审音频',
      '/bili clip <歌名> 1:40 25 — 切局部语音条秒听',
      '/bili lrc <歌名> — 查看带行号歌词',
      '/bili render <歌名> [redraw] [ambient|classic|narrative|image] — 音频通过，渲 12 幕 1080p MV（加 redraw 重画全套分镜）',
      '/bili title <歌名> [序号|新标题] — 查看/审核/切换拟定标题',
      '/bili tags <歌名> [标签1,标签2 或 +追加标签] — 查看/修改 B 站标签',
      '/bili preview <歌名> — 发封面+12幕分镜拼图+预览视频',
      '/bili qa <歌名> — 启动 3+1 终审检查 Agent（音频+画面+字幕盲读OCR）',
      '/bili pub <歌名> [now|schedule] — 投稿（需二次确认）',
      '/bili run — 按队列制作下一首（先出音频推 QQ）',
      '💡 也可以直接私聊自然语言吩咐小鲸鲸（如“推荐几首有梗的歌”“帮我做一首《兰亭序》”“0:16-0:33还原原曲”）！'
    );
    return lines.join('\n');
  }

  async function executeConfirmedAction(entry) {
    const { kind, payload } = entry;
    if (kind === 'publish_now') {
      const r = await studioApi(`/api/bili/drafts/${encodeURIComponent(payload.draftId)}/publish`, {
        method: 'POST',
        body: { dtime: 0, autoSlot: false, async: true, notifyQQ: true, allowQaOverride: true },
        timeoutMs: 30000,
      });
      if (r.async) {
        return `🚀 已开始后台立即上传至 B 站！\n稿件：${payload.title}${r.sizeMb ? `\n体积：${r.sizeMb} MB` : ''}\n⏳ 上传完成后会自动发消息把 BV 号链接发给你～`;
      }
      return `✅ 已立即投稿到 B 站！\n稿件：${payload.title}\nBV：${r.bvid || '处理中'}\n${r.bvid ? `https://www.bilibili.com/video/${r.bvid}` : ''}`;
    }
    if (kind === 'publish_schedule') {
      const r = await studioApi(`/api/bili/drafts/${encodeURIComponent(payload.draftId)}/publish`, {
        method: 'POST',
        body: { autoSlot: true, async: true, notifyQQ: true, allowQaOverride: true },
        timeoutMs: 30000,
      });
      if (r.async) {
        return `🚀 已开始后台上传至 B 站定时发布队列！\n稿件：${payload.title}\n预计放出：${r.scheduledAt || payload.slotTime || '下一空闲 18:00'}${r.sizeMb ? `\n体积：${r.sizeMb} MB` : ''}\n⏳ 上传完成后会自动发消息把 BV 号和定时状态发给你～`;
      }
      return `✅ 已提交 B 站定时发布！\n稿件：${payload.title}\n预计放出：${r.scheduledAt || payload.slotTime || '下一空闲 18:00'}\nBV：${r.bvid || '处理中'}`;
    }
    if (kind === 'reject') {
      await studioApi(`/api/bili/drafts/${encodeURIComponent(payload.draftId)}/reject`, { method: 'POST', body: {} });
      return `🗑️ 已废弃草稿：《${payload.song}》(${payload.draftId})`;
    }
    if (kind === 'dynamic') {
      const r = await studioApi('/api/bili/dynamic', { method: 'POST', body: { text: payload.text } });
      return `✅ B 站动态已发布！（id=${r.dynamicId || r.id || 'ok'}）`;
    }
    throw new Error(`未知确认动作: ${kind}`);
  }

  /**
   * 统一执行动作（供 /bili 快捷指令 与 Owner-Only MCP 工具共同调用）
   * @param {string} key 必须为 `private:${ownerQQ}`
   */
  async function handleAgentAction(key, action, params = {}, { directSendToQQ = false } = {}) {
    if (!isOwnerPrivateKey(key)) {
      throw new Error('权限拒绝：B 站创作管理仅限管理员本人私聊使用');
    }

    const act = String(action || 'overview').trim().toLowerCase();

    if (act === 'overview' || act === 'help') {
      const text = await buildOverviewText();
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, text };
    }

    if (act === 'drafts') {
      const { drafts, jobs } = await studioApi('/api/bili/drafts');
      const active = drafts.slice(0, 10);
      const lines = ['📋 最近 B 站草稿列表：'];
      for (const d of active) {
        lines.push(`• ${statusBadge(d.status)} 《${d.meta?.song || d.title}》| ${fmtDur(d.meta?.durationSec)} | ${qaBadge(d.meta?.audioQa)} | ${d.id}`);
      }
      const running = (jobs || []).filter((j) => j.status === 'running');
      if (running.length) lines.push('', `⏳ 运行中：${running.map((j) => `《${j.title}》(${j.kind})`).join('、')}`);
      const text = lines.join('\n');
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, text, drafts: active.map((d) => ({ id: d.id, song: d.meta?.song, status: d.status, title: d.title, durationSec: d.meta?.durationSec, audioQa: d.meta?.audioQa })) };
    }

    if (act === 'audio') {
      const draft = await resolveDraftRef(params.draft || params.song || params.id);
      if (!draft) throw new Error(`找不到对应草稿: ${params.draft || params.song || ''}`);
      const prev = await studioApi(`/api/bili/drafts/${encodeURIComponent(draft.id)}/preview`, {
        method: 'POST',
        body: { want: ['audio'] },
        timeoutMs: 90000,
      });
      if (!prev.files?.audio) throw new Error(`草稿《${draft.meta?.song || draft.id}》暂无可提取音频`);
      const text = `🎧 正在发送《${draft.meta?.song || draft.title}》完整音频 MP3（${fmtDur(draft.meta?.durationSec)} | ${qaBadge(draft.meta?.audioQa)} | ${draft.id}）`;
      if (directSendToQQ) await sendOwnerText(text);
      await sendOwnerFile(prev.files.audio, prev.files.audioName || `${draft.meta?.song || draft.id}.mp3`);
      return { ok: true, draftId: draft.id, song: draft.meta?.song, sent: 'audio_file', text };
    }

    if (act === 'clip') {
      const draft = await resolveDraftRef(params.draft || params.song || params.id);
      if (!draft) throw new Error(`找不到对应草稿: ${params.draft || params.song || ''}`);
      const startSec = parseTimeSec(params.start ?? params.startSec ?? 0);
      const endSec = parseTimeSec(params.end ?? params.endSec);
      const rawDur = Number.isFinite(endSec) && endSec > startSec
        ? (endSec - startSec)
        : (Number(params.duration ?? params.durationSec) || 30);
      const durationSec = Math.max(5, Math.min(55, rawDur));
      const prev = await studioApi(`/api/bili/drafts/${encodeURIComponent(draft.id)}/preview`, {
        method: 'POST',
        body: { want: ['clip'], startSec: Number.isFinite(startSec) ? startSec : 0, durationSec },
        timeoutMs: 60000,
      });
      if (!prev.files?.clip) throw new Error('音频切片生成失败');
      await sendOwnerVoice(prev.files.clip);
      const text = `🎙️ 已发送《${draft.meta?.song || draft.id}》试听切片（${prev.files.clipRange}）`;
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, draftId: draft.id, range: prev.files.clipRange, sent: 'voice', text };
    }

    if (act === 'preview' || act === 'video') {
      const draft = await resolveDraftRef(params.draft || params.song || params.id);
      if (!draft) throw new Error(`找不到对应草稿: ${params.draft || params.song || ''}`);
      const want = act === 'video' ? ['video'] : ['cover', 'collage', 'video'];
      if (directSendToQQ) await sendOwnerText(`⏳ 正在打包《${draft.meta?.song || draft.id}》审看预览（封面/分镜拼图/压缩预览视频）…`);
      const prev = await studioApi(`/api/bili/drafts/${encodeURIComponent(draft.id)}/preview`, {
        method: 'POST',
        body: { want },
        timeoutMs: 200000,
      });
      const sent = [];
      if (prev.files?.cover) { await sendOwnerImage(prev.files.cover); sent.push('cover'); }
      if (prev.files?.collage) { await sendOwnerImage(prev.files.collage); sent.push('collage'); }
      if (prev.files?.video) {
        const vr = await sendOwnerVideo(prev.files.video, prev.files.videoName);
        sent.push(vr.sentAs);
      } else if (draft.status === 'audio_review') {
        const aPrev = await studioApi(`/api/bili/drafts/${encodeURIComponent(draft.id)}/preview`, { method: 'POST', body: { want: ['audio'] } });
        if (aPrev.files?.audio) {
          await sendOwnerFile(aPrev.files.audio, aPrev.files.audioName);
          sent.push('audio_file');
        }
      }
      const text = sent.length
        ? `✅ 已发送《${draft.meta?.song || draft.id}》预览（${sent.join(' + ')} | ${statusBadge(draft.status)} | ${qaBadge(draft.meta?.audioQa)}）`
        : `该草稿暂未生成视频，请先用 /bili audio 听音频或 /bili render 渲染视频`;
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, draftId: draft.id, sent, text };
    }

    if (act === 'lrc') {
      const draft = await resolveDraftRef(params.draft || params.song || params.id);
      if (!draft) throw new Error(`找不到对应草稿: ${params.draft || params.song || ''}`);
      const r = await studioApi(`/api/bili/drafts/${encodeURIComponent(draft.id)}/lrc`);
      if (!r.lines?.length) {
        const text = `《${draft.meta?.song || draft.id}》当前没有 LRC 歌词文件。`;
        if (directSendToQQ) await sendOwnerText(text);
        return { ok: true, draftId: draft.id, text, raw: '' };
      }
      const numbered = r.lines.filter((x) => x.raw.trim()).map((x) => `${x.line}. ${x.raw}`).join('\n');
      const text = `📝 《${draft.meta?.song || draft.id}》歌词 (${r.lines.length} 行, ${draft.id}):\n${numbered}`;
      if (directSendToQQ) {
        // QQ 单条消息避免超长，按 1800 字分页
        for (let i = 0; i < text.length; i += 1800) {
          await sendOwnerText(text.slice(i, i + 1800));
        }
      }
      return { ok: true, draftId: draft.id, lineCount: r.lines.length, text: text.slice(0, 3500) };
    }

    if (act === 'edit_lrc') {
      const draft = await resolveDraftRef(params.draft || params.song || params.id);
      if (!draft) throw new Error(`找不到对应草稿: ${params.draft || params.song || ''}`);
      const r = await studioApi(`/api/bili/drafts/${encodeURIComponent(draft.id)}/lrc`, {
        method: 'POST',
        body: {
          content: params.content || '',
          patches: Array.isArray(params.patches) ? params.patches : null,
          shiftSec: Number(params.shiftSec) || 0,
          rerender: params.rerender === true,
        },
      });
      const text = `✅ 已更新《${draft.meta?.song || draft.id}》LRC 歌词（共 ${r.lineCount} 行）${r.renderJob ? `，并已启动视频重渲染 (${r.renderJob.id})，完成后自动推送给你！` : '（未自动重渲视频，随时说“渲染视频”即可生效）。'}`;
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, ...r, text };
    }

    if (act === 'render' || act === 'render_video') {
      const draft = await resolveDraftRef(params.draft || params.song || params.id);
      if (!draft) throw new Error(`找不到对应草稿: ${params.draft || params.song || ''}`);
      const videoMode = ['auto', 'video', 'image'].includes(String(params.videoMode || '').toLowerCase())
        ? String(params.videoMode).toLowerCase()
        : '';
      const r = await studioApi(`/api/bili/drafts/${encodeURIComponent(draft.id)}/render-video`, {
        method: 'POST',
        body: {
          drawNewScenes: params.drawNewScenes === true,
          introTalk: params.introTalk || '',
          outroTalk: params.outroTalk || '',
          videoMode,
          videoStyleMode: params.videoStyleMode || '',
          note: params.note || '',
        },
      });
      const styleRaw = String(params.videoStyleMode || '').toLowerCase();
      const styleLabel = styleRaw === 'classic'
        ? '经典宽银幕+口播绘本'
        : (styleRaw === 'narrative' ? '剧情运镜动画版' : '《琵琶曲》轻柔动态基准');
      const modeTip = styleRaw === 'classic'
        ? '（经典老风格：2.23:1 宽银幕 + 同声纹口播 + 精美插画绘本）'
        : (videoMode === 'image'
          ? `（${styleLabel} · 纯精美插画模式）`
          : `（${styleLabel} · 优先免费 Seedance 动画，无额度自动无缝降级精美插画）`);
      const text = `🎬 音频已确认！已启动《${draft.meta?.song || draft.id}》1080p MV 渲染${modeTip}（任务 ${r.job?.id}），渲完我直接把封面+分镜拼图+预览视频发给你！`;
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, ...r, text };
    }

    if (act === 'recommend' || act === 'rec') {
      const cat = String(params.category || params.type || 'all').trim();
      const lim = Number(params.limit) || (cat === 'all' || cat === '全部' ? 4 : 6);
      const qStr = `?category=${encodeURIComponent(cat)}&limit=${encodeURIComponent(lim)}`;
      const r = await studioApi(`/api/bili/recommend${qStr}`);
      const lines = ['🎵 【大肥鱼选曲推荐歌单】（已自动过滤已发与制作中曲目）'];
      if (Array.isArray(r.comfort) && r.comfort.length) {
        lines.push('', '🌸 舒适区 · 小清新单人女声（稳过审、零风险、清亮治愈）');
        r.comfort.forEach((it, idx) => {
          lines.push(`${idx + 1}. 《${it.song}》${it.artist ? ` — ${it.artist}` : ''} ${it.difficulty || ''} [${it.tag || '小清新'}]`);
          lines.push(`   • 理由：${it.reason}`);
          if (it.mvConcept) lines.push(`   • 意象：${it.mvConcept}`);
        });
      }
      if (Array.isArray(r.meme) && r.meme.length) {
        lines.push('', '🔥 有梗挑战区 · B站热梗 / 戏腔 / 混唱 / 影视二创（高流量潜质）');
        r.meme.forEach((it, idx) => {
          lines.push(`${idx + 1}. 《${it.song}》${it.artist ? ` — ${it.artist}` : ''} ${it.difficulty || ''} [${it.tag || '热梗'}]`);
          if (it.memeOrigin) lines.push(`   • 梗出处：${it.memeOrigin}`);
          lines.push(`   • 理由：${it.reason}`);
          if (it.mvConcept) lines.push(`   • 意象：${it.mvConcept}`);
        });
      }
      if (!r.comfort?.length && !r.meme?.length) {
        lines.push('', '当前分类下暂没有未做过的推荐歌曲，你可以直接发 /bili make <任意歌名> 指定制作！');
      } else {
        lines.push(
          '',
          '👉 看中哪首直接立刻做：/bili make <歌名>（如 /bili make 兰亭序 或 /bili make 遇见 image）',
          '💡 可按分类筛选：/bili rec 舒适区  或  /bili rec 梗曲'
        );
      }
      const text = lines.join('\n');
      if (directSendToQQ) {
        for (let i = 0; i < text.length; i += 1800) {
          await sendOwnerText(text.slice(i, i + 1800));
        }
      }
      return { ok: true, ...r, text };
    }

    if (act === 'make_song' || act === 'make') {
      const song = String(params.song || params.title || '').replace(/[《》]/g, '').trim();
      if (!song) throw new Error('请指定要制作的歌名，例如：/bili make 兰亭序');
      const audioOnly = params.audioOnly === true;
      const r = await studioApi('/api/bili/make', {
        method: 'POST',
        body: {
          song,
          artist: params.artist || '',
          bvid: params.bvid || '',
          length: params.length || 'full',
          videoMode: params.videoMode || 'auto',
          videoStyleMode: params.videoStyleMode || 'ambient',
          duetMode: params.duetMode || 'auto',
          moodHint: params.moodHint || '',
          audioOnly,
          skipCache: Boolean(params.skipCache),
        },
      });
      const p = r.params || {};
      const stKey = String(p.videoStyleMode || params.videoStyleMode || 'ambient').toLowerCase();
      const isHighlight = String(p.length || params.length || 'full') === 'highlight';
      const stLabel = stKey === 'classic'
        ? '经典老风格(宽银幕+口播+插画)'
        : (stKey === 'narrative' ? '剧情运镜实验版' : (isHighlight ? '60秒高潮精剪短MV(6幕快节奏)' : '《琵琶曲》轻柔动态基准'));
      const stageTip = audioOnly
        ? '🎧 先制作高保真 YingMusic-SVC 音频（约 2~3 分钟后直接把完整 MP3 发你 QQ 试听；满意再 /bili render 渲视频）'
        : `🎬 全流程直出（${isHighlight ? '高潮精剪短版音频 + 6 幕高能分镜' : '完整音频 + 12 幕专属分镜'} + ${stLabel} 1080p MV，无视频额度自动降级精美插画）`;
      const lines = [
        `🚀 已启动手动指定制片：《${p.song || song}》${p.artist ? `（原唱：${p.artist}）` : ''}`,
        `• 任务：${r.job?.id || '-'} | 篇幅：${isHighlight ? '高潮精剪(45~80s)' : '完整版'} | 风格：${stLabel} | 声部：${p.duetMode || 'auto'} | 模式：${p.videoMode || 'auto'}${p.bvid ? ` | 源：${p.bvid}` : ''}`,
        r.matchedPreset ? `• 已自动匹配推荐曲库配置（${r.matchedPreset.tier === 'meme' ? '热梗挑战区' : '舒适区'}）` : '',
        `• 进度：${stageTip}`,
      ].filter(Boolean).join('\n');
      if (directSendToQQ) await sendOwnerText(lines);
      return { ok: true, ...r, text: lines };
    }

    if (act === 'redraw_scene') {
      const draft = await resolveDraftRef(params.draft || params.song || params.id);
      if (!draft) throw new Error(`找不到对应草稿: ${params.draft || params.song || ''}`);
      const r = await studioApi(`/api/bili/drafts/${encodeURIComponent(draft.id)}/redraw-scene`, {
        method: 'POST',
        body: {
          indices: params.indices || params.index || [],
          extraPrompt: params.extraPrompt || params.prompt || '',
          rerender: params.rerender === true,
        },
        timeoutMs: 180000,
      });
      for (const u of (r.updated || [])) {
        if (u.file && fs.existsSync(u.file)) await sendOwnerImage(u.file);
      }
      const idxs = (r.updated || []).map((u) => `#${u.index}`).join('、');
      const text = `🎨 已重画《${draft.meta?.song || draft.id}》第 ${idxs} 幕并发图给你预览！${r.renderJob ? `同时已启动重渲染 (${r.renderJob.id})。` : '满意的话说一声“重渲染视频”就会替换进成片。'}`;
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, ...r, text };
    }

    if (act === 'remix') {
      const draft = await resolveDraftRef(params.draft || params.song || params.id);
      if (!draft) throw new Error(`找不到对应草稿: ${params.draft || params.song || ''}`);
      const r = await studioApi(`/api/bili/drafts/${encodeURIComponent(draft.id)}/remix`, {
        method: 'POST',
        body: {
          keepOrigRanges: params.keepOrigRanges || '',
          vocalDuckRanges: params.vocalDuckRanges || '',
          rvcProtect: params.rvcProtect,
          rvcIndexRate: params.rvcIndexRate,
          bvid: params.bvid,
          rerender: params.rerender === true,
          note: params.note || '按你的要求完成定向修音',
        },
      });
      const text = `🎛️ 已启动《${draft.meta?.song || draft.id}》音频定向精修（任务 ${r.job?.id}，仅重制音频不浪费视频渲染时间，约 3~4 分钟完成后直接把新 MP3 发你 QQ 试听）！`;
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, ...r, text };
    }

    if (act === 'edit_meta') {
      const draft = await resolveDraftRef(params.draft || params.song || params.id);
      if (!draft) throw new Error(`找不到对应草稿: ${params.draft || params.song || ''}`);
      const r = await studioApi(`/api/bili/drafts/${encodeURIComponent(draft.id)}/update`, {
        method: 'POST',
        body: {
          title: params.title,
          desc: params.desc,
          dynamic: params.dynamic,
          firstComment: params.firstComment,
          tags: params.tags,
        },
      });
      const tagsLine = Array.isArray(r.draft?.tags) && r.draft.tags.length
        ? `\n标签：${r.draft.tags.map((t) => `#${t}`).join(' ')}`
        : '';
      const text = `✅ 已更新草稿《${draft.meta?.song || draft.id}》投稿信息：\n标题：${r.draft?.title}${tagsLine}`;
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, draft: r.draft, text };
    }

    if (act === 'review_title') {
      const draft = await resolveDraftRef(params.draft || params.song || params.id);
      if (!draft) throw new Error(`找不到对应草稿: ${params.draft || params.song || ''}`);
      const songName = draft.meta?.song || draft.id;
      const cands = Array.isArray(draft.meta?.titleCandidates) ? draft.meta.titleCandidates : [];
      const rawVal = String(params.title || '').trim();
      if (!rawVal) {
        const lines = [
          `📝 《${songName}》投稿标题与标签审核（${draft.id}）`,
          `当前标题：${draft.title || '（空）'}`,
          ...(cands.length ? ['', '备选标题（发 /bili title ' + songName + ' 序号 一键切换）：', ...cands.map((t, i) => `${i + 1}. ${t}`)] : []),
          ...(Array.isArray(draft.tags) && draft.tags.length ? ['', `当前标签：${draft.tags.map((t) => `#${t}`).join(' ')}`] : []),
          '',
          `👉 自定义标题：/bili title ${songName} 你的新标题`,
          `👉 修改/追加标签：/bili tags ${songName} +热梗词`,
        ];
        const text = lines.join('\n');
        if (directSendToQQ) await sendOwnerText(text);
        return { ok: true, draft, text };
      }
      let nextTitle = rawVal;
      if (/^[1-9]$/.test(rawVal)) {
        const pick = cands[Number(rawVal) - 1];
        if (!pick) throw new Error(`没有第 ${rawVal} 个备选标题（当前共 ${cands.length} 个备选）`);
        nextTitle = pick;
      }
      return await handleAgentAction(key, 'edit_meta', { id: draft.id, title: nextTitle }, { directSendToQQ });
    }

    if (act === 'review_tags') {
      const draft = await resolveDraftRef(params.draft || params.song || params.id);
      if (!draft) throw new Error(`找不到对应草稿: ${params.draft || params.song || ''}`);
      const songName = draft.meta?.song || draft.id;
      const rawVal = String(params.tags || '').trim();
      if (!rawVal) {
        const curTags = Array.isArray(draft.tags) ? draft.tags : [];
        const text = [
          `🏷️ 《${songName}》当前 B 站标签（${curTags.length}/10）：`,
          curTags.length ? curTags.map((t) => `#${t}`).join(' ') : '（暂无标签）',
          '',
          `👉 替换标签：/bili tags ${songName} 我俩天下第一好,咏春,七朵组合,AI翻唱,DeepSeek,大肥鱼`,
          `👉 追加标签：/bili tags ${songName} +我俩天下第一好,北魏牵手女俑`,
        ].join('\n');
        if (directSendToQQ) await sendOwnerText(text);
        return { ok: true, draft, text };
      }
      const isAppend = rawVal.startsWith('+') || rawVal.startsWith('＋');
      const parsed = rawVal
        .replace(/^[+＋]+/, '')
        .split(/[,，、\s]+/)
        .map((t) => t.replace(/^[#＃]+|[#＃]+$/g, '').trim())
        .filter(Boolean);
      const nextTags = isAppend
        ? [...new Set([...parsed, ...(Array.isArray(draft.tags) ? draft.tags : [])])].slice(0, 10)
        : [...new Set(parsed)].slice(0, 10);
      if (!nextTags.length) throw new Error('请提供至少一个有效标签');
      return await handleAgentAction(key, 'edit_meta', { id: draft.id, tags: nextTags }, { directSendToQQ });
    }

    if (act === 'queue') {
      const { queue } = await studioApi('/api/bili/queue');
      const items = (queue?.items || []).filter((x) => !['done'].includes(x.status)).slice(0, 12);
      const lines = [
        `🎶 歌单排期（常备库存目标：${queue?.targetReserveCount || 3} 首 | 音频先审：${queue?.audioFirst !== false ? '开' : '关'}）`,
      ];
      items.forEach((it, i) => {
        const req = it.priority === 'viewer_request' ? `⭐点歌:${it.requestedBy || '粉丝'}(分${it.priorityScore || 0})` : '默认';
        lines.push(`${i + 1}. [${it.status}] 《${it.song}》${it.artist ? `-${it.artist}` : ''} (${req})`);
      });
      const text = lines.join('\n');
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, text, items };
    }

    if (act === 'queue_add') {
      const song = String(params.song || '').replace(/[《》]/g, '').trim();
      if (!song) throw new Error('请提供歌名');
      const r = await studioApi('/api/bili/queue/add', {
        method: 'POST',
        body: {
          song,
          artist: params.artist || '',
          bvid: params.bvid || '',
          requestedBy: params.requestedBy || '',
          front: params.front !== false,
        },
      });
      const text = `✅ 已将《${r.item?.song}》加入歌单${params.front !== false ? '首位' : ''} (${r.item?.id})！发 /bili run 即可先做音频发你审核。`;
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, item: r.item, text };
    }

    if (act === 'queue_top' || act === 'queue_boost' || act === 'queue_reset') {
      const item = await resolveQueueItemRef(params.song || params.id);
      if (!item) throw new Error(`歌单里找不到: ${params.song || params.id || ''}`);
      const sub = act === 'queue_top' ? 'move-top' : (act === 'queue_boost' ? 'boost' : 'reset');
      await studioApi(`/api/bili/queue/${encodeURIComponent(item.id)}/${sub}`, {
        method: 'POST',
        body: { delta: Number(params.delta) || 50 },
      });
      const label = sub === 'move-top' ? '已顶置到歌单首位' : (sub === 'boost' ? '已加权 +50 分' : '已重置为待制作');
      const text = `✅ 《${item.song}》${label}！`;
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, item, text };
    }

    if (act === 'queue_run') {
      const audioOnly = params.audioOnly === true;
      const r = await studioApi('/api/bili/queue/run-next', {
        method: 'POST',
        body: { force: true, autoSchedule: false, audioOnly },
      });
      const text = r.skipped
        ? `ℹ️ 已跳过：${r.reason}`
        : `🚀 已启动《${r.item?.song}》${audioOnly ? '音频先审制作' : '全流程 1080p MV 直出（过检自动进待发队列）'} | 任务 ${r.job?.id}`;
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, ...r, text };
    }

    if (act === 'qa') {
      const draft = await resolveDraftRef(params.draft || params.song || params.id);
      if (!draft) throw new Error(`找不到对应草稿: ${params.draft || params.song || ''}`);
      const songName = draft.meta?.song || draft.title || draft.id;
      if (directSendToQQ) {
        await sendOwnerText(`🔍 正在对《${songName}》启动 3+1 成片终审检查 Agent（音频轨+动画画面/封面+烧录字幕盲读 OCR），约 15~25 秒出评分卡…`);
      }
      const r = await studioApi(`/api/bili/drafts/${encodeURIComponent(draft.id)}/qa`, {
        method: 'POST',
        body: { force: true },
        timeoutMs: 180000,
      });
      const c = r.qaCommittee || {};
      const a = c.agents?.audio || {};
      const v = c.agents?.visual || {};
      const s = c.agents?.subtitle || {};
      const lines = [
        `${c.passed ? '✅ 【成片多 Agent 终审通过】' : '🚫 【成片多 Agent 终审拦截】'}《${songName}》（${draft.id}）`,
        `总评：${c.overallScore ?? '-'}/10 | 结论：${c.verdict || (c.passed ? 'APPROVE' : 'REJECT')}`,
        `1️⃣ 音质检查 Agent：${a.passed ? '✅' : '❌'} ${a.score ?? '-'}/10 — ${a.summary || ''}`,
        `2️⃣ 画面检查 Agent：${v.passed ? '✅' : '❌'} ${v.score ?? '-'}/10 — ${v.summary || ''}`,
        `3️⃣ 字幕检查 Agent：${s.passed ? '✅' : '❌'} ${s.score ?? '-'}/10 — ${s.summary || ''}`,
        ...(Array.isArray(c.repairHistory) && c.repairHistory.length > 1
          ? ['', '🔧 AutoResearch 修复记录：', ...c.repairHistory.map((h) => `• R${h.round}: ${(h.actions || []).join('+')} -> ${h.overallScore}/10 ${h.passed ? '✅' : '❌'}${h.round > 0 ? (h.kept ? ' [保留]' : ' [回滚]') : ''}`)]
          : []),
        ...(Array.isArray(c.blockers) && c.blockers.length ? ['', '🚨 拦截项：', ...c.blockers.map((b) => `• ${b}`)] : []),
        ...(Array.isArray(c.warnings) && c.warnings.length ? ['', '⚠️ 提示项：', ...c.warnings.slice(0, 4).map((w) => `• ${w}`)] : []),
      ];
      const text = lines.join('\n');
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, draftId: draft.id, qaCommittee: c, text };
    }

    if (act === 'comments') {
      const { inbox } = await studioApi('/api/bili/inbox');
      const recent = (inbox || []).slice(0, 8);
      const lines = ['💬 最近 B 站评论/私信互动（含点歌）：'];
      for (const it of recent) {
        const reqTag = it.songRequest?.song ? ` [🎵点歌:《${it.songRequest.song}》]` : '';
        lines.push(`• ${it.senderName || '观众'}${reqTag}: ${String(it.incomingText || '').slice(0, 60)}`);
        if (it.draftReply) lines.push(`  ↳ 小鲸鲸(${it.status}): ${String(it.draftReply).slice(0, 60)}`);
      }
      const text = lines.join('\n');
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, text };
    }

    if (act === 'stats') {
      const { published } = await studioApi('/api/bili/stats/sync', { method: 'POST', body: {} });
      const lines = ['📊 B 站已发视频实时数据：'];
      for (const v of (published || []).slice(0, 8)) {
        const s = v.stats || {};
        lines.push(`• [${statusBadge(v.status)}] 《${v.song || v.title}》(${v.bvid || '-'}) 播放:${s.view ?? 0} 赞:${s.like ?? 0} 币:${s.coin ?? 0} 评:${s.reply ?? 0}`);
      }
      const text = lines.join('\n');
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, text };
    }

    // ── 二次确认保护的高危外部动作 ──────────────────────────────────────────────
    if (act === 'request_publish') {
      const draft = await resolveDraftRef(params.draft || params.song || params.id);
      if (!draft) throw new Error(`找不到对应草稿: ${params.draft || params.song || ''}`);
      if (draft.status === 'uploading') {
        throw new Error(`《${draft.meta?.song || draft.id}》正在后台上传 B 站中，请稍候完成后会自动发消息通知你～`);
      }
      if ((draft.status === 'scheduled' || draft.status === 'published') && draft.bvid) {
        throw new Error(`《${draft.meta?.song || draft.id}》已提交过啦 (${statusBadge(draft.status)} | ${draft.bvid})，无需重复投稿～`);
      }
      if (draft.status === 'audio_review' || !draft.assets?.video || !fs.existsSync(draft.assets.video)) {
        throw new Error(`《${draft.meta?.song || draft.id}》目前还在音频待审阶段，还没渲染视频！请先执行 /bili render ${draft.meta?.song || draft.id}`);
      }
      const mode = String(params.mode || 'schedule').toLowerCase() === 'now' ? 'now' : 'schedule';
      let slotTime = '';
      if (mode === 'schedule') {
        const sRes = await studioApi('/api/bili/scheduled/next-slot');
        slotTime = sRes.slot?.beijingTime || '下一空闲 18:00 CST';
      }
      const kind = mode === 'now' ? 'publish_now' : 'publish_schedule';
      const { code } = createConfirm(
        kind,
        { draftId: draft.id, title: draft.title, song: draft.meta?.song || '', slotTime },
        `${mode === 'now' ? '立即投稿' : `定时发布(${slotTime})`} 《${draft.meta?.song || draft.title}》`
      );
      const text = [
        `⚠️ 【投稿二次确认】`,
        `动作：${mode === 'now' ? '🚀 立即投稿到 B 站' : `🕒 定时发布（${slotTime}）`}`,
        `标题：${draft.title}`,
        Array.isArray(draft.tags) && draft.tags.length ? `标签：${draft.tags.map((t) => `#${t}`).join(' ')}` : '',
        `草稿：${draft.id} | 时长：${fmtDur(draft.meta?.durationSec)} | 音质：${qaBadge(draft.meta?.audioQa)}`,
        draft.meta?.qaCommittee ? `终审委员会：${committeeBadge(draft.meta.qaCommittee)}` : '终审委员会：尚未检查（建议先跑 /bili qa）',
        draft.meta?.qaCommittee?.passed === false ? `⚠️ 警告：该稿件被多 Agent 终审拦截，若确认码放行将强制覆盖门禁！` : '',
        draft.requestedBy ? `点歌致谢：${draft.requestedBy}` : '',
        '',
        `👉 确认请回复：/bili confirm ${code}（或直接说「确认 ${code}」）`,
        `取消请回复：/bili cancel（10 分钟内有效）`,
      ].filter(Boolean).join('\n');
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, needsConfirm: true, confirmCode: code, text };
    }

    if (act === 'reject_now' || act === 'request_reject') {
      const draft = await resolveDraftRef(params.draft || params.song || params.id, { activeOnly: true });
      if (!draft) throw new Error(`待发队列/草稿中找不到可驳回的曲目: ${params.draft || params.song || '（最近一条）'}`);
      const r = await studioApi(`/api/bili/drafts/${encodeURIComponent(draft.id)}/reject`, { method: 'POST', body: {} });
      const rem = Number(r.remainingQueued ?? 0);
      const songName = draft.meta?.song || draft.title || draft.id;
      if (lastPushedDraftId === draft.id) lastPushedDraftId = '';
      let text = `🗑️ 已将《${songName}》标记为不通过并移出待发队列（剩余待发：${rem} 首）。`;
      if (rem === 0) {
        text += `\n⚠️ 【断粮提醒】待发队列现在已经空了（0 首），${r.publishedToday ? '明天' : '今天'} 18:00 目前已无歌可发！`;
      }
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, draftId: draft.id, song: songName, remainingQueued: rem, text };
    }

    if (act === 'request_dynamic') {
      const dynText = String(params.text || '').trim();
      if (!dynText) throw new Error('动态内容不能为空');
      const { code } = createConfirm('dynamic', { text: dynText }, `发布 B 站动态`);
      const text = `⚠️ 【发动态二次确认】\n内容：${dynText}\n确认请回复：/bili confirm ${code}，取消请回复：/bili cancel`;
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, needsConfirm: true, confirmCode: code, text };
    }

    if (act === 'confirm') {
      pruneExpiredConfirms();
      const code = String(params.code || '').trim();
      const entry = code ? pendingConfirms.get(code) : null;
      if (!entry) {
        const text = code
          ? `❌ 确认码 ${code} 无效或已过期，请重新发起操作。`
          : '❌ 请带上 4 位确认码（如 /bili confirm 1234），防误触。';
        if (directSendToQQ) await sendOwnerText(text);
        return { ok: false, error: text, text };
      }
      pendingConfirms.delete(code);
      if (directSendToQQ) await sendOwnerText(`⏳ 已确认（${entry.summary}），正在执行…`);
      const resultText = await executeConfirmedAction(entry);
      if (directSendToQQ) await sendOwnerText(resultText);
      return { ok: true, executed: entry.kind, text: resultText };
    }

    if (act === 'cancel') {
      const count = pendingConfirms.size;
      pendingConfirms.clear();
      const text = count ? `✅ 已取消 ${count} 条待确认操作。` : '当前没有待确认的操作。';
      if (directSendToQQ) await sendOwnerText(text);
      return { ok: true, text };
    }

    throw new Error(`不支持的操作: ${action}`);
  }

  /** `/bili ...` 及快捷中文命令（/推歌 /推荐歌单 /做歌）解析与执行（0.2s 秒回，不经过 DeepSeek LLM） */
  async function handleSlashCommand(key, rawText) {
    if (!isOwnerPrivateKey(key)) {
      await sendToQQ(key, 'B 站管理命令仅限管理员在私聊窗口使用，群聊与其他会话已物理锁定。');
      return;
    }
    let trimmed = String(rawText || '').trim();
    if (/^\/(推歌|推荐歌单|推荐|rec)\b/i.test(trimmed)) {
      trimmed = '/bili rec ' + trimmed.replace(/^\/(推歌|推荐歌单|推荐|rec)\s*/i, '');
    } else if (/^\/(高潮做歌|精剪做歌|短版做歌|高潮制作)\b/i.test(trimmed)) {
      trimmed = '/bili make ' + trimmed.replace(/^\/(高潮做歌|精剪做歌|短版做歌|高潮制作)\s*/i, '') + ' highlight';
    } else if (/^\/(经典做歌|经典制作|老风格做歌)\b/i.test(trimmed)) {
      trimmed = '/bili make ' + trimmed.replace(/^\/(经典做歌|经典制作|老风格做歌)\s*/i, '') + ' classic';
    } else if (/^\/(剧情做歌|剧情制作)\b/i.test(trimmed)) {
      trimmed = '/bili make ' + trimmed.replace(/^\/(剧情做歌|剧情制作)\s*/i, '') + ' narrative';
    } else if (/^\/(做歌|点歌制作|制作)\b/i.test(trimmed)) {
      trimmed = '/bili make ' + trimmed.replace(/^\/(做歌|点歌制作|制作)\s*/i, '');
    }
    const rest = trimmed.replace(/^\/bili\s*/i, '').trim();
    const tokens = rest ? rest.split(/\s+/) : [];
    const sub = (tokens[0] || 'overview').toLowerCase();
    const args = tokens.slice(1);
    log(`[bili-admin] /bili ${sub} ${args.join(' ')}`.trim());

    try {
      if (sub === 'overview' || sub === 'help' || sub === 'status') {
        await handleAgentAction(key, 'overview', {}, { directSendToQQ: true });
      } else if (sub === 'rec' || sub === 'recommend' || sub === '推歌' || sub === '推荐' || sub === '推荐歌单') {
        const cat = args[0] || 'all';
        const limit = Number(args[1]) || undefined;
        await handleAgentAction(key, 'recommend', { category: cat, limit }, { directSendToQQ: true });
      } else if (sub === 'make' || sub === 'sing' || sub === '做歌' || sub === '制作') {
        const song = args[0] || '';
        let artistParts = [];
        let bvid = '';
        let videoMode = 'auto';
        let videoStyleMode = 'ambient';
        let duetMode = 'auto';
        let length = 'full';
        let audioOnly = false;
        for (const tk of args.slice(1)) {
          const low = tk.toLowerCase();
          if (/^bv[0-9a-z]{8,14}$/i.test(tk)) bvid = tk;
          else if (['highlight', 'short', 'chorus', 'hook', '高潮', '精剪', '短版', '60s', '1分钟'].includes(low)) {
            length = 'highlight';
          } else if (['classic', 'legacy', 'old', '经典', '原版', '老风格'].includes(low)) {
            videoStyleMode = 'classic';
            if (videoMode === 'auto') videoMode = 'image';
          } else if (['narrative', 'drama', '剧情', '运镜'].includes(low)) {
            videoStyleMode = 'narrative';
          } else if (['ambient', 'pipaqu', '琵琶曲', '轻柔', '微动态'].includes(low)) {
            videoStyleMode = 'ambient';
          } else if (['image', 'img', '图', '插画', '静态'].includes(low)) videoMode = 'image';
          else if (['video', 'vid', '动态', '视频'].includes(low)) videoMode = 'video';
          else if (['duet', '混唱', '男女'].includes(low)) duetMode = 'duet';
          else if (['solo', '独唱', '单人'].includes(low)) duetMode = 'solo';
          else if (['audio', 'mp3', '仅音频', '先审音频'].includes(low)) audioOnly = true;
          else if (['full', 'mv', '全流程', '直出'].includes(low)) {
            audioOnly = false;
            if (low === 'full') length = 'full';
          } else artistParts.push(tk);
        }
        await handleAgentAction(key, 'make_song', {
          song,
          artist: artistParts.join(' '),
          bvid,
          length,
          videoMode,
          videoStyleMode,
          duetMode,
          audioOnly,
        }, { directSendToQQ: true });
      } else if (sub === 'drafts' || sub === 'list') {
        await handleAgentAction(key, 'drafts', {}, { directSendToQQ: true });
      } else if (sub === 'audio' || sub === 'mp3') {
        await handleAgentAction(key, 'audio', { draft: args[0] || '' }, { directSendToQQ: true });
      } else if (sub === 'clip' || sub === 'cut') {
        await handleAgentAction(key, 'clip', { draft: args[0] || '', start: args[1] || '0', duration: args[2] || '30' }, { directSendToQQ: true });
      } else if (sub === 'preview' || sub === 'view') {
        await handleAgentAction(key, 'preview', { draft: args[0] || '' }, { directSendToQQ: true });
      } else if (sub === 'video' || sub === 'mp4') {
        await handleAgentAction(key, 'video', { draft: args[0] || '' }, { directSendToQQ: true });
      } else if (sub === 'lrc' || sub === 'lyrics') {
        await handleAgentAction(key, 'lrc', { draft: args[0] || '' }, { directSendToQQ: true });
      } else if (sub === 'render' || sub === 'ok') {
        let videoMode = '';
        let videoStyleMode = '';
        let drawNewScenes = false;
        for (const tk of args.slice(1)) {
          const low = String(tk || '').toLowerCase();
          if (['redraw', '重画', '新分镜', 'fresh'].includes(low)) {
            drawNewScenes = true;
          } else if (['classic', 'legacy', 'old', '经典', '原版', '老风格'].includes(low)) {
            videoStyleMode = 'classic';
            if (!videoMode) videoMode = 'image';
          } else if (['narrative', 'drama', '剧情', '运镜'].includes(low)) {
            videoStyleMode = 'narrative';
          } else if (['ambient', 'pipaqu', '琵琶曲', '轻柔', '微动态'].includes(low)) {
            videoStyleMode = 'ambient';
          } else if (['image', 'img', '图', '插画', '静态'].includes(low)) {
            videoMode = 'image';
          } else if (['video', 'vid', '动态', '视频'].includes(low)) {
            videoMode = 'video';
          }
        }
        await handleAgentAction(key, 'render', {
          draft: args[0] || '',
          drawNewScenes,
          videoMode: videoMode || 'auto',
          videoStyleMode,
        }, { directSendToQQ: true });
      } else if (sub === 'title' || sub === '标题') {
        await handleAgentAction(key, 'review_title', {
          draft: args[0] || '',
          title: args.slice(1).join(' ').trim(),
        }, { directSendToQQ: true });
      } else if (sub === 'tags' || sub === 'tag' || sub === '标签') {
        await handleAgentAction(key, 'review_tags', {
          draft: args[0] || '',
          tags: args.slice(1).join(' ').trim(),
        }, { directSendToQQ: true });
      } else if (sub === 'queue' || sub === 'q') {
        await handleAgentAction(key, 'queue', {}, { directSendToQQ: true });
      } else if (sub === 'add') {
        await handleAgentAction(key, 'queue_add', { song: args[0] || '', artist: args.slice(1).join(' ') }, { directSendToQQ: true });
      } else if (sub === 'top') {
        await handleAgentAction(key, 'queue_top', { song: args[0] || '' }, { directSendToQQ: true });
      } else if (sub === 'boost') {
        await handleAgentAction(key, 'queue_boost', { song: args[0] || '' }, { directSendToQQ: true });
      } else if (sub === 'run' || sub === 'next') {
        await handleAgentAction(key, 'queue_run', { audioOnly: args[0] === 'audio' }, { directSendToQQ: true });
      } else if (sub === 'qa' || sub === 'check' || sub === '质检' || sub === '验收') {
        await handleAgentAction(key, 'qa', { draft: args.join(' ').trim() }, { directSendToQQ: true });
      } else if (sub === 'comments' || sub === 'inbox') {
        await handleAgentAction(key, 'comments', {}, { directSendToQQ: true });
      } else if (sub === 'stats' || sub === 'data') {
        await handleAgentAction(key, 'stats', {}, { directSendToQQ: true });
      } else if (sub === 'pub' || sub === 'publish') {
        const mode = (args[1] || 'schedule').toLowerCase() === 'now' ? 'now' : 'schedule';
        await handleAgentAction(key, 'request_publish', { draft: args[0] || '', mode }, { directSendToQQ: true });
      } else if (sub === 'reject' || sub === 'drop' || sub === 'del' || sub === 'delete' || sub === '不通过' || sub === '没通过') {
        await handleAgentAction(key, 'reject_now', { draft: args.join(' ').trim() }, { directSendToQQ: true });
      } else if (sub === 'confirm' || sub === 'yes') {
        await handleAgentAction(key, 'confirm', { code: args[0] || '' }, { directSendToQQ: true });
      } else if (sub === 'cancel' || sub === 'no') {
        if (sub === 'no' && args.length) {
          await handleAgentAction(key, 'reject_now', { draft: args.join(' ').trim() }, { directSendToQQ: true });
        } else {
          await handleAgentAction(key, 'cancel', {}, { directSendToQQ: true });
        }
      } else {
        await sendOwnerText(`未知子命令「${sub}」，发送 /bili 查看全部快捷命令。`);
      }
    } catch (err) {
      log(`[bili-admin] /bili ${sub} 失败: ${err?.message || err}`);
      await sendOwnerText(`❌ /bili ${sub} 执行失败：${err?.message || err}`);
    }
  }

  /** 24/7 主动推送处理（接收来自 bili-studio.service 的事件，无夜间免打扰！） */
  async function handlePushEvent(event) {
    if (!getOwnerQQ()) throw new Error('未配置 ownerQQ，跳过推送');
    const kind = String(event?.kind || '').trim();
    log(`[bili-admin] 收到推送事件 kind=${kind} song=${event?.song || event?.bvid || '-'}`);

    if (kind === 'audio_ready') {
      const qaStr = qaBadge(event.audioQa);
      const header = event.qaFailed
        ? `⚠️ 【音频待审 · 自检告警】《${event.song}》`
        : `🎧 【新音频制作完成，请先审音频！】《${event.song}》`;
      const lines = [
        header,
        event.artist ? `原唱：${event.artist}` : '',
        `时长：${fmtDur(event.durationSec)} | 音质：${qaStr} | 草稿：${event.draftId}`,
        event.requestedBy ? `粉丝点歌：${event.requestedBy}` : '',
        event.note ? `备注：${event.note}` : '',
        event.reserveCount !== undefined ? `常备库存：${event.reserveCount}/${event.targetReserveCount || 3} 首` : '',
        '',
        `👉 下面直接发完整 MP3 给你听：`,
        `• 听完没问题开始渲视频：/bili render ${event.song}（优先免费动画，无额度自动用精美插画；强制仅用插画发 /bili render ${event.song} image）`,
        `• 需要局部修音/改词：直接告诉我哪几秒有问题，或发 /bili lrc ${event.song}`,
      ].filter(Boolean).join('\n');
      await sendOwnerText(lines);

      if (event.draftId) {
        try {
          const prev = await studioApi(`/api/bili/drafts/${encodeURIComponent(event.draftId)}/preview`, {
            method: 'POST',
            body: { want: ['audio'] },
            timeoutMs: 90000,
          });
          if (prev.files?.audio) {
            await sendOwnerFile(prev.files.audio, prev.files.audioName || `${event.song}.mp3`);
          }
        } catch (e) {
          log(`[bili-admin] 推送完整 MP3 失败(${e?.message || e})，尝试切片语音兜底`);
          try {
            const clip = await studioApi(`/api/bili/drafts/${encodeURIComponent(event.draftId)}/preview`, {
              method: 'POST',
              body: { want: ['clip'], startSec: 45, durationSec: 45 },
            });
            if (clip.files?.clip) await sendOwnerVoice(clip.files.clip);
          } catch {}
        }
      }
      return { ok: true, pushed: 'audio_ready' };
    }

    if (kind === 'draft_ready') {
      if (event.draftId) lastPushedDraftId = String(event.draftId);
      const qaStr = qaBadge(event.audioQa);
      const visStr = visualModeBadge(event.videoModeUsed, event.animatedSceneCount, event.videoFallbackReason, event.sceneCount);
      if (event.queuedPublish || event.quietMode) {
        const comm = event.qaCommittee || null;
        const sqaOk = comm ? Boolean(comm.agents?.subtitle?.passed) : !(event.subtitleQa && event.subtitleQa.passed === false);
        const vqaOk = comm ? Boolean(comm.agents?.visual?.passed) : !(event.vlmQa && event.vlmQa.enabled && event.vlmQa.passed === false);
        const aqaOk = comm ? Boolean(comm.agents?.audio?.passed) : !(event.audioQa && event.audioQa.passed === false);
        const qCount = Number(event.queuedCount ?? event.reserveCount ?? 1);
        const scoreLine = comm
          ? `🛡️ 3+1终审：${committeeBadge(comm)}`
          : `⏱️ ${fmtDur(event.durationSec)} | 音质${aqaOk ? '✅' : '⚠️'} 字幕${sqaOk ? '✅' : '⚠️'} 画面${vqaOk ? '✅' : '⚠️'}`;
        const repLine = formatRepairSummary(event);
        const lines = [
          `🎬 《${event.song}》MV 已通过全部检查 Agent，已加入待发队列（队列共 ${qCount} 首，每天 18:00 自动发 1 首）`,
          `${scoreLine} | ${fmtDur(event.durationSec)} | ${visStr}`,
          ...(repLine ? [repLine] : []),
          `👉 不回复即默认通过；有问题直接回复「不通过」或「不通过 ${event.song}」即可移出队列`,
        ];
        await sendOwnerText(lines.join('\n'));
        if (event.draftId) {
          try {
            const prev = await studioApi(`/api/bili/drafts/${encodeURIComponent(event.draftId)}/preview`, {
              method: 'POST',
              body: { want: ['video'] },
              timeoutMs: 200000,
            });
            if (prev.files?.video) await sendOwnerVideo(prev.files.video, prev.files.videoName);
          } catch (e) {
            log(`[bili-admin] 推送静默预览视频失败(${e?.message || e})`);
          }
        }
        return { ok: true, pushed: 'draft_ready_quiet' };
      }
      const cands = Array.isArray(event.titleCandidates) ? event.titleCandidates.filter(Boolean) : [];
      const tags = Array.isArray(event.tags) ? event.tags.filter(Boolean) : [];
      const lines = [
        event.qaFailed ? `⚠️ 【视频成片 · 音质告警】《${event.song}》` : `🎬 【1080p MV 渲染完成，请终审标题与画面！】《${event.song}》`,
        `📝 拟定标题：${event.title || event.song}`,
        ...(cands.length > 1 ? ['💡 备选标题（发 /bili title ' + event.song + ' 序号 一键切换）：', ...cands.map((t, i) => `   ${i + 1}. ${t}`)] : []),
        tags.length ? `🏷️ 标签：${tags.map((t) => `#${t}`).join(' ')}` : '',
        `⏱️ 时长：${fmtDur(event.durationSec)} | 音质：${qaStr} | 草稿：${event.draftId}`,
        event.qaCommittee ? `🛡️ 3+1终审：${committeeBadge(event.qaCommittee)}` : '',
        formatRepairSummary(event),
        `🎞️ 视觉模式：${visStr}`,
        event.requestedBy ? `粉丝点歌：${event.requestedBy}` : '',
        event.autoScheduledInfo ? `🕒 已自动排入定时发布：${event.autoScheduledInfo}` : '',
        event.note ? `备注：${event.note}` : '',
        event.reserveCount !== undefined ? `常备库存：${event.reserveCount}/${event.targetReserveCount || 4} 首` : '',
        '',
        `👉 审核与修改：`,
        `• 改标题/选备选：/bili title ${event.song} 2（或直接跟新标题）`,
        `• 改/加标签：/bili tags ${event.song} +热梗标签`,
        `• 排明天 18:00 定时发：/bili pub ${event.song} schedule`,
        `• 立刻发布：/bili pub ${event.song} now`,
      ].filter(Boolean).join('\n');
      await sendOwnerText(lines);

      if (event.draftId) {
        try {
          const prev = await studioApi(`/api/bili/drafts/${encodeURIComponent(event.draftId)}/preview`, {
            method: 'POST',
            body: { want: ['cover', 'collage', 'video'] },
            timeoutMs: 200000,
          });
          if (prev.files?.cover) await sendOwnerImage(prev.files.cover);
          if (prev.files?.collage) await sendOwnerImage(prev.files.collage);
          if (prev.files?.video) await sendOwnerVideo(prev.files.video, prev.files.videoName);
        } catch (e) {
          log(`[bili-admin] 推送视频预览包失败(${e?.message || e})`);
        }
      }
      return { ok: true, pushed: 'draft_ready' };
    }

    if (kind === 'queue_empty_alert') {
      const slotHint = event.reasonCode === 'today_empty' || !event.publishedToday
        ? '今天 18:00 已经发不出来任何歌了'
        : '明天 18:00 目前已经没有可发的歌了';
      const lines = [
        `⚠️ 【断粮提醒 · 待发队列已空】`,
        `当前待发队列剩余 ${Number(event.remainingQueued ?? 0)} 首，${slotHint}！`,
        event.detail ? `说明：${event.detail}` : '',
        `👉 可发 /bili run 立即补做一首，或发 /bili status 查看状态。`,
      ].filter(Boolean).join('\n');
      await sendOwnerText(lines);
      return { ok: true, pushed: 'queue_empty_alert' };
    }

    if (kind === 'song_request') {
      const lines = [
        `🎵 【B 站评论区收到${event.boosted ? '追加' : '新'}粉丝点歌！】`,
        `点歌观众：@${event.requesterName || '观众'}`,
        `点播曲目：《${event.song}》${event.artist ? `（${event.artist}）` : ''}`,
        `当前排期：第 ${event.rank || 1} 位（热度分 ${event.score ?? 0}）`,
        event.videoTitle ? `来源视频：${event.videoTitle}${event.bvid ? ` (${event.bvid})` : ''}` : '',
        event.commentText ? `原评论：「${event.commentText}」` : '',
        '',
        `👉 想立刻先做这首：/bili boost ${event.song} 然后 /bili run`,
      ].filter(Boolean).join('\n');
      await sendOwnerText(lines);
      return { ok: true, pushed: 'song_request' };
    }

    if (kind === 'comment_draft') {
      const songNote = event.songRequest?.song && (event.songRequest.status === 'queued' || event.songRequest.status === 'boosted')
        ? `点歌状态：《${event.songRequest.song}》已自动入队（第 ${event.songRequest.rank || 1} 位）`
        : '';
      const lines = [
        `💬 【B 站新${event.isSubReply ? '追评' : '评论'} · 待你手动回复】`,
        event.videoTitle ? `视频：${event.videoTitle}${event.bvid ? ` (${event.bvid})` : ''}` : (event.bvid ? `视频：${event.bvid}` : ''),
        event.bvid ? `直达：https://www.bilibili.com/video/${event.bvid}` : '',
        `观众：${event.senderName || '观众'}`,
        event.commentText ? `原评：「${event.commentText}」` : '',
        songNote,
        event.note ? `备注：${event.note}` : '',
        `处理：${event.liked ? '已自动点红心赞 ❤️' : '未自动点赞'}（机房已停发评防风控）`,
        '',
        event.draftReply ? `👇 下一条是拟好的回复，长按直接复制去 B 站 App 回复：` : `👉 拟稿暂缺，可直接点上面链接到 B 站 App 回复`,
      ].filter(Boolean).join('\n');
      await sendOwnerText(lines);
      if (event.draftReply) {
        await new Promise((r) => setTimeout(r, 400));
        await sendOwnerText(String(event.draftReply).trim());
      }
      return { ok: true, pushed: 'comment_draft' };
    }

    if (kind === 'comment_replied') {
      const songNote = event.songRequest?.song && (event.songRequest.status === 'queued' || event.songRequest.status === 'boosted')
        ? `点歌状态：《${event.songRequest.song}》已自动入队（第 ${event.songRequest.rank || 1} 位）`
        : '';
      const chanDesc = event.dmFallback
        ? '评论被折叠/吞评 -> 已自动点赞 ❤️ 并私信兜底回复'
        : '已直接公开回复评论';
      const lines = [
        `💬 【B 站新${event.isSubReply ? '追评' : '评论'} · 已自动回复】`,
        event.videoTitle ? `视频：${event.videoTitle}${event.bvid ? ` (${event.bvid})` : ''}` : (event.bvid ? `视频：${event.bvid}` : ''),
        event.bvid ? `直达：https://www.bilibili.com/video/${event.bvid}` : '',
        `观众：${event.senderName || '观众'}`,
        event.commentText ? `原评：「${event.commentText}」` : '',
        event.replyText ? `小鲸鲸回复：「${event.replyText}」` : '',
        `方式：${chanDesc}`,
        songNote,
      ].filter(Boolean).join('\n');
      await sendOwnerText(lines);
      return { ok: true, pushed: 'comment_replied' };
    }

    if (kind === 'qa_blocked') {
      const comm = event.qaCommittee || null;
      const blockers = Array.isArray(comm?.blockers) && comm.blockers.length
        ? comm.blockers
        : (Array.isArray(event.reasons) ? event.reasons : []);
      const stageDesc = event.stage === 'pre_publish_gate' ? '发片前终审卡点' : '成片验收卡点';
      const repRounds = Number(comm?.repairRounds) || 0;
      const lines = [
        `🚫 【多 Agent 终审拦截 · 未放行投稿】《${event.song || '未知'}》`,
        `卡点：${stageDesc} | 草稿：${event.draftId || '-'}${repRounds > 0 ? ` | 已自动尝试 ${repRounds} 轮 AutoResearch 修复仍未达标` : ''}`,
        comm ? `评分卡：${committeeBadge(comm)}` : '',
        ...(blockers.length ? ['拦截原因：', ...blockers.slice(0, 5).map((b) => `• ${b}`)] : []),
        '',
        `👉 该曲已自动移出待发队列，不会发到 B 站。可发 /bili qa ${event.song || event.draftId} 复检详情。`,
      ].filter(Boolean).join('\n');
      await sendOwnerText(lines);
      return { ok: true, pushed: 'qa_blocked' };
    }

    if (kind === 'publish_done') {
      const isSched = event.status === 'scheduled' || Number(event.dtime) > 0;
      const lines = [
        isSched ? `✅ 【B 站定时发布已成功入列！】` : `✅ 【B 站立即投稿已成功！】`,
        `稿件：${event.title || event.song}`,
        isSched && event.scheduledAt ? `预计放出：${event.scheduledAt}` : '',
        event.bvid ? `BV：${event.bvid}` : '',
        event.bvid ? `https://www.bilibili.com/video/${event.bvid}` : '',
      ].filter(Boolean).join('\n');
      await sendOwnerText(lines);
      return { ok: true, pushed: 'publish_done' };
    }

    if (kind === 'publish_failed') {
      await sendOwnerText(
        `❌ 【B 站后台上传失败】\n稿件：${event.title || event.song}\n原因：${event.error || '未知错误'}\n👉 视频成片仍安全保留，可直接回复 /bili pub ${event.song || event.draftId} schedule 重试。`
      );
      return { ok: true, pushed: 'publish_failed' };
    }

    if (kind === 'job_failed') {
      await sendOwnerText(`❌ 【B 站制片失败提醒】\n曲目：《${event.song || '未知'}》(${event.stage || 'produce'})\n原因：${event.error || '未知错误'}`);
      return { ok: true, pushed: 'job_failed' };
    }

    if (kind === 'published_live') {
      const lines = [
        `🚀 【B 站视频已正式公开放出！】`,
        `标题：${event.title || event.song}`,
        `链接：https://www.bilibili.com/video/${event.bvid}`,
        `置顶首评：${event.firstCommentPinned ? '已置顶' : '已发/待置顶'} | 回访点歌粉丝：${event.notifiedCount ?? 0} 人`,
      ].join('\n');
      await sendOwnerText(lines);
      return { ok: true, pushed: 'published_live' };
    }

    if (event?.text) {
      await sendOwnerText(String(event.text));
      return { ok: true, pushed: 'custom_text' };
    }
    return { ok: true, pushed: 'noop' };
  }

  /** 主人私聊极简自然语言秒驳回拦截（如「没通过」「不通过」「《某某》没通过」「不通过 某某」），免去斜杠命令和验证码 */
  async function tryHandleNaturalQuickAction(key, rawText) {
    if (!isOwnerPrivateKey(key)) return false;
    const trimmed = String(rawText || '').trim();
    if (!trimmed || trimmed.startsWith('/') || trimmed.length > 42) return false;

    let songRef = null;
    if (/^(这首|这个|上一首|刚才那首|最新这首|最新那首)?(没通过|不通过|不通过呀|不过|不合格|不行|删掉|删除|撤回|毙掉|不要发|别发|不用发)[！!。.~～]*$/.test(trimmed)) {
      songRef = '';
    } else {
      const m1 = trimmed.match(/^[《「]?([\u4e00-\u9fa5A-Za-z0-9·\-]{1,20})[》」]?\s*(这首|这个)?(没通过|不通过|不合格|不行|删掉|删除|毙掉|不要发|别发)[！!。.~～]*$/);
      const m2 = trimmed.match(/^(没通过|不通过|删掉|删除|毙掉|不要发|别发)\s*[：: ]?\s*[《「]?([\u4e00-\u9fa5A-Za-z0-9·\-]{1,20})[》」]?[！!。.~～]*$/);
      if (m1) songRef = m1[1].trim();
      else if (m2) songRef = m2[2].trim();
    }
    if (songRef === null) return false;

    try {
      const draft = await resolveDraftRef(songRef, { activeOnly: true });
      if (!draft) return false;
      await handleAgentAction(key, 'reject_now', { id: draft.id }, { directSendToQQ: true });
      return true;
    } catch (e) {
      log(`[bili-admin] 自然语言快捷驳回跳过(${e?.message || e})`);
      return false;
    }
  }

  return {
    isOwnerPrivateKey,
    handleSlashCommand,
    tryHandleNaturalQuickAction,
    handleAgentAction,
    handlePushEvent,
  };
}
