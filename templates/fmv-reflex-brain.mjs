/**
 * fmv-reflex-brain.mjs — 互动影游（《隐形守护者》等）独立并行「快反决策大脑」与剧情推理账本（ESM）
 *
 * 解决痛点：
 *   1. 并行不阻塞主语音：独立 DSH deepseek-flash (reasoningEffort: off) 轻量会话，即使小鲸鲸嘴上正在激情解说，
 *      后台也能在 ~1.0~1.5s 内独立识别限时分支选项、QTE 圆环或“死神降临/重新选择”界面并立刻抢先点击保命！
 *   2. 10x10 隐形坐标刻度网格读数：输入 JPEG 由前端悄悄叠加观众不可见的 0.1~0.9 标尺，大幅提升点击精准度；
 *   3. 剧情推理与避坑账本：记录已做抉择、已踩坏结局/死局与近期剧情脉络，回溯重选时绝不重复踩同一个坑，并同步给主语音大脑；
 *   4. 防误连点护栏：同一按钮/坐标 6 秒内去重，普通选项点击后 2.8 秒冷却（QTE 1.2 秒冷却），每 8 帧无感轮换会话保极速。
 */

import path from 'node:path';

const DEFAULT_CLIENT_PATH = '/opt/qq-bridge/src/dsh-client.js';

function parseStrictJson(raw) {
  const s = String(raw || '').trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(s.slice(a, b + 1));
  } catch {
    return null;
  }
}

export class FmvReflexBrain {
  constructor({
    dshBaseUrl = 'http://127.0.0.1:3080',
    dshAuthToken = '',
    dshClientPath = DEFAULT_CLIENT_PATH,
    gameTitle = '《隐形守护者》',
    log = console.log,
  } = {}) {
    this.dshBaseUrl = dshBaseUrl;
    this.dshAuthToken = dshAuthToken;
    this.dshClientPath = dshClientPath;
    this.log = log;

    this.api = null;
    this.sid = null;
    this.streamAc = null;
    this.pending = null;
    this.busy = false;
    this.imagesSent = 0;
    this.maxSessionImages = 8;

    this.lastClickAt = 0;
    this.lastClickSig = '';
    this.lastClickSigAt = 0;

    this.memory = {
      gameTitle: String(gameTitle || '《隐形守护者》').trim(),
      recentChoices: [], // [{ label, reason, ts }]
      deadEnds: [],      // [{ note, ts }]
      plotBeats: [],     // [{ text, ts }]
    };
  }

  setGameTitle(title) {
    const t = String(title || '').trim();
    if (t) this.memory.gameTitle = t;
  }

  clearMemory() {
    this.memory.recentChoices = [];
    this.memory.deadEnds = [];
    this.memory.plotBeats = [];
  }

  getMemorySnapshot() {
    return {
      gameTitle: this.memory.gameTitle,
      recentChoices: this.memory.recentChoices.slice(-8),
      deadEnds: this.memory.deadEnds.slice(-6),
      plotBeats: this.memory.plotBeats.slice(-8),
    };
  }

  getStorySummaryForVoice() {
    const parts = [];
    if (this.memory.plotBeats.length) {
      parts.push(`• 近期剧情节点：${this.memory.plotBeats.slice(-5).map((x) => x.text).join(' → ')}`);
    }
    if (this.memory.recentChoices.length) {
      parts.push(`• 你刚才做过的关键抉择：${this.memory.recentChoices.slice(-4).map((x) => `选了「${x.label}」`).join('；')}`);
    }
    if (this.memory.deadEnds.length) {
      parts.push(`• 已踩过的死局/坏结局（回溯时绝不要再选同一个坑！）：${this.memory.deadEnds.slice(-4).map((x) => x.note).join('；')}`);
    }
    if (!parts.length) return '';
    return `[${this.memory.gameTitle} 剧情推理账本]\n${parts.join('\n')}`;
  }

