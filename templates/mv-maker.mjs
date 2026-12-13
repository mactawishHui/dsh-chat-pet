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
const CINEMA_SHOT_SLOTS_12 = [
  {
    slot: 1,
    shotKey: 'POSTER_HERO',
    label: '第1幕·封面主视觉(35mm中全景·三分法偏右)',
    hasHero: true,
    useFaceRef: true,
    allowFrontGaze: true,
    tailMode: 'natural_right',
    cnCameraRule: '中全景 35mm 平视电影海报构图；主角位于画面右侧三分之一处温婉侧身回眸，左侧三分之一保留光线偏暗但景深饱满的环境前景遮挡（如阴影建筑檐角、树影枝叶或远景纵深）衬托极简封面标题；神情温柔松弛、闭唇微含淡笑',
    enCameraDirective: 'Cinematic 35mm medium-wide anime film poster composition, character positioned on the RIGHT THIRD of the frame turning gently with a warm relaxed closed-lip smile; LEFT THIRD features darker atmospheric foreground architectural or foliage depth for title legibility; natural sky-blue whale tail curving subtly behind toward the right edge (NOT sticking out left).',
  },
  {
    slot: 2,
    shotKey: 'EWS',
    label: '第2幕·宏大世界观建立(24mm 45°航拍大远景·极小人物)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'subtle_tiny',
    cnCameraRule: '高机位 45° 航拍大远景（24mm 广角宏阔俯拍）；主角仅占画面约 10%~15% 的极小背影或侧影，正沿着本曲世界中的道路/长桥/坡道/海岸或林荫道向远方前行，完全背对或侧对镜头、绝不看镜头！用大面积壮丽地形与对角引导线建立空间宏大感',
    enCameraDirective: 'EXTREME WIDE BIRD-S-EYE AERIAL ESTABLISHING SHOT (24mm wide-angle lens, high 45-degree downward camera angle), vast panoramic landscape native to this song where the tiny distant anime girl figure occupies ONLY 10-15% of the frame walking away along a diagonal path or structure, facing AWAY from camera, candid unposed, NOT looking at camera.',
  },
  {
    slot: 3,
    shotKey: 'SCENERY',
    label: '第3幕·低机位贴地/贴水纯空镜(50mm·无人物)',
    hasHero: false,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'none',
    cnCameraRule: '纯环境氛围空镜（严禁出现任何人物）；低机位 50mm 贴近地面/草尖/水面/石阶拍摄，前景大面积柔焦虚化（随风晃动的花草/落叶/水花/光斑），中远景展现本曲独有的季节光影与空气感（严禁套用室内看窗外老套路）',
    enCameraDirective: 'PURE OUTDOOR ENVIRONMENTAL SCENERY SHOT with ZERO people in frame, low ground-level or water-surface camera height (50mm lens), rich blurred foreground natural elements leading to luminous midground textures and atmospheric depth native to this song.',
  },
  {
    slot: 4,
    shotKey: 'INSERT',
    label: '第4幕·手部与物象微距插镜(100mm极浅景深·不露脸)',
    hasHero: false,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'none',
    cnCameraRule: '京阿尼式电影局部微距特写 INSERT（100mm 极致浅景深奶油虚化，画面中绝对不出现人脸与全身！）；只特写主角一只纤细优雅的手与本曲衣袖，与本首歌独有的关键小物/自然元素产生触碰互动（如接住花瓣/雪花/雨滴、轻触草尖/丝带/风铃/车票/发饰等），背景化作绚丽柔焦散景',
    enCameraDirective: 'EXTREME MACRO CLOSE-UP INSERT SHOT (100mm lens, ultra-shallow depth of field, creamy luminous bokeh), STRICTLY NO FACE AND NO FULL BODY IN FRAME: focus intimately ONLY on a graceful anime girl hand and song-specific sleeve interacting tactfully with a poetic object or natural element from this song.',
  },
  {
    slot: 5,
    shotKey: 'FRAME_IN_FRAME',
    label: '第5幕·前景遮挡框中框偷拍感(50mm·偏左低头专注)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'natural_behind',
    cnCameraRule: '前景遮挡「框中框」构图（50mm 平视透过本曲世界自然存在的前景框景——如拱门、花枝、廊柱、车站玻璃、树冠枝桠或垂帘——向内自然窥视）；主角位于画面左侧三分之一，侧身静坐或缓步，低头专注忙于眼前自然小事，完全不察觉镜头、绝不看镜头！',
    enCameraDirective: 'FRAME-WITHIN-FRAME candid cinematic shot (50mm lens) shooting THROUGH softly blurred natural foreground framing elements native to this song; the sky-blue haired anime girl is positioned off-center on the LEFT THIRD in natural three-quarter side view, looking DOWN absorbed in a candid moment, completely unaware of camera, NEVER looking at camera.',
  },
  {
    slot: 6,
    shotKey: 'PROFILE',
    label: '第6幕·纯90°逆光正侧颜情绪近景(85mm·朝右望画外/轻闭眼)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'none',
    cnCameraRule: '纯 90° 水平正侧颜中近景（85mm 长焦浅景深逆光发丝轮廓光）；主角位于画面左侧三分之一、脸部严格朝向正右方（右侧留出大片呼吸感视线空间 lead room），轻闭双眼感受微风或水平望向画外远方，严禁转头看镜头！画面绝不出现鲸尾',
    enCameraDirective: 'STRICT 90-DEGREE PURE HORIZONTAL SIDE-PROFILE medium close-up (85mm telephoto shallow DOF, warm luminous rim backlight on flowing hair edges), positioned on the LEFT THIRD facing strictly RIGHT with generous right-side lead room; eyes gently closed peacefully or gazing far off-frame right into the wind, STRICTLY NOT looking at camera, NO whale tail in frame.',
  },
  {
    slot: 7,
    shotKey: 'TOP_DOWN',
    label: '第7幕·垂直90°上帝视角顶拍(28mm·几何平面美学)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'subtle_tiny',
    cnCameraRule: '垂直 90° 正上方上帝视角顶拍（TOP-DOWN 28mm 俯视，绝不露正脸！）；从高空垂直正下方俯拍主角行进在本曲独有场景中的几何构图（如屋顶/斑马线/花径/拱桥/海岸/雪地/扁舟/伞影/长影与落瓣涟漪），强平面构成美感',
    enCameraDirective: 'EXTREME 90-DEGREE STRAIGHT TOP-DOWN VERTICAL OVERHEAD SHOT looking straight down from directly above (28mm lens), NO FRONT FACE VISIBLE: striking overhead geometric composition of the sky-blue haired girl moving through an iconic surface or path native to this song.',
  },
  {
    slot: 8,
    shotKey: 'OTS',
    label: '第8幕·过肩第一人称沉浸视角(35mm OTS·共享宏景)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'none',
    cnCameraRule: '经典电影过肩镜头 OTS（35mm 深景深）；摄影机架在主角左后肩外侧——画面左下前景仅露虚化的飘逸海蓝长发背面、一只小鲸鳍耳轮廓与半边背肩（绝不露正脸），焦点清晰落在前方本曲最具代表性的开阔远景奇观，让观众与她共享同一片视野',
    enCameraDirective: 'CINEMATIC OVER-THE-SHOULDER (OTS) SHOT (35mm lens): camera placed closely behind the anime girl left back shoulder in soft foreground blur (showing ONLY the back of her flowing sky-blue hair, side of one light-blue whale-fin ear, and shoulder on the left edge, FACE NOT VISIBLE), focused crisply forward onto an expansive breathtaking vista native to this song.',
  },
  {
    slot: 9,
    shotKey: 'SCENERY',
    label: '第9幕·仰角天空/户外诗意风物纯空镜(35mm/85mm·绝不画室内茶杯木窗！)',
    hasHero: false,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'none',
    cnCameraRule: '纯户外风物/建筑或天际光影空镜（严禁出现任何人物！且绝对禁止再画“室内木桌+热茶+台灯+从木窗往外看”这种用烂的固定老套路！）；必须原创一个本首歌独有的惊艳户外空镜——例如低仰角穿过摇曳风铃与花枝望向云霞飞鸟、或夕阳下摇晃的风筝/红绸/路灯/海浪/铁道/古阁檐角特写，光影戏剧感极强',
    enCameraDirective: 'ORIGINAL OUTDOOR POETIC SCENERY OR ARCHITECTURAL DETAIL SHOT with ZERO people in frame (35mm or 85mm dramatic golden/blue-hour lighting): STRICTLY FORBIDDEN to depict an indoor wooden desk, teacup, tea steam, brass lamp, or looking out a wooden lattice window! Show a fresh outdoor motif unique to this song (such as swaying wind chimes under glowing eaves, drifting kites/ribbons against twilight clouds, sunlit blossoms against sky, or dramatic outdoor landmark detail).',
  },
  {
    slot: 10,
    shotKey: 'REFLECTION',
    label: '第10幕·180°纯背影逆光剪影与镜面水影(28mm宽景·绝不转头)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'natural_back',
    cnCameraRule: '28mm 广角低地平线镜面水影/逆光剪影宽景；主角必须【180° 完全背对镜头】（镜头只能看到她的后脑长发、肩背与衣摆背面，绝对不能露出任何五官或正脸！），面向壮阔天际霞光/星海/远方灯火站立，身影与天空光影在下方镜面水面或湿润地面构成惊艳对称倒影',
    enCameraDirective: 'DRAMATIC WIDE 180-DEGREE STRICT REAR BACK-VIEW SILHOUETTE & MIRROR-REFLECTION SHOT (28mm wide lens): character stands completely facing 180 DEGREES AWAY from camera so ONLY the back of her long flowing sky-blue hair, back of shoulders, and flowing outfit are visible (STRICTLY ZERO FACIAL FEATURES, NEVER facing forward or turning head), her rear silhouette and glowing sky mirrored symmetrically on still glassy water or rain-slick surface below.',
  },
  {
    slot: 11,
    shotKey: 'CLIMAX_WIDE',
    label: '第11幕·情绪高潮动态全景·纯主角自由释放(35mm·绝不硬塞怪宠/分身)',
    hasHero: true,
    useFaceRef: false,
    allowFrontGaze: false,
    tailMode: 'natural_varied',
    cnCameraRule: '情绪高潮 35mm 动态全景镜头！默认【全画面严格只有主角 1 位少女】，在连续时空旅程的放晴/破晓/高潮终点自然奔跑、转身或迎风仰望壮阔光影与天际（衣袂与长发随风飞扬，侧颜/斜背自然舒展，绝不直视镜头！）。严禁硬塞鲸鱼在马路/桥面/陆地上跑，严禁画双脚站立像蓝精灵一样的蓝色人形小怪物，严禁出现两个克隆双胞胎女孩！（仅当曲目明确含《我俩天下第一好》等双人热梗时才可安排合理人物同框）',
    enCameraDirective: 'DYNAMIC EMOTIONAL CLIMAX WIDE SHOT (35mm lens, sweeping diagonal joyful motion energy): STRICTLY ONLY ONE HUMAN ANIME GIRL in the entire frame (ZERO twin clones, ZERO bipedal blue Smurf/blob monsters, ZERO whales walking or floating on roads/land!); candid natural peak moment as she strides or turns freely in sweeping golden light, breeze, or swirling petals/sea-spray at the climax of her journey, gazing toward the horizon or sky — strictly NOT staring at camera.',
  },
  {
    slot: 12,
    shotKey: 'OUTRO_HERO',
    label: '第12幕·温暖治愈电影谢幕(50mm中近景偏左·柔和柔焦)',
    hasHero: true,
    useFaceRef: true,
    allowFrontGaze: true,
    tailMode: 'none',
    cnCameraRule: '温暖治愈电影收尾中近景（50mm 柔和晨光/暮霞逆光虚化）；主角位于画面略偏左三分之一（与第 1 幕偏右形成头尾镜像呼应），前景点缀柔和虚焦的自然元素，人物双肩松弛微侧、轻柔转眸展露全片最松弛温暖的闭唇甜笑，不刻意塞入鲸尾',
    enCameraDirective: 'WARM HEALING CINEMATIC EPILOGUE medium close-up (50mm lens, soft golden light and delicate out-of-focus foreground bokeh native to this song), character positioned gently off-center on the LEFT THIRD (mirroring the opening shot) with relaxed shoulders and a tender serene joyful closed-lip smile, warm breeze lifting strands of sky-blue hair, NO whale tail photobombing near the face.',
  },
];

