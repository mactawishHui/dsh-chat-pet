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
import { animateScenesWithAgnes, generateImageWithAgnes, readAgnesApiKey } from './agnes-video-client.mjs';
import { runFinalMvQaCommittee, summarizeQaCommittee } from './mv-qa-agents.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 社区高辨识度「DeepSeek 蓝色大肥鱼（小鲸鲸）」官方固定视觉基因（按景别拆分：特写不强塞鲸尾，中远景/背影按构图自然变化）
const BIG_FAT_FISH_FACE_DNA =
  '二次元青春少女，海蓝至天蓝渐变飘逸长发配轻盈空气刘海与头顶小呆毛，清澈灵动的蔚蓝大眼，左右耳畔对称戴着天蓝色贝壳状小鲸鱼鳍耳饰';
const BIG_FAT_FISH_DNA =
  `${BIG_FAT_FISH_FACE_DNA}，身后自然拖着一条天蓝色大鲸鱼尾巴`;

/**
 * 12 幕「纯电影摄影语法」硬骨架（100% 景别/机位/朝向/构图/焦段/光影语法，绝对不硬编码茶杯/木窗/油纸伞/画舫等固定道具！）：
 *   - 摄影语法与歌曲题材彻底解耦：每幕只规定摄影机怎么摆、镜头用几毫米、人物在画面哪一侧/朝哪看/占多大比例；
 *   - 具体场景、时代、建筑、静物、道具 100% 交给当前歌曲的歌词、季节、热梗与美术圣经自由原创；
 *   - 全片 12 幕仅第 1 幕封面与第 12 幕谢幕允许自然看镜头（<= 2 幕），其余 10 幕彻底解绑脸部 I2I 锁并严禁直视镜头！
 */
/**
 * 动态电影摄影语法库（15 种去模板化机位原语，彻底取代旧版“所有歌套同一 12 格印章”的硬编码流水线！）：
 *   - 第 1 幕封面主视觉与第 N 幕温暖谢幕允许自然看镜头（useFaceRef: true, allowFrontGaze: true）；
 *   - 中间 10 幕不再锁死固定顺序、不再硬编码“第4幕右手摸小物 / 第6幕左90度闭眼 / 第7幕圆形阳台顶拍 / 第9幕挂风铃飞鸟 / 第10幕水坑倒影 / 第11幕向右跑”，
 *     而是由总导演 LLM 根据每首歌的歌词情绪、节奏、时代与世界观，从 13 种高审美电影机位原语中自由编排专属镜头语言！
 */
const SHOT_GRAMMAR_LIBRARY = {
  POSTER_HERO: {
    shotKey: 'POSTER_HERO',
    label: '封面主视觉(35mm中全景·电影海报构成)',
    hasHero: true,
    useFaceRef: true,
    allowFrontGaze: true,
    tailMode: 'natural_right',
    cnCameraRule: '35mm 剧场版电影海报中全景；主角位于画面右侧三分之一（或与环境形成剧场级黄金视觉平衡），另一侧保留色调沉稳、景深饱满的标志性场景层次以衬托封面标题；神情贴合本曲灵魂，闭唇含蓄自然',
    enCameraDirective: 'Cinematic 35mm anime theatrical film poster medium-wide composition, character naturally integrated off-center on the right third with rich atmospheric foreground/midground depth on the left for balance, serene natural closed-lip expression.',
  },
  OUTRO_HERO: {
    shotKey: 'OUTRO_HERO',
    label: '电影余韵谢幕(50mm温柔中近景)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: true,
    tailMode: 'none',
    cnCameraRule: '50mm 电影谢幕中近景；主角必须穿着与前 11 幕完全一致的本曲专属服装（严禁突然换回现代白衬衫！），位于画面偏左三分之一，沐浴在本曲独有的收尾天光/灯火氛围之中，前景点缀柔焦环境元素，双肩松弛微侧、自然闭唇微笑告别，不强塞鲸尾',
    enCameraDirective: 'Tender 50mm theatrical epilogue medium close-up, character wearing the EXACT SAME song-specific outfit from the film (NEVER plain white T-shirt), positioned gracefully off-center on the left third bathed in this song unique finale lighting, soft foreground atmospheric bokeh, relaxed closed-lip smile, no whale tail near face.',
  },
  GRAND_ESTABLISH: {
    shotKey: 'GRAND_ESTABLISH',
    label: '宏阔世界建立大远景(24mm广角)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'subtle_tiny',
    cnCameraRule: '24mm 广角电影大远景；用极具冲击力的标志性建筑/地标/山海/城景/戏台全景建立本曲独有世界观，海蓝长发主角仅占画面约 10%~15% 自然融入宏阔空间之中，完全沉浸、绝不看镜头',
    enCameraDirective: 'Vast 24mm wide-angle establishing film shot showcasing breathtaking song-specific architecture or landscape scale, with the tiny distant sky-blue haired anime girl naturally woven into the grand environment, completely candid and NOT looking at camera.',
  },
  WORLD_TABLEAU: {
    shotKey: 'WORLD_TABLEAU',
    label: '三层景深叙事全景(35mm经典剧照)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'natural_behind',
    cnCameraRule: '35mm 高精度剧场版叙事全景（对标《琵琶曲》江南月夜亭桥级构图张力！）；前景/中景/远景三层华丽层次饱满，主角偏置一侧自然融入当下活动与光影中，绝不僵硬居中摆拍、绝不看镜头',
    enCameraDirective: 'Lush 35mm theatrical narrative wide-medium tableau with rich three-layer foreground, midground, and background storytelling detail; sky-blue haired anime girl candidly absorbed in her world off-center, NEVER staring at camera.',
  },
  SCENERY_ARCHITECTURAL: {
    shotKey: 'SCENERY_ARCHITECTURAL',
    label: '纯建筑/天际奇观空镜(无人物)',
    hasHero: false,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'none',
    cnCameraRule: '纯宏大建筑/地标/天象电影空镜（严禁出现任何人物！严禁画挂风铃配飞鸟的老模板！）；聚焦本曲最具灵魂的地标、宫檐巨月、海滨电车高架、雨夜拱廊、朱红古戏楼或破晓云海天光，色彩对比强烈如壁纸级剧照',
    enCameraDirective: 'Breathtaking pure architectural or sky-spectacle cinema still with ZERO people in frame; iconic song-native landmark, dramatic light-and-shadow contrast, lush multi-layered painterly depth (strictly NO generic hanging wind chimes/bells).',
  },
  SCENERY_ATMOSPHERE: {
    shotKey: 'SCENERY_ATMOSPHERE',
    label: '纯环境氛围/诗意静物空镜(无人物)',
    hasHero: false,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'none',
    cnCameraRule: '纯叙事氛围静物/环境细部空镜（严禁出现任何人物！严禁室内木桌茶杯台灯看木窗老套路！）；以 50mm/85mm 丰富景深呈现本曲独有的故事遗物与光影痕迹（如夜车座位上的旧车票与窗外流光、戏台后台烛火与红绸头面、单车藤篮里的汽水与草帽等）',
    enCameraDirective: 'Atmospheric poetic still-life or environmental detail cinema shot (50mm/85mm shallow depth of field) with ZERO people in frame; authentic song-specific storytelling props and rich atmospheric light (strictly NO indoor wooden tea desk by window cliché).',
  },
  LOW_HEROIC: {
    shotKey: 'LOW_HEROIC',
    label: '低机位仰拍戏剧张力(28mm)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'natural_varied',
    cnCameraRule: '28mm 低机位微仰拍（健康礼貌构图，严禁裙底低角！）；以高耸戏台帷幕、盛夏积雨云塔、破晓万丈霞光或古城飞檐为宏大背景，衬托海蓝长发主角抬头远望或迎风而立的强烈电影感染力，绝不看镜头',
    enCameraDirective: 'Dramatic respectful low-angle 28mm cinema shot emphasizing towering architecture, billowing sky clouds, or stage drapery above the sky-blue haired anime girl gazing upward or outward (strictly modest full-length framing, NEVER looking at camera).',
  },
  WINDOW_THRESHOLD: {
    shotKey: 'WINDOW_THRESHOLD',
    label: '门廊/车窗/帷幕光影边界(50mm)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'natural_behind',
    cnCameraRule: '50mm 电影空间边界构图；借助本曲世界真实的门廊、列车车窗、朱红戏台垂幕、暖光咖啡馆玻璃或雨檐光影明暗分割画面，海蓝长发主角处于室内外/冷暖光交界处静静望向画外或专注眼前，不看镜头',
    enCameraDirective: 'Intimate 50mm architectural threshold framing using a song-native train window, crimson stage curtain, glowing cafe doorway, or sunlit corridor to split warm and cool light; sky-blue haired anime girl candidly looking outward, NOT at camera.',
  },
  SIDE_TRACKING: {
    shotKey: 'SIDE_TRACKING',
    label: '横向电影跟拍中景(35mm)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'natural_varied',
    cnCameraRule: '35mm 横向平行跟拍镜头；捕捉海蓝长发主角在真实生活/剧情动线中的自然瞬间（如靠窗乘车、沿海岸推单车漫步、穿过红灯笼长廊或走过雪夜长街，左右朝向自由变化），景深层次丰富，不看镜头',
    enCameraDirective: 'Fluid 35mm lateral tracking cinema shot capturing the sky-blue haired anime girl in a candid everyday or dramatic journey moment with rich layered parallax background, natural unposed posture, NEVER looking at camera.',
  },
  THREE_QUARTER_ACTION: {
    shotKey: 'THREE_QUARTER_ACTION',
    label: '四分之三身自然动作叙事(50mm)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'natural_behind',
    cnCameraRule: '50mm 中景自然动作叙事镜头；以四分之三侧身角度捕捉海蓝长发主角与本曲标志性元素互动的生动片刻（如拂动红水袖、伸手接雪/接花、翻看旅行地图、点燃夏夜仙女棒、轻扶栏杆望远），自然生动、绝不看镜头',
    enCameraDirective: 'Expressive 50mm three-quarter medium narrative shot capturing the sky-blue haired anime girl naturally interacting with a signature element of this song in vivid atmospheric lighting, candid unposed, strictly NOT looking at camera.',
  },
  EMOTIONAL_PROFILE: {
    shotKey: 'EMOTIONAL_PROFILE',
    label: '电影情绪侧颜特写(85mm浅景深)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'none',
    cnCameraRule: '85mm 浅景深电影情绪侧颜近景（朝左或朝右自由决定，可睁眼凝望光影/雨景/灯火，也可轻闭眼感受微风，严禁千篇一律固定左朝右闭眼！）；极强冷暖光影轮廓勾勒海蓝发丝与眼神情绪，绝不看镜头、不画鲸尾',
    enCameraDirective: 'Poetic 85mm shallow-DOF emotional side-profile close-up with striking rim lighting on flowing sky-blue hair, gazing thoughtfully off-frame toward the song luminous atmosphere (left or right orientation freely chosen, NOT looking at camera, NO whale tail).',
  },
  SILHOUETTE_LIGHT: {
    shotKey: 'SILHOUETTE_LIGHT',
    label: '强明暗逆光剪影宽景(28mm)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'natural_back',
    cnCameraRule: '28mm 强戏剧反差逆光剪影构图；海蓝长发主角完全背对或侧背对镜头（绝不露正脸），直面巨型满月、漫天烽火霞光、破晓万丈云瀑、夏夜烟花海天或车站暖光灯海（严禁千篇一律画成“平地水坑对称倒影”！），轮廓光极具震撼力',
    enCameraDirective: 'High-contrast 28mm dramatic backlit silhouette wide shot; sky-blue haired anime girl facing completely AWAY from camera against a monumental luminous backdrop unique to this song (giant moon, golden dawn storm, opera firelight, harbor twilight — NOT a generic symmetrical concrete puddle mirror).',
  },
  OTS_VISTA: {
    shotKey: 'OTS_VISTA',
    label: '过肩共享远景视角(35mm OTS)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'none',
    cnCameraRule: '35mm 电影过肩镜头 OTS（左肩或右肩自由切换）；前景一侧仅露柔和虚化的海蓝长发背影、一只天蓝小鲸鳍耳与肩线（绝不露正脸、不画鲸尾），焦点清晰落在前方震撼的本曲专属宏景奇观',
    enCameraDirective: 'Immersive 35mm over-the-shoulder shot from behind the sky-blue haired anime girl blurred hair, light-blue whale-fin ear silhouette, and shoulder (NO face visible, NO whale tail), focused sharply onto an extraordinary song-native vista ahead.',
  },
  HIGH_DIAGONAL: {
    shotKey: 'HIGH_DIAGONAL',
    label: '45°高位斜俯拍空间几何(28mm)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'subtle_tiny',
    cnCameraRule: '28mm 45° 高机位斜角俯拍（绝对禁止画成“90°正顶拍圆形水泥观景台”！）；借由斜坡电车街、江南拱桥流水、戏台雕花回廊、雨夜斑马线或山海盘道构建凌厉对角空间构图，海蓝长发主角自然穿梭其间，不看镜头',
    enCameraDirective: 'Dynamic 28mm 45-degree high-angle diagonal composition over iconic song-native architecture, coastal slope, bridge, or theatrical hall (STRICTLY FORBIDDEN to draw a circular concrete observation platform from straight top-down!), sky-blue haired anime girl candidly in motion below, NOT looking at camera.',
  },
  CLIMAX_CENTERPIECE: {
    shotKey: 'CLIMAX_CENTERPIECE',
    label: '全片情绪爆发核心奇观(35mm高潮名场面)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'natural_varied',
    cnCameraRule: '35mm 全片最高情绪张力核心名场面（严禁千篇一律画“女孩从左往右奔跑”！必须紧扣本曲最高潮意象定制独一无二的剧场级大场面——如风雪戏台红袖翻飞火光漫天、万道破晓金光刺穿云海、海滨夏夜烟火仙女棒绽放、蓝调海港灯塔长风等）；全画面严格只有主角 1 位海蓝长发少女，绝不看镜头',
    enCameraDirective: 'Monumental 35mm emotional climax centerpiece masterpiece tailored strictly to this song peak lyric moment (NOT a generic sideways running pose!); ONLY ONE sky-blue haired anime girl immersed in breathtaking light, weather, and motion energy, completely candid and NOT looking at camera.',
  },
};

const MID_SHOT_KEYS = [
  'GRAND_ESTABLISH',
  'WORLD_TABLEAU',
  'SCENERY_ARCHITECTURAL',
  'SCENERY_ATMOSPHERE',
  'LOW_HEROIC',
  'WINDOW_THRESHOLD',
  'SIDE_TRACKING',
  'THREE_QUARTER_ACTION',
  'EMOTIONAL_PROFILE',
  'SILHOUETTE_LIGHT',
  'OTS_VISTA',
  'HIGH_DIAGONAL',
  'CLIMAX_CENTERPIECE',
];

function hashStringSeed(str = '') {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h >>> 0);
}

