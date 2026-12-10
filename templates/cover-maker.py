#!/usr/bin/env python3
"""
cover-maker.py — B 站音乐区高点击率 16:9 电影感海报封面合成器（1920x1080）

特点：
  - 不再拿播放界面截图当封面：基于专属 16:9（或 1:1 自适应延展）插画原图，自动叠加高对比电影感排版；
  - B 站信息流安全区避让：标题与副标严格落在中左 / 左上黄金区，绝不被 B 站右下角时长角标或左下角播放量遮挡；
  - 封面自适应取色 + 柔和定向压暗蒙版（保留右侧人物/景物通透光泽，同时保证手机小图上歌名一眼看清）；
  - 支持诗意衬线体（serif：Songti SC Black / Noto Serif CJK Bold）与现代黑体（sans：PingFang SC Semibold / Noto Sans CJK Bold）。
"""

import argparse
import colorsys
import os
import shutil
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

SERIF_CANDIDATES = [
    "/System/Library/AssetsV2/com_apple_MobileAsset_Font8/13b8ce423f920875b28b551f9406bf1014e0a656.asset/AssetData/Xingkai.ttc",
    "/System/Library/Fonts/Supplemental/Songti.ttc",
    "/usr/share/fonts/google-noto-cjk/NotoSerifCJKsc-Bold.otf",
    "/usr/share/fonts/google-noto-cjk/NotoSerifCJK-Bold.ttc",
    "/usr/share/fonts/opentype/noto/NotoSerifCJK-Bold.ttc",
]

SANS_BOLD_CANDIDATES = [
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/usr/share/fonts/google-noto-cjk/NotoSansCJKsc-Bold.otf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/wqy-zenhei/wqy-zenhei.ttc",
]

SANS_REG_CANDIDATES = [
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/usr/share/fonts/google-noto-cjk/NotoSansCJKsc-Regular.otf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/wqy-zenhei/wqy-zenhei.ttc",
]


def _discover_mac_pingfang():
    base = Path("/System/Library/AssetsV2")
    if not base.exists():
        return None
    try:
        for p in base.glob("com_apple_MobileAsset_Font*/*/AssetData/PingFang.ttc"):
            if p.is_file():
                return str(p)
    except Exception:
        pass
    return None


def find_font(preferred, candidates, allow_pingfang=True, allow_fc_fallback=True):
    if preferred and os.path.isfile(preferred):
        return preferred
    if allow_pingfang and sys.platform == "darwin":
        pf = _discover_mac_pingfang()
        if pf and any("PingFang" in c for c in candidates):
            return pf
    for p in candidates:
        if os.path.isfile(p):
            return p
    if not allow_fc_fallback:
        return None
    fc = shutil.which("fc-match")
    if fc:
        try:
            out = subprocess.check_output([fc, "-f", "%{file}", ":lang=zh:weight=bold"], stderr=subprocess.DEVNULL, text=True).strip()
            if out and os.path.isfile(out):
                return out
        except Exception:
            pass
    return None


def load_font(path, size, prefer_bold=True):
    if not path:
        return ImageFont.load_default()
    sz = max(12, int(round(size)))
    if path.lower().endswith(".ttc"):
        best, best_score = None, -999
        for idx in range(24):
            try:
                f = ImageFont.truetype(path, size=sz, index=idx)
                fam, sty = f.getname()
                fu, su = (fam or "").upper(), (sty or "").upper()
                sc = 0
                if "SC" in fu or "GB" in fu:
                    sc += 35
                if prefer_bold:
                    if any(k in su for k in ("BLACK", "HEAVY")):
                        sc += 55
                    elif any(k in su for k in ("SEMIBOLD", "BOLD", "W6")):
                        sc += 48
                    elif "MEDIUM" in su:
                        sc += 20
                    elif any(k in su for k in ("LIGHT", "THIN")):
                        sc -= 30
                else:
                    if "REGULAR" in su or "W3" in su:
                        sc += 50
                    elif "MEDIUM" in su:
                        sc += 38
                    elif any(k in su for k in ("THIN", "BLACK")):
                        sc -= 25
                if sc > best_score:
                    f.getbbox("月牙湾Aa")
                    best, best_score = f, sc
            except Exception:
                break
        if best is not None:
            return best
    try:
        return ImageFont.truetype(path, size=sz)
    except Exception:
        return ImageFont.load_default()


