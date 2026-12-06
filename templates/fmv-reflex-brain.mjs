/**
 * fmv-reflex-brain.mjs — 互动影游 / 视觉小说（《人狼村之谜》《隐形守护者》等）
 * 独立并行「快反决策大脑」、剧情避坑账本与闭环按键自适应引擎（ESM）
 *
 * v2.2 核心能力：
 *   1. 并行快反不阻塞语音：独立 DSH deepseek-flash (reasoningEffort: off) 会话，说话期间照样 ~1.0~1.5s 抢点限时选项/QTE/死局重选；
 *   2. 闭环操作反馈自适应（告别死按空格弹菜单！）：
 *      - 记录每次发出的操控（含主语音大脑发出的 [CTRL:...]），在下一帧核查反馈 `lastActionOutcome`；
 *      - 一旦发现某按键弹出菜单/误触（如《人狼村之谜》按 Space 弹菜单），立即拉黑该推进键 + 自动右键/Esc 关菜单 + 切换左键点击安全区/Enter；
 *      - 看到游戏按键设置/操作说明/HUD 提示时自动摘记键位；所有已探明键位实时同步给主语音大脑与演播台侧边栏！
 *   3. 兼顾实拍影游与文字 ADV/视觉小说：
 *      - 实拍播片期间画面持续变化（screenStaticMs 低），绝不乱点打断播片；
 *      - 文字对话静止等待翻页且主播说完后（canAutoAdvance=true），使用已验证翻页方式（默认左键点安全区，避开 SKIP/AUTO/MENU 小按钮）平滑翻页；
 *   4. 剧情推理与死局避坑账本 + 10x10 隐形坐标刻度网格读数 + 防误连点护栏。
 */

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

function actionSig(cmd) {
  if (!cmd) return '';
  const a = String(cmd.action || '').toLowerCase();
  if (a === 'key' || a === 'mash' || a === 'hold') return `key:${String(cmd.key || '').toLowerCase()}`;
  if (a === 'pause' || a === 'play') return 'key:space';
  if (a === 'right_click') return 'right_click';
  if (a === 'click' || a === 'double_click' || a === 'rapid_click') {
    const x = Number.isFinite(Number(cmd.x)) ? Number(cmd.x).toFixed(1) : '0.5';
    const y = Number.isFinite(Number(cmd.y)) ? Number(cmd.y).toFixed(1) : '0.5';
    return `${a}:${x},${y}`;
  }
  return a;
}

function describeAction(cmd) {
  if (!cmd) return '';
  const a = String(cmd.action || '').toLowerCase();
  if (a === 'key') return `按键 ${String(cmd.key || '').toUpperCase()}`;
  if (a === 'mash') return `连按 ${String(cmd.key || '').toUpperCase()}`;
  if (a === 'right_click') return '鼠标右键';
  if (a === 'click' || a === 'double_click' || a === 'rapid_click') {
    const px = Number.isFinite(Number(cmd.x)) ? `${Math.round(Number(cmd.x) * 100)}%` : '50%';
    const py = Number.isFinite(Number(cmd.y)) ? `${Math.round(Number(cmd.y) * 100)}%` : '50%';
    return `${a === 'rapid_click' ? '快速连点' : '左键点击'}(${px},${py})`;
  }
  return a;
}

export class FmvReflexBrain {
  constructor({
    dshBaseUrl = 'http://127.0.0.1:3080',
    dshAuthToken = '',
    dshClientPath = DEFAULT_CLIENT_PATH,
    gameTitle = '',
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
      gameTitle: String(gameTitle || '').trim() || '当前剧情游戏',
      recentChoices: [], // [{ label, reason, ts }]
      deadEnds: [],      // [{ note, ts }]
      plotBeats: [],     // [{ text, ts }]
    };

    // 闭环操控反馈与自适应键位画像（零写死，支持任意 Steam 影游/视觉小说）
    this.controls = {
      verifiedAdvance: null,      // { action, x, y, key, label, desc }
      badAdvanceKeys: new Map(),  // sig (e.g. 'key:space') -> reason
      keyMapNotes: [],            // 从按键设置/操作说明/HUD 读到的规则
      lastProbe: null,            // 最近一次待验证反馈的操作
      noEffectCount: new Map(),   // sig -> 连续无效次数
    };
  }