  async _ensureSession() {
    if (this.api && this.sid && this.imagesSent < this.maxSessionImages) return;
    if (this.api && this.sid) {
      await this._archiveCurrentSession();
    }
    if (!this.api) {
      const { NodeApiClient } = await import(this.dshClientPath);
      this.api = new NodeApiClient(this.dshBaseUrl, undefined, {
        token: this.dshAuthToken,
        tokenExplicit: Boolean(this.dshAuthToken),
      });
      await this.api.ensureAuth();
      this.streamAc = new AbortController();
      this._pumpEvents(this.streamAc.signal);
    }
    const created = await this.api.callUnary('session/create', {
      title: `fmv-reflex-${new Date().toISOString().slice(11, 16)}`,
      agentPreset: 'qq-call',
      model: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'off' },
    });
    this.sid = created?.result?.value?.sessionId;
    if (!this.sid) throw new Error('创建互动影游快反视觉会话失败');
    this.imagesSent = 0;
    this.api.events.follow(this.sid);
    await new Promise((r) => setTimeout(r, 140));
    this.log(`[fmv-reflex] ⚡ 独立快反视觉会话就绪: ${this.sid}`);
  }

  async _archiveCurrentSession() {
    const oldSid = this.sid;
    this.sid = null;
    this.imagesSent = 0;
    if (!oldSid || !this.api) return;
    try { this.api.events.forget(oldSid); } catch {}
    try { await this.api.stopSessionWork(oldSid); } catch {}
    try { await this.api.workspace?.archiveSession({ sessionId: oldSid }); } catch {}
  }

  _pumpEvents(signal) {
    (async () => {
      try {
        for await (const env of this.api.events.mux(undefined, signal)) {
          const f = env?.payload;
          if (!f || f.sessionId !== this.sid || f.type !== 'session/event') continue;
          const ev = f.event;
          const p = this.pending;
          if (!p) continue;
          if (ev.type === 'assistant/message') {
            const t = (ev.data?.message?.content || []).filter((b) => b?.type === 'text').map((b) => b.text || '').join('');
            if (t) p.text = t;
          } else if (ev.type === 'turn/end') {
            this.pending = null;
            p.resolve(p.text);
          }
        }
      } catch {
        if (this.pending) {
          const p = this.pending;
          this.pending = null;
          p.resolve(p.text || '');
        }
      }
    })();
  }

  /**
   * 扫描一帧带 10x10 隐形坐标刻度的互动影游画面，返回结构化极速决策
   */
  async inspectFrame(jpegBuf, { recentAudio = '', recentDanmaku = [], storyGoal = '' } = {}) {
    if (this.busy || !Buffer.isBuffer(jpegBuf) || jpegBuf.length < 500) return null;
    const now = Date.now();
    // 刚点过按钮还在动画过渡期，避免误连点
    if (now - this.lastClickAt < 1200) return null;

    this.busy = true;
    const t0 = Date.now();
    try {
      await this._ensureSession();
      const ledger = this.getStorySummaryForVoice();
      const dmStr = Array.isArray(recentDanmaku) && recentDanmaku.length
        ? `近期弹幕呼声：${recentDanmaku.slice(-5).map((d) => `${d.uname}:${d.text}`).join(' | ')}`
        : '';
      const prompt = [
        `你是正在亲手玩互动影游 ${this.memory.gameTitle} 的 AI 主播「小鲸鲸」的极速视觉操作大脑。`,
        '画面上已叠加青色 10×10 归一化坐标标尺（X 左0.0→右1.0，Y 上0.0→下1.0，每 0.1 一条虚线，深底数字标签正中心直接压在该虚线上）。请先看清按钮文字紧贴哪条水平/垂直虚线再读中心坐标：压在 0.8 虚线上就是 y=0.80，夹在 0.2 与 0.3 两条虚线正中间就是 y=0.25，严禁看错相邻一格！',
        ...(storyGoal ? [`本场目标：${storyGoal}`] : []),
        ...(ledger ? [ledger] : []),
        ...(recentAudio ? [`最近屏幕配音台词：${recentAudio.slice(-180)}`] : []),
        ...(dmStr ? [dmStr] : []),
        `请只输出一个严格 JSON 对象（绝不输出任何多余文字或解释）：
{
  "kind": "none" | "choice" | "qte" | "dead_end" | "advance",
  "action": "click" | "rapid_click" | "mash" | "key",
  "x": 0.50,
  "y": 0.78,
  "key": "space",
  "count": 6,
  "label": "所选按钮/选项原文(≤16字)",
  "options": ["选项1", "选项2"],
  "reason": "15字内说明为何选这个(如避开上次死局/顺应或反抗弹幕)",
  "deadEndNote": "仅 dead_end 时填死因(≤22字)",
  "plotBeat": "若画面有重大剧情推进填1句(≤20字)，否则空串"
}
判定铁律：
1. 普通实拍剧情/对话字幕播放中、屏幕没有明显可点击的选项框/QTE圆环/重选按钮时，必须输出 {"kind":"none","plotBeat":"..."}，绝不乱点！
2. 看到 2~4 个分支选项按钮（尤其带倒计时进度条）时，kind="choice"，避开账本里已踩过的死局选项，精确读出所选按钮文字正中心的 (x, y)！
3. 看到 QTE 闪光圆环/点击图标/连点提示时，kind="qte"，连点类用 action="rapid_click" (count=6)，按键类用 action="mash" 或 "key"！
4. 看到“死神降临/坏结局/结局达成/重新选择/返回故事线/再试一次”界面时，kind="dead_end"，并给出「重新选择/重试/故事线」按钮中心 (x, y)！
5. 看到明显停在「点击继续/开始游戏/进入下一章」静止界面时，kind="advance"，给出按钮中心 (x, y)！`,
      ].join('\n');

      const b64 = jpegBuf.toString('base64');
      this.imagesSent += 1;

      const rawReply = await Promise.race([
        new Promise((resolve, reject) => {
          this.pending = { text: '', resolve, reject };
          this.api.sessions.prompt({
            sessionId: this.sid,
            mode: 'queue',
            content: [
              { type: 'image', mediaType: 'image/jpeg', data: b64, name: 'fmv-frame.jpg' },
              { type: 'text', text: prompt },
            ],
          }).then((resp) => {
            if (!resp?.result?.ok) {
              this.pending = null;
              reject(new Error(resp?.result?.error?.message || 'fmv reflex prompt rejected'));
            }
          }).catch((err) => {
            this.pending = null;
            reject(err);
          });
        }),
        new Promise((resolve) => setTimeout(() => resolve(''), 5500)),
      ]);

      const ms = Date.now() - t0;
      const parsed = parseStrictJson(rawReply);
      if (!parsed || !parsed.kind) return null;

      const kind = String(parsed.kind).toLowerCase().trim();
      const plotBeat = String(parsed.plotBeat || '').trim().slice(0, 36);
      if (plotBeat && (!this.memory.plotBeats.length || this.memory.plotBeats[this.memory.plotBeats.length - 1].text !== plotBeat)) {
        this.memory.plotBeats.push({ text: plotBeat, ts: Date.now() });
        if (this.memory.plotBeats.length > 10) this.memory.plotBeats.shift();
      }

      if (kind === 'none') {
        return { kind: 'none', ms, plotBeat };
      }

      // 冷却与防误连点校验
      const afterNow = Date.now();
      const minGap = kind === 'qte' ? 1200 : 2800;
      if (afterNow - this.lastClickAt < minGap) {
        return { kind: 'none', ms, throttled: true };
      }

      const action = ['click', 'rapid_click', 'mash', 'key'].includes(String(parsed.action || '').toLowerCase())
        ? String(parsed.action).toLowerCase()
        : 'click';
      const x = Number(parsed.x);
      const y = Number(parsed.y);
      const needsCoords = action === 'click' || action === 'rapid_click';
      if (needsCoords && (!Number.isFinite(x) || !Number.isFinite(y) || x < 0.03 || x > 0.97 || y < 0.03 || y > 0.97)) {
        return null;
      }

      const label = String(parsed.label || kind).trim().slice(0, 24);
      const sig = `${kind}:${action}:${label}:${needsCoords ? `${x.toFixed(1)},${y.toFixed(1)}` : String(parsed.key || '')}`;
      if (kind !== 'qte' && sig === this.lastClickSig && afterNow - this.lastClickSigAt < 6000) {
        return { kind: 'none', ms, deduped: true };
      }

      this.lastClickAt = afterNow;
      this.lastClickSig = sig;
      this.lastClickSigAt = afterNow;

      const reason = String(parsed.reason || '').trim().slice(0, 48);
      const options = Array.isArray(parsed.options) ? parsed.options.slice(0, 4).map((o) => String(o).slice(0, 20)) : [];
      const deadEndNote = String(parsed.deadEndNote || '').trim().slice(0, 40);

      if (kind === 'choice' && label) {
        this.memory.recentChoices.push({ label, reason, ts: afterNow });
        if (this.memory.recentChoices.length > 10) this.memory.recentChoices.shift();
      } else if (kind === 'dead_end') {
        const lastCh = this.memory.recentChoices[this.memory.recentChoices.length - 1];
        const note = deadEndNote || (lastCh ? `选「${lastCh.label}」导致坏结局` : '触发死神降临坏结局');
        if (!this.memory.deadEnds.some((d) => d.note === note)) {
          this.memory.deadEnds.push({ note, ts: afterNow });
          if (this.memory.deadEnds.length > 8) this.memory.deadEnds.shift();
        }
      }

      const result = {
        kind,
        action,
        x: needsCoords ? Number(x.toFixed(3)) : undefined,
        y: needsCoords ? Number(y.toFixed(3)) : undefined,
        key: String(parsed.key || 'space').toLowerCase(),
        count: Math.max(2, Math.min(10, Number(parsed.count || 6))),
        label,
        options,
        reason,
        deadEndNote,
        plotBeat,
        ms,
      };
      this.log(`[fmv-reflex] 🎯 ${ms}ms 识别 [${kind}] -> ${action} "${label}"${needsCoords ? ` (${(x * 100).toFixed(0)}%,${(y * 100).toFixed(0)}%)` : ''} | ${reason}`);
      return result;
    } catch (err) {
      this.log(`[fmv-reflex] ⚠️ 快反扫描异常: ${err?.message ?? err}`);
      return null;
    } finally {
      this.busy = false;
    }
  }

  async destroy() {
    this.pending = null;
    try { this.streamAc?.abort(); } catch {}
    await this._archiveCurrentSession();
    this.api = null;
  }
}