def extract_accent(img):
    small = img.resize((64, 64), Image.Resampling.BILINEAR)
    arr = np.asarray(small, dtype=np.float32).reshape(-1, 3) / 255.0
    bins = np.zeros(18, dtype=np.float64)
    cols = [np.zeros(3, dtype=np.float64) for _ in range(18)]
    for r, g, b in arr:
        h, s, v = colorsys.rgb_to_hsv(float(r), float(g), float(b))
        if s < 0.20 or v < 0.20:
            continue
        w = (s ** 1.4) * (0.4 + 0.6 * v)
        idx = int(h * 18) % 18
        bins[idx] += w
        cols[idx] += np.array([r, g, b]) * w
    order = np.argsort(bins)[::-1]
    picked = []
    for idx in order:
        if bins[idx] <= 0:
            break
        if all(min(abs(idx - p), 18 - abs(idx - p)) >= 3 for p in picked):
            picked.append(int(idx))
        if len(picked) >= 2:
            break

    def polish(rgb, fb):
        if rgb is None:
            return fb
        h, s, v = colorsys.rgb_to_hsv(float(rgb[0]), float(rgb[1]), float(rgb[2]))
        s = min(0.75, max(0.45, s * 1.1))
        v = min(0.98, max(0.84, v * 1.18))
        r, g, b = colorsys.hsv_to_rgb(h, s, v)
        return (int(r * 255), int(g * 255), int(b * 255))

    c1 = polish(cols[picked[0]] / bins[picked[0]] if len(picked) >= 1 else None, (250, 212, 134))
    c2 = polish(cols[picked[1]] / bins[picked[1]] if len(picked) >= 2 else None, (124, 224, 238))
    # 优先让视觉明度更高（更暖/更亮，如金月或青湖）的色调作为主强调色，避免深蓝在夜空底上发暗
    lum = lambda c: 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]
    if lum(c2) > lum(c1) + 12:
        c1, c2 = c2, c1
    return c1, c2