  setGameTitle(title) {
    const t = String(title || '').trim();
    if (t && t.length >= 2) this.memory.gameTitle = t;
  }

  clearMemory() {
    this.memory.recentChoices = [];
    this.memory.deadEnds = [];
    this.memory.plotBeats = [];
    this.controls.verifiedAdvance = null;
    this.controls.badAdvanceKeys.clear();
    this.controls.keyMapNotes = [];
    this.controls.lastProbe = null;
    this.controls.noEffectCount.clear();
  }

  /**
   * 登记主语音大脑通过 [CTRL:...] 执行的本机操控，纳入闭环反馈核查
   */
  recordExternalAction(cmd, frameId = 0) {
    if (!cmd || !cmd.action) return;
    const sig = actionSig(cmd);
    this.controls.lastProbe = {
      source: 'voice',
      kind: 'external',
      action: cmd.action,
      key: cmd.key || '',
      x: cmd.x,
      y: cmd.y,
      sig,
      desc: describeAction(cmd),
      label: describeAction(cmd),
      sentAt: Date.now(),
      frameId,
    };
  }

  /**
   * 检查某个推进指令是否已被实测拉黑（如按空格会弹出系统菜单）
   */
  isBlockedAdvanceCmd(cmd) {
    if (!cmd) return null;
    const sig = actionSig(cmd);
    if (this.controls.badAdvanceKeys.has(sig)) {
      return { sig, reason: this.controls.badAdvanceKeys.get(sig) };
    }
    return null;
  }

  /**
   * 返回当前最稳妥的「推进下一句」动作（优先已验证 > 左键点安全对话区 > 左键点中央 > Enter）
   */
  getPreferredAdvanceCmd() {
    if (this.controls.verifiedAdvance) {
      return { ...this.controls.verifiedAdvance };
    }
    const candidates = [
      { action: 'click', x: 0.50, y: 0.72, label: '左键推进对话' },
      { action: 'click', x: 0.50, y: 0.45, label: '左键点击安全区推进' },
      { action: 'key', key: 'enter', label: '按 Enter 推进对话' },
    ];
    for (const c of candidates) {
      if (!this.controls.badAdvanceKeys.has(actionSig(c))) return c;
    }
    return candidates[0];
  }

  getControlProfileText() {
    const lines = [];
    if (this.controls.verifiedAdvance) {
      lines.push(`• ✅ 已验证翻页方式：${describeAction(this.controls.verifiedAdvance)}（${this.controls.verifiedAdvance.label || '可正常推进剧情'}）`);
    } else {
      lines.push('• 默认翻页建议：优先鼠标左键点击对话文本空白区（如 x=0.50, y=0.72，避开底栏 SKIP/AUTO/LOG/MENU 按钮）或按 Enter，切忌盲目按 Space！');
    }
    if (this.controls.badAdvanceKeys.size) {
      const badList = [...this.controls.badAdvanceKeys.entries()].map(([k, r]) => `${k}（${r}）`).join('；');
      lines.push(`• ⛔ 实测禁止用于翻页：${badList}`);
    }
    if (this.controls.keyMapNotes.length) {
      lines.push(`• 📘 已读到的游戏按键说明：${this.controls.keyMapNotes.slice(-4).join('；')}`);
    }
    return `[${this.memory.gameTitle} 操作键位画像]\n${lines.join('\n')}`;
  }

