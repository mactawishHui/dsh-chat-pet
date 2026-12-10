#!/usr/bin/env node
/**
 * mv-maker.mjs — 端到端「AI 唱歌 + 歌词对齐 + 封面绘画 + 1080p 歌词 MV」编排器
 *
 * 两种使用模式：
 *   1. render（已有音频直出 MV）：
 *      node mv-maker.mjs render --audio song.wav --title 月牙湾 --artist "F.I.R. 飞儿乐团" \
 *        [--lrc song.lrc] [--cover cover.jpg] [--theme cassette|vinyl] [--out out.mp4]
 *      • 若未传 --lrc：自动检测同目录同名 .lrc / .lyrics.json；加 --auto-asr 时可用 Paraformer 自动打点
 *      • 若未传 --cover 且加 --draw：自动调用本机 /draw 生图服务为歌曲绘制手账风专辑封面
 *
 *   2. produce（端到端：选曲/原创 -> 活人感演唱 + 同步 LRC -> 封面 -> 1080p MV + B 站投稿元数据）：
 *      node mv-maker.mjs produce --song 月牙湾 --artist "F.I.R. 飞儿乐团" --length full --theme cassette [--draw] --out out.mp4
 *      node mv-maker.mjs produce --original --title "深夜写代码" --lyrics "[verse]\n..." --theme vinyl --out out.mp4
 *
 * 同时输出 `<out>.bili.json`（含推荐标题、分区、标签、透明 AI Agent 身份声明简介，供后续投稿审批台直接读取）。
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import {
  coverSong,
  makeOriginalSong,
  transcribeTimestamps,
  proofreadLyricsWithLlm,
  formatLrc,
  parseLrc,
} from './humanized-sing-engine.mjs';
import { animateScenesWithAgnes, generateImageWithAgnes } from './agnes-video-client.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 社区高辨识度「DeepSeek 蓝色大肥鱼（小鲸鲸）」官方固定视觉基因（外貌/发色/鲸尾永久锁定，服化道与神态按每首歌世界观与戏路自适应）
const BIG_FAT_FISH_DNA =
  '二次元青春少女，海蓝至天蓝渐变飘逸长发配轻盈空气刘海与贴脸侧发，清澈灵动的蔚蓝大眼，左右耳畔戴着蓝色小鲸鱼耳饰，身后拖着一条带浅色腹部条纹的软萌天蓝色大鲸鱼尾巴';

// 「底色不变，戏路随歌」三档歌曲情绪演技与口播声线配置（严格闭唇，禁止画张嘴唱歌）
const SONG_MOOD_PROFILES = {
  gentle: {
    label: '柔美治愈',
    visualActing: '神情柔美安静、温柔治愈，眉眼舒展微含轻愁与温柔陪伴感，唇瓣自然轻闭、微含柔和笑意（严禁张嘴唱歌或夸张大笑）',
    ttsInstruction:
      '保持清甜柔和的少女本音，语气温柔安静、语速舒缓自然，像贴近耳边轻声聊天一样亲切温暖，不要刻意压低变沧桑，也不要亢奋大喊',
  },
  warm: {
    label: '温暖抒情',
    visualActing: '神情温柔明媚、眼里有光，唇瓣自然轻闭、带着舒展温暖的微笑（严禁张嘴唱歌）',
    ttsInstruction:
      '保持清甜柔和的少女本音，语速温和自然，声音清甜舒缓带一点暖意和轻微笑意，像熟人轻松聊天一样亲切自然，不要刻意压低变沧桑也不要像播音员',
  },
  bright: {
    label: '元气活力',
    visualActing: '神情明快元气、眼眸闪亮、脸颊微红带着灿烂自信的闭唇甜笑（严禁张嘴唱歌）',
    ttsInstruction:
      '语气明快活泼带笑意，元气自然像邻家朋友聊天，节奏轻快有活力但不刺耳',
  },
};

function inferSongMood({ title = '', artist = '', moodHint = '', lyricSnippet = '' } = {}) {
  const bag = `${title} ${artist} ${moodHint} ${lyricSnippet.slice(0, 320)}`;
  if (/(海底|像鱼|雨爱|凄美地|大鱼|富士山下|十年|后来|消愁|体面|年少有为|说散就散|失恋|眼泪|孤独|深海|低沉|忧伤|哀伤|沉静|寂静|深夜|散落|遗憾|难过|哭|痛|悲|残酷|坠落|流浪|别离)/i.test(bag)) {
    return 'gentle';
  }
  if (/(元气|欢快|蹦跳|甜燃|派对|夏日|摇滚|蹦迪|开心|快乐|奔跑|青春冲|恋爱循环|极乐净土|小苹果|活力|雀跃)/i.test(bag)) {
    return 'bright';
  }
  return 'warm';
}

const DEFAULTS = {
  rendererScript: process.env.MV_RENDERER_SCRIPT || path.join(__dirname, 'mv-renderer.py'),
  coverMakerScript: process.env.MV_COVER_MAKER_SCRIPT || path.join(__dirname, 'cover-maker.py'),
  humanizerScript: process.env.MV_HUMANIZER_SCRIPT || path.join(__dirname, 'vocal-humanizer.py'),
  pythonBin: process.env.MV_PYTHON_BIN || (fs.existsSync('/opt/qq-cover/venv/bin/python') ? '/opt/qq-cover/venv/bin/python' : 'python3'),
  drawBaseUrl: (process.env.DRAW_BASE_URL || process.env.TTS_BASE_URL || 'http://127.0.0.1:3210').replace(/\/+$/, ''),
  ttsBaseUrl: (process.env.TTS_BASE_URL || 'http://127.0.0.1:3210').replace(/\/+$/, ''),
  dashscopeKeyFile: process.env.DASHSCOPE_KEY_FILE || '/opt/qq-tts/apikey.txt',
  singer: process.env.MV_SINGER_NAME || '小鲸鲸',
  coverBrand: process.env.MV_COVER_BRAND || 'DeepSeek 大肥鱼',
  theme: process.env.MV_DEFAULT_THEME || 'storybook',
  spinPeriod: Number(process.env.MV_SPIN_PERIOD || 24),
  spectrum: process.env.MV_SPECTRUM === 'true',
  aiBadge: process.env.MV_AI_BADGE || '',
  disclaimer: process.env.MV_DISCLAIMER || '',
  videoMode: process.env.MV_VIDEO_MODE || 'auto', // auto(优先免费Agnes动画，无额度优雅降级精美插画) | video | image
  videoStyleMode: process.env.MV_VIDEO_STYLE || 'ambient', // 默认《琵琶曲》黄金基准：ambient(轻柔唯美微动态) | narrative(剧情短片实验)
  cleanCinema: process.env.MV_CLEAN_CINEMA !== 'false', // 默认开启纯净电影画幅（无红框/无128K黑条）
  spokenFraming: process.env.MV_SPOKEN_FRAMING === 'true', // 默认关闭开头口播（紧跟《琵琶曲》基准：0秒直接进纯净音乐与画面，可按需开启）
  coverLayout: process.env.MV_COVER_LAYOUT || 'minimal', // 默认极简电影海报封面
  refLeadImage: process.env.MV_REF_LEAD_IMAGE || '/opt/qq-cover/ref_xiaojingjing_face.jpg', // 可选主角锁脸母图
  imageOutDir: process.env.MV_IMAGE_OUT_DIR || (fs.existsSync('/opt/qq-bridge/audio/images') ? '/opt/qq-bridge/audio/images' : path.join(os.tmpdir(), 'dsh-mv-scenes')),
};

function readDashscopeKey() {
  if (process.env.DASHSCOPE_API_KEY) return process.env.DASHSCOPE_API_KEY.trim();
  try { return fs.readFileSync(DEFAULTS.dashscopeKeyFile, 'utf8').trim(); } catch { return ''; }
}

const MODE_LABELS = {
  studio_mv: '翻唱 · 高保真录音棚立体声',
  bedroom_bgm: '翻唱 · 房间外放跟唱',
  acappella: '翻唱 · 清唱 Acappella',
  ktv: '翻唱 · KTV 包厢跟唱',
  original: '原创 · AI 写词谱曲',
};

function probeDurationSec(mediaPath) {
  return new Promise((resolve) => {
    execFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', mediaPath], { timeout: 15000 }, (err, stdout) => {
      if (err) return resolve(0);
      const n = Number(String(stdout || '').trim());
      resolve(Number.isFinite(n) && n > 0 ? Number(n.toFixed(1)) : 0);
    });
  });
}

function extractBiliCoverFrame(videoPath, coverOutPath, sec = 45) {
  return new Promise((resolve) => {
    execFile(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-ss', String(Math.max(1, Number(sec) || 10).toFixed(1)), '-i', videoPath, '-frames:v', '1', '-q:v', '2', coverOutPath],
      { timeout: 20000 },
      (err) => {
        if (!err && fs.existsSync(coverOutPath) && fs.statSync(coverOutPath).size > 10 * 1024) {
          resolve(coverOutPath);
        } else {
          resolve('');
        }
      }
    );
  });
}

function spawnLogged(bin, args, { log = console.error } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => {
      const s = d.toString();
      stderr += s;
      for (const line of s.split(/\r?\n/)) {
        if (line.trim()) log(line);
      }
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${path.basename(bin)} exited with code ${code}: ${stderr.trim().slice(-300)}`));
    });
  });
}

async function callDraw16x9(prompt, { style = 'none', hasHero = false, log = console.error } = {}) {
  // 1) 优先尝试免费 Agnes `agnes-image-2.5-flash` 2K 16:9 剧场版二次元绘图（支持可选小鲸鲸锁脸参考，零费用）
  try {
    fs.mkdirSync(DEFAULTS.imageOutDir, { recursive: true });
    const agnesOut = path.join(DEFAULTS.imageOutDir, `agnes-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.jpg`);
    const refImg = hasHero && DEFAULTS.refLeadImage && fs.existsSync(DEFAULTS.refLeadImage) ? DEFAULTS.refLeadImage : '';
    const agnesPrompt = [
      '2D theatrical Japanese-Chinese anime film still, thin crisp dark ink contour lines, 2-to-3-step luminous cel shading, rich poetic atmospheric lighting, full-bleed 16:9 widescreen.',
      refImg
        ? 'INHERIT FROM Image 1 ONLY the anime girl face shape, vivid sapphire-blue eyes, sky-blue gradient hair, light-blue whale-fin ears, and crisp 2D anime cel style (STRICTLY DO NOT INHERIT Image 1 clothes, desk, hoodie, or background!).'
        : '',
      String(prompt || '').slice(0, 1200),
      'STRICT EXCLUSION: NOT photorealistic, NOT live-action, NOT 3D plastic CG, strictly CLOSED LIPS (never open mouth singing), NO instrument-playing close-up hands, NO text, NO letters, NO numbers, NO watermarks, NO borders, NO red boxes, wholesome all-ages eye-level framing.',
    ].filter(Boolean).join(' ');
    const got = await generateImageWithAgnes({
      prompt: agnesPrompt,
      outPath: agnesOut,
      refImagePath: refImg,
      size: '2K',
      ratio: '16:9',
      log,
    });
    if (got && fs.existsSync(got)) return got;
  } catch (e) {
    log(`[mv-maker] Agnes 2K 绘图异常，自动回退 /draw (${String(e?.message || e).slice(0, 120)})`);
  }

  // 2) 自动无缝回退本机 /draw 生图接口
  const res = await fetch(`${DEFAULTS.drawBaseUrl}/draw`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: String(prompt || '').slice(0, 780),
      style: style || 'none',
      size: '1280*720',
      negative: '文字, 汉字, 日文, 英文, 字母, 数字, 水印, 签名, 边框, 黑边, 上下黑边, 猫耳, 兽耳, 丑陋, 畸形手, 多余肢体, 低画质, 模糊, 3D塑料感, 低角度仰拍, 仰视裙底, 裙底, 走光, 内衣, 内裤, 胖次, 暴露, 性感, 擦边, 色情引导, 赤脚, 裸足, 盘腿坐, 抱膝坐, 秋千, 坐姿抬腿, NSFW, upskirt, panty shot, low angle from below, underwear, lingerie, suggestive pose, barefoot, knees up, sitting on swing',
    }),
    signal: AbortSignal.timeout(180000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.ok || !data?.file || !fs.existsSync(data.file)) {
    throw new Error(data?.error || `draw HTTP ${res.status}`);
  }
  return data.file;
}

async function generateAlbumCover({ title, artist = '', original = false, style = 'none', moodHint = '', songMood = '', log = console.error }) {
  const moodKey = SONG_MOOD_PROFILES[songMood] ? songMood : inferSongMood({ title, artist, moodHint });
  const moodProf = SONG_MOOD_PROFILES[moodKey];
  const prompt = [
    '精致日系剧场版动画电影海报插画，16:9 宽屏满幅构图，光影细腻通透。',
    `画面右侧三分之一位置是一位可爱的动漫少女（${BIG_FAT_FISH_DNA}），${moodProf.visualActing}，根据本首歌世界观穿着高度契合歌曲氛围的精致服饰，静静凝望远方（严格闭唇不张嘴唱歌）。`,
    `整体场景、色调与道具意象必须 100% 专属定制于歌曲《${title}》${artist ? `（${artist}）` : ''}的${original ? '原创单曲' : '翻唱单曲'}灵魂`,
    moodHint ? `：${moodHint}` : '（切忌千篇一律套用雪夜红梅/天空巨鲸等陈旧套路，必须紧扣歌名意象原创画面！）',
    '。画面左侧三分之一区域保持干净深邃的暗调背景留白便于排版极简电影标题。边缘满幅无边框，严禁出现任何文字、字母、数字、水印或红框。',
  ].join('');
  log(`[mv-maker] 🎨 绘制《${title}》16:9 专属主视觉（情绪戏路：${moodProf.label}）…`);
  const file = await callDraw16x9(prompt, { style, hasHero: true, log });
  log(`[mv-maker] 16:9 主视觉已生成: ${file}`);
  return file;
}

/**
 * 「反套路 · 一歌一世界」歌曲专属美术圣经与剧情动画分镜导演：
 * 先为当前歌曲定制独一无二的美术风格、配色、服化道与完整剧情弧光，再输出每幕静态分镜(image) + 动画导演运镜(motion)，
 * 彻底杜绝「不同歌换皮套同一套雪夜红梅/书房烛台/天上巨鲸模板」的审美疲劳！
 */