def prepare_canvas(img_path, W=1920, H=1080):
    im = Image.open(img_path).convert("RGB")
    iw, ih = im.size
    ratio = iw / max(1.0, float(ih))
    target = W / float(H)

    # 若原图是横屏（接近 16:9），直接无损居中铺满
    if ratio >= 1.35:
        if ratio > target:
            new_w = int(round(ih * target))
            x0 = (iw - new_w) // 2
            im = im.crop((x0, 0, x0 + new_w, ih))
        else:
            new_h = int(round(iw / target))
            y0 = (ih - new_h) // 2
            im = im.crop((0, y0, iw, y0 + new_h))
        return im.resize((W, H), Image.Resampling.LANCZOS)

    # 若原图是 1:1 方形，左侧氛围延展虚化，右侧无缝羽化融合原图主体
    bg = im.resize((W, W), Image.Resampling.LANCZOS)
    bg = bg.crop((0, (W - H) // 2, W, (W - H) // 2 + H)).filter(ImageFilter.GaussianBlur(radius=54))
    bg_arr = np.asarray(bg, dtype=np.float32) * 0.48 + np.array([12.0, 18.0, 32.0]) * 0.52

    fg_h = H
    fg_w = int(round(H * ratio))
    fg = im.resize((fg_w, fg_h), Image.Resampling.LANCZOS)
    fg_arr = np.asarray(fg, dtype=np.float32)

    # 将方形画作置于偏右，左边缘 220px 丝滑羽化融入虚化底图
    x_place = W - fg_w
    fade = np.ones((fg_h, fg_w, 1), dtype=np.float32)
    fw = min(260, fg_w // 3)
    u = np.linspace(0.0, 1.0, fw, dtype=np.float32)
    fade[:, :fw, 0] = 0.5 * (1.0 - np.cos(np.pi * u))[None, :]
    bg_arr[:, x_place:x_place + fg_w] = fg_arr * fade + bg_arr[:, x_place:x_place + fg_w] * (1.0 - fade)
    return Image.fromarray(np.clip(bg_arr, 0, 255).astype(np.uint8), mode="RGB")


def render_bilibili_cover(
    image_path,
    out_path,
    title="月牙湾",
    singer="DeepSeek 大肥鱼",
    artist="F.I.R. 飞儿乐团",
    tag="完整翻唱",
    hook="",
    original=False,
    font_style="serif",
    align="left",
    layout="minimal",
    W=1920,
    H=1080,
):
    S = W / 1920.0
    base = prepare_canvas(image_path, W, H)
    accent1, accent2 = extract_accent(base)

    # 1. 轻柔定向压暗（仅轻压文字落点左侧区，完整保留右侧人物与景物通透光泽）
    arr = np.asarray(base, dtype=np.float32)
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    nx = xx / float(W)
    ny = yy / float(H)

    if align == "right":
        side_mask = np.clip((nx - 0.44) / 0.50, 0.0, 1.0) ** 1.6 * np.clip((0.86 - ny) / 0.64, 0.0, 1.0)
    else:
        side_mask = np.clip((0.54 - nx) / 0.50, 0.0, 1.0) ** 1.6 * np.clip((0.86 - ny) / 0.64, 0.0, 1.0)

    scrim = np.clip(side_mask * (0.36 if layout == "minimal" else 0.40), 0.0, 0.46)[..., None]
    tint = np.array([8.0, 12.0, 24.0], dtype=np.float32)
    arr = arr * (1.0 - scrim) + tint * scrim

    canvas = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8), mode="RGB").convert("RGBA")

    # 2. 字体加载
    serif_path = find_font("", SERIF_CANDIDATES, allow_pingfang=False, allow_fc_fallback=False)
    sans_bold = find_font("", SANS_BOLD_CANDIDATES, allow_pingfang=True, allow_fc_fallback=True)
    sans_reg = find_font("", SANS_REG_CANDIDATES, allow_pingfang=True, allow_fc_fallback=True) or sans_bold
    title_font_path = serif_path if (font_style == "serif" and serif_path) else sans_bold

    clean_title = str(title or "未命名").replace("《", "").replace("》", "").strip()
    t_len = len(clean_title)
    if layout == "minimal":
        # 旗舰极简海报模式：零红框、零标语胶囊、零取景框角标、零 CONTEXT HUD！仅留高级品牌落款 + 书法/衬线大歌名！
        title_sz = 205 if t_len <= 3 else (158 if t_len <= 5 else (126 if t_len <= 7 else 98))
        f_title = load_font(title_font_path, title_sz * S, prefer_bold=True)
        f_brand = load_font(serif_path or sans_bold, 38 * S, prefer_bold=True)
        pad_x = int(96 * S)
        brand_y = int(112 * S)
        brand_txt = str(singer or "DEEPSEEK 大肥鱼").upper()
        draw = ImageDraw.Draw(canvas, "RGBA")
        bb_b = f_brand.getbbox(brand_txt)
        bw = bb_b[2] - bb_b[0]
        draw.text((pad_x + int(2 * S), brand_y + int(3 * S)), brand_txt, font=f_brand, fill=(8, 10, 18, 185))
        draw.text((pad_x, brand_y), brand_txt, font=f_brand, fill=(246, 232, 192, 238))
        line_y = brand_y + (bb_b[3] - bb_b[1]) + int(18 * S)
        draw.line([(pad_x, line_y), (pad_x + bw, line_y)], fill=(238, 212, 148, 210), width=max(2, int(3 * S)))

        # 中左黄金视觉重心双色大歌名（前缀雪白 + 末字流金，深墨描边 + 轻暖光）
        title_y = int(430 * S) if t_len <= 4 else int(455 * S)
        tb = f_title.getbbox(clean_title)
        split_at = (t_len - 1) if t_len >= 2 else 0
        prefix_part = clean_title[:split_at]
        highlight_part = clean_title[split_at:]
        prefix_w = int(round(f_title.getlength(prefix_part))) if prefix_part else 0

        shad_layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        ImageDraw.Draw(shad_layer, "RGBA").text(
            (pad_x + int(5 * S), title_y - tb[1] + int(10 * S)), clean_title, font=f_title, fill=(6, 8, 18, 235)
        )
        shad_layer = shad_layer.filter(ImageFilter.GaussianBlur(radius=max(5, int(12 * S))))
        canvas = Image.alpha_composite(canvas, shad_layer)
        draw = ImageDraw.Draw(canvas, "RGBA")
        sw = max(4, int(6 * S))
        if prefix_part:
            draw.text((pad_x, title_y - tb[1]), prefix_part, font=f_title, fill=(252, 250, 246, 255), stroke_width=sw, stroke_fill=(18, 14, 24, 240))
        draw.text((pad_x + prefix_w, title_y - tb[1]), highlight_part, font=f_title, fill=(255, 214, 96, 255), stroke_width=sw, stroke_fill=(24, 14, 16, 240))

        os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
        canvas.convert("RGB").save(out_path, quality=94, subsampling=0)
        print(f"[cover-maker] 完成 16:9 极简旗舰封面 -> {out_path} ({W}x{H})", file=sys.stderr)
        return

    # 按标题字数自适应字号（legacy 模式保留向后兼容）
    title_sz = 158 if t_len <= 3 else (126 if t_len <= 5 else (106 if t_len <= 7 else 88))
    f_title = load_font(title_font_path, title_sz * S, prefer_bold=True)
    f_pill = load_font(sans_bold, 30 * S, prefer_bold=True)
    f_hook = load_font(sans_bold, 34 * S, prefer_bold=True)
    f_sub = load_font(sans_reg, 32 * S, prefer_bold=False)

    # 3. 电影取景框微角标 + 左上黄金安全区排版（完全避开 B 站右下时长角标与右侧大肥鱼主体）
    pad_x = int(76 * S)
    block_y = int(148 * S)

    draw = ImageDraw.Draw(canvas, "RGBA")
    # 3.0 纤细电影取景框角标 + 左上角 DeepSeek CONTEXT 128K 微彩蛋（呼应 MV 内电影感 HUD）
    vmx, vmy = int(38 * S), int(34 * S)
    vmx2, vmy2 = W - int(38 * S), H - int(34 * S)
    varm = int(26 * S)
    vlw = max(2, int(2.2 * S))
    vcol = (224, 238, 255, 118)
    draw.line([(vmx, vmy + varm), (vmx, vmy), (vmx + varm, vmy)], fill=vcol, width=vlw)
    draw.line([(vmx2 - varm, vmy), (vmx2, vmy), (vmx2, vmy + varm)], fill=vcol, width=vlw)
    draw.line([(vmx, vmy2 - varm), (vmx, vmy2), (vmx + varm, vmy2)], fill=vcol, width=vlw)
    draw.line([(vmx2 - varm, vmy2), (vmx2, vmy2), (vmx2, vmy2 - varm)], fill=vcol, width=vlw)

    f_micro = load_font(sans_bold, 21 * S, prefer_bold=True)
    ctx_txt = "•  CONTEXT · 128K  ·  LYRIC FILM"
    draw.text((pad_x, int(74 * S)), ctx_txt, font=f_micro, fill=(138, 218, 255, 212))
    draw.line([(pad_x, int(106 * S)), (pad_x + int(228 * S), int(106 * S))], fill=(116, 214, 255, 175), width=max(2, int(2.8 * S)))

    # 3a. 顶部高辨识度 IP 胶囊：DeepSeek 大肥鱼 · 完整翻唱
    pill_text = f"{singer}  ·  {tag}" if tag else singer
    pb = f_pill.getbbox(pill_text)
    ptw, pth = pb[2] - pb[0], pb[3] - pb[1]
    pill_w = ptw + int(58 * S)
    pill_h = int(60 * S)

    draw.rounded_rectangle(
        (pad_x, block_y, pad_x + pill_w, block_y + pill_h),
        radius=pill_h // 2,
        fill=(10, 18, 38, 192),
        outline=(118, 206, 255, 236),
        width=max(2, int(2.6 * S)),
    )
    dot_r = max(5, int(7 * S))
    dot_x = pad_x + int(26 * S)
    dot_y = block_y + pill_h // 2
    draw.ellipse((dot_x - dot_r, dot_y - dot_r, dot_x + dot_r, dot_y + dot_r), fill=(116, 214, 255, 255))
    draw.text(
        (pad_x + int(46 * S), block_y + (pill_h - pth) // 2 - pb[1]),
        pill_text,
        font=f_pill,
        fill=(252, 254, 255, 255),
    )

    # 3b. 主歌名双色大字（前缀象牙白 + 核心关键词流金高亮 + 柔和发光阴影，手机小图 0.3 秒抓眼）
    title_y = block_y + int(90 * S)
    tb = f_title.getbbox(clean_title)
    th_px = tb[3] - tb[1]
    if t_len >= 4:
        split_at = t_len - 2
    elif t_len == 3:
        split_at = 1
    else:
        split_at = 0
    prefix_part = clean_title[:split_at]
    highlight_part = clean_title[split_at:]
    prefix_w = int(round(f_title.getlength(prefix_part))) if prefix_part else 0

    glow_layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow_layer, "RGBA")
    if prefix_part:
        gd.text((pad_x, title_y - tb[1]), prefix_part, font=f_title, fill=(140, 216, 255, 118))
    gd.text((pad_x + prefix_w, title_y - tb[1]), highlight_part, font=f_title, fill=(255, 208, 96, 188))
    glow_layer = glow_layer.filter(ImageFilter.GaussianBlur(radius=max(6, int(19 * S))))

    shad_layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shad_layer, "RGBA")
    sd.text((pad_x + int(4 * S), title_y - tb[1] + int(8 * S)), clean_title, font=f_title, fill=(4, 7, 18, 228))
    shad_layer = shad_layer.filter(ImageFilter.GaussianBlur(radius=max(4, int(10 * S))))

    canvas = Image.alpha_composite(canvas, shad_layer)
    canvas = Image.alpha_composite(canvas, glow_layer)
    draw = ImageDraw.Draw(canvas, "RGBA")
    if prefix_part:
        draw.text((pad_x, title_y - tb[1]), prefix_part, font=f_title, fill=(252, 254, 255, 255))
    draw.text((pad_x + prefix_w, title_y - tb[1]), highlight_part, font=f_title, fill=(255, 224, 134, 255))

    # 3c. 精致渐变短装饰条
    bar_y = title_y + th_px + int(36 * S)
    bar_w = int(196 * S)
    bar_h = max(4, int(6.5 * S))
    for dx in range(bar_w):
        u = dx / max(1, bar_w - 1)
        rc = int(accent1[0] * (1 - u) + accent2[0] * u)
        gc = int(accent1[1] * (1 - u) + accent2[1] * u)
        bc = int(accent1[2] * (1 - u) + accent2[2] * u)
        draw.line((pad_x + dx, bar_y, pad_x + dx, bar_y + bar_h), fill=(rc, gc, bc, 248))

    cur_y = bar_y + int(30 * S)

    # 3d. 可选强钩子高对比短签（如「粉丝点歌连夜学会！」「AI 自己录完画完！」），手机小图直接拉高点击率
    clean_hook = str(hook or "").strip()
    if clean_hook:
        hb = f_hook.getbbox(clean_hook)
        htw, hth = hb[2] - hb[0], hb[3] - hb[1]
        hpad_x = int(24 * S)
        h_box_h = int(62 * S)
        h_box_w = htw + hpad_x * 2
        draw.rounded_rectangle(
            (pad_x, cur_y, pad_x + h_box_w, cur_y + h_box_h),
            radius=int(14 * S),
            fill=(255, 206, 84, 236),
            outline=(255, 242, 186, 250),
            width=max(2, int(2 * S)),
        )
        draw.text(
            (pad_x + hpad_x, cur_y + (h_box_h - hth) // 2 - hb[1]),
            clean_hook,
            font=f_hook,
            fill=(16, 22, 38, 255),
        )
        cur_y += h_box_h + int(24 * S)

    # 3e. 副标题：原唱信息
    sub_text = f"原唱：{artist}" if (artist and not original) else "原创单曲"
    draw.text((pad_x + int(2 * S), cur_y + int(3 * S)), sub_text, font=f_sub, fill=(4, 8, 20, 195))
    draw.text((pad_x, cur_y), sub_text, font=f_sub, fill=(244, 248, 255, 242))

    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    canvas.convert("RGB").save(out_path, quality=94, subsampling=0)
    print(f"[cover-maker] 完成 16:9 B站海报封面 -> {out_path} ({W}x{H})", file=sys.stderr)


def main():
    ap = argparse.ArgumentParser(description="B 站高点击率 16:9 音乐海报封面生成器")
    ap.add_argument("--image", required=True, help="插画原图路径（推荐 16:9 横屏，亦自动兼容 1:1 方形）")
    ap.add_argument("--out", required=True, help="输出 1920x1080 JPG 封面路径")
    ap.add_argument("--title", required=True, help="歌曲名")
    ap.add_argument("--singer", default="DeepSeek 大肥鱼", help="顶部胶囊主标识（默认 DeepSeek 大肥鱼）")
    ap.add_argument("--artist", default="", help="原唱艺人")
    ap.add_argument("--tag", default="完整翻唱", help="顶部胶囊标签（如：完整翻唱 / 原创单曲）")
    ap.add_argument("--hook", default="", help="可选强点击钩子亮金标签（如：粉丝点歌连夜学会！ / AI自己录完画完！）")
    ap.add_argument("--original", action="store_true", help="标记为原创单曲")
    ap.add_argument("--font-style", choices=["serif", "sans"], default="serif", help="大标题字体风格（默认 serif 衬线海报风）")
    ap.add_argument("--layout", choices=["minimal", "legacy"], default="minimal", help="封面排版：minimal=极简电影海报(默认，零红框零标语胶囊)，legacy=旧版多标签样式")
    ap.add_argument("--align", choices=["left", "right"], default="left", help="标题排版侧（默认 left）")
    ap.add_argument("--width", type=int, default=1920)
    ap.add_argument("--height", type=int, default=1080)
    args = ap.parse_args()

    render_bilibili_cover(
        image_path=args.image,
        out_path=args.out,
        title=args.title,
        singer=args.singer,
        artist=args.artist,
        tag=("原创单曲" if args.original and args.tag == "完整翻唱" else args.tag),
        hook=args.hook,
        original=args.original,
        font_style=args.font_style,
        align=args.align,
        layout=args.layout,
        W=args.width,
        H=args.height,
    )


if __name__ == "__main__":
    main()