  getMemorySnapshot() {
    return {
      gameTitle: this.memory.gameTitle,
      recentChoices: this.memory.recentChoices.slice(-8),
      deadEnds: this.memory.deadEnds.slice(-6),
      plotBeats: this.memory.plotBeats.slice(-8),
      controls: {
        verifiedAdvance: this.controls.verifiedAdvance ? describeAction(this.controls.verifiedAdvance) : '',
        badAdvanceKeys: [...this.controls.badAdvanceKeys.entries()].map(([k, reason]) => ({ key: k, reason })),
        keyMapNotes: this.controls.keyMapNotes.slice(-4),
      },
    };
  }

  getStorySummaryForVoice() {
    const parts = [];
    if (this.memory.plotBeats.length) {
      parts.push(`• 近期剧情节点：${this.memory.plotBeats.slice(-5).map((x) => x.text).join(' → ')}`);
    }
    if (this.memory.recentChoices.length) {
      parts.push(`• 刚做过的关键抉择：${this.memory.recentChoices.slice(-4).map((x) => `选了「${x.label}」`).join('；')}`);
    }
    if (this.memory.deadEnds.length) {
      parts.push(`• 已踩过的死局/坏结局（回溯绝不重踩！）：${this.memory.deadEnds.slice(-4).map((x) => x.note).join('；')}`);
    }
    const ctrlText = this.getControlProfileText();
    if (!parts.length) return ctrlText;
    return `[${this.memory.gameTitle} 剧情账本]\n${parts.join('\n')}\n${ctrlText}`;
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

  _applyProbeFeedback(outcome, learnedControls, outcomeDetail = '') {
    let changed = false;
    const cleanCtrl = String(learnedControls || '').trim().slice(0, 80);
    if (cleanCtrl && !this.controls.keyMapNotes.includes(cleanCtrl)) {
      this.controls.keyMapNotes.push(cleanCtrl);
      if (this.controls.keyMapNotes.length > 6) this.controls.keyMapNotes.shift();
      this.log(`[fmv-reflex] 📘 学会按键说明: ${cleanCtrl}`);
      changed = true;
    }

    const probe = this.controls.lastProbe;
    if (!probe) return changed;
    // 只消费 12 秒内的最近一次操作反馈
    if (Date.now() - probe.sentAt > 12000) {
      this.controls.lastProbe = null;
      return changed;
    }

    const out = String(outcome || 'none').toLowerCase().trim();
    if (out === 'opened_menu' || out === 'wrong_ui') {
      const note = outcomeDetail || (out === 'opened_menu' ? '会弹出系统菜单，严禁用来推进对话' : '触发了无关界面，不可用来推进');
      this.controls.badAdvanceKeys.set(probe.sig, note);
      if (this.controls.verifiedAdvance && actionSig(this.controls.verifiedAdvance) === probe.sig) {
        this.controls.verifiedAdvance = null;
      }
      this.log(`[fmv-reflex] ⛔ 闭环反馈拉黑误触操作: ${probe.sig} -> ${note}`);
      changed = true;
    } else if (out === 'no_effect') {
      const n = (this.controls.noEffectCount.get(probe.sig) || 0) + 1;
      this.controls.noEffectCount.set(probe.sig, n);
      if (n >= 2 || probe.sig === 'key:space') {
        this.controls.badAdvanceKeys.set(probe.sig, '多次尝试无反应，已改用其他推进方式');
        if (this.controls.verifiedAdvance && actionSig(this.controls.verifiedAdvance) === probe.sig) {
          this.controls.verifiedAdvance = null;
        }
        this.log(`[fmv-reflex] ⛔ 闭环反馈拉黑无效操作: ${probe.sig} (连续 ${n} 次无效)`);
        changed = true;
      }
    } else if (out === 'ok') {
      this.controls.noEffectCount.delete(probe.sig);
      const isAdvanceLike = probe.kind === 'vn_next' || probe.kind === 'external';
      if (isAdvanceLike && !this.controls.badAdvanceKeys.has(probe.sig) && (probe.action === 'click' || probe.action === 'key')) {
        if (!this.controls.verifiedAdvance) {
          this.controls.verifiedAdvance = {
            action: probe.action,
            x: probe.x,
            y: probe.y,
            key: probe.key,
            label: probe.label || describeAction(probe),
          };
          this.log(`[fmv-reflex] ✅ 闭环确认有效翻页方式: ${describeAction(this.controls.verifiedAdvance)}`);
          changed = true;
        }
      }
    }
    this.controls.lastProbe = null;
    return changed;
  }

  /**
   * 扫描一帧带 10x10 隐形坐标刻度的画面，返回结构化极速决策与闭环键位学习结果
   */
  async inspectFrame(jpegBuf, {
    recentAudio = '',
    recentDanmaku = [],
    storyGoal = '',
    frameId = 0,
    screenStaticMs = 0,
    canAutoAdvance = false,
  } = {}) {
    if (this.busy || !Buffer.isBuffer(jpegBuf) || jpegBuf.length < 500) return null;
    const now = Date.now();
    if (now - this.lastClickAt < 1100) return null;

    this.busy = true;
    const t0 = Date.now();
    try {
      await this._ensureSession();
      const ledger = this.getStorySummaryForVoice();
      const dmStr = Array.isArray(recentDanmaku) && recentDanmaku.length
        ? `近期弹幕：${recentDanmaku.slice(-4).map((d) => `${d.uname}:${d.text}`).join(' | ')}`
        : '';
      const probe = this.controls.lastProbe && (now - this.controls.lastProbe.sentAt <= 12000)
        ? this.controls.lastProbe
        : null;
      const probeLine = probe
        ? `【上一步操控闭环核查】约 ${((now - probe.sentAt) / 1000).toFixed(1)} 秒前刚刚执行了「${probe.desc}」（目的：${probe.label || probe.kind}）。请观察当前画面判断它是否生效：若意外弹出了系统菜单/存档/设置/暂停弹窗，lastActionOutcome 必须填 "opened_menu" 并立刻给出 kind="dismiss_menu" 关闭它！若画面毫无变化填 "no_effect"；若正常翻页/点中填 "ok"！`
        : '';
      const staticLine = canAutoAdvance
        ? `【翻页节奏提示】画面已静止 ${(screenStaticMs / 1000).toFixed(1)} 秒且主播刚说完话：如果当前是文字冒险/视觉小说对话框正停着等玩家点击才能看下一句，请输出 kind="vn_next"，使用安全翻页方式（优先鼠标左键点对话框安全空白处，严禁点到底部 SKIP/AUTO/LOG/MENU 按钮，也绝不要用已被拉黑的按键）！`
        : '【播片/说话保护】主播正在说话或画面仍在播放中：普通剧情对话输出 kind="none"，但遇到限时选项/QTE/死局/意外弹出的菜单必须立刻出手处理！';

      const prompt = [
        `你是正在亲手玩互动剧情/视觉小说游戏（${this.memory.gameTitle}）的 AI 主播「小鲸鲸」的极速视觉操控大脑。`,
        '画面上已叠加青色 10×10 归一化坐标标尺（X 左0.0→右1.0，Y 上0.0→下1.0，每 0.1 一条虚线，深底数字标签正中心直接压在该虚线上）。请先看清按钮文字紧贴哪条水平/垂直虚线再读中心坐标：压在 0.8 虚线上就是 y=0.80，夹在 0.2 与 0.3 两条虚线正中间就是 y=0.25，严禁看错相邻一格！',
        ...(storyGoal ? [`本场目标：${storyGoal}`] : []),
        ...(ledger ? [ledger] : []),
        ...(probeLine ? [probeLine] : []),
        staticLine,
        ...(recentAudio ? [`最近配音台词：${recentAudio.slice(-140)}`] : []),
        ...(dmStr ? [dmStr] : []),
        `请只输出一个严格 JSON 对象（绝不输出任何多余文字）：
{
  "kind": "none" | "choice" | "qte" | "dead_end" | "dismiss_menu" | "advance" | "vn_next",
  "action": "click" | "right_click" | "rapid_click" | "mash" | "key",
  "x": 0.50,
  "y": 0.72,
  "key": "enter",
  "count": 6,
  "label": "所点按钮或动作简述(≤14字)",
  "options": ["选项1", "选项2"],
  "reason": "12字内说明理由",
  "deadEndNote": "仅 dead_end 填死因(≤20字)",
  "plotBeat": "仅发生重大新剧情转折时填1句(≤18字)，普通过渡留空",
  "lastActionOutcome": "none" | "ok" | "opened_menu" | "no_effect" | "wrong_ui",
  "learnedControls": "若画面正显示按键设置/操作指南/键位提示则摘记(≤40字)，否则空串",
  "detectedTitle": "仅主菜单/标题页看到真实游戏名时填，否则空串"
}
判定铁律：
1. 【优先收起误触菜单】如果当前画面被系统菜单/暂停菜单/右键菜单/设置弹窗挡住（尤其是刚按了空格弹出来的！），必须输出 kind="dismiss_menu"，用 action="right_click" (0.50,0.50) 或 action="key", key="escape" 或直接点击画面上可见的「返回/关闭/继续游戏」按钮收起菜单！
2. 【绝不盲按 Space 翻页】推进文字对话优先用左键 click 点击对话区空白处（避开底部 SKIP/AUTO/LOG/SAVE/LOAD/MENU 小按钮！）或 key="enter"，严禁使用【操作键位画像】里已被拉黑的按键！
3. 看到 2~5 个分支选项按钮时，kind="choice"，避开账本里已踩过的死局，精确读出所选按钮文字正中心的 (x, y)！
4. 看到 QTE 闪光圆环/连点提示时，kind="qte"，连点类用 action="rapid_click" (count=6)，按键类按画面提示键用 "mash" 或 "key"！
5. 看到“死神降临/坏结局/BAD END/重新选择/返回故事线/读档”时，kind="dead_end"，给出重选/读档按钮中心 (x, y)！
6. 看到主菜单/读档确认弹窗（「开始/阅读/载入/继续/确认/进入下一章」）时，kind="advance"，给出按钮正中心 (x, y)！
7. 若画面正显示按键设置/操作说明页，务必把核心键位写入 learnedControls（如 "左键/Enter推进，Space菜单，右键返回"），kind 保持 "none" 不要乱关！`,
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

      const detectedTitle = String(parsed.detectedTitle || '').trim().slice(0, 24);
      if (detectedTitle && this.memory.gameTitle === '当前剧情游戏') {
        this.memory.gameTitle = detectedTitle;
      }

      // 先处理上一步闭环反馈与按键学习
      const controlsUpdated = this._applyProbeFeedback(
        parsed.lastActionOutcome,
        parsed.learnedControls,
        parsed.reason || ''
      );

      const kind = String(parsed.kind).toLowerCase().trim();
      const plotBeat = String(parsed.plotBeat || '').trim().slice(0, 32);
      if (plotBeat && (!this.memory.plotBeats.length || this.memory.plotBeats[this.memory.plotBeats.length - 1].text !== plotBeat)) {
        this.memory.plotBeats.push({ text: plotBeat, ts: Date.now() });
        if (this.memory.plotBeats.length > 10) this.memory.plotBeats.shift();
      }

      if (kind === 'none') {
        return { kind: 'none', ms, plotBeat, controlsUpdated };
      }

      // 冷却与防误连点校验
      const afterNow = Date.now();
      const minGap = kind === 'qte' ? 1100 : (kind === 'dismiss_menu' ? 1400 : (kind === 'vn_next' ? 1800 : 2500));
      if (afterNow - this.lastClickAt < minGap) {
        return { kind: 'none', ms, throttled: true, controlsUpdated };
      }

      let action = ['click', 'right_click', 'rapid_click', 'mash', 'key'].includes(String(parsed.action || '').toLowerCase())
        ? String(parsed.action).toLowerCase()
        : 'click';
      let x = Number(parsed.x);
      let y = Number(parsed.y);
      let key = String(parsed.key || 'enter').toLowerCase().trim();
      let label = String(parsed.label || kind).trim().slice(0, 24);

      // 硬护栏：vn_next 绝不允许使用已被拉黑的翻页键（自动降级到已验证/左键安全区！）
      if (kind === 'vn_next') {
        if (!canAutoAdvance) return { kind: 'none', ms, controlsUpdated };
        const proposed = { action, x, y, key };
        if (this.isBlockedAdvanceCmd(proposed) || (action === 'key' && key === 'space')) {
          const fallback = this.getPreferredAdvanceCmd();
          action = fallback.action;
          x = fallback.x ?? 0.50;
          y = fallback.y ?? 0.72;
          key = fallback.key || 'enter';
          label = fallback.label || '左键推进对话';
          this.log(`[fmv-reflex] 🛡️ 已拦截不安全翻页指令，自动改用: ${describeAction(fallback)}`);
        }
      }

      const needsCoords = action === 'click' || action === 'rapid_click' || action === 'right_click';
      if (action === 'right_click' && (!Number.isFinite(x) || !Number.isFinite(y))) {
        x = 0.50; y = 0.50;
      }
      if (needsCoords && (!Number.isFinite(x) || !Number.isFinite(y) || x < 0.03 || x > 0.97 || y < 0.03 || y > 0.97)) {
        return null;
      }

      const sig = `${kind}:${action}:${label}:${needsCoords ? `${x.toFixed(1)},${y.toFixed(1)}` : key}`;
      if (kind !== 'qte' && kind !== 'vn_next' && sig === this.lastClickSig && afterNow - this.lastClickSigAt < 5500) {
        return { kind: 'none', ms, deduped: true, controlsUpdated };
      }

      this.lastClickAt = afterNow;
      this.lastClickSig = sig;
      this.lastClickSigAt = afterNow;

      const reason = String(parsed.reason || '').trim().slice(0, 40);
      const options = Array.isArray(parsed.options) ? parsed.options.slice(0, 5).map((o) => String(o).slice(0, 20)) : [];
      const deadEndNote = String(parsed.deadEndNote || '').trim().slice(0, 36);

      if (kind === 'choice' && label) {
        this.memory.recentChoices.push({ label, reason, ts: afterNow });
        if (this.memory.recentChoices.length > 10) this.memory.recentChoices.shift();
      } else if (kind === 'dead_end') {
        const lastCh = this.memory.recentChoices[this.memory.recentChoices.length - 1];
        const note = deadEndNote || (lastCh ? `选「${lastCh.label}」导致坏结局` : '触发坏结局');
        if (!this.memory.deadEnds.some((d) => d.note === note)) {
          this.memory.deadEnds.push({ note, ts: afterNow });
          if (this.memory.deadEnds.length > 8) this.memory.deadEnds.shift();
        }
      }

      // 登记本次操作进入闭环探针，下一帧验证是否成功/误弹菜单
      const cmdObj = { action, x: needsCoords ? Number(x.toFixed(3)) : undefined, y: needsCoords ? Number(y.toFixed(3)) : undefined, key };
      this.controls.lastProbe = {
        source: 'reflex',
        kind,
        ...cmdObj,
        sig: actionSig(cmdObj),
        desc: describeAction(cmdObj),
        label,
        sentAt: afterNow,
        frameId,
      };

      const result = {
        kind,
        action,
        x: cmdObj.x,
        y: cmdObj.y,
        key,
        count: Math.max(2, Math.min(10, Number(parsed.count || 6))),
        label,
        options,
        reason,
        deadEndNote,
        plotBeat,
        controlsUpdated,
        ms,
      };
      this.log(`[fmv-reflex] 🎯 ${ms}ms [${kind}] -> ${describeAction(cmdObj)} "${label}" | ${reason}`);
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
  }
}