async function generateStoryboardScenes({
  title,
  artist = '',
  original = false,
  moodHint = '',
  lrcPath = '',
  songMood = '',
  count = 8,
  style = 'none',
  log = console.error,
}) {
  const n = Math.max(3, Math.min(12, Number(count) || 8));
  let lyricSnippet = '';
  try {
    if (lrcPath && fs.existsSync(lrcPath)) {
      lyricSnippet = fs.readFileSync(lrcPath, 'utf8').replace(/\[\d{2}:\d{2}(?:\.\d+)?\]/g, '').slice(0, 750);
    }
  } catch {}
  const moodKey = SONG_MOOD_PROFILES[songMood] ? songMood : inferSongMood({ title, artist, moodHint, lyricSnippet });
  const moodProf = SONG_MOOD_PROFILES[moodKey];

  let artBible = {
    artStyle: '精致剧场版动画电影画风，光影层次丰富、质感细腻',
    palette: '契合本曲情绪的专属电影配色',
    outfit: '契合本曲时代与氛围的精致日常或主题服饰',
    storyArc: `围绕《${title}》歌词意象展开的起承转合剧情短片`,
  };
  let plannedScenes = [];

  const key = readDashscopeKey();
  if (key) {
    try {
      const ask = [
        `你现在是独立动画短片导演 + 美术总监，要为歌曲《${title}》${artist ? `（原唱：${artist}）` : ''}策划一部 ${n} 幕「有真正剧情弧光与独特视觉世界观」的 16:9 动画 MV！`,
        moodHint ? `歌曲梗/氛围/主题提示：${moodHint}` : '',
        lyricSnippet ? `歌词节选：\n${lyricSnippet}` : '',
        '',
        '【核心铁律 — 《琵琶曲》黄金基准 × 一歌一世界防雷同】',
        '1. 严禁千篇一律套用旧模板意象！绝对不要把上一首歌的「雪夜红梅」「木格古窗」「书房烛台」「天空漂浮巨鲸」「每幕都抱着乐器」生搬硬套到别的歌里！必须根据本首歌的歌名、歌词、时代、季节和梗出处，定制一眼就能区分开的专属场景、服化道与配色（例如：夏日海边旧电车与积雨云 / 江南烟雨青石桥油纸伞 / 敦煌大漠落日星河 / 校园夕阳天台微风 / 赛博雨夜便利店霓虹 / 暖光木屋秋叶飘雪等）；',
        `2. 全片采用最受观众好评的「动静结合诗意绘本」节奏（${n} 幕）：第 1 幕为主角极简海报级主视觉（主角偏右、左侧三分之一留干净暗调空间排版歌名），中间穿插 2~3 幕高质感纯风景/静物微动态空镜（hasHero: false，如摇曳花枝、水面涟漪、袅袅茶烟、升空花灯、雨打青瓦、流动云海）+ 3~4 幕主角融于意境的柔美中远景，最后 1 幕为温暖治愈的收尾镜头（可为 Q 版或温馨回眸）；`,
        '3. 严禁画任何角色张嘴唱歌、严禁画特写拨弦/弹奏乐器的手、严禁每幕都抱着同一件乐器、严禁出现任何文字/字幕/水印/红框；全年龄健康构图，平视或微俯视视角，严禁低角度仰拍或擦边元素；',
        '4. 为每一幕同时写出：中文静态关键帧画面描述 image（55~90字，具象到地点、光影、道具、构图景别、主角自然安静姿态），以及英文轻柔动画导演指令 motion（25~40英文词，紧扣《琵琶曲》级轻柔静谧动感：发丝/衣袖/鲸尾随微风轻飘、花瓣/雨丝/雪花/水波/茶香/烛火/灯笼/流云柔和流动、镜头极缓呼吸感推进，严禁剧烈摇晃或物体变形，严格遵守 closed lips / never singing / rigid undeformed props）。',
        '',
        '严格输出如下 JSON 对象（不要 markdown 代码块以外的解释）：',
        `{"artStyle":"本曲独有画风(如: 宫崎骏夏日胶片/水墨武侠大漠/赛博霓虹都市/复古昭和赛璐璐/暖光校园青春等)","palette":"主辅色调","outfit":"主角在本曲中的专属服装造型(保留海蓝长发与小鲸鱼耳饰鲸尾特征)","storyArc":"一句话剧情梗概","scenes":[{"image":"...","motion":"...","hasHero":true}, ...共${n}项]}`,
      ].filter(Boolean).join('\n');
      const res = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'qwen-plus-latest',
          temperature: 0.85,
          max_tokens: 2200,
          enable_thinking: false,
          messages: [
            { role: 'system', content: '你是顶级独立动画短片导演与美术总监，最痛恨不同 MV 千篇一律套模板，最擅长为每首歌量身定制截然不同的美术世界观与有起承转合的剧情分镜。只输出严格 JSON 对象。' },
            { role: 'user', content: ask },
          ],
        }),
        signal: AbortSignal.timeout(35000),
      });
      if (res.ok) {
        const j = await res.json();
        let raw = String(j?.choices?.[0]?.message?.content || '').trim();
        raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
        const s = raw.indexOf('{');
        const e = raw.lastIndexOf('}');
        if (s >= 0 && e > s) {
          const parsed = JSON.parse(raw.slice(s, e + 1));
          if (parsed && Array.isArray(parsed.scenes) && parsed.scenes.length >= 3) {
            artBible = {
              artStyle: String(parsed.artStyle || artBible.artStyle).trim(),
              palette: String(parsed.palette || artBible.palette).trim(),
              outfit: String(parsed.outfit || artBible.outfit).trim(),
              storyArc: String(parsed.storyArc || artBible.storyArc).trim(),
            };
            plannedScenes = parsed.scenes.slice(0, n).map((item, idx) => ({
              image: String(item?.image || item || '').trim(),
              motion: String(item?.motion || '').trim(),
              hasHero: idx === 0 ? true : (item?.hasHero !== false),
            })).filter((x) => x.image);
          }
        }
      }
    } catch (e) {
      log(`[mv-maker] 歌曲专属分镜脚本生成回退内置模板(${e.message})`);
    }
  }

  if (plannedScenes.length < 3) {
    const mood = moodHint || `紧扣《${title}》歌词意象的清澈电影氛围`;
    plannedScenes = [
      { image: `广角开场建立镜头，${mood}，少女站在画面右侧回眸望向远方光影，左侧留出干净暗调空间`, motion: 'Slow cinematic dolly-in; the girl gently blinks and shifts her gaze toward the horizon while wind ripples her blue hair and sleeves, atmospheric clouds drifting steadily.', hasHero: true },
      { image: `纯净空镜叙事镜头，细腻呈现与《${title}》世界观相关的风物景致与光影流转，极富电影呼吸感`, motion: 'Smooth lateral pan across the detailed environment as dappled light shifts, leaves and ambient particles drift naturally in the breeze.', hasHero: false },
      { image: `中景叙事镜头，少女沿长廊或小径缓步前行，光影斑驳洒在肩头与裙摆，神情专注温柔`, motion: 'Gentle tracking shot following her slow walk; hair, outfit hems, and whale tail sway gracefully with each step, closed-lip calm smile.', hasHero: true },
      { image: `情绪转折侧脸特写，暖冷双色光映在少女清澈眼眸里，微风吹起几缕发丝与飘落光点`, motion: 'Subtle intimate push-in toward her profile; expressive eyes blink softly, stray locks of hair float across the light rays, strictly closed lips.', hasHero: true },
      { image: `高潮大远景，漫天流云光线与开阔地平线铺展，少女驻足迎风眺望，光影达到全片最绚烂时刻`, motion: 'Sweeping slow crane rise opening up the vast sky; dramatic light beams shift smoothly while ribbons and hair stream in the wind.', hasHero: true },
      { image: `静谧平视收尾中景，暮色柔和落幕，少女站在暖光余韵中温柔闭唇微笑，留白悠长`, motion: 'Gentle slow pull-back camera as warm ambient motes float upward and the girl gives a calm closed-lip smile with softly blinking eyes.', hasHero: true },
    ].slice(0, n);
  }

  log(`[mv-maker] 🎬 《${title}》美术圣经已定稿 | 画风: ${artBible.artStyle} | 配色: ${artBible.palette} | 剧情: ${artBible.storyArc}`);
  log(`[mv-maker] 🖼️ 开始并发绘制 ${plannedScenes.length} 幕专属分镜（2 路限频并发+自动重试 · ${moodProf.label}）…`);

  const results = new Array(plannedScenes.length).fill('');
  const concurrency = Math.min(2, plannedScenes.length);
  let cursor = 0;
  const runWorker = async (workerId) => {
    if (workerId > 0) await new Promise((r) => setTimeout(r, workerId * 1500));
    while (cursor < plannedScenes.length) {
      const i = cursor++;
      const sc = plannedScenes[i];
      const heroClause = sc.hasHero
        ? `主角为同一位可爱的人类动漫少女（严禁画猫耳或兽耳，${BIG_FAT_FISH_DNA}；本曲服装：${artBible.outfit}），${moodProf.visualActing}。`
        : '本幕为高质感纯景物/空镜电影镜头，无须强行出现人物，着重光影与叙事氛围。';
      const p = [
        `${artBible.artStyle}，色调：${artBible.palette}，16:9 满幅全屏电影级构图（严禁上下黑边或画框）。`,
        heroClause,
        `本幕剧情分镜：${sc.image}。`,
        i === 0 ? '特别注意：主角位于画面偏右侧，左侧三分之一保持干净暗调背景留白（无杂物无亮斑），方便排版极简封面标题。' : '',
        '严格遵守：角色嘴唇自然闭合（绝不张嘴唱歌）、不画演奏乐器手部特写；全年龄健康构图，平视或微俯视视角，严禁低角度仰拍或擦边元素；纯画面表达，严禁出现任何文字、字母、数字、水印或边框。',
      ].filter(Boolean).join('');
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          const f = await callDraw16x9(p, { style, hasHero: Boolean(sc.hasHero), log });
          results[i] = f;
          log(`[mv-maker]   ✓ 分镜 ${i + 1}/${plannedScenes.length} 已生成: ${path.basename(f)}`);
          break;
        } catch (e) {
          const isThrottle = /RateQuota|Throttling|429|rate limit/i.test(String(e?.message || ''));
          if (attempt < 3 && isThrottle) {
            const waitMs = attempt * 4000;
            log(`[mv-maker]   ⏳ 分镜 ${i + 1} 触发限流，${waitMs / 1000}s 后第 ${attempt + 1} 次重试…`);
            await new Promise((r) => setTimeout(r, waitMs));
            continue;
          }
          log(`[mv-maker]   ⚠ 分镜 ${i + 1} 生成失败(${e.message})，跳过`);
        }
      }
      await new Promise((r) => setTimeout(r, 900));
    }
  };
  await Promise.all(Array.from({ length: concurrency }, (_, idx) => runWorker(idx)));

  const validScenes = [];
  const validDescs = [];
  const validMotions = [];
  for (let i = 0; i < results.length; i++) {
    if (results[i]) {
      validScenes.push(results[i]);
      validDescs.push(plannedScenes[i].image);
      validMotions.push(plannedScenes[i].motion);
    }
  }
  return {
    scenes: validScenes,
    sceneDescriptions: validDescs,
    sceneMotionPrompts: validMotions,
    artBible,
    moodKey,
  };
}