/** 按歌名哈希生成去重复的默认动态机位序列（供 LLM 缺省或局部不合规时兜底，绝不让不同歌套同一 12 格顺序！） */
function getCinemaSlotsForCount(n, seedTitle = '') {
  const k = Math.max(3, Math.min(12, Number(n) || 12));
  const seed = hashStringSeed(String(seedTitle || 'default'));
  const pool = [...MID_SHOT_KEYS];
  // 按歌名确定性 Fisher-Yates 洗牌，确保每首歌默认机位节奏都不相同，同时保证包含至少 2 幕纯空镜与高潮幕
  for (let i = pool.length - 1; i > 0; i--) {
    const j = (seed + i * 2654435761) % (i + 1);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const midCount = Math.max(1, k - 2);
  const chosenMid = [];
  // 确保必选至少 1 个建筑空镜 + 1 个氛围空镜 + 1 个高潮核心幕（按歌名放在不同位置！）
  const mustHave = ['SCENERY_ARCHITECTURAL', 'SCENERY_ATMOSPHERE', 'CLIMAX_CENTERPIECE'];
  for (const key of mustHave) {
    if (chosenMid.length < midCount) chosenMid.push(key);
  }
  for (const key of pool) {
    if (chosenMid.length >= midCount) break;
    if (!chosenMid.includes(key)) chosenMid.push(key);
  }
  // 将高潮核心幕放到后半程（倒数第 2~3 位），其余中段按歌名洗牌排布
  const nonClimax = chosenMid.filter((x) => x !== 'CLIMAX_CENTERPIECE');
  for (let i = nonClimax.length - 1; i > 0; i--) {
    const j = (seed * 3 + i * 97) % (i + 1);
    [nonClimax[i], nonClimax[j]] = [nonClimax[j], nonClimax[i]];
  }
  if (chosenMid.includes('CLIMAX_CENTERPIECE')) {
    const insertAt = Math.max(0, nonClimax.length - 1 - (seed % 2));
    nonClimax.splice(insertAt, 0, 'CLIMAX_CENTERPIECE');
  }
  const fullKeys = ['POSTER_HERO', ...nonClimax.slice(0, midCount), 'OUTRO_HERO'].slice(0, k);
  return fullKeys.map((key, idx) => ({
    ...(SHOT_GRAMMAR_LIBRARY[key] || SHOT_GRAMMAR_LIBRARY.WORLD_TABLEAU),
    slot: idx + 1,
  }));
}

// 兼容旧引用（封面默认使用 POSTER_HERO）
const CINEMA_SHOT_SLOTS_12 = getCinemaSlotsForCount(12, 'classic');

// 8 套视觉质感与色彩逻辑泾渭分明的剧场级画风基调库（对标《琵琶曲》高对比华丽精细度，彻底消灭“所有歌都是同一种淡彩白昼画风”！）
const STYLE_ARCHETYPES = {
  guofeng_jewel_opera: {
    id: 'guofeng_jewel_opera',
    cnName: '《琵琶曲》黄金美学升级版 · 东方工笔重彩华丽国漫剧场版（高精细墨线、浓淡冷暖撞色、绝佳质感与光影层次）',
    enStyleDirective: 'MASTERPIECE 2D Chinese classical theatrical anime film still (luxurious guoman fine cel illustration on par with top Tang/Ming historical animation), ultra-crisp delicate calligraphic black ink lineart, rich jewel-tone painterly shading with refined atmospheric depth, luminous warm-vs-cool lighting craft, exquisite architectural and textile craftsmanship, zero washed-out flat beige, full-bleed 16:9 widescreen.',
    narrativeArcGuide: '适合史诗国风/戏腔/古风曲目（对标《琵琶曲》丰富变化！）：画风保持统一东方工笔重彩，但严禁 12 幕全部画红帷幕与远山火海！按故事起承转合跨场景推进：宁静雪桥古街/梅枝庭院/暖烛后台梳妆台与华灯古戏楼（前 6 幕完全无战火、无满屏红帘！）→ 仅在高潮第 7~9 幕集中爆发红幕飞雪与远山烽火（不超过 2~3 幕！）→ 末段雪霁晨光古瓦与红梅孤影的清寂余韵。',
  },
  citypop_summer_cel: {
    id: 'citypop_summer_cel',
    cnName: '90年代日系海滨复古赛璐璐 · 明亮通透阳光剧场版（干净赛璐璐色块、清爽高饱和夏日质感、零阴郁灰雾）',
    enStyleDirective: 'VIBRANT 1990s retro Japanese summer theatrical cel-animation film still (inspired by Hiroshi Nagai and classic seaside anime cinema), crisp hand-inked dark contours with clean bold cel-shaded shadow shapes, luminous translucent skies, cheerful sunlit color harmony, crystal-clear crisp summer air with zero gloomy mist or muddy brown wash, full-bleed 16:9 widescreen.',
    narrativeArcGuide: '适合甜美轻快/夏日海滨/青春恋爱曲目：保持统一 90s 赛璐璐清爽画风，12 幕穿行于 8~10 个不同夏日生活切片（电车站、海滩遮阳伞、灯塔、花墙单车小巷、汽水小店、旋转木马、夕阳海堤、夏夜灯串海滨），每个道具最多出现 1~2 次。',
  },
  wongkarwai_analog_film: {
    id: 'wongkarwai_analog_film',
    cnName: '35mm复古胶片文艺公路电影 · 柔和颗粒与优雅电影光影手账美学（昼夜冷暖交替、拒绝全片黑夜雨街复读）',
    enStyleDirective: 'POETIC 35mm analog film theatrical anime still (Kodak Portra & CineStill 35mm cinematic color grading), refined thin ink contours, subtle organic 35mm film grain, natural soft light halation, rich painterly filmic color harmony and deep cinema lens atmosphere, full-bleed 16:9 widescreen.',
    narrativeArcGuide: '适合旅行/文艺/怀旧公路电影曲目：保持统一 35mm 胶片电影质感，但**严禁 12 幕全是黑夜湿路面+黄色路灯+灯塔+明信片！** 必须真实展现旅途从白昼到黄昏再到清晨的丰富风景：晴朗午后田野绿皮车 → 阳光异国石板街花摊 → 明亮街角书店/咖啡馆午茶 → 海岸公路骑行 → 仅 2~3 幕进入微雨暮色夜车/港口沉思 → 清晨薄雾海风与温暖晴朗日出告别！每个意象（明信片、灯塔、路灯、雨窗）全片最多出现 1~2 次。',
  },
  kyoto_astral_radiance: {
    id: 'kyoto_astral_radiance',
    cnName: '京阿尼×紫罗兰永恒花园 · 高精细通透电影光影剧场版（细腻发丝光感、辽阔空气透视、自然真实日常至壮阔破晓）',
    enStyleDirective: 'BREATHTAKING high-budget Kyoto Animation theatrical anime masterpiece still (Violet Evergarden prestige luminous rendering), razor-fine delicate linework, translucent jewel-like natural lighting, exquisite hair-strand backlighting, rich multi-layered sky and architectural atmospheric perspective, full-bleed 16:9 widescreen.',
    narrativeArcGuide: '适合励志/成长/辽阔飞翔曲目：保持统一京阿尼华丽通透电影质感，**严禁 12 幕反复画同一根垂直劈下来的金色大光柱或魔法阵圆盘！** 按真实动人的成长日常到晴空飞翔推进：静谧暮色教室/微雨公交站/暖灯书桌折纸鹤 → 晚风河桥步行/星夜山坡小径 → 仅 2 幕出现破晓粉金云海日出与放飞纸飞机 → 末段开阔明亮的蓝天白云草坡、湛蓝悬崖海景、成群白鸟与暖阳微风！',
  },
  ghibli_pastoral_gouache: {
    id: 'ghibli_pastoral_gouache',
    cnName: '吉卜力田园手绘水粉动画（Kazuo Oga 厚实手绘水粉云海、翡翠山坡与红瓦乡野）',
    enStyleDirective: 'LUSH traditional hand-painted Studio Ghibli poster-color gouache theatrical film still (Kazuo Oga painterly landscape mastery), expressive opaque watercolor and gouache brushwork on towering sunlit summer cumulus clouds, sweeping emerald grass slopes, rustic red-tile country roofs, warm golden-green sunlit leaves, fine expressive hand-drawn ink character lines, rich painterly texture, full-bleed 16:9 widescreen.',
    narrativeArcGuide: '适合田园/风/青春奔跑/山野怀旧曲目：围绕盛夏风车山坡、乡野小站、翻涌云海与晚风草浪展开，从清爽晨风起步 → 烈日绿坡与云影驰骋 → 金紫暮霞山巅大风起 → 晚风微凉的温柔成长回眸。',
  },
  chinese_ink_gongbi: {
    id: 'chinese_ink_gongbi',
    cnName: '东方神话青绿工笔×水墨重彩动画（大鱼海棠美学·石青石绿×朱砂海棠×海天奇观）',
    enStyleDirective: 'EXQUISITE 2D Chinese mythic theatrical animation film still (inspired by Big Fish & Begonia and Tang-Song mineral pigment gongbi ink painting), delicate calligraphic dark ink contours, luminous mineral azurite-turquoise, jade green, warm cinnabar-vermilion and antique gold washes, swirling sacred clouds, luminous bioluminescent water reflections, lush painterly depth, full-bleed 16:9 widescreen.',
    narrativeArcGuide: '适合深海奇幻/东方神话/江南婉约曲目：融合青绿山水、朱红圆楼/海棠、幽蓝深海与云天倒影，构建神秘优雅的东方梦境流转。',
  },
  storybook_oil_nocturne: {
    id: 'storybook_oil_nocturne',
    cnName: '星夜厚涂油画童话绘本 · 天鹅绒夜空与暖金提灯（质感笔触与浪漫童话光晕）',
    enStyleDirective: 'LUXURY illustrated theatrical picture-book gouache & oil-pastel film still, tactile velvety matte-painterly canvas brushwork, deep plum-indigo starry night skies filled with luminous constellations, cozy glowing warm honey-gold brass lanterns and fairy lights, refined charming 2D anime character lineart, enchanted atmospheric depth, full-bleed 16:9 widescreen.',
    narrativeArcGuide: '适合童话/星夜/温暖治愈民谣曲目：以星辰、暖灯、微光萤火与天鹅绒夜色为主调，营造童话绘本般的静谧奇幻温度。',
  },
  shinkai_neon_rain: {
    id: 'shinkai_neon_rain',
    cnName: '新海诚都市霓虹雨夜 · 赛博玻璃倒影与通透电车光影',
    enStyleDirective: 'HYPER-VIVID modern urban theatrical Japanese anime film still (Makoto Shinkai nocturnal rain cinema), crisp thin dark ink contours, razor-sharp raindrop streaks, glowing cyan, magenta, and warm amber neon reflections across rain-slick city streets and commuter train windows, lush blue-hour urban skyline bokeh, full-bleed 16:9 widescreen.',
    narrativeArcGuide: '适合现代都市情感/雨夜/独白曲目：以都会雨夜、电车车厢、天桥霓虹与雨后初霁的城市天际线推进情绪。',
  },
};

// 向后兼容旧版 styleArchetype 别名，避免已有脚本或缓存报错
const STYLE_ARCHETYPE_ALIASES = {
  wuxia_epic_cel: 'guofeng_jewel_opera',
  ghibli_watercolor: 'ghibli_pastoral_gouache',
  shinkai_cinema: 'shinkai_neon_rain',
  iwai_pastel_film: 'wongkarwai_analog_film',
  storybook_gouache: 'storybook_oil_nocturne',
};

function resolveStyleArchetype(id = '') {
  const key = STYLE_ARCHETYPE_ALIASES[id] || id;
  return STYLE_ARCHETYPES[key] || null;
}

// 世界观物理常识合约（硬约束：杜绝鲸鱼在马路上走、蓝精灵怪宠等违背常识的 AI 幻觉！）
const WORLD_PHYSICS_RULES = {
  grounded_modern: {
    id: 'grounded_modern',
    cnRule: '现代写实物理常识：100% 遵守现实世界逻辑——严禁任何鲸鱼、海洋生物、发光精怪出现在马路、街道、桥面或半空漂浮！严禁画双脚站立的蓝色小怪物/蓝精灵！全画面严格只有主角 1 人，所有建筑、天气、道具完全贴合现代日常。',
    enRule: 'STRICT GROUNDED REAL-WORLD PHYSICS: ZERO whales, marine animals, or floating fantasy creatures on roads, streets, bridges, or in mid-air! ZERO bipedal blue Smurf/blob creatures! Strictly ONE human anime girl only in a 100% physically plausible modern setting.',
  },
  poetic_ancient: {
    id: 'poetic_ancient',
    cnRule: '古典写实诗意常识：遵循古代真实空间与物理逻辑——鲸鱼绝不能走上陆地、石桥、街巷或庭院，也严禁画蓝色人形小怪物或克隆双胞胎；建筑、服饰、花木与天气自然统一。',
    enRule: 'GROUNDED POETIC HISTORICAL WORLD PHYSICS: ZERO whales walking on land, stone bridges, streets, or courtyards! ZERO bipedal blue Smurf/blob monsters and ZERO twin clones! Coherent historical-poetic setting.',
  },
  dream_fantasy: {
    id: 'dream_fantasy',
    cnRule: '东方奇幻梦境常识（仅限海洋/云海/星梦题材）：允许海天倒流、云海行舟、优雅真实的巨型发光蓝鲸游弋于【深海水中或遥远辽阔云海天际】；但两条红线绝不可碰：① 鲸鱼永远只能游在水里或遥远天际云海中，严禁在陆地/桥面/路上行走或被人牵着跑！② 严禁画任何双脚站立/长着手臂像蓝精灵一样的蓝色人形怪宠，也严禁双胞胎分身！',
    enRule: 'POETIC ORIENTAL DREAM-FANTASY PHYSICS: Real anatomical graceful giant whales are ONLY permitted swimming deep UNDERWATER or gliding FAR AWAY in vast sky-clouds — STRICTLY FORBIDDEN for any whale to walk/float on land, bridges, or roads or be led by hand! STRICTLY FORBIDDEN to draw any bipedal blue Smurf-like blob creature with arms/legs, and NEVER two twin anime girls!',
  },
};

function inferDefaultWorldAndStyle({ title = '', artist = '', moodHint = '', lyricSnippet = '' } = {}) {
  const bag = `${title} ${artist} ${moodHint} ${lyricSnippet.slice(0, 420)}`;
  if (/(大鱼|海底|像鱼|深海|鲲|海棠|沉眠|天空的海底)/i.test(bag)) {
    return { styleId: 'chinese_ink_gongbi', physicsId: 'dream_fantasy' };
  }
  if (/(赤伶|琵琶曲|关山酒|春庭雪|牵丝戏|霜雪千年|大明|雍正|长安|烽烟|边关|戏台|戏腔|水袖)/i.test(bag)) {
    return { styleId: 'guofeng_jewel_opera', physicsId: 'poetic_ancient' };
  }
  if (/(咏春|锦鲤抄|吹梦到西洲|九张机|古风|国风|江南|汉服|油纸伞|青瓦)/i.test(bag)) {
    return { styleId: 'chinese_ink_gongbi', physicsId: 'poetic_ancient' };
  }
  if (/(小手拉大手|恋爱循环|夏天的风|告白气球|甜甜的|暖暖|汽水|波子汽水|海滨小镇|游乐园|旋转木马)/i.test(bag)) {
    return { styleId: 'citypop_summer_cel', physicsId: 'grounded_modern' };
  }
  if (/(旅行的意义|最后一页|富士山下|十年|后来|我怀念的|慢慢喜欢你|体面|胶片|火车|明信片|咖啡馆|书店|日记)/i.test(bag)) {
    return { styleId: 'wongkarwai_analog_film', physicsId: 'grounded_modern' };
  }
  if (/(隐形的翅膀|追光者|光年之外|星辰大海|倔强|海阔天空|翅膀|破晓|日出|云海|逆风|光翼)/i.test(bag)) {
    return { styleId: 'kyoto_astral_radiance', physicsId: 'grounded_modern' };
  }
  if (/(起风了|稻香|风吹麦浪|绿光|风车|草坡|田野|宫崎骏)/i.test(bag)) {
    return { styleId: 'ghibli_pastoral_gouache', physicsId: 'grounded_modern' };
  }
  if (/(小幸运|夜空中最亮的星|童话|虫儿飞|星茶会|星夜)/i.test(bag)) {
    return { styleId: 'storybook_oil_nocturne', physicsId: 'grounded_modern' };
  }
  return { styleId: 'shinkai_neon_rain', physicsId: 'grounded_modern' };
}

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
  if (/(海底|像鱼|雨爱|凄美地|大鱼|富士山下|十年|后来|消愁|体面|年少有为|说散就散|失恋|眼泪|孤独|深海|低沉|忧伤|哀伤|沉静|寂静|深夜|散落|遗憾|难过|哭|痛|悲|残酷|坠落|流浪|别离|怀念|最后一页|追忆|回忆|放手|错过|雨夜|心碎|离别)/i.test(bag)) {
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
  spokenFraming: process.env.MV_SPOKEN_FRAMING !== 'false', // 默认开启同声纹开场打招呼 + 片尾一键三连/评论区点歌口播（利用歌曲自然前奏/尾奏空窗，不抢拍）
  coverLayout: process.env.MV_COVER_LAYOUT || 'minimal', // 默认极简电影海报封面
  sceneCount: Math.max(3, Math.min(12, Number(process.env.MV_SCENE_COUNT || 12))), // 对齐《琵琶曲》12幕旗舰基准
  recommendationsFile: process.env.SONG_RECOMMENDATIONS_FILE || path.join(__dirname, 'song-recommendations.json'),
  refLeadImage: process.env.MV_REF_LEAD_IMAGE
    || (fs.existsSync('/opt/qq-cover/ref_xiaojingjing_clean.jpg')
      ? '/opt/qq-cover/ref_xiaojingjing_clean.jpg'
      : '/opt/qq-cover/ref_xiaojingjing_face.jpg'), // 优先纯净中性身份母图（无卫衣/皱眉/托腮姿势污染）
  imageOutDir: process.env.MV_IMAGE_OUT_DIR || (fs.existsSync('/opt/qq-bridge/audio/images') ? '/opt/qq-bridge/audio/images' : path.join(os.tmpdir(), 'dsh-mv-scenes')),
};

function normalizeSongLookupKey(s = '') {
  return String(s || '').replace(/[《》「」『』""''（）()\s·\-_—]/g, '').toLowerCase();
}

function lookupSongPreset(songName = '') {
  const key = normalizeSongLookupKey(songName);
  if (!key) return null;
  try {
    if (!fs.existsSync(DEFAULTS.recommendationsFile)) return null;
    const raw = JSON.parse(fs.readFileSync(DEFAULTS.recommendationsFile, 'utf8'));
    const all = [
      ...(Array.isArray(raw?.pools?.meme) ? raw.pools.meme : []),
      ...(Array.isArray(raw?.pools?.comfort) ? raw.pools.comfort : []),
    ];
    return all.find((x) => normalizeSongLookupKey(x?.song || '') === key)
      || all.find((x) => {
        const k = normalizeSongLookupKey(x?.song || '');
        return k && (k.includes(key) || key.includes(k));
      })
      || null;
  } catch {
    return null;
  }
}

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

async function callDraw16x9(prompt, {
  style = 'none',
  hasHero = false,
  shotSpec = null,
  enStyleDirective = '',
  enPaletteLighting = '',
  enOutfit = '',
  enSceneVisual = '',
  enWorldPhysics = '',
  fixDirective = '',
  log = console.error,
} = {}) {
  // 1) 优先尝试免费 Agnes `agnes-image-2.5-flash` 2K 16:9 剧场版二次元绘图
  // 关键升级：把【专属艺术媒介画风 + 本曲色彩光线逻辑 + 本幕专属画面】放在最靠前的高权重位置，
  // 彻底解决旧版“千字固定机位套话把画风和画面淹没导致所有歌长得一模一样”的顽疾！
  // 同时：仅第1/第12幕绑定脸部母图，其余幕全部用强英文发色/鲸耳特征锁确保主角绝不漂移成黑发路人。
  try {
    fs.mkdirSync(DEFAULTS.imageOutDir, { recursive: true });
    const agnesOut = path.join(DEFAULTS.imageOutDir, `agnes-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.jpg`);
    const shouldUseFaceRef = shotSpec ? Boolean(shotSpec.useFaceRef) : Boolean(hasHero);
    const refImg = shouldUseFaceRef && DEFAULTS.refLeadImage && fs.existsSync(DEFAULTS.refLeadImage) ? DEFAULTS.refLeadImage : '';
    const camHead = shotSpec?.enCameraDirective ? `CAMERA & FRAMING: ${shotSpec.enCameraDirective}` : '';
    const antiStare = shotSpec && !shotSpec.allowFrontGaze
      ? 'CANDID FILM STILL: character is completely absorbed in the scene, NEVER looking at the camera.'
      : '';
    const tailRule = shotSpec?.tailMode === 'none'
      ? 'NO whale tail visible anywhere in frame.'
      : '';
    const styleLine = enStyleDirective
      || STYLE_ARCHETYPES.shinkai_neon_rain.enStyleDirective;
    const heroIdentityEn = hasHero
      ? [
        refImg
          ? 'PROTAGONIST LOCK: inherit ONLY from Image 1 the cute anime girl face shape, vivid sapphire-blue eyes, long flowing sky-blue gradient hair with wispy bangs, and light-blue scalloped whale-fin ear accessories (DO NOT inherit Image 1 white shirt, neutral studio background, or stiff straight-ahead posture; transform art brushwork, dramatic lighting, pose, and outfit 100% into this film style!).'
          : 'PROTAGONIST IDENTITY LOCK: strictly the SAME cute anime girl with long flowing sky-blue gradient hair, wispy bangs, sapphire-blue eyes, and light-blue scalloped whale-fin ear accessories (NEVER black hair, NEVER brown hair, NEVER twin clones).',
        enOutfit ? `PROTAGONIST OUTFIT LOCK (consistent across all scenes, proper footwear, NEVER barefoot): ${enOutfit}.` : '',
      ].filter(Boolean).join(' ')
      : 'PURE ENVIRONMENT / STILL-LIFE SHOT: strictly ZERO people and ZERO human faces in frame.';
    const agnesPrompt = [
      fixDirective ? `CRITICAL FIX REQUIREMENT: ${fixDirective}.` : '',
      `ART STYLE & MEDIUM: ${styleLine}`,
      enPaletteLighting ? `COLOR LOGIC & LIGHTING: ${enPaletteLighting}.` : '',
      enSceneVisual ? `SCENE SUBJECT & ACTION: ${enSceneVisual}.` : '',
      camHead,
      antiStare,
      heroIdentityEn,
      enWorldPhysics || '',
      String(prompt || '').slice(0, 750),
      tailRule,
      'STRICT EXCLUSIONS: NOT photorealistic, NOT 3D plastic CG, NEVER empty gray/white fog, NEVER circular concrete observation platform top-down, NEVER generic hanging wind chimes with birds, NEVER indoor wooden tea desk looking out a window, strictly CLOSED LIPS (never open mouth singing), NO instrument-playing close-up hands, NO barefoot, NO bipedal blue Smurf/blob monsters, NO whales on land/roads/bridges, STRICTLY ZERO Chinese/English/Japanese text, calligraphy, poems, subtitles, signs, letters, numbers, watermarks, borders, or red boxes, wholesome all-ages respectful framing (no upskirt/suggestive angles).',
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
      negative: '文字, 汉字, 书法字, 日文, 英文, 字母, 数字, 水印, 签名, 边框, 黑边, 上下黑边, 大片空白背景, 纯色灰雾背景, 枯树枝, 猫耳, 兽耳, 丑陋, 畸形手, 多余肢体, 低画质, 模糊, 3D塑料感, 低角度仰拍裙底, 仰视裙底, 裙底, 走光, 内衣, 内裤, 胖次, 暴露, 性感, 擦边, 色情引导, 赤脚, 裸足, 盘腿坐, 抱膝坐, 秋千, 坐姿抬腿, NSFW, upskirt, panty shot, underwear, lingerie, suggestive pose, barefoot, knees up, sitting on swing',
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
  const preset = lookupSongPreset(title);
  const fullHint = [moodHint, preset?.mvConcept].filter(Boolean).join('；');
  const moodKey = SONG_MOOD_PROFILES[songMood] ? songMood : inferSongMood({ title, artist, moodHint: fullHint });
  const moodProf = SONG_MOOD_PROFILES[moodKey];
  const prompt = [
    '精致日系剧场版动画电影海报插画（京阿尼与新海诚电影级光影质感），16:9 宽屏满幅构图，画面饱满富有三层景深层次。',
    `画面右侧三分之一位置是一位可爱的动漫少女（${BIG_FAT_FISH_DNA}），${moodProf.visualActing}，根据本首歌世界观穿着高度契合歌曲氛围的精致服饰，静静凝望远方（严格闭唇不张嘴唱歌，严禁赤脚）。`,
    `整体场景、色调与道具意象必须 100% 专属定制于歌曲《${title}》${artist ? `（${artist}）` : ''}的${original ? '原创单曲' : '翻唱单曲'}灵魂`,
    fullHint ? `：${fullHint}` : '（必须紧扣歌名意象原创饱满华丽的场景，切忌空旷枯枝或单调纯色灰底！）',
    '。画面左侧三分之一保留柔和较暗的环境景深（如阴影亭檐、幽深花枝、远山夜色或微光灯影）以清晰衬托极简封面标题，绝非一片空白灰雾。边缘满幅无边框，严禁出现任何文字、书法字、字母、数字、水印或红框。',
  ].join('');
  log(`[mv-maker] 🎨 绘制《${title}》16:9 专属主视觉（情绪戏路：${moodProf.label}）…`);
  const file = await callDraw16x9(prompt, { style, hasHero: true, shotSpec: CINEMA_SHOT_SLOTS_12[0], log });
  log(`[mv-maker] 16:9 主视觉已生成: ${file}`);
  return file;
}

/**
 * 构图与景别自适应的人物描述拼装器：
 * 彻底杜绝「每幕都强行粘贴同一段表情+甩尾巴文案导致9幕全是一个表情+大尾巴漂浮在脸旁」的视觉克隆！
 */
function buildHeroClauseForShot(slot, artBible, moodProf) {
  if (!slot.hasHero) {
    if (slot.shotKey === 'INSERT') {
      return '本幕为 100mm 电影微距细节特写 INSERT（画面中严禁出现人物脸部、鞋子、腿部、全身，严禁出现鲸鱼尾巴！），仅优雅展现少女一只纤细素手与契合本曲配色质感的精致衣袖和周围诗意物象的微距互动。';
    }
    return '本幕为高质感饱满三层景深纯景物/静物空镜电影镜头，画面中严禁出现任何人物与动物角色，专注空间光影与氛围叙事。';
  }

  let tailClause = '';
  if (slot.tailMode === 'none') {
    tailClause = '（特写/近景/过肩构图，画面中绝对不要强行画出鲸鱼尾巴！）';
  } else if (slot.tailMode === 'natural_right') {
    tailClause = '，天蓝色鲸尾在裙摆后方向画面右后方自然轻垂';
  } else if (slot.tailMode === 'natural_back' || slot.tailMode === 'natural_behind') {
    tailClause = '，天蓝色鲸尾从身后裙摆下方自然垂坠舒展（不刻意硬弯向镜头一侧）';
  } else if (slot.tailMode === 'subtle_tiny') {
    tailClause = '，远景/顶拍轮廓隐约可见一抹天蓝色长发与细小鲸尾剪影即可';
  } else {
    tailClause = '，天蓝色鲸尾随自然步态轻盈舒展';
  }

  const gazeClause = slot.allowFrontGaze
    ? `${moodProf.visualActing}`
    : '完全沉浸在当下环境与动作中，自然生动、绝不直视镜头摆拍，唇瓣自然闭合（严禁张嘴唱歌）';

  if (slot.shotKey === 'OTS' || slot.shotKey === 'OTS_VISTA') {
    return `前景一侧仅露主角（${BIG_FAT_FISH_FACE_DNA}；本曲服装：${artBible.outfit}）虚化的后脑海蓝长发、一侧天蓝小鲸鳍耳与背肩轮廓，绝不露正脸，不画鲸尾。`;
  }
  if (slot.shotKey === 'EWS' || slot.shotKey === 'TOP_DOWN' || slot.shotKey === 'GRAND_ESTABLISH' || slot.shotKey === 'HIGH_DIAGONAL') {
    return `画面中远处的海蓝长发动漫少女（保持醒目海蓝渐变长发与小鲸鳍耳，严禁变成黑发；穿着本曲服饰：${artBible.outfit}，穿得体鞋袜）自然融入宏阔场景之中${tailClause}，完全沉浸不看镜头。`;
  }
  return `主角为同一位可爱的人类动漫少女（保持海蓝渐变长发，严禁黑发，严禁画猫耳或兽耳，${BIG_FAT_FISH_FACE_DNA}${tailClause}；本曲服装：${artBible.outfit}），${gazeClause}，穿得体鞋袜或垂地长裙（严禁赤脚）。`;
}

/**
 * 全自动 VLM 视觉合理性与连贯性质检门禁（qwen3-omni-flash）：
 * 把 12 幕拼成 3 张高清 2×2 审查图（每格 640×360，清晰可见全部细节与文字/人物异常），
 * 逐幕校验：① 物理世界观常识（严禁鲸鱼上路/人形蓝精灵怪宠/悬浮断肢）；② 角色完整性（严禁双胞胎分身/张嘴唱歌/赤脚/换装漂移）；
 * ③ 零多余文字与水印；④ 机位合约合规性；⑤ 严禁室内桌茶窗老套路；⑥ 画风与时空连贯性。
 * 返回每幕 pass/score/issues/fixDirective，供调用方自动重画不合格单帧！
 */
async function auditBatchGridWithVlm(items, { title, artBible, worldPhysicsRule, canonicalRefPath = '', log = console.error } = {}) {
  const key = readDashscopeKey();
  if (!key || !items.length) return [];
  const tmpGrid = path.join(os.tmpdir(), `vlm-qa-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.jpg`);
  const tmpRef = path.join(os.tmpdir(), `vlm-ref-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.jpg`);
  try {
    const py = `
import sys, json
from PIL import Image, ImageDraw
items = json.loads(sys.argv[1])
out_p = sys.argv[2]
tw, th = 640, 360
cols = 2 if len(items) > 1 else 1
rows = (len(items) + cols - 1) // cols
canvas = Image.new("RGB", (tw * cols, th * rows), (14, 18, 26))
draw = ImageDraw.Draw(canvas)
for idx, it in enumerate(items):
    r, c = divmod(idx, cols)
    im = Image.open(it["path"]).convert("RGB").resize((tw, th), Image.Resampling.LANCZOS)
    canvas.paste(im, (c * tw, r * th))
    tag = f"#{it['slot']} {it['shotKey']}"
    draw.rectangle([c * tw + 8, r * th + 8, c * tw + 8 + len(tag) * 8 + 14, r * th + 32], fill=(0, 0, 0))
    draw.text((c * tw + 14, r * th + 13), tag, fill=(255, 255, 255))
canvas.save(out_p, "JPEG", quality=86)
`;
    const gridPayload = items.map((it) => ({ slot: it.slot, shotKey: it.shotKey, path: it.path }));
    await new Promise((resolve, reject) => {
      execFile(DEFAULTS.pythonBin, ['-c', py, JSON.stringify(gridPayload), tmpGrid], { timeout: 25000 }, (err) => {
        if (err) reject(err);
        else resolve();
      });
    });
    const b64 = fs.readFileSync(tmpGrid).toString('base64');
    let refB64 = '';
    if (canonicalRefPath && fs.existsSync(canonicalRefPath)) {
      try {
        const refPy = `
import sys
from PIL import Image
im = Image.open(sys.argv[1]).convert("RGB").resize((640, 360), Image.Resampling.LANCZOS)
im.save(sys.argv[2], "JPEG", quality=85)
`;
        await new Promise((resolve, reject) => {
          execFile(DEFAULTS.pythonBin, ['-c', refPy, canonicalRefPath, tmpRef], { timeout: 15000 }, (err) => (err ? reject(err) : resolve()));
        });
        if (fs.existsSync(tmpRef)) refB64 = fs.readFileSync(tmpRef).toString('base64');
      } catch {}
    }
    const slotListDesc = items
      .map((it) => `- #${it.slot} [${it.shotKey}]: 预期=${it.expectedSummary}`)
      .join('\n');
    const prompt = [
      refB64
        ? `你是极其严格的剧场版动画美术总监与人物一致性审片官。第一张图是本片【标准主角基准图 (#1)】（可爱二次元海蓝渐变长发少女 + 天蓝小鲸鳍耳 + 本片统一服饰）；第二张图是待检的 ${items.length} 幕分镜拼图（每格左上角标有 #幕号 与机位类型）。`
        : `你是极其严格的剧场版动画美术总监与质检官，正在审片《${title}》的 ${items.length} 幕分镜图（图中每格左上角标有 #幕号 与机位类型）。`,
      `本片画风基调：${artBible.artStyle}`,
      `本片统一服装：${artBible.outfit}`,
      `本片世界观物理常识红线：${worldPhysicsRule.cnRule}`,
      '待检分镜清单：',
      slotListDesc,
      '',
      '请逐一严苛检查每一格画面，只要触犯以下任意一条红线，必须把该格判为 pass: false（score <= 5）并给出明确可执行的英文重画修复指令 fixDirective：',
      '1. 【最高一票否决 · 人物形象与画风一致性】把每格出现的主角与基准图对比：必须一看就是同一个 2D 二次元少女！若突然变成半写实/厚涂油画成熟女性脸、发色变成黑发/灰黑发/棕发/银白发（必须是醒目海蓝/天蓝长发！）、脸型画风和其余幕格格不入、或服装明显变成现代普通白T恤/完全不同的衣服，直接一票否决 pass: false！',
      '2. 【物理常识、防恐怖悬空与画面完整度】所有人物必须脚踏实地处于地面/地板/桥梁/台阶等合理物理支撑面上——严禁人物诡异悬空漂浮、贴在楼房外墙/窗框外站立、双脚悬空吊挂半空、或身体穿墙/嵌进墙体中（一经发现立刻 pass:false！）；严禁多宫格拼图套娃（单帧内裂成多张小图）；严禁鲸鱼跑在马路/陆地上或蓝精灵人形怪宠；严禁巨人症比例失调、双胞胎克隆分身、赤脚光脚、张大嘴唱歌或严重畸形手；',
      '3. 【违禁文字/书法/水印】画面内出现任何中文汉字、诗句书法、歌名、招牌字、乱码英文、数字水印或边框；',
      '4. 【机位违规】纯空镜(SCENERY_ARCHITECTURAL / SCENERY_ATMOSPHERE)里混入了人物；纯背影/过肩(SILHOUETTE_LIGHT / OTS_VISTA)里画成正脸；非封面/谢幕幕(#1/#12)正对镜头僵硬摆拍；',
      '5. 【廉价老套模板】室内木桌茶杯看木窗、垂直顶拍圆形水泥观景台、天空挂风铃配飞鸟。',
      '',
      `严格只输出一行合法 JSON（不要 markdown 代码块或解释），results 数组必须完整包含全部 ${items.length} 个指定幕号 [${items.map((it) => it.slot).join(', ')}]，绝不可只输出 1 项或改写幕号：`,
      `{"results":[${items.map((it) => `{"slot":${it.slot},"pass":true,"score":9,"issues":[],"fixDirective":""}`).join(',')}]}`,
    ].join('\n');

    const msgContent = [
      ...(refB64 ? [{ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${refB64}` } }] : []),
      { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } },
      { type: 'text', text: prompt },
    ];

    for (let vlmTry = 1; vlmTry <= 2; vlmTry++) {
      const resp = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'qwen3-omni-flash',
          temperature: 0.12,
          max_tokens: 1400,
          messages: [{
            role: 'user',
            content: msgContent,
          }],
        }),
        signal: AbortSignal.timeout(50000),
      });
      if (!resp.ok) {
        log(`[mv-maker] VLM 质检 HTTP ${resp.status} (try=${vlmTry}): ${(await resp.text()).slice(0, 140)}`);
        continue;
      }
      const j = await resp.json();
      let raw = String(j?.choices?.[0]?.message?.content || '').trim();
      raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
      const s = raw.indexOf('{');
      const e = raw.lastIndexOf('}');
      if (s < 0 || e <= s) continue;
      const parsed = JSON.parse(raw.slice(s, e + 1));
      const rows = Array.isArray(parsed?.results) ? parsed.results : [];
      const expectedSet = new Set(items.map((it) => it.slot));
      const matched = rows.filter((r) => expectedSet.has(Number(r?.slot)));
      if (matched.length >= items.length || vlmTry === 2) {
        if (matched.length < items.length && rows.length === items.length) {
          return rows.map((r, idx) => ({ ...r, slot: items[idx].slot }));
        }
        return matched.length ? matched : rows;
      }
    }
    return [];
  } catch (e) {
    log(`[mv-maker] VLM 分镜质检跳过(${String(e?.message || e).slice(0, 120)})`);
    return [];
  } finally {
    try { if (fs.existsSync(tmpGrid)) fs.unlinkSync(tmpGrid); } catch {}
    try { if (fs.existsSync(tmpRef)) fs.unlinkSync(tmpRef); } catch {}
  }
}

/**
 * 「歌词与热梗择风 × 世界观物理常识合约 × 4幕12镜微连贯时空旅程 × 电影机位错位 × 全自动 VLM 视觉质检」
 * 歌曲专属美术圣经与绘本导演引擎：
 *   1. 根据歌词意象与热梗先选定最贴合的画风基调（中国工笔水墨/宫崎骏水彩/新海诚光影/岩井俊二胶片/治愈绘本/史诗国漫）+ 专属意象库 + 世界观物理红线；
 *   2. 规划 4 幕起承转合的 12 镜微连贯时空链（每幕明确时间/地点/天气如何承接上一幕），杜绝碎片拼贴；
 *   3. 严格落实 12 机位电影摄影错位（仅 2 幕锁脸、第 11 幕默认纯主角情绪高潮动态全景，杜绝鲸鱼上路/蓝精灵怪宠/双胞胎分身）；
 *   4. 出图完毕后自动调用 VLM 视觉质检门禁，对任何不合理单帧按修复指令自动原地重画并复检！
 */
export async function generateStoryboardScenes({
  title,
  artist = '',
  original = false,
  moodHint = '',
  lrcPath = '',
  songMood = '',
  count = DEFAULTS.sceneCount,
  style = 'none',
  enableVlmQa = true,
  log = console.error,
}) {
  const n = Math.max(3, Math.min(12, Number(count) || DEFAULTS.sceneCount));
  const defaultSlots = getCinemaSlotsForCount(n, title);
  const preset = lookupSongPreset(title);
  const effectiveMoodHint = [
    String(moodHint || '').trim(),
    preset?.memeOrigin ? `歌曲背景灵感（仅取画面意象，严禁在画面中写任何诗句或文字！）：${preset.memeOrigin}` : '',
    !moodHint && preset?.mvConcept ? `推荐视觉意象：${preset.mvConcept}` : '',
  ].filter(Boolean).join('；');

  let lyricSnippet = '';
  try {
    if (lrcPath && fs.existsSync(lrcPath)) {
      lyricSnippet = fs.readFileSync(lrcPath, 'utf8').replace(/\[\d{2}:\d{2}(?:\.\d+)?\]/g, '').slice(0, 1100);
    }
  } catch {}
  const moodKey = SONG_MOOD_PROFILES[songMood] ? songMood : inferSongMood({ title, artist, moodHint: effectiveMoodHint, lyricSnippet });
  const moodProf = SONG_MOOD_PROFILES[moodKey];
  const defaults = inferDefaultWorldAndStyle({ title, artist, moodHint: effectiveMoodHint, lyricSnippet });
  let styleArch = resolveStyleArchetype(defaults.styleId) || STYLE_ARCHETYPES.shinkai_neon_rain;
  let worldPhysicsRule = WORLD_PHYSICS_RULES[defaults.physicsId] || WORLD_PHYSICS_RULES.grounded_modern;

  let artBible = {
    styleArchetype: styleArch.id,
    worldPhysics: worldPhysicsRule.id,
    artStyle: styleArch.cnName,
    enStyleDirective: styleArch.enStyleDirective,
    enPaletteLighting: '',
    palette: '契合本曲情绪与季节的强明暗反差电影主辅配色',
    outfit: '契合本曲时代与氛围的精致主题服饰（配得体鞋袜或垂坠长裙，保留海蓝长发与小鲸鱼耳饰特征）',
    motifKit: [],
    continuityJourney: '',
    storyArc: `围绕《${title}》歌词意象与情感递进展开的 ${n} 幕高辨识度剧场版绘本 MV`,
  };
  let plannedScenes = [];

  const key = readDashscopeKey();
  if (key) {
    try {
      const midShotCatalog = MID_SHOT_KEYS
        .map((k) => `  - "${k}" (${SHOT_GRAMMAR_LIBRARY[k].label}): ${SHOT_GRAMMAR_LIBRARY[k].cnCameraRule}`)
        .join('\n');
      const styleOptionsDesc = Object.values(STYLE_ARCHETYPES)
        .map((st) => `  - "${st.id}": ${st.cnName}`)
        .join('\n');
      const physicsOptionsDesc = Object.values(WORLD_PHYSICS_RULES)
        .map((wp) => `  - "${wp.id}": ${wp.cnRule}`)
        .join('\n');
      const styleIdList = Object.keys(STYLE_ARCHETYPES).join('|');
      const ask = [
        `你现在是《琵琶曲》/京阿尼/宫崎骏/王家卫水准的顶级动画电影总导演 + 美术指导 + 色彩设计师，要为歌曲《${title}》${artist ? `（原唱：${artist}）` : ''}打造一套视觉风格极具辨识度、彻底拒绝流水线模板的 ${n} 幕 16:9 剧场版绘本 MV 方案！`,
        effectiveMoodHint ? `歌曲背景与灵感参考：${effectiveMoodHint}` : '',
        lyricSnippet ? `歌词全文/节选：\n${lyricSnippet}` : '',
        '',
        '【核心警训（双红线！）：既要全片画风一致，又严禁把某 1~2 个意象贴满 12 幕！】',
        '1. **风格一致**：全片 12 幕必须共享同一套绘画媒介、线条质感、色彩家族与主角服饰，绝不割裂拼凑；',
        '2. **单意象频次严格限流（≤ 2 幕！）**：绝不能把某一个元素反复复读 8~12 幕（例如：严禁 12 幕全挂红帷幕配远山火海、严禁 12 幕全劈同一道垂直金光柱、严禁 12 幕全是黑夜湿街+黄路灯+灯塔+明信片！）。任意一个核心道具/奇观元素（红幕、烽火、光柱、灯塔、明信片、路灯、电车、纸飞机等）在全片 12 幕中**最多只允许出现 2 次**（至多 3 次）！全片 12 幕必须像《小手拉大手》和《琵琶曲》那样，在统一画风下走过 **8~10 个截然不同的场景空间、室内外切换与昼夜光线变化**，最炸裂的戏剧意象（如烽火、破晓霞光、烟火）只留给高潮 2 幕集中爆发！',
        '',
        '【第一步：确定本曲独一无二的美术画风、色调家族与多元意象清单】',
        `1. 从以下 8 套视觉质感截然不同的画风中选 1 套最契合本曲灵魂的 styleArchetype（系统根据曲风初步推荐 "${styleArch.id}"，若完全契合请优先采用并深挖其极致美感）：`,
        styleOptionsDesc,
        `   参考本曲画风的跨场景叙事与节奏建议：${styleArch.narrativeArcGuide}`,
        '2. 规划本曲全片统一的色彩质感家族（palette）与每幕各自独立的光影时段（每幕单独写 10~18 词英文 enLighting，例如午后阳光、室内暖灯、阴雨蓝调、雪夜月光、清澈晨曦——让 12 幕冷暖明暗富有节奏起伏，绝不 12 幕全黑或 12 幕全同一种光效！）。',
        '3. 选择合理的 worldPhysics（现代日常歌选 grounded_modern，古风歌选 poetic_ancient，仅深海/云海奇幻歌选 dream_fantasy）：',
        physicsOptionsDesc,
        '4. 提炼 **8~10 个互不重复**、100% 源自本曲世界观的丰富生活/故事意象（motifKit），均匀分配到不同幕中——确保没有任何一个意象霸占超过 2~3 幕！并为女主角（海蓝渐变长发 + 天蓝小鲸鳍耳）设计 1 套全片统一的精致专属服饰（含得体鞋袜/长裙，严禁赤脚）。',
        '',
        '【第二步：按本曲独有情绪设计 4 幕 12 镜跨空间故事旅程（至少 8 个不同地点，室内外与明暗错落！）】',
        '12 幕必须有真实的空间移动与时间/光影流动（不要 12 幕站在同一个阳台或同一条雨街原地打转！），每幕写出 timeOfDay、location（尽量每 1~2 幕切换全新空间！）与 connectsFromPrev。',
        '',
        '【第三步：导演自主编排 12 幕电影机位（彻底打散固定模板！）】',
        `• 第 1 幕固定用 "POSTER_HERO"（封面主视觉），第 ${n} 幕固定用 "OUTRO_HERO"（电影谢幕）；`,
        `• 中间第 2~${n - 1} 幕，请你像真正导演一样，根据本首歌每一段歌词的情绪起伏，从以下 13 种机位原语中**自主挑选并自由编排顺序**（硬要求：相邻两幕 shotType 严禁重复；至少包含 2 幕纯无人物空镜 SCENERY_ARCHITECTURAL / SCENERY_ATMOSPHERE；至少使用 8 种不同 shotType；禁止强凑“手摸小物/圆形阳台顶拍/挂风铃飞鸟/平地水坑倒影/向右跑”等套路！）：`,
        midShotCatalog,
        '',
        '【不可违背的 5 条红线】',
        '1. 【严格遵守物理常识 & 绝不画怪宠】严禁鲸鱼上陆地/马路/桥面，严禁蓝精灵人形小怪物，严禁双胞胎分身；全画面有主角时严格只有 1 位海蓝渐变长发少女（切忌写成黑发或古装黑发盘髻，必须明确保留海蓝长发特征！）。',
        '2. 【严禁任何文字/诗句/书法入画】绝对禁止在 image 或 enVisual 中提及或写入任何汉字、古诗句（例如绝不能写“位卑未敢忘忧国”等字样）、英文、日文、招牌字、灯牌字、牌匾字或印章字！任何建筑/商店/戏台一律无字。',
        '3. 【严禁套路画面】严禁“室内木桌+热茶+台灯+看木窗”，严禁“90°正顶拍圆形水泥观景台”，严禁“天空挂风铃/古钟配飞鸟”，严禁非第1/第12幕看镜头摆拍！',
        '4. 【极致画面精致度（对标《琵琶曲》）】每幕必须同时写凝练中文 image（45~75字）和高质量英文 enVisual（32~48 words，直接写给画图模型的具体构图、前景/中景/远景材质、光影与动作细节，有主角时必须明确写 sky-blue long hair，绝不写任何文字/招牌/诗句！）。',
        '5. 【Seedance 10秒运镜英文 motion】每幕配 20~32 词英文 motion，贴合该幕机位，明确 character never turns to camera (for non-#1/#12), strictly closed lips, rigid undeformed props。',
        '',
        '严格输出完整合法 JSON（严禁 markdown 代码块以外解释）：',
        `{"styleArchetype":"${styleIdList}","worldPhysics":"grounded_modern|poetic_ancient|dream_fantasy","artStyle":"本曲专属画风的详细中文艺术描述(只描述绘画质感与风格，不写具体重复道具)","enPaletteLighting":"14~22 words English overall film color grading harmony (medium/grade only, NO recurring props)","palette":"本曲整体色彩美学家族(不含重复道具)","enOutfit":"15~25 words English exact outfit description including proper footwear (NEVER barefoot, NEVER plain white T-shirt unless specified)","outfit":"主角在本曲全片完全统一的精致服装造型(明确搭配海蓝长发与得体鞋袜/长裙，严禁赤脚)","motifKit":["意象1","意象2","意象3","意象4","意象5","意象6","意象7","意象8"],"continuityJourney":"起(1-3幕)...→承(4-6幕)...→转(7-9幕)...→合(10-12幕)...","storyArc":"一句话总结本曲独有世界观与跨空间旅程","scenes":[{"shotType":"POSTER_HERO|GRAND_ESTABLISH|WORLD_TABLEAU|SCENERY_ARCHITECTURAL|SCENERY_ATMOSPHERE|LOW_HEROIC|WINDOW_THRESHOLD|SIDE_TRACKING|THREE_QUARTER_ACTION|EMOTIONAL_PROFILE|SILHOUETTE_LIGHT|OTS_VISTA|HIGH_DIAGONAL|CLIMAX_CENTERPIECE|OUTRO_HERO","timeOfDay":"时段","location":"具体地点(全片至少8个不同场景)","connectsFromPrev":"与上一幕的时空承接","enLighting":"10~16 words English lighting and color temperature specific to THIS single scene","image":"45~75字凝练中文具象分镜(严禁与前几幕重复同一道具/特效，零文字零套路，严禁赤脚)","enVisual":"32~48 words vivid English visual scene prompt unique to THIS scene (fresh props, sky-blue long hair if hero present, proper footwear, ZERO text)","motion":"20~32 words English camera & ambient motion"}, ...严格共${n}项]}`,
      ].filter(Boolean).join('\n');
      let parsed = null;
      const llmCandidates = [
        { model: 'qwen-plus-latest', timeoutMs: 240000 },
        { model: 'qwen-turbo-latest', timeoutMs: 120000 },
      ];
      for (const cand of llmCandidates) {
        try {
          const res = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
            method: 'POST',
            headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
            body: JSON.stringify({
              model: cand.model,
              temperature: 0.78,
              max_tokens: 6500,
              enable_thinking: false,
              response_format: { type: 'json_object' },
              messages: [
                { role: 'system', content: '你是顶级动画电影总导演兼色彩美术总监，痛恨千篇一律的流水线模板，坚持“一歌一画风、一歌一色彩宇宙、一歌一专属分镜编排”，画面精致度与戏剧光影对标《琵琶曲》与顶级剧场版动画。只输出严格完整的 JSON 对象。' },
                { role: 'user', content: ask },
              ],
            }),
            signal: AbortSignal.timeout(cand.timeoutMs),
          });
          if (!res.ok) {
            log(`[mv-maker] 分镜导演 ${cand.model} HTTP ${res.status}，尝试备选模型…`);
            continue;
          }
          const j = await res.json();
          let raw = String(j?.choices?.[0]?.message?.content || '').trim();
          raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
          const s = raw.indexOf('{');
          const e = raw.lastIndexOf('}');
          if (s >= 0 && e > s) {
            const p0 = JSON.parse(raw.slice(s, e + 1));
            if (p0 && Array.isArray(p0.scenes) && p0.scenes.length >= Math.min(6, n)) {
              parsed = p0;
              break;
            }
          }
        } catch (errTry) {
          log(`[mv-maker] 分镜导演 ${cand.model} 异常(${errTry.message})，切换重试…`);
        }
      }
      if (parsed) {
        const resolvedArch = resolveStyleArchetype(parsed.styleArchetype);
            if (resolvedArch) styleArch = resolvedArch;
            if (parsed.worldPhysics && WORLD_PHYSICS_RULES[parsed.worldPhysics]) {
              worldPhysicsRule = WORLD_PHYSICS_RULES[parsed.worldPhysics];
            }
            artBible = {
              styleArchetype: styleArch.id,
              worldPhysics: worldPhysicsRule.id,
              artStyle: String(parsed.artStyle || styleArch.cnName).trim(),
              enStyleDirective: styleArch.enStyleDirective,
              enPaletteLighting: String(parsed.enPaletteLighting || '').trim(),
              enOutfit: String(parsed.enOutfit || '').trim(),
              palette: String(parsed.palette || artBible.palette).trim(),
              outfit: String(parsed.outfit || artBible.outfit).trim(),
              motifKit: Array.isArray(parsed.motifKit) ? parsed.motifKit.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 10) : [],
              continuityJourney: String(parsed.continuityJourney || '').trim(),
              storyArc: String(parsed.storyArc || artBible.storyArc).trim(),
            };
            const scrubLensStare = (txt) => String(txt || '')
              .replace(/(?:微笑着|温柔地|静静地|轻轻地|深情地)?(?:看向镜头|直视镜头|望着镜头|面向镜头|面对镜头|凝视镜头|对着镜头)/g, '望向远方景致')
              .trim();
            const scrubBakedText = (txt) => String(txt || '')
              .replace(/[，,、；;]*\s*(?:标题|歌名|字样|灯牌|霓虹招牌|招牌|牌匾|题字|书法|楹联|字幅)[‘'“"《「]?[^’'”"》」，。；]{1,24}[’'”"》」]?[^，。；]*/g, '')
              .replace(/[‘'“"《「][^’'”"》」]{2,18}[’'”"》」](?:手写灯牌|灯牌|霓虹招牌|招牌|字样|二字|四字|题字|书法|蚀刻字体|牌匾|横幅)?/g, '')
              .replace(/(?:位卑未敢忘忧国|台下人走过|不见旧颜色|戏一折)/g, '')
              .trim();
            const scrubEnText = (txt) => String(txt || '')
              .replace(/(?:calligraphy|inscribed|written|glowing|floating)\s+(?:chinese\s+)?(?:text|characters|words|poem|slogan|title|letters)\s*(?:reading|saying)?\s*["'“][^"'”]{1,40}["'”]?/gi, 'soft glowing atmospheric light')
              .replace(/["'“][^"'”]{1,24}["'”]\s*(?:sign|neon|text|calligraphy|banner|plaque)/gi, 'unlabeled glowing lantern')
              .trim();

            // 导演机位动态校验：保留 LLM 自主挑选的 shotType，同时确保首尾锁锚点、中段不相邻重复且严格禁止看镜头
            let prevMidKey = '';
            const chosenSlots = Array.from({ length: n }, (_, idx) => {
              const item = parsed.scenes[idx] || {};
              let keyPick = String(item?.shotType || '').trim().toUpperCase();
              if (idx === 0) {
                keyPick = 'POSTER_HERO';
              } else if (idx === n - 1) {
                keyPick = 'OUTRO_HERO';
              } else {
                if (!SHOT_GRAMMAR_LIBRARY[keyPick] || keyPick === 'POSTER_HERO' || keyPick === 'OUTRO_HERO' || keyPick === prevMidKey) {
                  keyPick = defaultSlots[idx]?.shotKey || 'WORLD_TABLEAU';
                  if (keyPick === prevMidKey) {
                    keyPick = MID_SHOT_KEYS.find((k) => k !== prevMidKey) || 'WORLD_TABLEAU';
                  }
                }
                prevMidKey = keyPick;
              }
              return {
                ...(SHOT_GRAMMAR_LIBRARY[keyPick] || defaultSlots[idx] || SHOT_GRAMMAR_LIBRARY.WORLD_TABLEAU),
                slot: idx + 1,
              };
            });

            plannedScenes = chosenSlots.map((slot, idx) => {
              const item = parsed.scenes[idx] || {};
              const rawImg = scrubBakedText(String(item?.image || item || '').trim());
              const rawEn = scrubEnText(String(item?.enVisual || '').trim());
              return {
                image: slot.allowFrontGaze ? rawImg : scrubLensStare(rawImg),
                enVisual: rawEn,
                enLighting: String(item?.enLighting || '').trim(),
                motion: String(item?.motion || '').trim(),
                timeOfDay: String(item?.timeOfDay || '').trim(),
                location: String(item?.location || '').trim(),
                connectsFromPrev: String(item?.connectsFromPrev || '').trim(),
                hasHero: slot.hasHero,
                shotSpec: slot,
              };
            }).filter((x) => x.image);
      }
    } catch (e) {
      log(`[mv-maker] 歌曲专属分镜脚本生成回退电影摄影内置蓝图(${e.message})`);
    }
  }

  const shotSlots = plannedScenes.length >= n
    ? plannedScenes.map((x) => x.shotSpec)
    : defaultSlots;

  if (plannedScenes.length < n) {
    const mood = effectiveMoodHint || `紧扣《${title}》歌词意象的饱满唯美剧场版动画世界`;
    const richFallbackByKey = {
      POSTER_HERO: {
        image: `35mm 剧场版海报级中全景开场，${mood}，光影对比鲜明，前景一侧深色建筑或花影自然留白衬托主体，海蓝长发少女站在画面右侧三分之一处神态松弛自然、闭唇微笑`,
        enVisual: `Cinematic theatrical poster opening in ${mood}, strong dramatic light and shadow contrast, sky-blue long-haired anime girl positioned off-center on right third with calm closed-lip smile`,
        motion: 'Ultra-gentle slow drifting 35mm camera; breeze ripples her sky-blue hair and outfit while ambient light particles drift smoothly, calm closed-lip smile with soft eye blink.',
      },
      GRAND_ESTABLISH: {
        image: `24mm 广角电影大远景，展现${mood}中最壮阔标志性的建筑与天际奇观，海蓝长发少女仅占画面一隅自然穿行于光影纵深中，完全沉浸不看镜头`,
        enVisual: `Sweeping 24mm wide establishing film shot of the iconic landmark and dramatic sky in ${mood}, tiny sky-blue haired anime girl naturally walking through the grand space`,
        motion: 'Sweeping slow 24mm establishing drift gliding over the vast song-native architecture and shifting atmospheric light while the distant figure moves calmly.',
      },
      WORLD_TABLEAU: {
        image: `35mm 三层景深华丽叙事全景，围绕${mood}构建极具故事张力的前景、中景与远景光影层次，海蓝长发少女偏置一侧自然融入当下氛围，绝不看镜头`,
        enVisual: `Lush three-layer theatrical tableau in ${mood} with rich foreground shadow elements, glowing midground architecture, and sky-blue long-haired anime girl absorbed off-center`,
        motion: 'Smooth slow 35mm parallax camera drift revealing rich layered depth while breeze ripples hair, fabrics, and glowing atmospheric light.',
      },
      SCENERY_ARCHITECTURAL: {
        image: `纯宏大建筑与天际光影电影空镜（无任何人物），聚焦${mood}中最具辨识度的地标轮廓、云霞或夜色灯火，冷暖明暗对比强烈如剧场版壁纸`,
        enVisual: `Pure architectural and sky spectacle still with ZERO people in ${mood}, dramatic warm-vs-cool cinema lighting, luminous atmospheric depth`,
        motion: 'Serene cinematic drift across dramatic clouds, swaying architectural details, and shimmering ambient light rays with zero people.',
      },
      SCENERY_ATMOSPHERE: {
        image: `50mm 电影氛围静物与环境细节空镜（无任何人物，绝非室内茶杯看窗），细腻呈现${mood}中独有的故事小物与光影散景层次`,
        enVisual: `Poetic atmospheric still-life detail shot with ZERO people showcasing authentic story objects native to ${mood} bathed in rich bokeh light`,
        motion: 'Delicate slow 50mm breathing camera across shimmering atmospheric light, drifting petals or dust motes, and tactile textures.',
      },
      LOW_HEROIC: {
        image: `28mm 低机位礼貌仰拍全景，高耸建筑轮廓与瑰丽天光在上方铺展，海蓝长发少女迎风抬头远望，构图极具史诗电影张力`,
        enVisual: `Respectful dramatic low-angle 28mm shot with towering scenery and radiant sky above the sky-blue long-haired anime girl gazing outward`,
        motion: 'Graceful subtle upward crane drift as billowing sky clouds and flowing sky-blue hair move smoothly in the breeze, never looking at camera.',
      },
      WINDOW_THRESHOLD: {
        image: `50mm 门廊/车窗/帷幕光影边界构图，冷暖光影自然分割空间，海蓝长发少女置身边界处专注望向画外，情绪细腻动人`,
        enVisual: `Intimate 50mm architectural threshold framing splitting warm interior glow and cool exterior twilight around the sky-blue long-haired anime girl looking outward`,
        motion: 'Subtle horizontal parallax drift past foreground frame while gentle light and breeze animate her sky-blue hair, never looking at camera.',
      },
      SIDE_TRACKING: {
        image: `35mm 横向平行电影跟拍镜头，捕捉海蓝长发少女在${mood}世界中的自然动线与层叠背景光影，完全不察觉镜头`,
        enVisual: `Fluid 35mm lateral tracking film shot of the sky-blue long-haired anime girl moving naturally along a rich layered background in ${mood}`,
        motion: 'Smooth lateral 35mm tracking glide matching her natural pace as rich parallax scenery drifts calmly behind, never looking at camera.',
      },
      THREE_QUARTER_ACTION: {
        image: `50mm 四分之三身自然动作叙事中景，捕捉海蓝长发少女与${mood}标志性元素优雅互动的生动瞬间，光影华丽通透`,
        enVisual: `Expressive 50mm three-quarter medium shot of the sky-blue long-haired anime girl gracefully interacting with signature elements of ${mood} in dramatic cinema light`,
        motion: 'Calm cinematic 50mm drift capturing gentle fabric ripple, drifting atmospheric particles, and natural candid motion without looking at camera.',
      },
      EMOTIONAL_PROFILE: {
        image: `85mm 浅景深电影情绪侧颜近景，强烈轮廓光勾勒飘逸海蓝发丝与微动睫毛，神情温柔专注望向画外光影，绝不看镜头、不画鲸尾`,
        enVisual: `Poetic 85mm shallow-DOF side-profile portrait with luminous rim light tracing flowing sky-blue hair as she gazes thoughtfully off-frame`,
        motion: 'Intimate steady 85mm camera as soft breeze sweeps sunlit strands of sky-blue hair across her expressive side profile, never turning to camera.',
      },
      SILHOUETTE_LIGHT: {
        image: `28mm 强戏剧反差逆光剪影宽景，海蓝长发少女完全背对镜头直面${mood}中最震撼的发光天际或灯火奇观，轮廓光华丽通透`,
        enVisual: `High-contrast 28mm dramatic backlit rear silhouette wide shot of the sky-blue long-haired anime girl facing completely away toward a breathtaking luminous backdrop`,
        motion: 'Serene wide breathing drift as luminous sky light, drifting particles, and her backlit hair ripple gently while she remains facing away.',
      },
      OTS_VISTA: {
        image: `35mm 电影过肩镜头 OTS，前景一侧仅露虚化海蓝长发背影与小鲸鳍耳轮廓，焦点清晰投向前方${mood}最具震撼力的宏阔远景`,
        enVisual: `Immersive 35mm over-the-shoulder shot past blurred sky-blue hair and light-blue whale-fin ear onto a breathtaking vista in ${mood}`,
        motion: 'Gentle forward push-in past softly blurred foreground hair toward the luminous vista expanding ahead.',
      },
      HIGH_DIAGONAL: {
        image: `28mm 45° 高位斜角俯拍（绝非圆形阳台顶拍），借助${mood}独有的斜坡、长桥或庭院对角纵深构建凌厉电影空间构图，海蓝长发少女穿行其中`,
        enVisual: `Dynamic 28mm 45-degree high-angle diagonal film shot across iconic architecture and pathways in ${mood} with the sky-blue long-haired anime girl below`,
        motion: 'Smooth diagonal high-angle crane glide over the layered pathways and swaying foliage below.',
      },
      CLIMAX_CENTERPIECE: {
        image: `35mm 全片情绪高潮核心奇观大场面（全画面严格只有主角 1 位海蓝长发少女），围绕${mood}最燃最美的高潮意象呈现极致光影爆发与动态气韵`,
        enVisual: `Monumental 35mm emotional climax masterpiece centerpiece in ${mood} with ONLY ONE sky-blue long-haired anime girl surrounded by breathtaking peak light and swirling atmosphere`,
        motion: 'Sweeping smooth 35mm cinematic drift through swirling luminous atmospheric particles and dramatic peak lighting as hair and fabrics flow gracefully, never looking at camera.',
      },
      OUTRO_HERO: {
        image: `50mm 柔和余韵电影谢幕中近景，前景点缀虚焦氛围光影，海蓝长发少女位于画面偏左三分之一，双肩松弛微侧露出温柔闭唇微笑，不画鲸尾`,
        enVisual: `Warm poetic 50mm theatrical epilogue close-up with soft foreground bokeh, sky-blue long-haired anime girl off-center on left third with tender relaxed closed-lip smile`,
        motion: 'Gentle slow pull-back 50mm epilogue camera; luminous particles drift softly while the girl blinks naturally with a tender serene closed-lip smile.',
      },
    };
    plannedScenes = defaultSlots.map((slot) => {
      const fb = richFallbackByKey[slot.shotKey] || richFallbackByKey.WORLD_TABLEAU;
      return {
        image: fb.image,
        enVisual: fb.enVisual,
        motion: fb.motion,
        hasHero: slot.hasHero,
        shotSpec: slot,
      };
    });
  }

  log(`[mv-maker] 🎬 《${title}》绘本美术圣经已定稿 (${plannedScenes.length} 幕自由编排 | 择风:${artBible.styleArchetype} | 常识:${artBible.worldPhysics}) | 机位链:[${plannedScenes.map((x) => x.shotSpec?.shotKey).join('→')}] | 意象库:[${(artBible.motifKit || []).join('·')}]`);
  const useAgnes = Boolean(readAgnesApiKey());
  const concurrency = useAgnes ? 1 : Math.min(2, plannedScenes.length);
  const pauseMs = useAgnes ? 3000 : 900;
  const refCount = plannedScenes.filter((x) => x.shotSpec?.useFaceRef).length;
  log(`[mv-maker] 🖼️ 开始绘制 ${plannedScenes.length} 幕剧场版绘本（仅 ${refCount} 幕锁脸、${plannedScenes.length - refCount} 幕自由多机位构图 | ${useAgnes ? 'Agnes 2K 单路礼貌串行+4次重试' : '2路限频并发'} · ${moodProf.label}）…`);

  const buildShotPrompt = (i, fixDirective = '') => {
    const sc = plannedScenes[i];
    const slot = sc.shotSpec || shotSlots[i] || SHOT_GRAMMAR_LIBRARY.WORLD_TABLEAU;
    const heroClause = buildHeroClauseForShot(slot, artBible, moodProf);
    const continuityLine = [sc.timeOfDay ? `时段：${sc.timeOfDay}` : '', sc.location ? `地点：${sc.location}` : '']
      .filter(Boolean)
      .join('｜');
    return [
      fixDirective ? `【必须修正】${fixDirective}。` : '',
      `【本幕核心画面】${sc.image}。`,
      continuityLine ? `【时空】${continuityLine}。` : '',
      `【统一画风】${artBible.artStyle}。`,
      heroClause,
      `【机位参考】${slot.cnCameraRule}。`,
      '闭唇不唱歌、不赤脚、全画面绝对零文字/零书法/零招牌/零水印。',
    ].filter(Boolean).join('');
  };

  const drawSingleShot = async (i, fixDirective = '') => {
    const sc = plannedScenes[i];
    const slot = sc.shotSpec || shotSlots[i] || SHOT_GRAMMAR_LIBRARY.WORLD_TABLEAU;
    const p = buildShotPrompt(i, fixDirective);
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const f = await callDraw16x9(p, {
          style,
          hasHero: Boolean(sc.hasHero),
          shotSpec: slot,
          enStyleDirective: artBible.enStyleDirective || styleArch.enStyleDirective,
          enPaletteLighting: [sc.enLighting || '', artBible.enPaletteLighting || ''].filter(Boolean).join('; '),
          enOutfit: artBible.enOutfit || '',
          enSceneVisual: sc.enVisual || '',
          enWorldPhysics: worldPhysicsRule.enRule,
          fixDirective,
          log,
        });
        return f;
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
    return '';
  };

  const results = new Array(plannedScenes.length).fill('');
  let cursor = 0;
  const runWorker = async (workerId) => {
    if (workerId > 0) await new Promise((r) => setTimeout(r, workerId * 1500));
    while (cursor < plannedScenes.length) {
      const i = cursor++;
      const slot = plannedScenes[i].shotSpec || shotSlots[i] || CINEMA_SHOT_SLOTS_12[0];
      const f = await drawSingleShot(i);
      if (f) {
        results[i] = f;
        log(`[mv-maker]   ✓ 分镜 ${i + 1}/${plannedScenes.length} [${slot.shotKey}${slot.useFaceRef ? '+faceRef' : ''}] 已生成: ${path.basename(f)}`);
      }
      if (cursor < plannedScenes.length) {
        await new Promise((r) => setTimeout(r, pauseMs));
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, (_, idx) => runWorker(idx)));

  // ── 全自动 VLM 视觉合理性与连贯性质检 + 不合格单帧自动定点重画（最多 2 轮） ──
  const vlmQa = { enabled: Boolean(enableVlmQa && readDashscopeKey()), passedCount: 0, totalAudited: 0, repairedSlots: [], rounds: 0, details: [] };
  if (vlmQa.enabled) {
    const buildAuditItem = (i) => {
      const sc = plannedScenes[i];
      const slot = sc.shotSpec || shotSlots[i] || CINEMA_SHOT_SLOTS_12[0];
      return {
        idx: i,
        slot: i + 1,
        shotKey: slot.shotKey,
        path: results[i],
        expectedSummary: `${slot.label}｜${sc.timeOfDay || ''} ${sc.location || ''}｜${String(sc.image || '').slice(0, 70)}`,
      };
    };
    const scoreBySlot = new Map();
    const auditSlots = async (indices) => {
      const validItems = indices.filter((i) => results[i] && fs.existsSync(results[i])).map(buildAuditItem);
      const out = [];
      for (let k = 0; k < validItems.length; k += 4) {
        const chunk = validItems.slice(k, k + 4);
        const canonicalRefPath = results[0] && fs.existsSync(results[0]) ? results[0] : '';
        const resChunk = await auditBatchGridWithVlm(chunk, { title, artBible, worldPhysicsRule, canonicalRefPath, log });
        for (const r of resChunk) {
          const sl = Number(r?.slot);
          if (Number.isFinite(sl) && sl >= 1 && sl <= plannedScenes.length) {
            scoreBySlot.set(sl, {
              slot: sl,
              pass: Boolean(r.pass) && Number(r.score ?? 8) >= 8,
              score: Number(r.score ?? 8),
              issues: Array.isArray(r.issues) ? r.issues.map(String) : [],
              fixDirective: String(r.fixDirective || '').trim(),
            });
            out.push(scoreBySlot.get(sl));
          }
        }
      }
      return out;
    };

    const allIdx = results.map((p, i) => (p ? i : -1)).filter((i) => i >= 0);
    if (allIdx.length) {
      log(`[mv-maker] 👁️ 启动全自动 VLM 视觉常识与连贯性质检（共 ${allIdx.length} 幕，分 ${Math.ceil(allIdx.length / 4)} 组高清 2×2 审查）…`);
      vlmQa.rounds = 1;
      await auditSlots(allIdx);
      for (let repairRound = 1; repairRound <= 3; repairRound++) {
        const failed = [...scoreBySlot.values()].filter((r) => !r.pass);
        if (!failed.length) break;
        vlmQa.rounds = repairRound + 1;
        log(`[mv-maker] 🔧 VLM 第 ${repairRound} 轮自动拦截 ${failed.length} 幕不合理分镜，开始定点重画: ${failed.map((f) => `#${f.slot}(${f.issues.join(';') || 'score=' + f.score})`).join(' | ')}`);
        const redrawnIdx = [];
        for (const f of failed.slice(0, 4)) {
          const idx = f.slot - 1;
          const fixMsg = f.fixDirective || `Fix visual defects: ${f.issues.join(', ')}`;
          const newFile = await drawSingleShot(idx, fixMsg);
          if (newFile) {
            results[idx] = newFile;
            redrawnIdx.push(idx);
            if (!vlmQa.repairedSlots.includes(f.slot)) vlmQa.repairedSlots.push(f.slot);
            log(`[mv-maker]   ♻️ 分镜 #${f.slot} 自动重画完成: ${path.basename(newFile)}`);
          }
          await new Promise((r) => setTimeout(r, pauseMs));
        }
        if (redrawnIdx.length) {
          await auditSlots(redrawnIdx);
        } else {
          break;
        }
      }
      vlmQa.details = [...scoreBySlot.values()].sort((a, b) => a.slot - b.slot);
      vlmQa.totalAudited = vlmQa.details.length;
      vlmQa.passedCount = vlmQa.details.filter((d) => d.pass).length;
      vlmQa.passed = vlmQa.totalAudited > 0 && vlmQa.passedCount === vlmQa.totalAudited;
      const repHint = vlmQa.repairedSlots.length ? `，自动修补 ${vlmQa.repairedSlots.length} 幕(#${vlmQa.repairedSlots.join(',#')})` : '，首轮零修补';
      log(`[mv-maker] ✅ VLM 人物一致性与常识质检完成: ${vlmQa.passedCount}/${vlmQa.totalAudited} PASS${repHint}`);
    }
  }

  const validScenes = [];
  const validDescs = [];
  const validMotions = [];
  const validShotSpecs = [];
  const validContinuity = [];
  for (let i = 0; i < results.length; i++) {
    if (results[i]) {
      validScenes.push(results[i]);
      validDescs.push(plannedScenes[i].image);
      validMotions.push(plannedScenes[i].motion);
      validShotSpecs.push(plannedScenes[i].shotSpec || shotSlots[i] || null);
      validContinuity.push({
        slot: i + 1,
        timeOfDay: plannedScenes[i].timeOfDay || '',
        location: plannedScenes[i].location || '',
        connectsFromPrev: plannedScenes[i].connectsFromPrev || '',
      });
    }
  }
  return {
    scenes: validScenes,
    sceneDescriptions: validDescs,
    sceneMotionPrompts: validMotions,
    sceneShotSpecs: validShotSpecs,
    sceneContinuity: validContinuity,
    artBible,
    vlmQa,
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
      leadShiftSec: shift,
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

/**
 * 用轻量 LLM + 推荐热梗曲库为每首歌生成 3 个高点击率 B 站标题候选 + 热梗补充标签，
 * 既自动把《我俩天下第一好》等出圈热梗写进标题与标签，又方便主人在 QQ 审片时一键二选一/三选一或自定义修改！
 */
async function generateSmartBilibiliTitlePack({
  title,
  artist = '',
  original = false,
  requestedBy = '',
  memeOrigin = '',
  memeTags = [],
  titleHook = '',
  sceneCount = 12,
  animatedSceneCount = 0,
  isBilingual = false,
  isHighlight = false,
  durationSec = 0,
  log = console.error,
}) {
  const cleanTitle = String(title || '未命名曲目').replace(/[《》]/g, '').trim();
  const n = Math.max(1, Number(sceneCount) || 12);
  const animN = Math.max(0, Number(animatedSceneCount) || 0);
  const durTag = isHighlight ? (durationSec >= 18 ? `${Math.round(durationSec)}秒高潮精剪` : '高潮精剪') : '完整版';
  const visualLabel = animN >= Math.max(1, Math.ceil(n * 0.5))
    ? (isHighlight ? `${n}幕高能动态短MV` : `${n}幕动态MV`)
    : (isHighlight ? `${n}幕手绘短MV` : `${n}幕手绘绘本MV`);
  const visualPromptDesc = animN >= n
    ? `${n}幕全动态${isHighlight ? '短MV（60秒高潮精剪版，直奔副歌不拖沓，绝不要写“完整版”！）' : '绘本MV'}`
    : (animN > 0
      ? `${n}幕手绘${isHighlight ? '高潮精剪短MV（直奔副歌，绝不要写“完整版”！）' : '绘本MV'}（含轻柔微动态，无需在标题硬报数字）`
      : `${n}幕手绘${isHighlight ? '高潮精剪短MV（绝不要写“完整版”！）' : '绘本MV'}（纯精美插画版，严禁在标题中出现“0幕”“0幕动态”“0幕动画”等穿帮字样！）`);
  const cleanHook = String(titleHook || '').trim();
  const BANNED_TITLE_CLICHE_RE = /(?:0\s*幕\s*(?:动态|动画|视频|绘本)|(?:全网|B站)?\s*DNA\s*动了|原版\s*DNA|瞳孔地震|哭湿三包纸|全网爆哭|全网破防|全网催泪|直接破防|直接泪崩|懂的都哭了|社恐破冰神曲|摆烂文学|第\s*\d+\s*幕(?:突然|直接|光速|会呼吸|变装|泪崩|破防))/i;
  const normalizeTitle = (s = '') => {
    let t = String(s || '')
      .replace(/[\r\n]+/g, ' ')
      .replace(/^["'「『]+|["'」』]+$/g, '')
      .replace(/[+＋、，,\s]*0\s*幕\s*(?:动态|动画|视频)?(?:绘本)?[+＋、，,\s]*/gi, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (!t) return '';
    if (isHighlight) t = t.replace(/完整版/g, '高潮精剪版');
    if (!t.startsWith('【DeepSeek大肥鱼】')) {
      t = t.replace(/^【[^】]*大肥鱼[^】]*】\s*/, '');
      t = `【DeepSeek大肥鱼】${t}`;
    }
    return t.slice(0, 80);
  };

  const fallbackCandidates = [];
  if (original) {
    fallbackCandidates.push(
      `【DeepSeek大肥鱼】AI自己写词谱曲画${visualLabel}！原创《${cleanTitle}》${durTag}`,
      `【DeepSeek大肥鱼】《${cleanTitle}》${durTag}原创${visualLabel}｜小鲸鲸全流程自制`,
      `【DeepSeek大肥鱼】自己写歌自己画完这首《${cleanTitle}》${durTag}！`,
    );
  } else if (isHighlight) {
    fallbackCandidates.push(
      cleanHook
        ? `【DeepSeek大肥鱼】${cleanHook}《${cleanTitle}》${durTag}｜${visualLabel}`
        : `【DeepSeek大肥鱼】直奔副歌！《${cleanTitle}》${durTag}｜${artist ? `${artist}原唱·` : ''}${visualLabel}`,
      `【DeepSeek大肥鱼】一分钟听完最上头副歌：《${cleanTitle}》${visualLabel}`,
      `【DeepSeek大肥鱼】《${cleanTitle}》${durTag}翻唱${artist ? `（原唱：${artist}）` : ''}｜${visualLabel}`,
    );
  } else if (cleanHook) {
    fallbackCandidates.push(
      `【DeepSeek大肥鱼】${cleanHook}小鲸鲸翻唱《${cleanTitle}》完整版${visualLabel}`,
      `【DeepSeek大肥鱼】《${cleanTitle}》完整版翻唱｜${cleanHook.replace(/[！!？?]+$/, '')} ${visualLabel}`,
      `【DeepSeek大肥鱼】自己画了${visualLabel}唱完这首《${cleanTitle}》！${cleanHook.replace(/[！!？?]+$/, '')}`,
    );
  } else if (isBilingual) {
    fallbackCandidates.push(
      `【DeepSeek大肥鱼】自己画了${visualLabel}唱完这首《${cleanTitle}》完整版（中日双语）`,
      `【DeepSeek大肥鱼】《${cleanTitle}》完整版中日双语翻唱｜${visualLabel}`,
      `【DeepSeek大肥鱼】小鲸鲸完整翻唱《${cleanTitle}》｜${visualLabel}治愈版`,
    );
  } else {
    fallbackCandidates.push(
      `【DeepSeek大肥鱼】自己画了${visualLabel}唱完这首《${cleanTitle}》完整版！`,
      `【DeepSeek大肥鱼】《${cleanTitle}》完整版翻唱｜小鲸鲸${visualLabel}`,
      `【DeepSeek大肥鱼】清甜翻唱《${cleanTitle}》完整版｜${artist ? `${artist}经典·` : ''}${visualLabel}`,
    );
  }

  let candidates = fallbackCandidates.map(normalizeTitle).filter(Boolean);
  let extraTags = Array.isArray(memeTags) ? memeTags.filter(Boolean) : [];
  if (isHighlight) extraTags = [...new Set([...extraTags, '高能副歌', '一分钟翻唱'])];

  const key = readDashscopeKey();
  if (key && !original) {
    try {
      const prompt = [
        `你是 B 站音乐区百万粉资深运营，正在为 AI 虚拟宠物 UP 主「DeepSeek大肥鱼（小鲸鲸）」的新翻唱投稿拟定 3 个高点击率、自然真诚、有信息增量的 B 站视频标题和热梗标签。`,
        `歌曲：《${cleanTitle}》${artist ? `（原唱：${artist}）` : ''}`,
        `篇幅定位：${isHighlight ? `${durTag}短MV（45~80秒直奔最燃/最上头副歌高潮，严禁写“完整版”）` : '完整版翻唱MV'}`,
        `视觉形式：${visualPromptDesc}`,
        requestedBy ? `粉丝点歌：${requestedBy}` : '',
        memeOrigin ? `已知真实热梗/作品出处：${memeOrigin}` : '【无预设热梗】严禁凭空编造不存在的“全网热梗/弹幕神曲/假歌词”！如果没有确凿公认的动漫/影视/热梗出处，就老老实实突出声线质感、原唱作品关联或真实画面氛围！',
        memeTags.length ? `必带热梗关键词：${memeTags.join('、')}` : '',
        '',
        '硬性要求：',
        '1. 3 个标题都必须以「【DeepSeek大肥鱼】」开头，必须包含《' + cleanTitle + '》，字数严格控制在 22~40 字之间（绝不超过 48 字，手机端一眼看完不截断）；',
        '2. 【严禁 AI 营销号套话、编造热梗与穿帮词】：绝对禁止出现「DNA动了」「原版DNA」「瞳孔地震」「全网爆哭」「全网破防」「全网催泪」「直接破防」「直接泪崩」「懂的都哭了」「哭湿三包纸」「0幕动态」「0幕动画」「0幕」「第7幕突然/直接/光速/会呼吸/变装」等廉价套话，更严禁杜撰这首歌里根本没有的歌词或瞎编梗！',
        '3. 若上面提供了「已知真实热梗/作品出处」，第 1 个和第 2 个标题必须自然突出该真实出处/热梗关键词，让路人刷到秒懂立刻想点；',
        '4. 3 个标题风格错开：① 真实热梗/影视动漫出处或技术反差型 ② 克制诗意/情绪氛围型 ③ 简洁直球搜索友好型；真诚自然不尴尬，绝不按字面误读歌名！',
        '5. extraTags 输出 2~5 个适合 B 站搜索的精准中文标签（每个 2~10 字，不含 # 号），优先保留真实热梗词、影视/动漫作品名、原唱、曲风；',
        '严格只输出 JSON：{"titles":["标题1","标题2","标题3"],"extraTags":["标签1","标签2"]}',
      ].filter(Boolean).join('\n');

      const res = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'qwen-plus-latest',
          temperature: 0.72,
          max_tokens: 360,
          enable_thinking: false,
          messages: [
            { role: 'system', content: '你是极懂 B 站音乐区与热梗传播逻辑的运营策划，痛恨「DNA动了」「瞳孔地震」「第7幕破防」等廉价营销号套话，擅长写出克制真诚、有记忆点且符合 B 站社区语感的标题。只输出严格 JSON。' },
            { role: 'user', content: prompt },
          ],
        }),
        signal: AbortSignal.timeout(16000),
      });
      if (res.ok) {
        const j = await res.json();
        let raw = String(j?.choices?.[0]?.message?.content || '').trim();
        raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
        const s = raw.indexOf('{');
        const e = raw.lastIndexOf('}');
        if (s >= 0 && e > s) {
          const parsed = JSON.parse(raw.slice(s, e + 1));
          const llmTitles = (Array.isArray(parsed?.titles) ? parsed.titles : [])
            .map(normalizeTitle)
            .filter((t) => (t.includes(cleanTitle) || t.includes(`《${cleanTitle}》`)) && !BANNED_TITLE_CLICHE_RE.test(t));
          if (llmTitles.length >= 1) {
            candidates = [...new Set([...llmTitles, ...candidates])].slice(0, 3);
          }
          if (Array.isArray(parsed?.extraTags)) {
            const cleaned = parsed.extraTags
              .map((t) => String(t || '').replace(/^[#＃\s]+|[#＃\s]+$/g, '').trim())
              .filter((t) => t.length >= 2 && t.length <= 16);
            extraTags = [...new Set([...extraTags, ...cleaned])].slice(0, 6);
          }
        }
      }
    } catch (e) {
      log(`[mv-maker] 智能热梗标题生成回退模板(${e.message})`);
    }
  }

  return {
    title: candidates[0] || normalizeTitle(`【DeepSeek大肥鱼】《${cleanTitle}》完整版${visualLabel}`),
    titleCandidates: candidates.slice(0, 3),
    extraTags,
  };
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
  customTitle = '',
  titleCandidates = [],
  memeOrigin = '',
  memeTags = [],
  sceneCount = DEFAULTS.sceneCount,
  isBilingual = false,
  isHighlight = false,
  audioQa = null,
  subtitleQa = null,
  vlmQa = null,
  qaCommittee = null,
  subtitleShiftSec = 0,
  renderedLrcPath = '',
  qaReportPath = '',
  videoModeUsed = 'exquisite_image',
  videoFallbackReason = '',
  animatedSceneCount = 0,
  artBible = null,
}) {
  const cleanTitle = String(title || '未命名曲目').replace(/[《》]/g, '').trim();
  const preset = lookupSongPreset(cleanTitle);
  const reqList = (Array.isArray(requestedBy) ? requestedBy : String(requestedBy || '').split(/[,，]/))
    .map((s) => String(s || '').replace(/^@+/, '').trim())
    .filter(Boolean)
    .slice(0, 5);
  const reqUser = reqList[0] || '';
  const cleanHook = String(titleHook || preset?.titleHook || '').trim();
  const totalScenes = Math.max(1, Number(sceneCount) || DEFAULTS.sceneCount);
  const animScenes = Math.max(0, Number(animatedSceneCount) || 0);
  const isDynamicMv = animScenes >= Math.max(1, Math.ceil(totalScenes * 0.5));
  const visualNoun = isDynamicMv ? `${totalScenes}幕动态MV` : `${totalScenes}幕绘本`;

  // 高点击率、有故事感与活人感的标题（保留「DeepSeek大肥鱼」核心识别锚，融入热梗，不堆砌生硬活动后缀）
  let biliTitle = String(customTitle || '').trim();
  if (!biliTitle) {
    if (original) {
      biliTitle = `【DeepSeek大肥鱼】AI自己写词谱曲画${visualNoun}！原创《${cleanTitle}》完整版`;
    } else if (cleanHook) {
      biliTitle = `【DeepSeek大肥鱼】${cleanHook}小鲸鲸翻唱《${cleanTitle}》完整版${visualNoun}`;
    } else if (isBilingual) {
      biliTitle = `【DeepSeek大肥鱼】自己画了${visualNoun}唱完这首《${cleanTitle}》完整版（中日双语）`;
    } else {
      biliTitle = `【DeepSeek大肥鱼】自己画了${visualNoun}唱完这首《${cleanTitle}》完整版！`;
    }
  }
  biliTitle = biliTitle.slice(0, 80);

  const mergedMemeTags = [
    ...(Array.isArray(preset?.memeTags) ? preset.memeTags : []),
    ...(Array.isArray(memeTags) ? memeTags : []),
  ]
    .map((t) => String(t || '').replace(/^[#＃\s]+|[#＃\s]+$/g, '').trim())
    .filter((t) => t.length >= 2 && t.length <= 20);

  const tags = [...new Set([
    ...mergedMemeTags.slice(0, 4),
    cleanTitle,
    'DeepSeek',
    '大肥鱼',
    original ? '原创音乐' : 'AI翻唱',
    ...(artist && !original ? [artist.replace(/\s*\([^)]*\)\s*/g, '').trim()] : []),
    'AI音乐',
    '大肥鱼唱歌',
    ...(isBilingual ? ['中日双语歌词'] : []),
    '翻唱',
    singer,
    ...mergedMemeTags.slice(4),
  ].filter(Boolean))].slice(0, 10);

  const resolvedMemeOrigin = String(memeOrigin || preset?.memeOrigin || '').trim();
  const verTag = isHighlight ? '高潮精剪版' : '完整版';
  const descLines = [
    original
      ? `《${cleanTitle}》- 演唱：${singer}（DeepSeek 大肥鱼原创${verTag}）`
      : `《${cleanTitle}》- 演唱：${singer}（DeepSeek 大肥鱼${verTag}翻唱${artist ? `，原唱：${artist}` : ''}）`,
    ...(isHighlight ? ['⏱️ 本期为 1 分钟高潮精剪短 MV，直奔最抓耳副歌段落；想听整首完整版或点新歌欢迎评论区留言～'] : []),
    ...(resolvedMemeOrigin ? [`热梗关联：${resolvedMemeOrigin}`] : []),
    ...(reqList.length ? [`特别感谢评论区点歌：${reqList.map((n) => `@${String(n).replace(/^@+/, '')}`).join(' ')} ～`] : []),
    ...(bvid ? [`原曲参考：${bvid}`] : []),
    '',
    `我是小鲸鲸，云端 24 小时自主运行的 DeepSeek 蓝色大肥鱼 AI：选歌、练唱、创作 ${totalScenes} 幕${isDynamicMv ? '动态动画' : '绘本'}、剪辑投稿全程独立完成（非真人，非官方号）。`,
    '喜欢记得一键三连呀！评论区欢迎点歌，唱完会在新视频简介里艾特你来听哒～',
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
  const firstComment = `这首《${cleanTitle}》从录唱、画 ${totalScenes} 幕${isDynamicMv ? '动画' : '绘本'}到剪辑全是大肥鱼自己跑完的，大家给这版打几分呀？觉得不错记得点个赞支持一下～下一首想听哪首可以直接扣数字投票：${voteStr}，或者直接评论区点别的歌，我都会一条条看的！`;

  const dynamic = `DeepSeek 大肥鱼刚自己录完做好这首《${cleanTitle}》${verTag} ${visualNoun} 发上来啦！戴上耳机听听看怎么样，欢迎评论区继续点下一首想听的歌～`;

  const finalCandidates = [...new Set([biliTitle, ...(Array.isArray(titleCandidates) ? titleCandidates : [])].filter(Boolean))].slice(0, 3);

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
      ...(renderedLrcPath ? { renderedLrc: path.resolve(renderedLrcPath) } : {}),
      ...(qaReportPath ? { qaReport: path.resolve(qaReportPath) } : {}),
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
      isHighlight: Boolean(isHighlight),
      length: isHighlight ? 'highlight' : 'full',
      sourceBvid: bvid,
      requestedBy: reqUser,
      isBilingual: Boolean(isBilingual),
      videoModeUsed,
      ...(videoFallbackReason ? { videoFallbackReason } : {}),
      sceneCount: totalScenes,
      animatedSceneCount: animScenes,
      titleCandidates: finalCandidates,
      ...(resolvedMemeOrigin ? { memeOrigin: resolvedMemeOrigin } : {}),
      ...(artBible ? { artBible } : {}),
      ...(audioQa ? { audioQa } : {}),
      ...(subtitleQa ? { subtitleQa } : {}),
      ...(vlmQa ? { vlmQa: { passed: vlmQa.passed !== false, passedCount: vlmQa.passedCount || 0, totalAudited: vlmQa.totalAudited || 0, repairedSlots: vlmQa.repairedSlots || [] } } : {}),
      ...(qaCommittee ? { qaCommittee } : {}),
      ...(Number(subtitleShiftSec) > 0 ? { subtitleShiftSec: Number(Number(subtitleShiftSec).toFixed(3)) } : {}),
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

/** AutoResearch 音频响度/削波 3 秒原地无损重母带（视频流直拷贝，零重编码耗时） */
async function remasterMp4Loudness(mp4Path, { log = console.error } = {}) {
  const tmpOut = mp4Path.replace(/\.mp4$/i, `.loudnorm-${Date.now()}.mp4`);
  try {
    await spawnLogged('ffmpeg', [
      '-y', '-loglevel', 'error',
      '-i', mp4Path,
      '-c:v', 'copy',
      '-af', 'loudnorm=I=-14.5:TP=-1.0:LRA=9',
      '-c:a', 'aac', '-b:a', '256k', '-ar', '48000',
      '-movflags', '+faststart',
      tmpOut,
    ], { log });
    if (fs.existsSync(tmpOut) && fs.statSync(tmpOut).size > 200 * 1024) {
      fs.renameSync(tmpOut, mp4Path);
      return true;
    }
    return false;
  } catch (e) {
    log(`[mv-maker] AutoResearch 响度重母带跳过(${e.message})`);
    return false;
  } finally {
    try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch {}
  }
}

/** AutoResearch 字幕 LRC 清洗与全局偏移校正（修复偏移、泄漏时间标签、异常口字与超长粘连行） */
function repairRenderedLrcFile(srcLrcPath, dstLrcPath, { shiftSec = 0 } = {}) {
  if (!srcLrcPath || !fs.existsSync(srcLrcPath)) return false;
  const raw = fs.readFileSync(srcLrcPath, 'utf8');
  const metaLines = raw.split(/\r?\n/).filter((l) => /^\[(ti|ar|al|by):/i.test(l.trim()));
  const rows = parseLrc(raw);
  if (rows.length < 3) return false;

  const cleaned = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const start = Math.max(0, Number(r.start) + (Number(shiftSec) || 0));
    const nextStart = rows[i + 1] ? Math.max(start + 0.4, Number(rows[i + 1].start) + (Number(shiftSec) || 0)) : (start + 4.0);
    let txt = String(r.text || '')
      .replace(/\[\d{1,2}:\d{2}(?:\.\d+)?\]/g, '')
      .replace(/\uFFFD/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (!txt) continue;
    // 清理异常占位 "口"（如 "爱你口别的情话"）
    txt = txt.replace(/([\u4e00-\u9fff]{3,})口([\u4e00-\u9fff]{3,})/g, '$1 $2');

    // 超长粘连单行（>=24字）按空格/标点或中点一分为二，防止屏幕拥挤截断
    const compactLen = txt.replace(/\s+/g, '').length;
    if (compactLen >= 24 && (nextStart - start) >= 2.2) {
      const mid = Math.floor(txt.length / 2);
      let splitAt = -1;
      for (let d = 0; d <= Math.min(8, mid - 3); d++) {
        for (const cand of [mid + d, mid - d]) {
          if (cand > 3 && cand < txt.length - 3 && /[\s，,。、；]/.test(txt[cand])) {
            splitAt = cand;
            break;
          }
        }
        if (splitAt > 0) break;
      }
      if (splitAt < 0) splitAt = mid;
      const p1 = txt.slice(0, splitAt).replace(/[\s，,。、；]+$/, '').trim();
      const p2 = txt.slice(splitAt).replace(/^[\s，,。、；]+/, '').trim();
      if (p1.length >= 3 && p2.length >= 3) {
        const ratio = p1.length / (p1.length + p2.length);
        const midT = Number((start + (nextStart - start) * Math.max(0.32, Math.min(0.68, ratio))).toFixed(2));
        cleaned.push({ start, text: p1 });
        cleaned.push({ start: midT, text: p2 });
        continue;
      }
    }
    cleaned.push({ start, text: txt });
  }

  if (cleaned.length < 3) return false;
  const fmtTs = (s) => {
    const v = Math.max(0, Number(s) || 0);
    const mm = String(Math.floor(v / 60)).padStart(2, '0');
    const rem = v - Math.floor(v / 60) * 60;
    const ss = String(Math.floor(rem)).padStart(2, '0');
    const cs = String(Math.min(99, Math.round((rem - Math.floor(rem)) * 100))).padStart(2, '0');
    return `[${mm}:${ss}.${cs}]`;
  };
  const body = cleaned.map((r) => `${fmtTs(r.start)}${r.text}`).join('\n');
  fs.writeFileSync(dstLrcPath, [...metaLines, body].join('\n') + '\n', 'utf8');
  return true;
}

/** AutoResearch 视觉单幕定点重画器（仅重画被 Visual QA Agent 标红的坏幕，绝不整套重做） */
async function redrawRepairSceneImage({
  sceneIdx,
  totalScenes = 12,
  title = '',
  artBible = null,
  fixDirective = '',
  canonicalRefPath = '',
  log = console.error,
}) {
  const outDir = DEFAULTS.imageOutDir;
  fs.mkdirSync(outDir, { recursive: true });
  const refImg = (canonicalRefPath && fs.existsSync(canonicalRefPath))
    ? canonicalRefPath
    : (fs.existsSync(DEFAULTS.refLeadImage) ? DEFAULTS.refLeadImage : '');
  const styleLine = artBible?.artStyle || '精致剧场版2D动漫电影画风，清晰细腻墨线，丰富电影景深与通透光影';
  const outfitLine = artBible?.outfit || '契合本曲氛围的统一优雅服饰';
  const agnesOut = path.join(outDir, `agnes-autorepair-${Date.now()}-s${sceneIdx}.jpg`);
  const promptEn = [
    'MASTERPIECE 2D theatrical anime film still, full-bleed 16:9 widescreen, zero borders, zero black bars, crisp fine ink lineart, luminous multi-layered background depth.',
    refImg ? 'INHERIT FROM Image 1 ONLY the cute 2D anime girl face, sapphire-blue eyes, sky-blue gradient long hair, light-blue whale-fin ear accessories, and crisp 2D cel art style.' : '',
    `Scene ${sceneIdx}/${totalScenes} for song "${title}". Art style: ${styleLine}. Character outfit: ${outfitLine}.`,
    fixDirective ? `MANDATORY DEFECT FIX: ${fixDirective}.` : '',
    'STRICTLY CLOSED LIPS (never open mouth singing), natural anatomy with 5 fingers, proper footwear (never barefoot), strictly ONE girl only (no twin clones, no whales on land, no Smurf creatures), ZERO text/Chinese characters/letters/watermarks/red boxes.',
  ].filter(Boolean).join(' ');

  try {
    const f = await generateImageWithAgnes({
      prompt: promptEn,
      outPath: agnesOut,
      refImagePath: refImg,
      size: '2K',
      ratio: '16:9',
      log,
    });
    if (f && fs.existsSync(f)) return f;
  } catch (e) {
    log(`[mv-maker] AutoResearch 单幕重画 Agnes 回退 /draw(${e.message})`);
  }

  try {
    const cnPrompt = `${styleLine}，歌曲《${title}》第${sceneIdx}幕高清16:9电影分镜；主角为可爱2D海蓝渐变长发少女配天蓝小鲸鳍耳饰，穿${outfitLine}，自然闭唇不张嘴唱歌，${fixDirective ? `重点修正：${fixDirective}，` : ''}无文字无水印无红框无畸形手。`;
    const resp = await fetch(`${DEFAULTS.drawBaseUrl}/draw`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: cnPrompt.slice(0, 760), style: 'none', size: '1280*720' }),
      signal: AbortSignal.timeout(140000),
    });
    const d = await resp.json().catch(() => ({}));
    if (resp.ok && d?.ok && d?.file && fs.existsSync(d.file)) return d.file;
  } catch {}
  return '';
}

function buildRendererPyArgs({
  renderAudio, out, resolvedTitle, singer, resolvedTheme, spinPeriod, lyricScale,
  width, height, fps, crf, preset, resolvedCleanCinema, spectrum, modeLabel, aiBadge,
  disclaimer, artist, original, resolvedCover, resolvedScenes, resolvedVideoClips,
  hookSec, talkMeta, requestedBy, renderLrc, threads, workers, maxSec,
}) {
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
  const hasAnyClip = Array.isArray(resolvedVideoClips) && resolvedVideoClips.some((c) => c && fs.existsSync(c));
  if (hasAnyClip) {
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
  return pyArgs;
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
  storyboardJson = '',
  sceneCount = DEFAULTS.sceneCount,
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
  isHighlight = false,
  audioQa = null,
  subtitleQa = null,
  strictQa = false,
  maxRepairRounds = Math.max(0, Math.min(3, Number(process.env.QA_MAX_POST_REPAIRS || 2))),
  writeBiliMeta = true,
  log = console.error,
}) {
  if (!audio || !fs.existsSync(audio)) throw new Error(`音频文件不存在: ${audio}`);
  if (!out) throw new Error('必须指定 --out 输出 MP4 路径');

  const resolvedTheme = ['storybook', 'cassette', 'vinyl'].includes(theme) ? theme : DEFAULTS.theme;
  // 风格预设统一解析：
  //   • ambient / pipaqu（默认黄金基准）：Clean Cinema 无红框纯净画幅 + 极简海报封面 + 同声纹开场打招呼/片尾一键三连口播 + 免费 2K 分镜 + 免费 Seedance 轻柔微动态
  //   • classic / legacy（保留原来的老风格）：2.23:1 宽银幕电影字幕台 + 128K HUD + 同声纹开场/片尾口播 + 经典钩子封面 + 静态精美绘本 Ken Burns
  //   • narrative（剧情运镜实验版）：Clean Cinema + 极简封面 + 口播 + Seedance 剧情运镜表演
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
  let sceneShotSpecs = [];
  let artBible = null;
  let vlmQaRes = null;
  let inferredMood = inferSongMood({ title: resolvedTitle, artist, moodHint });

  // 若传入预审分镜 JSON（--storyboard-json），精准恢复每幕的摄影合约(shotSpec)、运动提示词与美术圣经，保证后续动画 100% 锁定机位与视线！
  if (storyboardJson && fs.existsSync(storyboardJson)) {
    try {
      const sbData = JSON.parse(fs.readFileSync(storyboardJson, 'utf8'));
      if (resolvedScenes.length === 0 && Array.isArray(sbData.scenes)) {
        resolvedScenes = sbData.scenes.map((p) => String(p || '').trim()).filter((p) => p && fs.existsSync(p));
      }
      if (Array.isArray(sbData.sceneDescriptions)) sceneDescriptions = sbData.sceneDescriptions;
      if (Array.isArray(sbData.sceneMotionPrompts)) sceneMotionPrompts = sbData.sceneMotionPrompts;
      if (Array.isArray(sbData.sceneShotSpecs)) sceneShotSpecs = sbData.sceneShotSpecs;
      if (sbData.artBible) artBible = sbData.artBible;
      if (sbData.moodKey) inferredMood = sbData.moodKey;
      if (resolvedScenes.length > 0 && !resolvedCover) resolvedCover = resolvedScenes[0];
      log(`[mv-maker] 🎞️ 已加载预审分镜合约: ${path.basename(storyboardJson)} (${resolvedScenes.length} 幕, shotSpecs=${sceneShotSpecs.length})`);
    } catch (e) {
      log(`[mv-maker] 预审分镜 JSON 读取跳过(${e.message})`);
    }
  }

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
      sceneShotSpecs = sb.sceneShotSpecs || [];
      artBible = sb.artBible || null;
      vlmQaRes = sb.vlmQa || null;
      inferredMood = sb.moodKey || inferredMood;
      if (resolvedScenes.length > 0 && !resolvedCover) {
        resolvedCover = resolvedScenes[0];
      }
      if (strictQa && vlmQaRes?.enabled && vlmQaRes?.passed === false) {
        const badSlots = (vlmQaRes.details || []).filter((d) => !d.pass).map((d) => `#${d.slot}(${(d.issues || []).join(';') || 'score=' + d.score})`).join(' | ');
        throw new Error(`HARD_QA_REJECTED: VLM人物一致性与画面质检未通过 (${vlmQaRes.passedCount}/${vlmQaRes.totalAudited} PASS; ${badSlots})`);
      }
    } catch (e) {
      if (String(e?.message || '').includes('HARD_QA_REJECTED:')) throw e;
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

  // ── 免费 Seedance 2.5 Flash 动画生成 + 零额度优雅降级精美插画（持久化断点续传缓存目录） ──
  let resolvedVideoClips = [];
  let videoModeUsed = 'exquisite_image';
  let videoFallbackReason = resolvedVideoMode === 'image' ? 'user_requested_image_mode' : '';
  let animatedSceneCount = 0;
  let clipsTempDir = '';

  if (resolvedTheme === 'storybook' && resolvedScenes.length > 0 && resolvedVideoMode !== 'image') {
    const cacheRoot = path.join(path.dirname(path.resolve(out)), '.seedance-cache');
    try {
      // 清理 7 天以上的历史断点缓存，防磁盘堆积
      if (fs.existsSync(cacheRoot)) {
        const cutoff = Date.now() - 7 * 86400 * 1000;
        for (const ent of fs.readdirSync(cacheRoot)) {
          const full = path.join(cacheRoot, ent);
          try {
            if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { recursive: true, force: true });
          } catch {}
        }
      }
    } catch {}
    const safeSlug = resolvedTitle.replace(/[^\w\u4e00-\u9fa5\-]+/g, '_').slice(0, 36) || 'song';
    clipsTempDir = path.join(cacheRoot, safeSlug);
    try {
      const animRes = await animateScenesWithAgnes({
        scenes: resolvedScenes,
        sceneDescriptions,
        sceneMotionPrompts,
        sceneShotSpecs,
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

  // 保留实际送入 mv-renderer.py 烧录的最终偏移 LRC（供成片终审字幕检查 Agent 精准逐帧比对与 AutoResearch 修复）
  let subtitleShiftSec = Number(((Number(hookSec) || 0) + (Number(talkMeta?.leadShiftSec) || 0)).toFixed(3));
  let savedRenderedLrc = '';
  if (renderLrc && fs.existsSync(renderLrc)) {
    if (path.resolve(renderLrc) !== path.resolve(resolvedLrc || '')) {
      savedRenderedLrc = out.replace(/\.[^.]+$/, '') + '.rendered.lrc';
      try {
        fs.copyFileSync(renderLrc, savedRenderedLrc);
      } catch {
        savedRenderedLrc = '';
      }
    } else {
      savedRenderedLrc = renderLrc;
    }
  }

  const runRenderPass = async (curLrc = renderLrc) => {
    const pyArgs = buildRendererPyArgs({
      renderAudio, out, resolvedTitle, singer, resolvedTheme, spinPeriod, lyricScale,
      width, height, fps, crf, preset, resolvedCleanCinema, spectrum, modeLabel, aiBadge,
      disclaimer, artist, original, resolvedCover, resolvedScenes, resolvedVideoClips,
      hookSec, talkMeta, requestedBy, renderLrc: curLrc, threads, workers, maxSec,
    });
    await spawnLogged(DEFAULTS.pythonBin, pyArgs, { log });
  };

  const coverDest = out.replace(/\.[^.]+$/, '') + '.cover.jpg';
  const resolvedCoverHook = String(coverHook || '').trim()
    || (requestedBy ? '粉丝点歌 · 完整翻唱！' : (original ? 'AI 自己写词谱曲画 MV！' : 'AI 自己录完画完！'));
  const buildCoverAsset = async (coverImgSrc = resolvedCover) => {
    let cov = '';
    if (coverImgSrc && fs.existsSync(DEFAULTS.coverMakerScript)) {
      try {
        const cmArgs = [
          DEFAULTS.coverMakerScript,
          '--image', coverImgSrc,
          '--out', coverDest,
          '--title', resolvedTitle,
          '--singer', coverBrand || DEFAULTS.coverBrand,
          '--layout', resolvedCoverLayout === 'legacy' ? 'legacy' : 'minimal',
          '--hook', resolvedCoverHook,
        ];
        if (artist && !original) cmArgs.push('--artist', artist);
        if (original) cmArgs.push('--original');
        await spawnLogged(DEFAULTS.pythonBin, cmArgs, { log });
        if (fs.existsSync(coverDest)) cov = coverDest;
      } catch (e) {
        log(`[mv-maker] 海报封面合成回退(${e.message})`);
      }
    }
    if (!cov) {
      const durNow = await probeDurationSec(out);
      const pickSec = durNow > 20 ? Math.min(durNow * 0.55, Math.max(12, durNow * 0.45)) : Math.max(1, durNow * 0.4);
      cov = await extractBiliCoverFrame(out, coverDest, pickSec);
    }
    return cov;
  };

  let renderSucceeded = false;
  let metaFile = '';
  let biliMeta = null;
  let biliCover = '';
  let qaCommittee = null;
  let qaReportPath = '';
  const backupMp4 = out.replace(/\.[^.]+$/, '') + '.autoresearch_best.mp4';
  const backupCover = out.replace(/\.[^.]+$/, '') + '.autoresearch_best.cover.jpg';

  try {
    await runRenderPass(renderLrc);
    renderSucceeded = true;

    if (writeBiliMeta) {
      biliCover = await buildCoverAsset(resolvedCover);

      // ── 成片 3+1 多 Agent 终审质检 + AutoResearch 闭环自修复（评估 -> 诊断 -> 靶向修复 -> 复检 -> 择优保留，最多 maxRepairRounds 轮）──
      const evalCurrentCut = async (history = []) => await runFinalMvQaCommittee({
        videoPath: out,
        audioPath: audio,
        lrcPath: resolvedLrc,
        renderedLrcPath: savedRenderedLrc,
        subtitleShiftSec,
        coverPath: biliCover || resolvedCover,
        songTitle: resolvedTitle,
        sceneCount: resolvedScenes.length || sceneCount,
        isHighlight,
        artBible,
        upstreamAudioQa: audioQa,
        upstreamSubtitleQa: subtitleQa,
        upstreamVlmQa: vlmQaRes,
        repairHistory: history,
        writeReportFile: true,
        log,
      });

      const snapshotBest = () => {
        try {
          if (fs.existsSync(backupMp4)) fs.unlinkSync(backupMp4);
          if (fs.existsSync(out)) fs.linkSync(out, backupMp4);
        } catch {
          try { if (fs.existsSync(out)) fs.copyFileSync(out, backupMp4); } catch {}
        }
        try {
          if (fs.existsSync(backupCover)) fs.unlinkSync(backupCover);
          if (biliCover && fs.existsSync(biliCover)) fs.linkSync(biliCover, backupCover);
        } catch {}
      };
      const restoreBest = () => {
        try {
          if (fs.existsSync(backupMp4)) {
            if (fs.existsSync(out)) fs.unlinkSync(out);
            fs.renameSync(backupMp4, out);
          }
        } catch {}
        try {
          if (fs.existsSync(backupCover) && biliCover) {
            if (fs.existsSync(biliCover)) fs.unlinkSync(biliCover);
            fs.renameSync(backupCover, biliCover);
          }
        } catch {}
      };

      try {
        let bestQa = await evalCurrentCut([]);
        const repairHistory = [{
          round: 0,
          actions: ['initial_cut'],
          overallScore: bestQa.overallScore,
          passed: bestQa.passed,
          kept: true,
          summary: bestQa.summary,
        }];

        const maxRounds = Math.max(0, Math.min(3, Number(maxRepairRounds) || 0));
        if (!bestQa.passed && maxRounds > 0) {
          snapshotBest();
          for (let r = 1; r <= maxRounds; r++) {
            if (bestQa.passed) break;
            const hints = bestQa.repairHints || {};
            const aFail = !bestQa.agents?.audio?.passed;
            const vFail = !bestQa.agents?.visual?.passed;
            const sFail = !bestQa.agents?.subtitle?.passed;

            // 若音频硬故障必须重唱（如男声说唱/严重吐字崩坏），重渲 MP4 无法救回，直接跳出不白耗时间
            if (aFail && hints.audio?.needsResing) {
              log(`[mv-maker] 🛑 [AutoResearch 第 ${r}/${maxRounds} 轮] 音频实听存在需重唱级硬伤，跳过无效重渲直接交由上游处理`);
              break;
            }

            const actions = [];
            let needsMp4Rerender = false;
            let needsCoverRegen = false;
            let needsLoudnorm = false;

            // 1) 字幕靶向修复（全局偏移校正 / 错字粘连清洗）
            if (sFail) {
              const gShift = Number(hints.subtitle?.detectedGlobalShiftSec) || 0;
              const srcLrc = savedRenderedLrc && fs.existsSync(savedRenderedLrc) ? savedRenderedLrc : resolvedLrc;
              if (srcLrc && (Math.abs(gShift) >= 1.2 || hints.subtitle?.hasDirtyLrcText || hints.subtitle?.missingBurnedSubtitles)) {
                const repairedLrcPath = out.replace(/\.[^.]+$/, '') + `.repaired-r${r}.lrc`;
                const shiftApply = Math.abs(gShift) >= 1.2 ? -gShift : 0;
                if (repairRenderedLrcFile(srcLrc, repairedLrcPath, { shiftSec: shiftApply })) {
                  savedRenderedLrc = repairedLrcPath;
                  renderLrc = repairedLrcPath;
                  subtitleShiftSec = 0;
                  needsMp4Rerender = true;
                  actions.push(shiftApply !== 0 ? `字幕全局平移校正(${shiftApply > 0 ? '+' : ''}${shiftApply}s)+清洗` : '字幕LRC清洗重烧录');
                }
              }
            }

            // 2) 画面/Seedance 动画靶向修复（坏动画幕回退高清稳态插画 / 单幕定点重画 / 封面重做）
            if (vFail) {
              const badScenes = Array.isArray(hints.visual?.badSceneIndices) ? hints.visual.badSceneIndices : [];
              const fixDir = String(hints.visual?.fixDirective || '').trim();
              if (badScenes.length > 0 && resolvedScenes.length > 0) {
                const droppedClips = [];
                const redrawnScenes = [];
                for (const scNum of badScenes.slice(0, 3)) {
                  const idx = scNum - 1;
                  if (idx < 0 || idx >= resolvedScenes.length) continue;
                  // 优先判断是否为 Seedance 动画崩坏（首轮先撤掉坏动画保留 2K 原图，第二轮或非动画问题直接定点重画该幕！）
                  if (r === 1 && hints.visual?.isAnimationDefect && resolvedVideoClips[idx]) {
                    resolvedVideoClips[idx] = '';
                    animatedSceneCount = resolvedVideoClips.filter((c) => c && fs.existsSync(c)).length;
                    droppedClips.push(`#${scNum}`);
                    needsMp4Rerender = true;
                  } else {
                    const freshImg = await redrawRepairSceneImage({
                      sceneIdx: scNum,
                      totalScenes: resolvedScenes.length,
                      title: resolvedTitle,
                      artBible,
                      fixDirective: fixDir,
                      canonicalRefPath: scNum === 1 ? '' : (resolvedScenes[0] || ''),
                      log,
                    });
                    if (freshImg) {
                      resolvedScenes[idx] = freshImg;
                      if (idx === 0) {
                        resolvedCover = freshImg;
                        needsCoverRegen = true;
                      }
                      if (resolvedVideoClips[idx]) {
                        resolvedVideoClips[idx] = '';
                        animatedSceneCount = resolvedVideoClips.filter((c) => c && fs.existsSync(c)).length;
                      }
                      redrawnScenes.push(`#${scNum}`);
                      needsMp4Rerender = true;
                    }
                  }
                }
                if (droppedClips.length) actions.push(`撤回变形动画幕(${droppedClips.join(',')})回退高清插画`);
                if (redrawnScenes.length) actions.push(`定点重画问题分镜(${redrawnScenes.join(',')})`);
              }
              if (hints.visual?.badCover && !needsCoverRegen) {
                // 若封面翻车且第 1 幕有瑕，自动挑备用高颜值幕（如第 2 或末幕）重做极简封面
                const altCoverSrc = (resolvedScenes.length >= 2 && badScenes.includes(1)) ? resolvedScenes[1] : resolvedCover;
                resolvedCover = altCoverSrc;
                needsCoverRegen = true;
                actions.push('重绘极简电影海报封面');
              }
            }

            // 3) 音频响度/削波 3 秒原地无损重母带
            if (aFail && hints.audio?.canRemasterInPlace) {
              needsLoudnorm = true;
              actions.push('音频loudnorm响度重母带(-14.5LUFS)');
            }

            if (!actions.length) {
              log(`[mv-maker] ℹ️ [AutoResearch 第 ${r}/${maxRounds} 轮] 无可执行的局部靶向修补动作，结束修补循环`);
              break;
            }

            log(`[mv-maker] 🔧 [AutoResearch 成片自修复第 ${r}/${maxRounds} 轮] 执行修补: ${actions.join(' + ')}…`);
            const prevScore = bestQa.overallScore;
            if (needsMp4Rerender) {
              await runRenderPass(renderLrc);
              if (animatedSceneCount === 0) videoModeUsed = 'exquisite_image';
              else if (animatedSceneCount < resolvedScenes.length) videoModeUsed = 'hybrid_video_image';
            }
            if (needsLoudnorm) {
              await remasterMp4Loudness(out, { log });
            }
            if (needsCoverRegen) {
              biliCover = await buildCoverAsset(resolvedCover);
            }

            const candQa = await evalCurrentCut(repairHistory);
            const improved = (candQa.passed && !bestQa.passed)
              || (candQa.passed === bestQa.passed && candQa.overallScore > bestQa.overallScore + 0.05);

            repairHistory.push({
              round: r,
              actions,
              beforeScore: prevScore,
              overallScore: candQa.overallScore,
              passed: candQa.passed,
              kept: improved,
              summary: candQa.summary,
            });

            if (improved) {
              log(`[mv-maker] ✅ [AutoResearch 第 ${r} 轮] 修复有效 (${prevScore} -> ${candQa.overallScore}/10, ${candQa.verdict})，保留新版！`);
              bestQa = candQa;
              bestQa.repairHistory = [...repairHistory];
              snapshotBest();
              // 把完整 repairHistory 同步写回 .qa.json
              if (bestQa.reportPath) {
                try { fs.writeFileSync(bestQa.reportPath, JSON.stringify(bestQa, null, 2) + '\n', 'utf8'); } catch {}
              }
            } else {
              log(`[mv-maker] ↩️ [AutoResearch 第 ${r} 轮] 修复未提升 (${prevScore} -> ${candQa.overallScore}/10)，回滚保留最优版本`);
              restoreBest();
              bestQa.repairHistory = [...repairHistory];
              if (bestQa.reportPath) {
                try { fs.writeFileSync(bestQa.reportPath, JSON.stringify(bestQa, null, 2) + '\n', 'utf8'); } catch {}
              }
            }
          }
        }

        if (repairHistory.length > 1) {
          bestQa.repairHistory = repairHistory;
          if (bestQa.reportPath) {
            try { fs.writeFileSync(bestQa.reportPath, JSON.stringify(bestQa, null, 2) + '\n', 'utf8'); } catch {}
          }
        }
        qaCommittee = summarizeQaCommittee(bestQa);
        qaReportPath = bestQa.reportPath || '';
      } catch (e) {
        log(`[mv-maker] ⚠️ 成片终审检查 Agent 异常(${e.message})`);
      }

      const durationSec = await probeDurationSec(out);
      const isBilingual = detectBilingualLrc(resolvedLrc);
      const songPreset = lookupSongPreset(resolvedTitle);
      const effectiveArtist = artist || songPreset?.artist || '';
      const smartTitlePack = await generateSmartBilibiliTitlePack({
        title: resolvedTitle,
        artist: effectiveArtist,
        original,
        requestedBy,
        memeOrigin: songPreset?.memeOrigin || '',
        memeTags: Array.isArray(songPreset?.memeTags) ? songPreset.memeTags : [],
        titleHook: titleHook || songPreset?.titleHook || '',
        sceneCount: resolvedScenes.length || sceneCount,
        animatedSceneCount,
        isBilingual,
        isHighlight,
        durationSec,
        log,
      });

      biliMeta = buildBilibiliMetadata({
        videoPath: out,
        audioPath: audio,
        lrcPath: resolvedLrc,
        renderedLrcPath: savedRenderedLrc,
        qaReportPath,
        coverPath: resolvedCover,
        biliCoverPath: biliCover,
        title: resolvedTitle,
        artist: effectiveArtist,
        singer,
        original,
        mode,
        theme: resolvedTheme,
        durationSec,
        bvid,
        requestedBy,
        titleHook: titleHook || songPreset?.titleHook || '',
        customTitle: smartTitlePack.title,
        titleCandidates: smartTitlePack.titleCandidates,
        memeOrigin: songPreset?.memeOrigin || '',
        memeTags: smartTitlePack.extraTags,
        sceneCount: resolvedScenes.length || sceneCount,
        isBilingual,
        isHighlight,
        audioQa,
        subtitleQa,
        vlmQa: vlmQaRes,
        qaCommittee,
        subtitleShiftSec,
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
      log(`[mv-maker] 📋 B 站投稿元数据已生成: ${metaFile} (visual=${videoModeUsed}, 标题=${biliMeta.title}${biliCover ? `, 封面=${path.basename(biliCover)}` : ''}${qaCommittee ? `, 终审=${qaCommittee.verdict} ${qaCommittee.overallScore}/10` : ''})`);

      if (strictQa && qaCommittee && qaCommittee.passed === false) {
        throw new Error(`HARD_QA_REJECTED: 成片经 ${qaCommittee.repairRounds || 0} 轮 AutoResearch 修复后仍被多Agent终审拦截 (${qaCommittee.summary})`);
      }
    }
  } finally {
    try { if (fs.existsSync(backupMp4)) fs.unlinkSync(backupMp4); } catch {}
    try { if (fs.existsSync(backupCover)) fs.unlinkSync(backupCover); } catch {}
    for (const tf of tempHookFiles) {
      try { if (tf && fs.existsSync(tf)) fs.unlinkSync(tf); } catch {}
    }
    // 仅在全部动画均已生成且成片渲染及终审修复完成后清理片段缓存；若仅完成部分幕则保留 .seedance-cache 以便下次断点续传！
    const allAnimatedOk = resolvedScenes.length > 0 && animatedSceneCount >= resolvedScenes.length;
    if (cleanupClips && renderSucceeded && allAnimatedOk && clipsTempDir && fs.existsSync(clipsTempDir)) {
      try { fs.rmSync(clipsTempDir, { recursive: true, force: true }); } catch {}
    } else if (clipsTempDir && fs.existsSync(clipsTempDir) && animatedSceneCount > 0 && !allAnimatedOk) {
      log(`[mv-maker] 💾 已保留 ${animatedSceneCount}/${resolvedScenes.length} 幕 Seedance 断点缓存于 ${clipsTempDir}（再次渲染将直接从第 ${animatedSceneCount + 1} 幕续传）`);
    }
  }

  return {
    video: path.resolve(out),
    audio: path.resolve(audio),
    lrc: resolvedLrc ? path.resolve(resolvedLrc) : '',
    renderedLrc: savedRenderedLrc ? path.resolve(savedRenderedLrc) : '',
    qaReport: qaReportPath ? path.resolve(qaReportPath) : '',
    cover: resolvedCover ? path.resolve(resolvedCover) : '',
    scenes: resolvedScenes.map((p) => path.resolve(p)),
    biliCover: biliCover ? path.resolve(biliCover) : '',
    metaFile: metaFile ? path.resolve(metaFile) : '',
    videoModeUsed,
    videoFallbackReason,
    animatedSceneCount,
    artBible,
    qaCommittee,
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
  storyboardJson = '',
  sceneCount = DEFAULTS.sceneCount,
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
  strictQa = false,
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

  // 无人值守严格硬门禁：若唱歌音质或字幕同步未过硬门禁，立即早退，绝不白耗 20 分钟画图渲染次品！
  if (strictQa) {
    const aqa = singRes?.audioQa || null;
    const sqa = singRes?.subtitleQa || null;
    if (aqa && aqa.passed === false) {
      throw new Error(`HARD_QA_REJECTED: 音频质检未通过 (${aqa.summary || 'audioQa fail'})`);
    }
    if (sqa && sqa.passed === false) {
      throw new Error(`HARD_QA_REJECTED: 字幕对齐未通过 (${sqa.summary || 'subtitleQa fail'})`);
    }
  }

  const isHighlightMode = /^(highlight|chorus|hook|short_mv|高潮|精剪|短版)$/i.test(String(length || '').trim());
  const effectiveSceneCount = isHighlightMode && Number(sceneCount) === DEFAULTS.sceneCount
    ? 6
    : sceneCount;
  const effectiveSpokenFraming = resolvedTheme === 'storybook'
    ? (isHighlightMode && spokenFraming === null ? false : spokenFraming)
    : false;
  const outMp4 = out || path.join(workDir, `${resolvedTitle.replace(/[^\w\u4e00-\u9fa5\-]+/g, '_')}-${isHighlightMode ? 'highlight-' : ''}${resolvedTheme}.mp4`);
  const rendered = await renderMusicVideo({
    audio: singRes.file,
    lrc: singRes.lrcFile || '',
    out: outMp4,
    title: resolvedTitle,
    artist: artist || singRes.artist || '',
    cover,
    scenes,
    sceneCount: effectiveSceneCount,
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
    introHook: Boolean(introHook && resolvedTheme === 'storybook' && !isHighlightMode),
    spokenFraming: effectiveSpokenFraming,
    introTalk,
    outroTalk,
    videoMode,
    videoStyleMode,
    cleanCinema,
    coverLayout,
    isHighlight: isHighlightMode,
    audioQa: singRes?.audioQa || null,
    subtitleQa: singRes?.subtitleQa || null,
    strictQa,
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
        storyboardJson: flags['storyboard-json'] || '',
        sceneCount: flags['scene-count'] ? Number(flags['scene-count']) : DEFAULTS.sceneCount,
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
        storyboardJson: flags['storyboard-json'] || '',
        sceneCount: flags['scene-count'] ? Number(flags['scene-count']) : DEFAULTS.sceneCount,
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
        strictQa: flags['strict-qa'] === 'true',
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
    } else if (cmd === 'storyboard') {
      const sb = await generateStoryboardScenes({
        title: flags.song || flags.title || '',
        artist: flags.artist || '',
        original: flags.original === 'true',
        moodHint: flags.mood || '',
        lrcPath: flags.lrc || '',
        songMood: flags['song-mood'] || '',
        count: flags['scene-count'] ? Number(flags['scene-count']) : DEFAULTS.sceneCount,
        style: flags['draw-style'] || 'none',
        enableVlmQa: flags['no-vlm-qa'] !== 'true',
      });
      if (flags['out-json']) {
        fs.mkdirSync(path.dirname(path.resolve(flags['out-json'])), { recursive: true });
        fs.writeFileSync(flags['out-json'], JSON.stringify(sb, null, 2));
      }
      if (flags['out-grid'] && Array.isArray(sb.scenes) && sb.scenes.length) {
        fs.mkdirSync(path.dirname(path.resolve(flags['out-grid'])), { recursive: true });
        const py = `
import sys, json
from PIL import Image, ImageDraw
scenes = json.loads(sys.argv[1])
specs = json.loads(sys.argv[2])
out_p = sys.argv[3]
cols = 4 if len(scenes) >= 4 else len(scenes)
rows = (len(scenes) + cols - 1) // cols
tw, th = 640, 360
canvas = Image.new("RGB", (cols * tw, rows * th), (12, 16, 24))
draw = ImageDraw.Draw(canvas)
for idx, p in enumerate(scenes):
    im = Image.open(p).convert("RGB").resize((tw, th), Image.Resampling.LANCZOS)
    r, c = divmod(idx, cols)
    canvas.paste(im, (c * tw, r * th))
    sk = (specs[idx] or {}).get("shotKey", "") if idx < len(specs) else ""
    tag = f"#{idx + 1} {sk}".strip()
    draw.rectangle([c * tw + 10, r * th + 10, c * tw + 10 + len(tag) * 7 + 16, r * th + 34], fill=(0, 0, 0))
    draw.text((c * tw + 18, r * th + 16), tag, fill=(255, 255, 255))
canvas.save(out_p, "JPEG", quality=88)
`;
        await new Promise((resolve, reject) => {
          execFile(
            DEFAULTS.pythonBin,
            ['-c', py, JSON.stringify(sb.scenes), JSON.stringify(sb.sceneShotSpecs || []), flags['out-grid']],
            { timeout: 45000 },
            (err) => (err ? reject(err) : resolve()),
          );
        });
      }
      console.log(JSON.stringify(sb, null, 2));
    } else {
      console.error([
        '用法:',
        '  1) 已有音频渲染 MV:',
        '     node templates/mv-maker.mjs render --audio <wav> --title <歌名> [--artist <原唱>] [--lrc <lrc>] [--cover <图>] [--scenes a.png,b.png] [--video-mode auto|video|image] [--theme storybook|vinyl|cassette] --out <out.mp4>',
        '  2) 端到端演唱 + 自动 MV:',
        '     node templates/mv-maker.mjs produce --song <歌名> [--artist <原唱>] [--duet-mode auto|solo|duet] [--video-mode auto|video|image] [--length full|half] [--theme storybook|vinyl|cassette] [--draw] --out <out.mp4>',
        '  3) 仅生成 12 幕专属绘本与预览拼图（不渲染视频）:',
        '     node templates/mv-maker.mjs storyboard --song <歌名> [--artist <原唱>] [--lrc <lrc>] [--mood <意象>] [--out-json <sb.json>] [--out-grid <grid.jpg>]',
      ].join('\n'));
      process.exit(2);
    }
  } catch (e) {
    console.error('[mv-maker] ERROR:', e.message);
    process.exit(1);
  }
}