function getCinemaSlotsForCount(n) {
  const k = Math.max(3, Math.min(12, Number(n) || 12));
  if (k === 12) return CINEMA_SHOT_SLOTS_12;
  // 按比例抽取保留首尾封面/谢幕 + 航拍/特写/框景/侧颜/顶拍/过肩/倒影/高潮的最大多样性组合
  const pickedIdx = new Set([0, CINEMA_SHOT_SLOTS_12.length - 1]);
  for (let i = 1; i < k - 1; i++) {
    pickedIdx.add(Math.round((i * (CINEMA_SHOT_SLOTS_12.length - 2)) / (k - 1)));
  }
  return [...pickedIdx].sort((a, b) => a - b).slice(0, k).map((idx, pos) => ({
    ...CINEMA_SHOT_SLOTS_12[idx],
    slot: pos + 1,
  }));
}

// 6 套剧场级动态画风基调库（按每首歌歌词意象与热梗自动择风，彻底告别所有歌千篇一律套同一画风！）
const STYLE_ARCHETYPES = {
  chinese_ink_gongbi: {
    id: 'chinese_ink_gongbi',
    cnName: '中国古典工笔重彩×水墨青绿动画（大鱼海棠/东方神话美学）',
    enStyleDirective: '2D Chinese mythic theatrical animation film still (inspired by Big Fish & Begonia and classical Chinese gongbi ink-wash & mineral pigments), delicate dark calligraphic ink contours, luminous mineral turquoise-indigo, warm cinnabar-crimson and gold washes, flowing cloud-sea mist, lush multi-layered painterly depth, full-bleed 16:9 widescreen.',
  },
  ghibli_watercolor: {
    id: 'ghibli_watercolor',
    cnName: '宫崎骏吉卜力手绘水彩动画（温暖水粉云海与治愈自然肌理）',
    enStyleDirective: '2D hand-painted Studio Ghibli theatrical anime film still, lush traditional watercolor and gouache painted landscapes, warm natural sunlight filtering through leaves and billowing summer clouds, expressive thin ink linework with gentle painterly texture, rich 3-layer depth, full-bleed 16:9 widescreen.',
  },
  shinkai_cinema: {
    id: 'shinkai_cinema',
    cnName: '新海诚现代剧场版光影电影（都市雨夜、镜面水影与通透云霞）',
    enStyleDirective: '2D modern theatrical Japanese anime film still (Makoto Shinkai cinematic lighting), crisp thin dark ink contours, luminous cel shading with translucent atmospheric light rays, glistening rain-slick reflections, rich blue-hour or golden-hour urban depth, full-bleed 16:9 widescreen.',
  },
  iwai_pastel_film: {
    id: 'iwai_pastel_film',
    cnName: '岩井俊二清新日系胶片手绘风（柔和低饱和暖阳与青春日常）',
    enStyleDirective: '2D poetic Japanese pastel anime film still (Shunji Iwai nostalgic film photography palette), gentle desaturated warm sunlight, subtle 35mm film grain, delicate thin ink outlines, soft airy bokeh and intimate everyday atmosphere, full-bleed 16:9 widescreen.',
  },
  storybook_gouache: {
    id: 'storybook_gouache',
    cnName: '治愈系厚涂绘本水粉动画（细腻笔触、童话星夜与暖灯氛围）',
    enStyleDirective: '2D luxury illustrated theatrical storybook gouache film still, soft tactile matte-painterly brushwork, warm glowing lanterns against deep velvet skies, refined delicate character lineart, rich poetic 3-layer depth, full-bleed 16:9 widescreen.',
  },
  wuxia_epic_cel: {
    id: 'wuxia_epic_cel',
    cnName: '东方史诗国漫剧场版（冷峻风雪山河与强戏剧明暗光影）',
    enStyleDirective: '2D epic Chinese historical theatrical animation film still, crisp calligraphic ink lineart, dramatic high-contrast chiaroscuro lighting, sweeping snowy mountains or ancient palace silhouettes, rich crimson-gold and cold slate palette, full-bleed 16:9 widescreen.',
  },
};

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
  if (/(大鱼|海底|像鱼|深海|云海|星海|鲲|海棠|沉眠|天空的海底)/i.test(bag)) {
    return { styleId: 'chinese_ink_gongbi', physicsId: 'dream_fantasy' };
  }
  if (/(大明|雍正|关山酒|春庭雪|赤伶|琵琶曲|长安|烽烟|边关|霜雪千年|牵丝戏)/i.test(bag)) {
    return { styleId: 'wuxia_epic_cel', physicsId: 'poetic_ancient' };
  }
  if (/(咏春|锦鲤抄|吹梦到西洲|九张机|古风|国风|江南|汉服|油纸伞|青瓦)/i.test(bag)) {
    return { styleId: 'chinese_ink_gongbi', physicsId: 'poetic_ancient' };
  }
  if (/(小手拉大手|宫崎骏|起风了|夏|风车|海滨|单车|绿光|草原|追光者)/i.test(bag)) {
    return { styleId: 'ghibli_watercolor', physicsId: 'grounded_modern' };
  }
  if (/(最后一页|书店|校园|小幸运|旅行的意义|暖暖|红豆|胶片|日记|青春|慢慢喜欢你)/i.test(bag)) {
    return { styleId: 'iwai_pastel_film', physicsId: 'grounded_modern' };
  }
  return { styleId: 'shinkai_cinema', physicsId: 'grounded_modern' };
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
  enWorldPhysics = '',
  fixDirective = '',
  log = console.error,
} = {}) {
  // 1) 优先尝试免费 Agnes `agnes-image-2.5-flash` 2K 16:9 剧场版二次元绘图
  // 关键防克隆策略：仅当 shotSpec.useFaceRef === true（清晰正面/近中景，全片仅 2 幕）时绑定纯净中性身份母图；
  // 背影/航拍/顶拍/过肩/纯侧颜/手部特写/倒影/空镜彻底解绑 I2I 脸部锁，100% 释放镜头语言与构图自由度！
  try {
    fs.mkdirSync(DEFAULTS.imageOutDir, { recursive: true });
    const agnesOut = path.join(DEFAULTS.imageOutDir, `agnes-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.jpg`);
    const shouldUseFaceRef = shotSpec ? Boolean(shotSpec.useFaceRef) : Boolean(hasHero);
    const refImg = shouldUseFaceRef && DEFAULTS.refLeadImage && fs.existsSync(DEFAULTS.refLeadImage) ? DEFAULTS.refLeadImage : '';
    const camHead = shotSpec?.enCameraDirective ? `${shotSpec.enCameraDirective}` : '';
    const antiStare = shotSpec && !shotSpec.allowFrontGaze
      ? 'CANDID CINEMATIC FILM FRAME (NOT a posed tourist portrait, NOT staring at the camera).'
      : '';
    const tailRule = shotSpec?.tailMode === 'none'
      ? 'NO whale tail visible anywhere in frame (tight/scenery/insert shot).'
      : '';
    const styleLine = enStyleDirective
      || STYLE_ARCHETYPES.shinkai_cinema.enStyleDirective;
    const agnesPrompt = [
      fixDirective ? `CRITICAL FIX REQUIREMENT: ${fixDirective}` : '',
      camHead,
      antiStare,
      styleLine,
      enWorldPhysics || '',
      refImg
        ? 'INHERIT FROM Image 1 ONLY the anime girl face shape, vivid sapphire-blue eyes, sky-blue gradient hair with wispy bangs, and light-blue scalloped whale-fin ears (STRICTLY DO NOT INHERIT Image 1 white shirt, neutral studio background, or stiff straight-ahead posture; adapt pose, head angle, art-style brushwork, and outfit 100% to the scene!).'
        : '',
      String(prompt || '').slice(0, 1300),
      tailRule,
      'STRICT EXCLUSION: NOT photorealistic, NOT live-action, NOT 3D plastic CG, NEVER empty blank gray/white fog background, NEVER lone dead twigs, strictly CLOSED LIPS (never open mouth singing), NO instrument-playing close-up hands, NO barefoot (always proper footwear or full-length skirt), NO bipedal blue Smurf/blob monsters, NO whales on land/roads/bridges, NO twin cloned anime girls, NO written calligraphy/text/letters/numbers/signs/titles anywhere, NO watermarks, NO borders, NO red boxes, wholesome all-ages respectful framing (strictly NO upskirt or suggestive angles).',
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

  if (slot.shotKey === 'OTS') {
    return `前景左侧仅露主角（${BIG_FAT_FISH_FACE_DNA}；本曲服装：${artBible.outfit}）虚化的后脑海蓝长发、一侧天蓝小鲸鳍耳与背肩轮廓，绝不露正脸，不画鲸尾。`;
  }
  if (slot.shotKey === 'EWS' || slot.shotKey === 'TOP_DOWN') {
    return `画面中远处的海蓝长发少女（穿着本曲服饰：${artBible.outfit}，穿得体鞋袜）作为小比例视觉锚点融于宏阔场景之中${tailClause}，完全背对或侧对镜头，绝不看镜头。`;
  }
  return `主角为同一位可爱的人类动漫少女（严禁画猫耳或兽耳，${BIG_FAT_FISH_FACE_DNA}${tailClause}；本曲服装：${artBible.outfit}），${gazeClause}，穿得体鞋袜或垂地长裙（严禁赤脚）。`;
}

/**
 * 全自动 VLM 视觉合理性与连贯性质检门禁（qwen3-omni-flash）：
 * 把 12 幕拼成 3 张高清 2×2 审查图（每格 640×360，清晰可见全部细节与文字/人物异常），
 * 逐幕校验：① 物理世界观常识（严禁鲸鱼上路/人形蓝精灵怪宠/悬浮断肢）；② 角色完整性（严禁双胞胎分身/张嘴唱歌/赤脚/换装漂移）；
 * ③ 零多余文字与水印；④ 机位合约合规性；⑤ 严禁室内桌茶窗老套路；⑥ 画风与时空连贯性。
 * 返回每幕 pass/score/issues/fixDirective，供调用方自动重画不合格单帧！
 */
async function auditBatchGridWithVlm(items, { title, artBible, worldPhysicsRule, log = console.error } = {}) {
  const key = readDashscopeKey();
  if (!key || !items.length) return [];
  const tmpGrid = path.join(os.tmpdir(), `vlm-qa-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.jpg`);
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
    const slotListDesc = items
      .map((it) => `- #${it.slot} [${it.shotKey}]: 预期=${it.expectedSummary}`)
      .join('\n');
    const prompt = [
      `你是严格的剧场版动画美术总监与质检官，正在审片《${title}》的 ${items.length} 幕分镜图（图中每格左上角标有 #幕号 与机位类型）。`,
      `本片画风基调：${artBible.artStyle}`,
      `本片统一服装：${artBible.outfit}`,
      `本片世界观物理常识红线：${worldPhysicsRule.cnRule}`,
      '待检分镜清单：',
      slotListDesc,
      '',
      '请逐一严苛检查每一格画面，只要触犯以下任意一条红线，必须把该格判为 pass: false 并给出明确可执行的英文重画修复指令 fixDirective：',
      '1. 【物理常识违和】鲸鱼或海洋生物跑在马路/桥面/陆地上；出现像“蓝精灵”一样长着双脚手臂的怪异蓝色人形小怪物；出现与微距手部比例失调的巨大鞋子/断肢/悬浮错位物体；',
      '2. 【角色翻车】同画面出现两个长得一样的人类蓝发女孩（双胞胎克隆分身）；明显张大嘴唱歌；赤脚光脚；多手多指严重畸形；与本片统一服装明显换装脱节；',
      '3. 【违禁文字/水印】画面内出现任何多余中文歌名、招牌字、乱码英文、数字水印或边框；',
      '4. 【机位违规】纯空镜(#3/#9)里混入了人物；微距手部特写(#4)里露出了人脸或鞋子全身；180°纯背影(#10)里却画成了正脸或回眸；非#1/#12幕却正对镜头僵硬摆拍；',
      '5. 【陈旧老套路】画成“室内木桌+热茶+台灯+从木窗往外看”的老模板画面。',
      '',
      `严格只输出一行合法 JSON（不要 markdown 代码块或解释），results 数组必须完整包含全部 ${items.length} 个指定幕号 [${items.map((it) => it.slot).join(', ')}]，绝不可只输出 1 项或改写幕号：`,
      `{"results":[${items.map((it) => `{"slot":${it.slot},"pass":true,"score":9,"issues":[],"fixDirective":""}`).join(',')}]}`,
    ].join('\n');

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
            content: [
              { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${b64}` } },
              { type: 'text', text: prompt },
            ],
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
        // 若模型返回条数等于 items.length 但幕号写成了 1..N，则按顺序自动映射回真实幕号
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
  const shotSlots = getCinemaSlotsForCount(n);
  const preset = lookupSongPreset(title);
  const effectiveMoodHint = [
    String(moodHint || '').trim(),
    preset?.memeOrigin ? `歌曲热梗出处：${preset.memeOrigin}` : '',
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
  let styleArch = STYLE_ARCHETYPES[defaults.styleId] || STYLE_ARCHETYPES.shinkai_cinema;
  let worldPhysicsRule = WORLD_PHYSICS_RULES[defaults.physicsId] || WORLD_PHYSICS_RULES.grounded_modern;

  let artBible = {
    styleArchetype: styleArch.id,
    worldPhysics: worldPhysicsRule.id,
    artStyle: styleArch.cnName,
    enStyleDirective: styleArch.enStyleDirective,
    palette: '契合本曲情绪与季节的明暗层次丰富的电影主辅配色',
    outfit: '契合本曲时代与氛围的精致主题服饰（配得体鞋袜或垂坠长裙，保留海蓝长发与小鲸鱼耳饰特征）',
    motifKit: [],
    continuityJourney: '',
    storyArc: `围绕《${title}》歌词意象与情感递进展开的 ${n} 幕微连贯电影级绘本 MV`,
  };
  let plannedScenes = [];

  const key = readDashscopeKey();
  if (key) {
    try {
      const slotContractLines = shotSlots.map((s) => `  - 第${s.slot}幕 [${s.label}]：${s.cnCameraRule}`).join('\n');
      const styleOptionsDesc = Object.values(STYLE_ARCHETYPES)
        .map((st) => `  - "${st.id}": ${st.cnName}`)
        .join('\n');
      const physicsOptionsDesc = Object.values(WORLD_PHYSICS_RULES)
        .map((wp) => `  - "${wp.id}": ${wp.cnRule}`)
        .join('\n');
      const ask = [
        `你现在是顶级动画电影总导演 + 美术指导 + 摄影指导（DP），要为歌曲《${title}》${artist ? `（原唱：${artist}）` : ''}从零设计一套严格 ${n} 幕的 16:9 剧场版绘本 MV 方案！`,
        effectiveMoodHint ? `歌曲热梗与参考背景：${effectiveMoodHint}` : '',
        lyricSnippet ? `歌词全文/节选：\n${lyricSnippet}` : '',
        '',
        '【第一步：先根据歌词内容与热梗，选定本曲专属画风基调、世界观物理常识与意象库】',
        '1. 从以下 6 套画风中选 1 套最契合本曲灵魂的 styleArchetype（绝不千篇一律）：',
        styleOptionsDesc,
        '2. 从以下 3 套世界观物理常识中选 1 套最合理的 worldPhysics（现代日常歌必须选 grounded_modern，古典歌选 poetic_ancient，仅《大鱼》《海底》等深海/云海奇幻歌才选 dream_fantasy）：',
        physicsOptionsDesc,
        '3. 提炼 4~6 个 100% 源自本曲歌词/热梗的核心视觉意象 motifKit（例如海浪、红海棠、木栈桥、星夜云海、破晓微光等），全片所有画面只围绕这组意象有机组合，绝不乱塞与歌词无关的随机道具（比如海洋梦境歌别乱塞秋季银杏叶）！',
        '',
        '【第二步：设计 4 幕 12 镜“微连贯时空旅程”——上一幕和下一幕必须自然接上！】',
        '不要画 12 张毫无关联的孤立壁纸！全片 12 幕必须串联成一条清晰、温柔、自然可感的连续时间/空间/天气旅程（例如：黄昏某地出发 → 入夜/起风/落雨 → 途中驻足与情绪累积 → 抵达开阔地/云开见光 → 破晓放晴释放与余韵）：',
        '  - 第1~3幕（起·启程入画）：同一出发地与初始天光，建立空间与季节氛围；',
        '  - 第4~6幕（承·途中沉浸）：顺着第1~3幕的动线继续前行或驻足，细节触碰核心意象，天色/情绪渐深；',
        '  - 第7~9幕（转·视野打开与潮涌）：抵达旅程高点/开阔空间，镜头由俯拍→过肩远眺→仰望天际，迎来情绪与光影转折；',
        '  - 第10~12幕（合·放晴/破晓与余韵）：天光转明或破晓放晴，背影目送→自由释然动态高潮→晨光温暖回眸谢幕。',
        '每一幕必须写出 timeOfDay（时段）、location（承接上一幕的具体地点）与 connectsFromPrev（如何衔接上一幕）。',
        '',
        '【第三步：严格落实 12 幕电影摄影机位错位合约（彻底杜绝大头照重复）】',
        slotContractLines,
        '',
        '【不可违背的 5 条铁律】',
        '1. 【严格遵守物理常识！】现代/古风世界观绝对禁止鲸鱼在马路/桥面/陆地上跑或漂浮；即便是 dream_fantasy 奇幻世界观，巨鲸也【只能游在水面之下或遥远云海天际中】，绝对禁止鲸鱼走上陆地/栈桥或被牵着跑，绝对禁止画出双脚站立长着手臂像“蓝精灵”一样的人形蓝色小怪物！',
        '2. 【第11幕默认纯主角情绪高潮】全画面严格只有主角 1 位人类少女（严禁画双胞胎分身，严禁强塞奇怪小宠物），拍她在破晓/放晴光影中自由轻跑、转身或迎风望天的唯美大远景/全景！（仅《我俩天下第一好》等明确双人热梗曲目除外）',
        '3. 【严禁陈词滥调 & 严禁盯镜头】绝对禁止画“从屋子里透过木格窗往外看，桌上放一杯冒热气的茶配台灯/蜡烛”！非第1/第12幕严禁写“看向镜头/面对镜头微笑”！',
        '4. 【零破绽 & 绝对零文字】严禁张嘴唱歌、严禁演奏乐器手部特写、严禁赤脚/裸足、严禁低角度擦边；绝对禁止在分镜描述中写入任何汉字、英文、日文、数字、歌名标题、招牌字、灯牌字、印章或蚀刻字（商店/影院等只准写“无字暖光灯箱/柔焦光斑”）；',
        '5. 【Seedance 10秒电影运镜英文 motion】每幕配 24~40 词英文 motion，贴合该幕机位且明确强调 character never turns to look at camera (for non-#1/#12), strictly closed lips, rigid undeformed props。',
        '',
        '严格输出完整合法 JSON（严禁 markdown 代码块以外解释）：',
        `{"styleArchetype":"chinese_ink_gongbi|ghibli_watercolor|shinkai_cinema|iwai_pastel_film|storybook_gouache|wuxia_epic_cel","worldPhysics":"grounded_modern|poetic_ancient|dream_fantasy","artStyle":"本曲专属画风的详细中文艺术描述","palette":"随4幕时段流转的主辅配色方案","outfit":"主角在本曲全片完全统一的精致服装造型(穿得体鞋袜或长裙)","motifKit":["意象1","意象2","意象3","意象4","意象5"],"continuityJourney":"起(1-3幕)...→承(4-6幕)...→转(7-9幕)...→合(10-12幕)...","storyArc":"一句话总结全片微连贯旅程与光影流转","scenes":[{"timeOfDay":"时段","location":"地点","connectsFromPrev":"与上一幕的时空承接","image":"70~105字中文具象分镜(严格落实机位、画风、意象库、连续地点与物理常识)","motion":"24~40 words English camera & ambient motion"}, ...严格共${n}项]}`,
      ].filter(Boolean).join('\n');
      const res = await fetch('https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions', {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'qwen-plus-latest',
          temperature: 0.72,
          max_tokens: 4600,
          enable_thinking: false,
          messages: [
            { role: 'system', content: '你是宫崎骏/新海诚/《大鱼海棠》水准的顶级动画总导演兼摄影指导，极其重视每首歌独有的画风基调、物理常识合理性、12幕微连贯时空旅程与电影机位多样性。只输出严格完整的 JSON 对象。' },
            { role: 'user', content: ask },
          ],
        }),
        signal: AbortSignal.timeout(95000),
      });
      if (res.ok) {
        const j = await res.json();
        let raw = String(j?.choices?.[0]?.message?.content || '').trim();
        raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
        const s = raw.indexOf('{');
        const e = raw.lastIndexOf('}');
        if (s >= 0 && e > s) {
          const parsed = JSON.parse(raw.slice(s, e + 1));
          if (parsed && Array.isArray(parsed.scenes) && parsed.scenes.length >= Math.min(6, n)) {
            if (parsed.styleArchetype && STYLE_ARCHETYPES[parsed.styleArchetype]) {
              styleArch = STYLE_ARCHETYPES[parsed.styleArchetype];
            }
            if (parsed.worldPhysics && WORLD_PHYSICS_RULES[parsed.worldPhysics]) {
              worldPhysicsRule = WORLD_PHYSICS_RULES[parsed.worldPhysics];
            }
            artBible = {
              styleArchetype: styleArch.id,
              worldPhysics: worldPhysicsRule.id,
              artStyle: String(parsed.artStyle || styleArch.cnName).trim(),
              enStyleDirective: styleArch.enStyleDirective,
              palette: String(parsed.palette || artBible.palette).trim(),
              outfit: String(parsed.outfit || artBible.outfit).trim(),
              motifKit: Array.isArray(parsed.motifKit) ? parsed.motifKit.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8) : [],
              continuityJourney: String(parsed.continuityJourney || '').trim(),
              storyArc: String(parsed.storyArc || artBible.storyArc).trim(),
            };
            const scrubLensStare = (txt) => String(txt || '')
              .replace(/(?:微笑着|温柔地|静静地|轻轻地|深情地)?(?:看向镜头|直视镜头|望着镜头|面向镜头|面对镜头|凝视镜头|对着镜头)/g, '望向远方景致')
              .trim();
            const scrubBakedText = (txt) => String(txt || '')
              .replace(/[，,、；;]*\s*(?:标题|歌名|字样|灯牌|霓虹招牌|招牌)[‘'“"《][^’'”"》]{1,20}[’'”"》][^，。；]*/g, '')
              .replace(/[‘'“"《][^’'”"》]{1,12}[’'”"》](?:手写灯牌|灯牌|霓虹招牌|招牌|字样|二字|蚀刻字体)/g, '无字暖光灯箱')
              .trim();
            plannedScenes = shotSlots.map((slot, idx) => {
              const item = parsed.scenes[idx] || {};
              const rawImg = scrubBakedText(String(item?.image || item || '').trim());
              return {
                image: slot.allowFrontGaze ? rawImg : scrubLensStare(rawImg),
                motion: String(item?.motion || '').trim(),
                timeOfDay: String(item?.timeOfDay || '').trim(),
                location: String(item?.location || '').trim(),
                connectsFromPrev: String(item?.connectsFromPrev || '').trim(),
                hasHero: slot.hasHero,
                shotSpec: slot,
              };
            }).filter((x) => x.image);
          }
        }
      }
    } catch (e) {
      log(`[mv-maker] 歌曲专属分镜脚本生成回退电影摄影内置蓝图(${e.message})`);
    }
  }

  if (plannedScenes.length < n) {
    const mood = effectiveMoodHint || `紧扣《${title}》歌词意象的饱满唯美剧场版动画世界`;
    const isDuoMeme = /(我俩天下第一好|牵手|闺蜜|双人|对唱)/.test(effectiveMoodHint);
    const richFallbackByKey = {
      POSTER_HERO: {
        image: `35mm 电影海报级中全景开场，${mood}，前景左侧深色阴影木廊与垂落繁花枝叶自然框出右侧亮景，中景碧水亭台与飞燕沐浴晨光；少女站在右侧三分之一处侧身轻回眸，微含闭唇温柔笑意，远景群山云霞层叠`,
        motion: 'Ultra-gentle slow drifting 35mm camera; blossoms drift across sunlit garden water as breeze ripples her blue hair and sleeves, calm closed-lip smile with soft eye blink.',
      },
      EWS: {
        image: `24mm 广角 45° 高机位航拍大远景，俯瞰整片绵延水乡园林与曲折拱桥花林，薄雾晨光斜切过层叠青瓦飞檐；少女仅占画面极小一角，正以纤细背影独自沿落满花瓣的长桥向远方走去，完全背对镜头`,
        motion: 'Sweeping slow high-angle aerial crane drift gliding over the vast garden bridges, swaying willow treetops, and drifting clouds while the tiny figure walks calmly away.',
      },
      SCENERY: [
        {
          image: `贴近水面的 50mm 低机位纯风景空镜（无任何人物），前景虚化粉白花瓣轻飘掠过镜头，中景碧波荡漾映出石桥倒影与游弋锦鲤，两岸垂柳拂水、远景飞檐楼阁笼罩在清澈晨光光束之中`,
          motion: 'Low water-level serene drift across shimmering turquoise ripples, swaying willow fronds, drifting floating petals, and luminous morning light rays.',
        },
        {
          image: `35mm 仰角户外风物空镜（无任何人物，绝非室内看窗！），低角度穿过飞檐下随风轻晃的青铜风铃、垂坠丝带与盛放花枝望向湛蓝转金的暮色云霞，成群飞燕掠过层叠屋瓦与暖光天际，光影通透层次饱满`,
          motion: 'Gentle upward-angled 35mm camera drift; bronze wind chimes, silk ribbons, and blossoming branches sway softly against glowing twilight clouds and soaring swallows.',
        },
      ],
      INSERT: {
        image: `100mm 极致浅景深微距细节特写 INSERT（画面中绝不出现人脸与全身！），仅聚焦少女一只纤细白皙的素手与精致刺绣衣袖轻抬于碧波之上，指尖恰好温柔承接一片飘落粉瓣，水珠落入水面荡开一圈清澈涟漪，背景化作璀璨金绿散景光斑`,
        motion: 'Delicate macro breathing camera with dreamy shallow depth of field; a single pink petal settles softly onto her graceful outstretched hand as concentric water ripples expand below.',
      },
      FRAME_IN_FRAME: {
        image: `50mm 前景遮挡「框中框」偷拍式电影镜头，透过前景虚化的古雅圆形月亮门与摇曳垂柳帘向内望去；少女位于画面左侧三分之一处侧身静坐水榭木栏旁，低头专注凝视水面漂浮落花，神态松弛自然、完全不察觉镜头`,
        motion: 'Subtle horizontal parallax truck gliding smoothly past blurred foreground moon-gate and willow leaves; the seated girl stays looking down peacefully at floating petals, never looking at camera.',
      },
      PROFILE: {
        image: `85mm 浅景深金色逆光纯 90° 水平正侧颜中近景，人物位于画面左侧三分之一、面朝正右方（右侧留出开阔花林光影视线空间），微闭双眼仰迎暖阳清风，金色轮廓光勾勒飘逸海蓝发丝与柔和睫毛，绝不看镜头、不画鲸尾`,
        motion: 'Calm intimate 85mm camera; golden sunlit breeze sweeps strands of sky-blue hair across her peaceful closed-eye 90-degree side profile as glowing petals drift past, never turning toward camera.',
      },
      TOP_DOWN: {
        image: `28mm 垂直 90° 正上方上帝视角顶拍（绝不露正脸！），俯瞰青石拱桥与落满粉白花瓣的碧绿河道，少女撑着一把绘有淡雅花卉水波纹样的精致油纸伞缓步过桥，圆形伞面、飞散花雨与水面细雨同心涟漪形成惊艳的几何平面构图`,
        motion: 'Smooth vertical overhead top-down hover; delicate raindrops create expanding concentric rings on the emerald canal while petals swirl past the completely rigid oil-paper umbrella.',
      },
      OTS: {
        image: `35mm 电影过肩镜头 OTS，机位紧贴少女左后肩外侧（前景左下仅露柔和虚化的海蓝长发背面、一只天蓝鲸鳍耳轮廓与半边背肩，绝不露正脸），焦点清晰投向前方华灯初上的湖面画舫、飘浮河灯与暮色群山，观众与她共享震撼视野`,
        motion: 'Gentle forward push-in past the softly blurred foreground blue hair and shoulder toward glowing twilight lantern boats drifting across shimmering lake reflections.',
      },
      REFLECTION: {
        image: `28mm 广角镜面水影与逆光纯背影剪影，低地平线构图；少女以修长优雅的纯背影立于如镜暮色湖畔木台边缘，面朝瑰丽紫金晚霞与升空千盏暖灯，整片天空霞光、灯火与她的背影衣袂在平静水面映出完整对称倒影，绝不回头看镜头`,
        motion: 'Serene wide breathing drift as twilight clouds, rising sky lanterns, and her calm backlit silhouette shimmer smoothly in mirror-like lake reflections, character stays facing away.',
      },
      CLIMAX_WIDE: {
        image: `35mm 动态情绪高潮广角全景（全画面严格只有主角 1 位少女），漫天发光花瓣与金色晨雾在开阔水岸与天际铺展，少女轻盈迎风小跑转身、仰望渐亮的天际霞光，海蓝长发与飘逸衣袂在风中划出优美弧线，绝不呆板盯镜头`,
        motion: 'Graceful wide cinematic drift through swirling luminous petals and golden dawn mist as her flowing blue hair and outfit billow in the breeze while she gazes toward the brightening horizon, never looking at camera.',
      },
      OUTRO_HERO: {
        image: `50mm 柔和晨光电影谢幕中近景，前景右侧点缀粉金虚焦盛开花枝，少女位于画面略偏左三分之一（与开场构图遥相呼应），双肩松弛微侧、轻柔转眸露出全片最温柔明媚的闭唇微笑，晨光洒满眼眸与随风微扬的天蓝发丝，不画鲸尾`,
        motion: 'Gentle slow pull-back 50mm epilogue camera; warm dawn particles and blossoms drift softly upward while the girl blinks naturally with a tender serene closed-lip smile.',
      },
    };
    let sceneryCounter = 0;
    plannedScenes = shotSlots.map((slot) => {
      const fb = slot.shotKey === 'SCENERY'
        ? richFallbackByKey.SCENERY[(sceneryCounter++) % richFallbackByKey.SCENERY.length]
        : (richFallbackByKey[slot.shotKey] || richFallbackByKey.POSTER_HERO);
      return {
        image: fb.image,
        motion: fb.motion,
        hasHero: slot.hasHero,
        shotSpec: slot,
      };
    });
  }

  log(`[mv-maker] 🎬 《${title}》绘本美术圣经已定稿 (${plannedScenes.length} 幕微连贯构图 | 择风:${artBible.styleArchetype} | 常识:${artBible.worldPhysics}) | 意象库:[${(artBible.motifKit || []).join('·')}] | 旅程:${artBible.continuityJourney || artBible.storyArc}`);
  const useAgnes = Boolean(readAgnesApiKey());
  const concurrency = useAgnes ? 1 : Math.min(2, plannedScenes.length);
  const pauseMs = useAgnes ? 3000 : 900;
  const refCount = plannedScenes.filter((x) => x.shotSpec?.useFaceRef).length;
  log(`[mv-maker] 🖼️ 开始绘制 ${plannedScenes.length} 幕剧场版绘本（仅 ${refCount} 幕锁脸、${plannedScenes.length - refCount} 幕自由多机位构图 | ${useAgnes ? 'Agnes 2K 单路礼貌串行+4次重试' : '2路限频并发'} · ${moodProf.label}）…`);

  const buildShotPrompt = (i, fixDirective = '') => {
    const sc = plannedScenes[i];
    const slot = sc.shotSpec || shotSlots[i] || CINEMA_SHOT_SLOTS_12[0];
    const heroClause = buildHeroClauseForShot(slot, artBible, moodProf);
    const continuityLine = [sc.timeOfDay ? `时段：${sc.timeOfDay}` : '', sc.location ? `地点：${sc.location}` : '', sc.connectsFromPrev ? `承接：${sc.connectsFromPrev}` : '']
      .filter(Boolean)
      .join('｜');
    return [
      fixDirective ? `【必须立即修正的质检问题】${fixDirective}。` : '',
      `【电影机位与构图要求】${slot.cnCameraRule}。`,
      `【画风与配色】${artBible.artStyle}，色调：${artBible.palette}，16:9 满幅全屏电影级构图（严禁上下黑边或画框，严禁大片空白灰雾背景）。`,
      `【物理世界观红线】${worldPhysicsRule.cnRule}`,
      continuityLine ? `【连续时空坐标】${continuityLine}。` : '',
      heroClause,
      `本幕剧情分镜：${sc.image}。`,
      '严格遵守：角色嘴唇自然闭合（绝不张嘴唱歌）、不画演奏乐器手部特写、严禁赤脚；全年龄健康尊重构图，严禁仰拍裙底或擦边元素；画面内严禁出现任何文字/汉字/英文/数字/招牌字/水印或边框。',
    ].filter(Boolean).join('');
  };

  const drawSingleShot = async (i, fixDirective = '') => {
    const sc = plannedScenes[i];
    const slot = sc.shotSpec || shotSlots[i] || CINEMA_SHOT_SLOTS_12[0];
    const p = buildShotPrompt(i, fixDirective);
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const f = await callDraw16x9(p, {
          style,
          hasHero: Boolean(sc.hasHero),
          shotSpec: slot,
          enStyleDirective: artBible.enStyleDirective || styleArch.enStyleDirective,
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
        const resChunk = await auditBatchGridWithVlm(chunk, { title, artBible, worldPhysicsRule, log });
        for (const r of resChunk) {
          const sl = Number(r?.slot);
          if (Number.isFinite(sl) && sl >= 1 && sl <= plannedScenes.length) {
            scoreBySlot.set(sl, {
              slot: sl,
              pass: Boolean(r.pass) && Number(r.score ?? 8) >= 7,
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
      for (let repairRound = 1; repairRound <= 2; repairRound++) {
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
      const repHint = vlmQa.repairedSlots.length ? `，自动修补 ${vlmQa.repairedSlots.length} 幕(#${vlmQa.repairedSlots.join(',#')})` : '，首轮零修补';
      log(`[mv-maker] ✅ VLM 视觉常识质检完成: ${vlmQa.passedCount}/${vlmQa.totalAudited} PASS${repHint}`);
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
  log = console.error,
}) {
  const cleanTitle = String(title || '未命名曲目').replace(/[《》]/g, '').trim();
  const n = Math.max(1, Number(sceneCount) || 12);
  const animN = Math.max(0, Number(animatedSceneCount) || 0);
  const visualLabel = animN >= Math.max(1, Math.ceil(n * 0.5)) ? `${n}幕动态MV` : `${n}幕绘本MV`;
  const cleanHook = String(titleHook || '').trim();
  const normalizeTitle = (s = '') => {
    let t = String(s || '').replace(/[\r\n]+/g, ' ').replace(/^["'「『]+|["'」』]+$/g, '').trim();
    if (!t) return '';
    if (!t.startsWith('【DeepSeek大肥鱼】')) {
      t = t.replace(/^【[^】]*大肥鱼[^】]*】\s*/, '');
      t = `【DeepSeek大肥鱼】${t}`;
    }
    return t.slice(0, 80);
  };

  const fallbackCandidates = [];
  if (original) {
    fallbackCandidates.push(
      `【DeepSeek大肥鱼】AI自己写词谱曲画${visualLabel}！原创《${cleanTitle}》完整版`,
      `【DeepSeek大肥鱼】《${cleanTitle}》完整版原创${visualLabel}｜小鲸鲸全流程自制`,
      `【DeepSeek大肥鱼】自己写歌自己画完这首《${cleanTitle}》完整版！`,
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
      `【DeepSeek大肥鱼】《${cleanTitle}》完整版AI翻唱｜小鲸鲸${visualLabel}`,
      `【DeepSeek大肥鱼】清甜翻唱《${cleanTitle}》完整版！${visualLabel}上线`,
    );
  }

  let candidates = fallbackCandidates.map(normalizeTitle).filter(Boolean);
  let extraTags = Array.isArray(memeTags) ? memeTags.filter(Boolean) : [];

  const key = readDashscopeKey();
  if (key && !original) {
    try {
      const prompt = [
        `你是 B 站音乐区百万粉资深运营，正在为 AI 虚拟宠物 UP 主「DeepSeek大肥鱼（小鲸鲸）」的新翻唱投稿拟定 3 个高点击率、自然真诚的 B 站视频标题和热梗标签。`,
        `歌曲：《${cleanTitle}》${artist ? `（原唱：${artist}）` : ''}`,
        `视觉形式：${visualLabel}（共 ${n} 幕，其中 ${animN} 幕为动态动画）`,
        requestedBy ? `粉丝点歌：${requestedBy}` : '',
        memeOrigin ? `已知全网热梗出处：${memeOrigin}` : '如果你知道这首歌在 B 站 / 抖音 / 影视 / 历史圈有明确公认的热梗或出圈二创标签，请自然融入标题和标签；如果没有明确公认的热梗，绝对不要硬编！',
        memeTags.length ? `必带热梗关键词：${memeTags.join('、')}` : '',
        '',
        '硬性要求：',
        '1. 3 个标题都必须以「【DeepSeek大肥鱼】」开头，必须包含《' + cleanTitle + '》，字数严格控制在 24~44 字之间（绝不超过 55 字，手机端一眼看完不截断）；',
        '2. 若上面提供了「已知全网热梗出处」，第 1 个和第 2 个标题必须自然突出该曲自身对应的热梗关键词，让路人刷到秒懂立刻想点；严禁把其他无关歌曲的热梗张冠李戴套到本曲上！',
        '3. 3 个标题风格错开：① 热梗吸睛爆款型 ② 唯美画面/情绪共鸣型 ③ 简洁直球搜索友好型；不要堆砌尴尬感叹号，不要像营销号标题党，更严禁按字面误读歌名胡乱附会无关意象（例如《咏春》是轻快春景国风歌，绝不是武打“咏春拳/拳影”）！',
        '4. extraTags 输出 2~5 个适合 B 站搜索的精准中文标签（每个 2~10 字，不含 # 号），优先保留热梗词、原唱、曲风；',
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
            { role: 'system', content: '你是极懂 B 站音乐区与热梗传播逻辑的运营策划，擅长写出高点击、不尬、符合 B 站社区语感的标题。只输出严格 JSON。' },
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
            .filter((t) => t.includes(cleanTitle) || t.includes(`《${cleanTitle}》`));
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
  audioQa = null,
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
  const descLines = [
    original
      ? `《${cleanTitle}》- 演唱：${singer}（DeepSeek 大肥鱼原创完整版）`
      : `《${cleanTitle}》- 演唱：${singer}（DeepSeek 大肥鱼完整版翻唱${artist ? `，原唱：${artist}` : ''}）`,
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

  const dynamic = `DeepSeek 大肥鱼刚自己录完做好这首《${cleanTitle}》完整版 ${visualNoun} 发上来啦！戴上耳机听听看怎么样，欢迎评论区继续点下一首想听的歌～`;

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
      sceneCount: totalScenes,
      animatedSceneCount: animScenes,
      titleCandidates: finalCandidates,
      ...(resolvedMemeOrigin ? { memeOrigin: resolvedMemeOrigin } : {}),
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
  audioQa = null,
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

  let renderSucceeded = false;
  try {
    await spawnLogged(DEFAULTS.pythonBin, pyArgs, { log });
    renderSucceeded = true;
  } finally {
    for (const tf of tempHookFiles) {
      try { if (tf && fs.existsSync(tf)) fs.unlinkSync(tf); } catch {}
    }
    // 仅在全部动画均已生成且成片渲染成功时清理片段缓存；若仅完成部分幕则保留 .seedance-cache 以便下次断点续传！
    const allAnimatedOk = resolvedScenes.length > 0 && animatedSceneCount >= resolvedScenes.length;
    if (cleanupClips && renderSucceeded && allAnimatedOk && clipsTempDir && fs.existsSync(clipsTempDir)) {
      try { fs.rmSync(clipsTempDir, { recursive: true, force: true }); } catch {}
    } else if (clipsTempDir && fs.existsSync(clipsTempDir) && animatedSceneCount > 0 && !allAnimatedOk) {
      log(`[mv-maker] 💾 已保留 ${animatedSceneCount}/${resolvedScenes.length} 幕 Seedance 断点缓存于 ${clipsTempDir}（再次渲染将直接从第 ${animatedSceneCount + 1} 幕续传）`);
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
      log,
    });

    biliMeta = buildBilibiliMetadata({
      videoPath: out,
      audioPath: audio,
      lrcPath: resolvedLrc,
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
    log(`[mv-maker] 📋 B 站投稿元数据已生成: ${metaFile} (visual=${videoModeUsed}, 标题=${biliMeta.title}${biliCover ? `, 封面=${path.basename(biliCover)}` : ''})`);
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