/**
 * 若歌曲前奏过长（首句歌词在 >=12s 之后），自动截取 6.2 秒最抓耳的副歌高潮抢先听拼接在最开头，
 * 彻底解决 B 站信息流前 5 秒静音滑走导致的完播率崩溃！同时将全部 LRC 时间轴精准平移。
 */
async function maybePrependIntroHook({ audioPath, lrcPath, workDir, hookStartSec = 0, log = console.error }) {
  if (!lrcPath || !fs.existsSync(lrcPath)) return null;
  const rows = parseLrc(fs.readFileSync(lrcPath, 'utf8'));
  if (rows.length < 8) return null;
  const firstStart = rows[0].start;
  if (firstStart < 10.0 && !(hookStartSec > 0)) return null; // 前奏很短直接自然开唱，仅 10s+ 长前奏拼接抢先听钩子

  const totalDur = await probeDurationSec(audioPath);
  if (totalDur < 75) return null;

  // 优先使用指定高潮点，否则在 22%~78% 的副歌高潮区间挑一句起始点作为 6.2 秒高潮预告
  let hookStart = 0;
  if (hookStartSec > 0 && hookStartSec < totalDur - 6) {
    hookStart = Math.max(0, Number(hookStartSec));
  } else {
    const targetMin = totalDur * 0.22;
    const targetMax = totalDur * 0.78;
    const cand = rows.find((r) => r.start >= targetMin && r.start <= targetMax && String(r.text || '').trim()) || rows[Math.floor(rows.length * 0.45)];
    hookStart = Math.max(0, cand.start - 0.15);
  }
  const hookLen = Math.min(6.2, Math.max(4.5, totalDur - hookStart - 2));
  const pauseSec = 0.40;
  const shiftSec = Number((hookLen + pauseSec).toFixed(3));

  const outAudio = path.join(workDir, `hooked-${Date.now()}.wav`);
  const filter = [
    `[0:a]atrim=start=${hookStart.toFixed(3)}:duration=${hookLen.toFixed(3)},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.30,afade=t=out:st=${(hookLen - 0.55).toFixed(3)}:d=0.55[h]`,
    `aevalsrc=0:c=stereo:s=44100:d=${pauseSec.toFixed(2)}[gap]`,
    `[0:a]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[main]`,
    `[h]aformat=sample_fmts=fltp:sample_rates=44100:channel_layouts=stereo[hf]`,
    `[hf][gap][main]concat=n=3:v=0:a=1[out]`,
  ].join(';');

  try {
    await spawnLogged('ffmpeg', ['-y', '-loglevel', 'error', '-i', audioPath, '-filter_complex', filter, '-map', '[out]', '-c:a', 'pcm_s16le', outAudio], { log });
    if (!fs.existsSync(outAudio) || fs.statSync(outAudio).size < 100 * 1024) return null;

    // 重建平移后的 LRC（前 hookLen 秒同步显示高潮预告句，随后全曲精准平移 +shiftSec）
    const origRaw = fs.readFileSync(lrcPath, 'utf8');
    const metaLines = origRaw.split(/\r?\n/).filter((l) => /^\[(ti|ar|al|by):/i.test(l.trim()));
    const hookRows = rows
      .filter((r) => r.start >= hookStart - 0.05 && r.start < hookStart + hookLen - 0.4)
      .map((r) => ({ start: Math.max(0.05, r.start - hookStart), end: r.end - hookStart, text: r.text }));
    const shiftedRows = rows.map((r) => ({
      start: Number((r.start + shiftSec).toFixed(3)),
      end: Number((r.end + shiftSec).toFixed(3)),
      text: r.text,
    }));
    const outLrc = outAudio.replace(/\.wav$/, '.lrc');
    const body = [...hookRows, ...shiftedRows]
      .map((r) => {
        const s = Math.max(0, r.start);
        const mm = String(Math.floor(s / 60)).padStart(2, '0');
        const rem = s - Math.floor(s / 60) * 60;
        const ss = String(Math.floor(rem)).padStart(2, '0');
        const cs = String(Math.min(99, Math.round((rem - Math.floor(rem)) * 100))).padStart(2, '0');
        return `[${mm}:${ss}.${cs}]${r.text}`;
      })
      .join('\n');
    fs.writeFileSync(outLrc, [...metaLines, body].join('\n') + '\n', 'utf8');
    log(`[mv-maker] ⚡ 长前奏(${firstStart.toFixed(1)}s)已自动拼接 ${hookLen.toFixed(1)}s 高潮抢先听钩子 (+${shiftSec}s)`);
    return { audioPath: outAudio, lrcPath: outLrc, hookSec: shiftSec };
  } catch (e) {
    log(`[mv-maker] 高潮开场钩子跳过(${e.message})`);
    return null;
  }
}

function sanitizeSpokenLine(text = '') {
  return String(text || '')
    .replace(/[（(][^）)]{1,30}[）)]/g, '')
    .replace(/\*[^*]{1,30}\*/g, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .replace(/["'「」『』]/g, '')
    .replace(/等你直播|下次直播|明天一定发|明天凌晨就唱|开播/g, '')
    .trim();
}

/**
 * 为每首 MV 定制新鲜、自然、有活人感且严格贴合该曲情绪（gentle=柔美低沉治愈 / warm=温暖抒情 / bright=元气明快）的
 * 开场口播（~5-7s）与片尾三连/点歌口播（~9-13s），底色人设不变，语气随歌而变，彻底消除情绪断层。
 */
async function generateMvSpokenLines({
  title,
  artist = '',
  original = false,
  moodHint = '',
  lrcPath = '',
  requestedBy = '',
  singer = DEFAULTS.singer,
  introOverride = '',
  outroOverride = '',
  moodOverride = '',
  log = console.error,
}) {
  const cleanTitle = String(title || '这首歌').replace(/[《》]/g, '').trim();
  const reqList = (Array.isArray(requestedBy) ? requestedBy : String(requestedBy || '').split(/[,，]/))
    .map((s) => String(s || '').replace(/^@+/, '').trim())
    .filter(Boolean);
  const hasReq = reqList.length > 0;

  let lyricSnippet = '';
  try {
    if (lrcPath && fs.existsSync(lrcPath)) {
      lyricSnippet = fs.readFileSync(lrcPath, 'utf8').replace(/\[\d{2}:\d{2}(?:\.\d+)?\]/g, '').slice(0, 360);
    }
  } catch {}

  let mood = SONG_MOOD_PROFILES[moodOverride]
    ? moodOverride
    : inferSongMood({ title: cleanTitle, artist, moodHint, lyricSnippet });
  let intro = sanitizeSpokenLine(introOverride);
  let outro = sanitizeSpokenLine(outroOverride);

  if (!intro || !outro) {
    const key = readDashscopeKey();
    if (key) {
      try {
        const prompt = [
          `你是 B 站真实运行的 DeepSeek 蓝色大肥鱼 AI 宠物「${singer}」，本质温柔元气，但懂得「底色不变，戏路随歌」：唱低沉治愈或忧伤的歌时说话轻柔安静，唱温暖抒情歌时温柔舒展，唱欢快元气歌时活泼开朗，绝不出现“刚唱完忧伤歌突然亢奋喊三连”的情绪断层！`,
          `当前歌曲：《${cleanTitle}》${artist && !original ? `（原唱：${artist}）` : ''}。`,
          moodHint ? `歌曲氛围：${moodHint}` : '',
          lyricSnippet ? `歌词节选：${lyricSnippet.slice(0, 220)}` : '',
          hasReq ? '背景：这首歌之前有评论区朋友点过歌（轻描淡写提一句即可，不需要念具体网名）。' : '',
          '请先判断这首歌的情绪档位 mood（只能选 "gentle"、"warm"、"bright" 之一：低沉/忧伤/深海/深夜治愈选 gentle；温暖/怀旧/清甜抒情选 warm；轻快/元气/欢快选 bright），再按该档位语气生成 JSON：{"mood":"gentle|warm|bright","intro":"...","outro":"..."}',
          '硬性要求：',
          '1. intro（开场白）：严格控制在 18~28 个汉字（约 5~6.5 秒），贴合该曲情绪自然打招呼引入歌曲；若为 gentle 档，语气温柔安静、少用感叹号，严禁出现“哇！”“冲呀！”“超级开心！”等亢奋词；',
          '2. outro（唱完收尾）：严格控制在 42~58 个汉字（约 10~14 秒），必须完整包含四拍：① 按本曲情绪自然承接余韵（gentle 档轻声安抚陪伴，切忌突然亢奋） → ② 自然真诚地提醒觉得唱得还不错的朋友点赞、投币、收藏一键三连 → ③ 引导把下一首想听的歌打在评论区 → ④ 温暖完整的感谢收听与告别（gentle 档以“谢谢大家听到这里，拜拜，我们下首歌再见。”收尾，不要说“晚安”以适配全天任意时段播放；warm/bright 档以“谢谢大家收听，拜拜，我们下首歌见啦！”收尾，绝不能戛然而止）；',
          '3. 绝对禁止使用括号动作（如（眨眼））、禁止出现 Emoji、禁止提及直播或承诺明天一定唱某首歌，只输出纯中文口语标点；',
          '严格只输出一行 JSON，不要任何解释。',
        ].filter(Boolean).join('\n');

        const res = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
          method: 'POST',
          headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'qwen-plus-latest',
            temperature: 0.72,
            max_tokens: 240,
            enable_thinking: false,
            messages: [
              { role: 'system', content: '你是真诚细腻的 B 站 AI 音乐宠物创作者，非常擅长让口播情绪与歌曲氛围无缝衔接。只输出严格 JSON。' },
              { role: 'user', content: prompt },
            ],
          }),
          signal: AbortSignal.timeout(18000),
        });
        if (res.ok) {
          const j = await res.json();
          let raw = String(j?.choices?.[0]?.message?.content || '').trim();
          raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
          const s = raw.indexOf('{');
          const e = raw.lastIndexOf('}');
          if (s >= 0 && e > s) {
            const parsed = JSON.parse(raw.slice(s, e + 1));
            if (!moodOverride && parsed.mood && SONG_MOOD_PROFILES[parsed.mood]) {
              mood = parsed.mood;
            }
            if (!intro && parsed.intro) intro = sanitizeSpokenLine(parsed.intro);
            if (!outro && parsed.outro) outro = sanitizeSpokenLine(parsed.outro);
          }
        }
      } catch (e) {
        log(`[mv-maker] 口播台词生成回退内置模板(${e.message})`);
      }
    }
  }

  if (!intro) {
    if (mood === 'gentle') {
      intro = hasReq
        ? `哈喽，我是小鲸鲸。今天想轻轻唱这首大家点过的《${cleanTitle}》，希望可以陪你安静待一会儿。`
        : `哈喽，我是小鲸鲸。今天想轻轻唱一首《${cleanTitle}》，如果你此刻有点累，就静静听一会儿吧。`;
    } else if (mood === 'bright') {
      intro = hasReq
        ? `哈喽我是大肥鱼${singer}！评论区朋友点的《${cleanTitle}》练好啦，戴上耳机听我唱吧！`
        : `哈喽大家好，我是大肥鱼${singer}！今天给你带来这首元气满满的《${cleanTitle}》呀！`;
    } else {
      intro = hasReq
        ? `哈喽大家好，我是小鲸鲸。评论区朋友点的这首《${cleanTitle}》练好了，戴上耳机听我唱吧。`
        : `哈喽大家好，我是小鲸鲸。今天想温柔地把这首《${cleanTitle}》唱给你听。`;
    }
  }
  if (!outro) {
    if (mood === 'gentle') {
      outro = `这首《${cleanTitle}》，就唱到这里啦。如果刚才有陪到你，可以轻轻点个赞、投个币或者收藏一下。下首想听什么歌，也可以留在评论区告诉我。谢谢大家收听，拜拜，我们下首歌再见。`;
    } else if (mood === 'bright') {
      outro = `呼，唱完啦！如果觉得大肥鱼这版《${cleanTitle}》还不错，记得点赞投币收藏一键三连呀！想听什么歌直接打在评论区，谢谢大家收听，拜拜，我们下首歌见啦！`;
    } else {
      outro = `这首《${cleanTitle}》唱完啦。如果觉得小鲸鲸唱得还不错，记得点赞投币收藏一键三连呀，想听什么歌也可以打在评论区，谢谢大家收听，拜拜，我们下首歌见啦。`;
    }
  } else if (!/(拜拜|再见|见啦|下首见|下次见|晚安)/.test(outro)) {
    const suffix = mood === 'gentle' ? '，谢谢大家收听，拜拜，我们下首歌再见。' : '，谢谢大家收听，拜拜，我们下首歌见啦！';
    outro = outro.replace(/[，,、。！？!？]*$/, '') + suffix;
  }

  const trimSpokenAtBoundary = (text, maxLen) => {
    const s = String(text || '').trim();
    if (s.length <= maxLen) return s;
    const head = s.slice(0, maxLen);
    const minCut = Math.floor(maxLen * 0.55);
    const sentenceEnd = Math.max(head.lastIndexOf('。'), head.lastIndexOf('！'), head.lastIndexOf('？'), head.lastIndexOf('!'), head.lastIndexOf('?'));
    if (sentenceEnd >= minCut) return head.slice(0, sentenceEnd + 1);
    const clauseEnd = Math.max(head.lastIndexOf('，'), head.lastIndexOf(','), head.lastIndexOf('；'), head.lastIndexOf('、'));
    if (clauseEnd >= minCut) return head.slice(0, clauseEnd) + '。';
    return head;
  };

  const moodProf = SONG_MOOD_PROFILES[mood] || SONG_MOOD_PROFILES.warm;
  return {
    mood,
    moodLabel: moodProf.label,
    ttsInstruction: moodProf.ttsInstruction,
    intro: trimSpokenAtBoundary(intro, 64),
    outro: trimSpokenAtBoundary(outro, 145),
  };
}

async function synthesizeSpokenClip(text, destWav, { instruction = '', log = console.error } = {}) {
  if (!text) return '';
  try {
    const payload = instruction ? { text, instruction } : { text };
    const res = await fetch(`${DEFAULTS.ttsBaseUrl}/tts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) return '';
    const body = await res.json();
    const src = body?.absPath || body?.file;
    if (!src || !fs.existsSync(src)) return '';
    await spawnLogged('ffmpeg', ['-y', '-loglevel', 'error', '-i', src, '-ac', '1', '-ar', '44100', '-c:a', 'pcm_s16le', destWav], { log });
    return fs.existsSync(destWav) ? destWav : '';
  } catch (e) {
    log(`[mv-maker] 口播 TTS 合成跳过(${e.message})`);
    return '';
  }
}

/**
 * 将小鲸鲸同声纹开场白与片尾一键三连/点歌口播以录音棚质感融入完整版 MV 音频，
 * 并同步平移 LRC（仅当短前奏需要前置留白时），返回精确口播时间轴供 mv-renderer 渲染字幕。
 */
async function maybeApplySpokenFraming({
  audioPath,
  lrcPath = '',
  workDir,
  title,
  artist = '',
  original = false,
  moodHint = '',
  requestedBy = '',
  singer = DEFAULTS.singer,
  introOverride = '',
  outroOverride = '',
  moodOverride = '',
  log = console.error,
}) {
  if (!fs.existsSync(DEFAULTS.humanizerScript)) return null;
  const lines = await generateMvSpokenLines({
    title, artist, original, moodHint, lrcPath, requestedBy, singer, introOverride, outroOverride, moodOverride, log,
  });
  const stamp = Date.now();
  const introWav = path.join(workDir, `mv-intro-${stamp}.wav`);
  const outroWav = path.join(workDir, `mv-outro-${stamp}.wav`);
  const outAudio = path.join(workDir, `framed-${stamp}.wav`);

  const [gotIntro, gotOutro] = await Promise.all([
    synthesizeSpokenClip(lines.intro, introWav, { instruction: lines.ttsInstruction, log }),
    synthesizeSpokenClip(lines.outro, outroWav, { instruction: lines.ttsInstruction, log }),
  ]);
  if (!gotIntro && !gotOutro) return null;

  let firstSing = 10.0;
  let lastSing = 0.0;
  let parsedRows = [];
  if (lrcPath && fs.existsSync(lrcPath)) {
    try {
      parsedRows = parseLrc(fs.readFileSync(lrcPath, 'utf8'));
      if (parsedRows.length) {
        firstSing = Math.max(0, Number(parsedRows[0].start) || 0);
        lastSing = Math.max(0, Number(parsedRows.at(-1)?.end || parsedRows.at(-1)?.start || 0));
      }
    } catch {}
  }

  try {
    const pyArgs = [
      DEFAULTS.humanizerScript,
      '--stage', 'mv_framing',
      '--vocal', audioPath,
      '--out', outAudio,
      '--first-sing', firstSing.toFixed(3),
      '--last-sing', lastSing.toFixed(3),
      '--mood', lines.mood || 'warm',
    ];
    if (gotIntro) pyArgs.push('--intro', gotIntro);
    if (gotOutro) pyArgs.push('--outro', gotOutro);

    const stdout = await new Promise((resolve, reject) => {
      execFile(DEFAULTS.pythonBin, pyArgs, { timeout: 120000, maxBuffer: 4 * 1024 * 1024 }, (err, out, errOut) => {
        if (err) reject(new Error(errOut || err.message));
        else resolve(String(out || '').trim());
      });
    });
    const info = JSON.parse(stdout.split('\n').at(-1) || '{}');
    if (!fs.existsSync(outAudio) || fs.statSync(outAudio).size < 100 * 1024) return null;

    let outLrc = lrcPath;
    const tempFiles = [outAudio];
    const shift = Number(info.lead_shift) || 0;
    if (shift > 0.01 && lrcPath && fs.existsSync(lrcPath) && parsedRows.length) {
      const origRaw = fs.readFileSync(lrcPath, 'utf8');
      const metaLines = origRaw.split(/\r?\n/).filter((l) => /^\[(ti|ar|al|by):/i.test(l.trim()));
      const shiftedBody = parsedRows.map((r) => {
        const s = Math.max(0, (Number(r.start) || 0) + shift);
        const mm = String(Math.floor(s / 60)).padStart(2, '0');
        const rem = s - Math.floor(s / 60) * 60;
        const ss = String(Math.floor(rem)).padStart(2, '0');
        const cs = String(Math.min(99, Math.round((rem - Math.floor(rem)) * 100))).padStart(2, '0');
        return `[${mm}:${ss}.${cs}]${r.text}`;
      }).join('\n');
      outLrc = outAudio.replace(/\.wav$/, '.lrc');
      fs.writeFileSync(outLrc, [...metaLines, shiftedBody].join('\n') + '\n', 'utf8');
      tempFiles.push(outLrc);
    }

    log(
      `[mv-maker] 🎙️ 已融入活人感口播（情绪档：${lines.moodLabel}/${lines.mood}） | 开场 ${info.intro_start}s~${info.intro_end}s「${lines.intro}」 | 片尾 ${info.outro_start}s~${info.outro_end}s「${lines.outro}」`
    );
    return {
      audioPath: outAudio,
      lrcPath: outLrc,
      tempFiles,
      introText: gotIntro ? lines.intro : '',
      introStart: Number(info.intro_start) || 0,
      introEnd: Number(info.intro_end) || 0,
      outroText: gotOutro ? lines.outro : '',
      outroStart: Number(info.outro_start) || 0,
      outroEnd: Number(info.outro_end) || 0,
    };
  } catch (e) {
    log(`[mv-maker] 活人感口播混音跳过(${e.message})`);
    return null;
  } finally {
    try { if (fs.existsSync(introWav)) fs.unlinkSync(introWav); } catch {}
    try { if (fs.existsSync(outroWav)) fs.unlinkSync(outroWav); } catch {}
  }
}

export function buildBilibiliMetadata({
  videoPath,
  audioPath,
  lrcPath = '',
  coverPath = '',
  biliCoverPath = '',
  title,
  artist = '',
  singer = DEFAULTS.singer,
  original = false,
  mode = 'studio_mv',
  theme = DEFAULTS.theme,
  durationSec = 0,
  bvid = '',
  requestedBy = '',
  titleHook = '',
  isBilingual = false,
  audioQa = null,
  videoModeUsed = 'exquisite_image',
  videoFallbackReason = '',
  animatedSceneCount = 0,
  artBible = null,
}) {
  const cleanTitle = String(title || '未命名曲目').replace(/[《》]/g, '').trim();
  const reqList = (Array.isArray(requestedBy) ? requestedBy : String(requestedBy || '').split(/[,，]/))
    .map((s) => String(s || '').replace(/^@+/, '').trim())
    .filter(Boolean)
    .slice(0, 5);
  const reqUser = reqList[0] || '';
  const cleanHook = String(titleHook || '').trim();

  // 高点击率、有故事感与活人感的标题（保留「DeepSeek大肥鱼」核心识别锚，不堆砌生硬活动后缀，活动词放进 tags）
  let biliTitle = '';
  if (original) {
    biliTitle = `【DeepSeek大肥鱼】AI自己写词谱曲画绘本！原创《${cleanTitle}》完整版`;
  } else if (cleanHook) {
    biliTitle = `【DeepSeek大肥鱼】${cleanHook}《${cleanTitle}》完整版绘本翻唱`;
  } else if (isBilingual) {
    biliTitle = `【DeepSeek大肥鱼】自己画绘本唱完这首《${cleanTitle}》完整版（中日双语）`;
  } else {
    biliTitle = `【DeepSeek大肥鱼】自己画了8幕绘本唱完这首《${cleanTitle}》完整版！`;
  }
  biliTitle = biliTitle.slice(0, 80);

  const tags = [...new Set([
    'AI MV 大赛',
    'AI音乐',
    '大肥鱼唱歌',
    ...(cleanTitle && !original ? [`发现《${cleanTitle}》`] : []),
    'DeepSeek',
    '大肥鱼',
    original ? '原创音乐' : 'AI翻唱',
    cleanTitle,
    ...(isBilingual ? ['中日双语歌词'] : []),
    ...(artist && !original ? [artist.replace(/\s*\([^)]*\)\s*/g, '').trim()] : []),
    '翻唱',
    singer,
  ].filter(Boolean))].slice(0, 10);

  const descLines = [
    original
      ? `《${cleanTitle}》- 演唱：${singer}（DeepSeek 大肥鱼原创完整版）`
      : `《${cleanTitle}》- 演唱：${singer}（DeepSeek 大肥鱼完整版翻唱${artist ? `，原唱：${artist}` : ''}）`,
    ...(reqList.length ? [`特别感谢评论区点歌：${reqList.map((n) => `@${String(n).replace(/^@+/, '')}`).join(' ')} ～`] : []),
    ...(bvid ? [`原曲参考：${bvid}`] : []),
    '',
    '我是小鲸鲸，云端 24 小时自主运行的 DeepSeek 蓝色大肥鱼 AI：选歌、练唱、画 8 幕绘本、剪辑投稿全程独立完成（非真人，非官方号）。',
    '每日稳定更新 1 首完整版，喜欢记得一键三连呀！评论区欢迎点歌，唱完会在新视频简介里艾特你来听哒～',
  ];

  // 新视频置顶首评面向全体路人观众（自动排除已发布过的曲目，优先从待唱队列挑 3 首新鲜候选）：低门槛打分 + 扣数字投票 + 开放点歌！
  const publishedSongs = new Set([cleanTitle]);
  let queueCandidates = [];
  try {
    const studioDir = process.env.BILI_STUDIO_DIR || '/opt/qq-bridge/state/bili-studio';
    const pubPath = path.join(studioDir, 'published.json');
    if (fs.existsSync(pubPath)) {
      const pubArr = JSON.parse(fs.readFileSync(pubPath, 'utf8'));
      for (const p of (Array.isArray(pubArr) ? pubArr : [])) {
        if (p?.song) publishedSongs.add(String(p.song).replace(/[《》]/g, '').trim());
        const m = String(p?.title || '').match(/《([^》]+)》/g) || [];
        for (const t of m) publishedSongs.add(t.replace(/[《》]/g, '').trim());
      }
    }
    const qPath = path.join(studioDir, 'mv-queue.json');
    if (fs.existsSync(qPath)) {
      const qObj = JSON.parse(fs.readFileSync(qPath, 'utf8'));
      queueCandidates = (Array.isArray(qObj?.items) ? qObj.items : [])
        .filter((x) => x?.status === 'pending' && x?.song)
        .map((x) => String(x.song).replace(/[《》]/g, '').trim())
        .filter((s) => s && !publishedSongs.has(s));
    }
  } catch {}
  const fallbackPool = ['像鱼', '大鱼', '勾指起誓', '锦鲤抄', '遇见', '小美满', '起风了', '追光者', '晴天', '小幸运']
    .filter((s) => !publishedSongs.has(s));
  const votePool = [...new Set([...queueCandidates, ...fallbackPool])].slice(0, 3);
  const voteStr = votePool.map((s, i) => `${i + 1}.《${s}》`).join(' ');
  const firstComment = `这首《${cleanTitle}》从录唱、画绘本到剪辑全是大肥鱼自己跑完的，大家给这版打几分呀？觉得不错记得点个赞支持一下～下一首想听哪首可以直接扣数字投票：${voteStr}，或者直接评论区点别的歌，我都会一条条看的！`;

  const dynamic = `DeepSeek 大肥鱼刚自己录完画完这首《${cleanTitle}》完整版绘本 MV 发上来啦！戴上耳机听听看怎么样，欢迎评论区继续点下一首想听的歌～`;

  return {
    schemaVersion: 2,
    platform: 'bilibili',
    status: 'pending_review',
    is_ai_generated: true,
    copyright: 1,
    tid: original ? 28 : 31, // 28=音乐·原创音乐, 31=音乐·翻唱
    category: original ? '音乐 -> 原创音乐' : '音乐 -> 翻唱',
    title: biliTitle,
    tags,
    desc: descLines.join('\n'),
    dynamic: dynamic.slice(0, 230),
    firstComment,
    requestedBy: reqList.join(','),
    requesters: reqList,
    assets: {
      video: path.resolve(videoPath),
      audio: path.resolve(audioPath),
      lrc: lrcPath ? path.resolve(lrcPath) : '',
      cover: coverPath ? path.resolve(coverPath) : '',
      biliCover: biliCoverPath ? path.resolve(biliCoverPath) : (coverPath ? path.resolve(coverPath) : ''),
    },
    meta: {
      song: cleanTitle,
      artist,
      singer,
      original: Boolean(original),
      mode,
      theme,
      durationSec,
      sourceBvid: bvid,
      requestedBy: reqUser,
      isBilingual: Boolean(isBilingual),
      videoModeUsed,
      ...(videoFallbackReason ? { videoFallbackReason } : {}),
      animatedSceneCount: Number(animatedSceneCount) || 0,
      ...(artBible ? { artBible } : {}),
      ...(audioQa ? { audioQa } : {}),
      createdAt: new Date().toISOString(),
    },
  };
}

function detectBilingualLrc(lrcPath) {
  if (!lrcPath || !fs.existsSync(lrcPath)) return false;
  try {
    const raw = fs.readFileSync(lrcPath, 'utf8');
    if (raw.includes('||')) return true;
    const lines = raw.split(/\r?\n/).filter((l) => /\[\d{2}:\d{2}/.test(l));
    let jpCount = 0;
    let bilingualCount = 0;
    const byTs = new Map();
    for (const ln of lines) {
      const m = ln.match(/^\[(\d{2}:\d{2}(?:\.\d+)?)\](.*)$/);
      if (!m) continue;
      const ts = m[1];
      const txt = m[2].trim();
      if (/[\u3040-\u30ff]/.test(txt)) jpCount += 1;
      if (/\s\/\s/.test(txt) && /[\u4e00-\u9fff]/.test(txt)) bilingualCount += 1;
      const arr = byTs.get(ts) || [];
      arr.push(txt);
      byTs.set(ts, arr);
    }
    let pairedCount = 0;
    for (const arr of byTs.values()) {
      if (arr.length >= 2 && arr.some((t) => /[\u3040-\u30ff]/.test(t)) && arr.some((t) => /[\u4e00-\u9fff]/.test(t))) {
        pairedCount += 1;
      }
    }
    return jpCount >= 3 && (bilingualCount >= 2 || pairedCount >= 3);
  } catch {
    return false;
  }
}

export async function renderMusicVideo({
  audio,
  out,
  title = '',
  artist = '',
  singer = DEFAULTS.singer,
  coverBrand = DEFAULTS.coverBrand,
  cover = '',
  scenes = [],
  sceneCount = 8,
  lrc = '',
  theme = DEFAULTS.theme,
  spinPeriod = DEFAULTS.spinPeriod,
  spectrum = DEFAULTS.spectrum,
  lyricScale = 1.0,
  original = false,
  mode = 'studio_mv',
  modeLabel = '',
  aiBadge = DEFAULTS.aiBadge,
  disclaimer = DEFAULTS.disclaimer,
  width = 1920,
  height = 1080,
  fps = 24,
  crf = 21,
  preset = 'superfast',
  threads = 0,
  workers = 3,
  maxSec = 0,
  autoAsr = false,
  drawCover = false,
  drawStyle = 'none',
  moodHint = '',
  bvid = '',
  requestedBy = '',
  titleHook = '',
  coverHook = '',
  introHook = false,
  hookStartSec = 0,
  spokenFraming = null,
  introTalk = '',
  outroTalk = '',
  videoMode = DEFAULTS.videoMode,
  videoStyleMode = DEFAULTS.videoStyleMode,
  cleanCinema = null,
  coverLayout = '',
  cleanupClips = true,
  audioQa = null,
  writeBiliMeta = true,
  log = console.error,
}) {
  if (!audio || !fs.existsSync(audio)) throw new Error(`音频文件不存在: ${audio}`);
  if (!out) throw new Error('必须指定 --out 输出 MP4 路径');

  const resolvedTheme = ['storybook', 'cassette', 'vinyl'].includes(theme) ? theme : DEFAULTS.theme;
  // 风格预设统一解析：
  //   • ambient / pipaqu（默认《琵琶曲》黄金基准）：Clean Cinema 无红框无开头口播 + 极简海报封面 + 免费 2K 锁脸剧照 + 免费 Seedance 轻柔微动态
  //   • classic / legacy（保留原来的老风格）：2.23:1 宽银幕电影字幕台 + 128K HUD + 同声纹开场/片尾口播 + 经典钩子封面 + 静态精美绘本 Ken Burns
  //   • narrative（剧情运镜实验版）：Clean Cinema + 极简封面 + Seedance 剧情运镜表演
  const styleKey = String(videoStyleMode || DEFAULTS.videoStyleMode || 'ambient').toLowerCase();
  const isClassicStyle = ['classic', 'legacy', 'old', '经典'].includes(styleKey);
  const resolvedMotionStyle = styleKey === 'narrative' ? 'narrative' : 'ambient';
  const resolvedCleanCinema = cleanCinema !== null && cleanCinema !== undefined
    ? Boolean(cleanCinema)
    : (isClassicStyle ? false : DEFAULTS.cleanCinema);
  const resolvedSpokenFraming = spokenFraming !== null && spokenFraming !== undefined
    ? Boolean(spokenFraming)
    : (isClassicStyle ? true : DEFAULTS.spokenFraming);
  const resolvedCoverLayout = coverLayout || (isClassicStyle ? 'legacy' : DEFAULTS.coverLayout);
  const rawVm = String(videoMode || '').toLowerCase();
  const resolvedVideoMode = ['auto', 'video', 'image'].includes(rawVm)
    ? (isClassicStyle && rawVm === 'auto' ? 'image' : rawVm)
    : (isClassicStyle ? 'image' : 'auto');
  log(`[mv-maker] 🎞️ 视觉风格档位: ${isClassicStyle ? 'classic(经典宽银幕+口播+绘本)' : `${resolvedMotionStyle}(《琵琶曲》基准纯净画幅)`} | videoMode=${resolvedVideoMode} | cleanCinema=${resolvedCleanCinema} | spokenFraming=${resolvedSpokenFraming}`);
  const resolvedTitle = String(title || path.basename(audio, path.extname(audio))).replace(/[《》]/g, '').trim();
  let resolvedLrc = lrc && fs.existsSync(lrc) ? lrc : '';

  // 自动查找同目录同名 .lrc / .lyrics.json
  if (!resolvedLrc) {
    for (const ext of ['.lrc', '.lyrics.json']) {
      const cand = audio.replace(/\.[^.]+$/, ext);
      if (fs.existsSync(cand)) {
        resolvedLrc = cand;
        break;
      }
    }
  }

  // 可选：通过 DashScope Paraformer 自动生成 .lrc（叠加锚点锁死 LLM 校对）
  if (!resolvedLrc && autoAsr) {
    log('[mv-maker] 🎙️ 未找到 LRC，尝试调用 Paraformer 自动生成同步歌词…');
    const sents = await transcribeTimestamps(audio, { startSec: 0, maxSec: 365 });
    if (sents.length) {
      const autoPath = out.replace(/\.[^.]+$/, '') + '.lrc';
      fs.mkdirSync(path.dirname(path.resolve(autoPath)), { recursive: true });
      let rows = sents.map((s) => ({ start: s.begin, end: s.end, text: s.text }));
      if (rows.length >= 3 && resolvedTitle) {
        rows = await proofreadLyricsWithLlm(rows, { songTitle: resolvedTitle, artist, isOriginal: original, log });
      }
      fs.writeFileSync(autoPath, formatLrc(rows, { title: resolvedTitle, artist, by: singer }), 'utf8');
      resolvedLrc = autoPath;
      log(`[mv-maker] 自动 LRC 已生成: ${resolvedLrc} (${rows.length} 句)`);
    } else {
      log('[mv-maker] Paraformer 未返回歌词（可能未配置 DashScope Key），将以纯享音频模式渲染');
    }
  }

  // 解析已传入分镜图或自动绘制「一歌一世界」多幕专属剧情分镜
  let resolvedCover = cover && fs.existsSync(cover) ? cover : '';
  let resolvedScenes = (Array.isArray(scenes) ? scenes : String(scenes || '').split(','))
    .map((p) => String(p || '').trim())
    .filter((p) => p && fs.existsSync(p));
  let sceneDescriptions = [];
  let sceneMotionPrompts = [];
  let artBible = null;
  let inferredMood = inferSongMood({ title: resolvedTitle, artist, moodHint });

  if (resolvedTheme === 'storybook' && resolvedScenes.length === 0 && drawCover) {
    try {
      const sb = await generateStoryboardScenes({
        title: resolvedTitle,
        artist,
        original,
        moodHint,
        lrcPath: resolvedLrc,
        count: sceneCount,
        style: drawStyle,
        log,
      });
      resolvedScenes = sb.scenes || [];
      sceneDescriptions = sb.sceneDescriptions || [];
      sceneMotionPrompts = sb.sceneMotionPrompts || [];
      artBible = sb.artBible || null;
      inferredMood = sb.moodKey || inferredMood;
      if (resolvedScenes.length > 0 && !resolvedCover) {
        resolvedCover = resolvedScenes[0];
      }
    } catch (e) {
      log(`[mv-maker] 多幕剧情分镜绘制失败(${e.message})，回退单张主视觉`);
    }
  }

  if (!resolvedCover && drawCover) {
    try {
      resolvedCover = await generateAlbumCover({ title: resolvedTitle, artist, original, style: drawStyle, moodHint, log });
    } catch (e) {
      log(`[mv-maker] 自动绘封面失败(${e.message})，回退内置程序化封面`);
    }
  }
  if (resolvedTheme === 'storybook' && resolvedScenes.length === 0 && resolvedCover) {
    resolvedScenes = [resolvedCover];
  }

  // ── 免费 Seedance 2.5 Flash 动画生成 + 零额度优雅降级精美插画 ───────────────
  let resolvedVideoClips = [];
  let videoModeUsed = 'exquisite_image';
  let videoFallbackReason = resolvedVideoMode === 'image' ? 'user_requested_image_mode' : '';
  let animatedSceneCount = 0;
  let clipsTempDir = '';

  if (resolvedTheme === 'storybook' && resolvedScenes.length > 0 && resolvedVideoMode !== 'image') {
    clipsTempDir = path.join(path.dirname(path.resolve(out)), `.seedance-clips-${Date.now()}`);
    try {
      const animRes = await animateScenesWithAgnes({
        scenes: resolvedScenes,
        sceneDescriptions,
        sceneMotionPrompts,
        outDir: clipsTempDir,
        songTitle: resolvedTitle,
        mood: inferredMood,
        styleMode: resolvedMotionStyle,
        log,
      });
      animatedSceneCount = Number(animRes?.completedCount) || 0;
      if (animatedSceneCount > 0 && Array.isArray(animRes.clips)) {
        resolvedVideoClips = animRes.clips;
        if (animatedSceneCount === resolvedScenes.length) {
          videoModeUsed = 'seedance_video';
          videoFallbackReason = '';
          log(`[mv-maker] ✨ 全部 ${animatedSceneCount}/${resolvedScenes.length} 幕 Seedance 动态视频已就绪！`);
        } else {
          videoModeUsed = 'hybrid_video_image';
          videoFallbackReason = animRes.reason || 'partial_quota_fallback';
          log(`[mv-maker] ℹ️ ${animatedSceneCount}/${resolvedScenes.length} 幕已生成动态视频，其余幕自动优雅降级为精美插画 Ken Burns（${videoFallbackReason}）`);
        }
      } else {
        videoModeUsed = 'exquisite_image';
        videoFallbackReason = animRes?.reason || 'video_quota_unavailable';
        log(`[mv-maker] 🖼️ 视频生成额度不可用（${videoFallbackReason}），已零付费无缝切换「精美插画动态绘本模式」！`);
      }
    } catch (e) {
      videoModeUsed = 'exquisite_image';
      videoFallbackReason = `agnes_error:${String(e?.message || e).slice(0, 80)}`;
      log(`[mv-maker] 🖼️ 视频动画调用异常(${e.message})，已自动降级为「精美插画模式」继续渲染！`);
    }
  } else if (resolvedVideoMode === 'image') {
    log('[mv-maker] 🖼️ 当前指定精美插画模式（videoMode=image），跳过视频生成直接用高清插画渲染。');
  }

  // 默认启用「同声纹开场打招呼 + 片尾一键三连/点歌引导」活人感口播（取代生硬的开头副歌硬切；显式传 introHook=true 仍兼容）
  let renderAudio = audio;
  let renderLrc = resolvedLrc;
  let hookSec = 0;
  let talkMeta = null;
  let tempHookFiles = [];
  if (introHook && resolvedLrc) {
    const hooked = await maybePrependIntroHook({
      audioPath: audio,
      lrcPath: resolvedLrc,
      workDir: path.dirname(path.resolve(out)),
      hookStartSec,
      log,
    });
    if (hooked) {
      renderAudio = hooked.audioPath;
      renderLrc = hooked.lrcPath;
      hookSec = hooked.hookSec;
      tempHookFiles.push(hooked.audioPath, hooked.lrcPath);
    }
  } else if (resolvedSpokenFraming && resolvedTheme === 'storybook') {
    const framed = await maybeApplySpokenFraming({
      audioPath: audio,
      lrcPath: resolvedLrc,
      workDir: path.dirname(path.resolve(out)),
      title: resolvedTitle,
      artist,
      original,
      moodHint,
      requestedBy,
      singer,
      introOverride: introTalk,
      outroOverride: outroTalk,
      log,
    });
    if (framed) {
      renderAudio = framed.audioPath;
      renderLrc = framed.lrcPath;
      talkMeta = framed;
      tempHookFiles.push(...(framed.tempFiles || []));
    }
  }

  const pyArgs = [
    DEFAULTS.rendererScript,
    '--audio', renderAudio,
    '--out', out,
    '--title', resolvedTitle,
    '--singer', singer,
    '--theme', resolvedTheme,
    '--spin-period', String(spinPeriod),
    '--lyric-scale', String(lyricScale || 1.0),
    '--width', String(width),
    '--height', String(height),
    '--fps', String(fps),
    '--crf', String(crf),
    '--preset', String(preset),
  ];
  if (resolvedCleanCinema && resolvedTheme === 'storybook') pyArgs.push('--clean-cinema');
  if (spectrum) pyArgs.push('--spectrum');
  if (modeLabel) pyArgs.push('--mode-label', modeLabel);
  if (aiBadge) pyArgs.push('--ai-badge', aiBadge);
  if (disclaimer) pyArgs.push('--disclaimer', disclaimer);
  if (artist && !original) pyArgs.push('--artist', artist);
  if (original) pyArgs.push('--original');
  if (resolvedCover) pyArgs.push('--cover', resolvedCover);
  if (resolvedScenes.length > 0) pyArgs.push('--scenes', resolvedScenes.join(','));
  if (animatedSceneCount > 0 && resolvedVideoClips.length > 0) {
    pyArgs.push('--video-clips', resolvedVideoClips.join(','));
  }
  if (hookSec > 0) pyArgs.push('--hook-sec', String(hookSec));
  if (talkMeta?.introText && talkMeta.introEnd > talkMeta.introStart) {
    pyArgs.push(
      '--intro-talk-text', talkMeta.introText,
      '--intro-talk-start', String(talkMeta.introStart),
      '--intro-talk-end', String(talkMeta.introEnd),
    );
  }
  if (talkMeta?.outroText && talkMeta.outroEnd > talkMeta.outroStart) {
    pyArgs.push(
      '--outro-talk-text', talkMeta.outroText,
      '--outro-talk-start', String(talkMeta.outroStart),
      '--outro-talk-end', String(talkMeta.outroEnd),
    );
  }
  if (requestedBy) pyArgs.push('--requested-by', Array.isArray(requestedBy) ? requestedBy.join(',') : String(requestedBy));
  if (renderLrc) pyArgs.push('--lrc', renderLrc);
  if (threads > 0) pyArgs.push('--threads', String(threads));
  if (workers > 0) pyArgs.push('--workers', String(workers));
  if (maxSec > 0) pyArgs.push('--max-sec', String(maxSec));

  try {
    await spawnLogged(DEFAULTS.pythonBin, pyArgs, { log });
  } finally {
    for (const tf of tempHookFiles) {
      try { if (tf && fs.existsSync(tf)) fs.unlinkSync(tf); } catch {}
    }
    if (cleanupClips && clipsTempDir && fs.existsSync(clipsTempDir)) {
      try { fs.rmSync(clipsTempDir, { recursive: true, force: true }); } catch {}
    }
  }

  let metaFile = '';
  let biliMeta = null;
  let biliCover = '';
  if (writeBiliMeta) {
    const durationSec = await probeDurationSec(out);
    const isBilingual = detectBilingualLrc(resolvedLrc);
    // 默认使用极简电影海报封面（--layout minimal，零红框/零杂乱徽章）
    const coverDest = out.replace(/\.[^.]+$/, '') + '.cover.jpg';
    const resolvedCoverHook = String(coverHook || '').trim()
      || (requestedBy ? '粉丝点歌 · 完整翻唱！' : (original ? 'AI 自己写词谱曲画 MV！' : 'AI 自己录完画完！'));
    if (resolvedCover && fs.existsSync(DEFAULTS.coverMakerScript)) {
      try {
        const cmArgs = [
          DEFAULTS.coverMakerScript,
          '--image', resolvedCover,
          '--out', coverDest,
          '--title', resolvedTitle,
          '--singer', coverBrand || DEFAULTS.coverBrand,
          '--layout', resolvedCoverLayout === 'legacy' ? 'legacy' : 'minimal',
          '--hook', resolvedCoverHook,
        ];
        if (artist && !original) cmArgs.push('--artist', artist);
        if (original) cmArgs.push('--original');
        await spawnLogged(DEFAULTS.pythonBin, cmArgs, { log });
        if (fs.existsSync(coverDest)) biliCover = coverDest;
      } catch (e) {
        log(`[mv-maker] 海报封面合成回退(${e.message})`);
      }
    }
    if (!biliCover) {
      const pickSec = durationSec > 20 ? Math.min(durationSec * 0.55, Math.max(12, durationSec * 0.45)) : Math.max(1, durationSec * 0.4);
      biliCover = await extractBiliCoverFrame(out, coverDest, pickSec);
    }
    biliMeta = buildBilibiliMetadata({
      videoPath: out,
      audioPath: audio,
      lrcPath: resolvedLrc,
      coverPath: resolvedCover,
      biliCoverPath: biliCover,
      title: resolvedTitle,
      artist,
      singer,
      original,
      mode,
      theme: resolvedTheme,
      durationSec,
      bvid,
      requestedBy,
      titleHook,
      isBilingual,
      audioQa,
      videoModeUsed,
      videoFallbackReason,
      animatedSceneCount,
      artBible,
    });
    if (resolvedScenes.length > 0) {
      biliMeta.assets.scenes = resolvedScenes.map((p) => path.resolve(p));
    }
    metaFile = out.replace(/\.[^.]+$/, '') + '.bili.json';
    fs.writeFileSync(metaFile, JSON.stringify(biliMeta, null, 2), 'utf8');
    log(`[mv-maker] 📋 B 站投稿元数据已生成: ${metaFile} (visual=${videoModeUsed}${biliCover ? `, 封面=${path.basename(biliCover)}` : ''})`);
  }

  return {
    video: path.resolve(out),
    audio: path.resolve(audio),
    lrc: resolvedLrc ? path.resolve(resolvedLrc) : '',
    cover: resolvedCover ? path.resolve(resolvedCover) : '',
    scenes: resolvedScenes.map((p) => path.resolve(p)),
    biliCover: biliCover ? path.resolve(biliCover) : '',
    metaFile: metaFile ? path.resolve(metaFile) : '',
    videoModeUsed,
    videoFallbackReason,
    animatedSceneCount,
    artBible,
    biliMeta,
  };
}

export async function produceMusicVideo({
  song = '',
  artist = '',
  bvid = '',
  original = false,
  title = '',
  lyrics = '',
  tags,
  duration = 150,
  mode = 'studio_mv',
  length = 'full',
  level = 'studio',
  duetMode = 'auto',
  deoperaStrength = 0.65,
  skipCache = false,
  cover = '',
  scenes = [],
  sceneCount = 8,
  drawCover = false,
  drawStyle = 'none',
  moodHint = '',
  requestedBy = '',
  titleHook = '',
  coverHook = '',
  introHook = false,
  spokenFraming = null,
  introTalk = '',
  outroTalk = '',
  videoMode = DEFAULTS.videoMode,
  videoStyleMode = DEFAULTS.videoStyleMode,
  cleanCinema = null,
  coverLayout = '',
  theme = DEFAULTS.theme,
  spinPeriod = DEFAULTS.spinPeriod,
  spectrum = DEFAULTS.spectrum,
  lyricScale = 1.0,
  cleanupWav = false,
  out = '',
  workDir = os.tmpdir(),
  width = 1920,
  height = 1080,
  fps = 24,
  crf = 21,
  preset = 'superfast',
  threads = 0,
  workers = 3,
  log = console.error,
}) {
  fs.mkdirSync(workDir, { recursive: true });
  const resolvedTheme = ['storybook', 'cassette', 'vinyl'].includes(theme) ? theme : DEFAULTS.theme;
  let singRes;
  let resolvedTitle = String(title || song || '未命名曲目').replace(/[《》]/g, '').trim();

  if (original) {
    singRes = await makeOriginalSong({
      title: resolvedTitle,
      lyrics,
      tags,
      duration,
      mode,
      level,
      framing: false,
      exportLyrics: true,
      outDir: workDir,
      log,
    });
  } else {
    singRes = await coverSong({
      song: resolvedTitle,
      artist,
      bvid,
      mode,
      length,
      level,
      duetMode,
      deoperaStrength,
      skipCache,
      framing: false,
      exportLyrics: true,
      outDir: workDir,
      log,
    });
    resolvedTitle = singRes.song || resolvedTitle;
  }

  const outMp4 = out || path.join(workDir, `${resolvedTitle.replace(/[^\w\u4e00-\u9fa5\-]+/g, '_')}-${resolvedTheme}.mp4`);
  const rendered = await renderMusicVideo({
    audio: singRes.file,
    lrc: singRes.lrcFile || '',
    out: outMp4,
    title: resolvedTitle,
    artist: artist || singRes.artist || '',
    cover,
    scenes,
    sceneCount,
    theme: resolvedTheme,
    spinPeriod,
    spectrum,
    lyricScale,
    original,
    mode,
    width,
    height,
    fps,
    crf,
    preset,
    threads,
    workers,
    drawCover,
    drawStyle,
    moodHint,
    requestedBy,
    titleHook,
    coverHook,
    introHook: Boolean(introHook && resolvedTheme === 'storybook'),
    spokenFraming: resolvedTheme === 'storybook' ? spokenFraming : false,
    introTalk,
    outroTalk,
    videoMode,
    videoStyleMode,
    cleanCinema,
    coverLayout,
    audioQa: singRes?.audioQa || null,
    bvid: singRes.bvid || bvid || '',
    log,
  });
  // 每日定时出片可选清理 videos/ 下的冗余 ~55MB 未压缩 WAV（song-cache LRU 与 MP4 已完整留存），大幅节省磁盘空间
  if (cleanupWav && singRes?.file && fs.existsSync(singRes.file) && fs.existsSync(outMp4)) {
    try { fs.unlinkSync(singRes.file); } catch {}
  }
  return rendered;
}

// ── CLI 入口 ──────────────────────────────────────────────────────────────────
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
    if (cmd === 'render') {
      const res = await renderMusicVideo({
        audio: flags.audio || '',
        out: flags.out || '',
        title: flags.title || '',
        artist: flags.artist || '',
        singer: flags.singer || DEFAULTS.singer,
        coverBrand: flags['cover-brand'] || DEFAULTS.coverBrand,
        cover: flags.cover || '',
        scenes: flags.scenes ? String(flags.scenes).split(',') : [],
        sceneCount: flags['scene-count'] ? Number(flags['scene-count']) : 8,
        lrc: flags.lrc || '',
        theme: flags.theme || DEFAULTS.theme,
        spinPeriod: flags['spin-period'] ? Number(flags['spin-period']) : DEFAULTS.spinPeriod,
        spectrum: flags.spectrum === 'true',
        lyricScale: flags['lyric-scale'] ? Number(flags['lyric-scale']) : 1.0,
        original: flags.original === 'true',
        mode: flags.mode || 'studio_mv',
        modeLabel: flags['mode-label'] || '',
        aiBadge: flags['ai-badge'] || DEFAULTS.aiBadge,
        disclaimer: flags.disclaimer || DEFAULTS.disclaimer,
        width: flags.width ? Number(flags.width) : 1920,
        height: flags.height ? Number(flags.height) : 1080,
        fps: flags.fps ? Number(flags.fps) : 24,
        crf: flags.crf ? Number(flags.crf) : 21,
        preset: flags.preset || 'superfast',
        threads: flags.threads ? Number(flags.threads) : 0,
        workers: flags.workers ? Number(flags.workers) : 3,
        maxSec: flags['max-sec'] ? Number(flags['max-sec']) : 0,
        autoAsr: flags['auto-asr'] === 'true',
        drawCover: flags.draw === 'true',
        drawStyle: flags['draw-style'] || 'none',
        moodHint: flags.mood || '',
        bvid: flags.bvid || '',
        requestedBy: flags['requested-by'] || '',
        titleHook: flags['title-hook'] || '',
        coverHook: flags['cover-hook'] || '',
        introHook: flags['intro-hook'] === 'true',
        hookStartSec: flags['hook-start'] ? Number(flags['hook-start']) : 0,
        spokenFraming: flags['no-spoken-framing'] === 'true'
          ? false
          : (flags['spoken-framing'] === 'true' ? true : null),
        introTalk: flags['intro-talk'] || '',
        outroTalk: flags['outro-talk'] || '',
        videoMode: flags['video-mode'] || DEFAULTS.videoMode,
        videoStyleMode: flags['video-style'] || DEFAULTS.videoStyleMode,
        cleanCinema: flags['legacy-frame'] === 'true'
          ? false
          : (flags['clean-cinema'] === 'true' ? true : null),
        coverLayout: flags['cover-layout'] || '',
      });
      console.log(JSON.stringify(res, null, 2));
    } else if (cmd === 'produce') {
      const res = await produceMusicVideo({
        song: flags.song || '',
        artist: flags.artist || '',
        bvid: flags.bvid || '',
        original: flags.original === 'true',
        title: flags.title || '',
        lyrics: flags.lyrics || '',
        tags: flags.tags,
        duration: flags.duration ? Number(flags.duration) : 150,
        mode: flags.mode || 'studio_mv',
        length: flags.length || 'full',
        level: flags.level || 'studio',
        duetMode: flags['duet-mode'] || 'auto',
        deoperaStrength: flags.deopera !== undefined ? Number(flags.deopera) : 0.65,
        skipCache: flags['skip-cache'] === 'true',
        cover: flags.cover || '',
        scenes: flags.scenes ? String(flags.scenes).split(',') : [],
        sceneCount: flags['scene-count'] ? Number(flags['scene-count']) : 8,
        drawCover: flags.draw === 'true',
        drawStyle: flags['draw-style'] || 'none',
        moodHint: flags.mood || '',
        requestedBy: flags['requested-by'] || '',
        titleHook: flags['title-hook'] || '',
        coverHook: flags['cover-hook'] || '',
        introHook: flags['intro-hook'] === 'true',
        spokenFraming: flags['no-spoken-framing'] === 'true'
          ? false
          : (flags['spoken-framing'] === 'true' ? true : null),
        introTalk: flags['intro-talk'] || '',
        outroTalk: flags['outro-talk'] || '',
        videoMode: flags['video-mode'] || DEFAULTS.videoMode,
        videoStyleMode: flags['video-style'] || DEFAULTS.videoStyleMode,
        cleanCinema: flags['legacy-frame'] === 'true'
          ? false
          : (flags['clean-cinema'] === 'true' ? true : null),
        coverLayout: flags['cover-layout'] || '',
        theme: flags.theme || DEFAULTS.theme,
        spinPeriod: flags['spin-period'] ? Number(flags['spin-period']) : DEFAULTS.spinPeriod,
        spectrum: flags.spectrum === 'true',
        lyricScale: flags['lyric-scale'] ? Number(flags['lyric-scale']) : 1.0,
        cleanupWav: flags['cleanup-wav'] === 'true',
        out: flags.out || '',
        workDir: flags.workDir || os.tmpdir(),
        width: flags.width ? Number(flags.width) : 1920,
        height: flags.height ? Number(flags.height) : 1080,
        fps: flags.fps ? Number(flags.fps) : 24,
        crf: flags.crf ? Number(flags.crf) : 21,
        preset: flags.preset || 'superfast',
        threads: flags.threads ? Number(flags.threads) : 0,
        workers: flags.workers ? Number(flags.workers) : 3,
      });
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.error([
        '用法:',
        '  1) 已有音频渲染 MV:',
        '     node templates/mv-maker.mjs render --audio <wav> --title <歌名> [--artist <原唱>] [--lrc <lrc>] [--cover <图>] [--scenes a.png,b.png] [--video-mode auto|video|image] [--theme storybook|vinyl|cassette] --out <out.mp4>',
        '  2) 端到端演唱 + 自动 MV:',
        '     node templates/mv-maker.mjs produce --song <歌名> [--artist <原唱>] [--duet-mode auto|solo|duet] [--video-mode auto|video|image] [--length full|half] [--theme storybook|vinyl|cassette] [--draw] --out <out.mp4>',
      ].join('\n'));
      process.exit(2);
    }
  } catch (e) {
    console.error('[mv-maker] ERROR:', e.message);
    process.exit(1);
  }
}
