#!/usr/bin/env python3
"""
mv-renderer.py — 轻量级「网易云黑胶 × 复古磁带」1080p 歌词 MV 自动渲染引擎

特点：
  - 零浏览器 / 零 libass / 零 libfreetype 依赖：纯 Python 3 + Pillow + NumPy + 标准 FFmpeg 管道推帧
  - 4G 轻量云服务器友好：预渲染静态底图 + 脏矩形局部合成 + 流式直写 FFmpeg（峰值内存 <200 MB，零临时帧落盘）
  - 双主题美学：
      * cassette（复古透明磁带机）：双六齿卷轴动态卷带 + 中央旋转封面碟窗 + 固定高光玻璃反光 + SIDE A 标签
      * vinyl（网易云经典黑胶）：12 寸细腻唱片纹路 + 旋转专辑封面 + 固定柔光反射 + 金属唱针 + 呼吸光晕
  - 网易云级丝滑滚动歌词：三次缓出平滑滚动 + 焦点句柔和发光过渡 + 上下羽化渐变蒙版 + 间奏三点呼吸动画
  - 实时真实音频频谱（48 频段对数 FFT + 柔和起落阻尼）+ 封面自适应提取主辅配色 + 全程透明 AI Agent 身份标识

依赖：
  pip install pillow numpy
  系统安装 ffmpeg / ffprobe
"""

import argparse
from collections import deque
import colorsys
from concurrent.futures import ThreadPoolExecutor
import json
import math
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont


# ── 字体自动发现（兼容 macOS 与主流 Linux 服务器） ────────────────────────────
FONT_BOLD_CANDIDATES = [
    # macOS
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    "/Library/Fonts/Arial Unicode.ttf",
    # Linux (Ubuntu / Debian / RHEL / OpenCloudOS / CentOS)
    "/usr/share/fonts/google-noto-cjk/NotoSansCJKsc-Bold.otf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/noto-cjk/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/google-noto-cjk/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJKsc-Bold.otf",
    "/usr/share/fonts/adobe-source-han-sans/SourceHanSansSC-Bold.otf",
    "/usr/share/fonts/wqy-zenhei/wqy-zenhei.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    "/usr/share/fonts/truetype/droid/DroidSansFallbackFull.ttf",
]

FONT_REG_CANDIDATES = [
    # macOS
    "/System/Library/Fonts/PingFang.ttc",
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/System/Library/Fonts/STHeiti Light.ttc",
    "/System/Library/Fonts/STHeiti Medium.ttc",
    # Linux
    "/usr/share/fonts/google-noto-cjk/NotoSansCJKsc-Regular.otf",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJKsc-Regular.otf",
    "/usr/share/fonts/adobe-source-han-sans/SourceHanSansSC-Regular.otf",
    "/usr/share/fonts/wqy-zenhei/wqy-zenhei.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
]

FONT_MONO_CANDIDATES = [
    "/System/Library/Fonts/SFNSMono.ttf",
    "/System/Library/Fonts/Menlo.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
    "/usr/share/fonts/dejavu-sans-mono-fonts/DejaVuSansMono.ttf",
]


def _discover_mac_asset_pingfang():
    """macOS 新版系统把 PingFang.ttc 放在 AssetsV2 动态目录里，自动扫描一次。"""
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


def find_font_file(preferred, candidates, is_cjk=True):
    if preferred and os.path.isfile(preferred):
        return preferred
    if is_cjk and sys.platform == "darwin":
        pf = _discover_mac_asset_pingfang()
        if pf:
            return pf
    for p in candidates:
        if os.path.isfile(p):
            return p
    # 尝试 fc-match 兜底
    fc = shutil.which("fc-match")
    if fc:
        try:
            q = ":lang=zh:weight=bold" if is_cjk else "monospace"
            out = subprocess.check_output([fc, "-f", "%{file}", q], stderr=subprocess.DEVNULL, text=True).strip()
            if out and os.path.isfile(out):
                return out
        except Exception:
            pass
    return None


def load_font(path, size, prefer_bold=False):
    if not path:
        return ImageFont.load_default()
    sz = max(8, int(round(size)))
    lower = path.lower()
    if lower.endswith(".ttc"):
        # 自动扫描 TTC 内嵌字重与简体中文子集（精准命中 PingFang SC Semibold / Noto Sans CJK SC Bold）
        best = None
        best_score = -999
        for idx in range(28):
            try:
                f = ImageFont.truetype(path, size=sz, index=idx)
                fam, sty = f.getname()
                fam_u = (fam or "").upper()
                sty_u = (sty or "").upper()
                score = 0
                if "SC" in fam_u or "GB" in fam_u or "简体" in fam_u:
                    score += 30
                if prefer_bold:
                    if any(k in sty_u for k in ("SEMIBOLD", "BOLD", "W6", "HEAVY")):
                        score += 50
                    elif "MEDIUM" in sty_u or "W5" in sty_u:
                        score += 20
                    elif any(k in sty_u for k in ("THIN", "ULTRALIGHT", "LIGHT")):
                        score -= 30
                else:
                    if "REGULAR" in sty_u or "W3" in sty_u or "W4" in sty_u:
                        score += 50
                    elif "MEDIUM" in sty_u:
                        score += 35
                    elif "LIGHT" in sty_u:
                        score += 10
                    elif any(k in sty_u for k in ("THIN", "ULTRALIGHT", "HEAVY", "BLACK")):
                        score -= 30
                if score > best_score:
                    f.getbbox("月牙湾Aa0")
                    best = f
                    best_score = score
            except Exception:
                break
        if best is not None:
            return best
    try:
        return ImageFont.truetype(path, size=sz)
    except Exception:
        return ImageFont.load_default()


# ── 歌词解析（支持 .lrc 与 .lyrics.json） ──────────────────────────────────────
LRC_TIME_RE = re.compile(r"\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]")
LRC_META_RE = re.compile(r"^\[(ti|ar|al|by):(.*)\]$", re.IGNORECASE)


def load_lyrics(lrc_path, duration):
    """返回 (lyrics_list, meta_dict)，每条为 {'start': float, 'end': float, 'text': str, 'trans': str}。
    原生支持双语 LRC：同一时间戳（差值 <=0.08s）连续两行自动配对为「原文 + 译文」，也支持 `原文 || 译文` 与 JSON `trans` 字段。
    """
    meta = {}
    if not lrc_path or not os.path.isfile(lrc_path):
        return [], meta

    raw = Path(lrc_path).read_text(encoding="utf-8", errors="replace").strip()
    if not raw:
        return [], meta

    def split_inline_trans(s):
        if " || " in s:
            a, b = s.split(" || ", 1)
            return a.strip(), b.strip()
        if "‖" in s:
            a, b = s.split("‖", 1)
            return a.strip(), b.strip()
        return s.strip(), ""

    # JSON 格式（humanized-sing-engine 导出或自定义）
    if lrc_path.lower().endswith(".json") or raw.startswith("[") or raw.startswith("{"):
        try:
            data = json.loads(raw)
            arr = data if isinstance(data, list) else (data.get("lyrics") or data.get("syncedLyrics") or [])
            rows = []
            for item in arr:
                if not isinstance(item, dict):
                    continue
                txt_raw = str(item.get("text") or "").strip()
                if not txt_raw:
                    continue
                txt, inline_tr = split_inline_trans(txt_raw)
                tr = str(item.get("trans") or item.get("translation") or inline_tr or "").strip()
                st = float(item.get("start", item.get("begin", 0.0)))
                en = float(item.get("end", st + 4.0))
                rows.append({"start": max(0.0, st), "end": max(st + 0.3, en), "text": txt, "trans": tr})
            rows.sort(key=lambda x: x["start"])
            return _normalize_lyric_ends(_pair_bilingual_rows(rows), duration), meta
        except Exception:
            pass

    # 标准 LRC 格式（保留同时间戳原文/译文原始出现顺序）
    rows = []
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        m_meta = LRC_META_RE.match(line)
        if m_meta and not LRC_TIME_RE.match(line):
            meta[m_meta.group(1).lower()] = m_meta.group(2).strip()
            continue
        times = []
        for m in LRC_TIME_RE.finditer(line):
            mm = int(m.group(1))
            ss = int(m.group(2))
            frac_s = m.group(3) or "0"
            frac = int(frac_s) / (10 ** len(frac_s))
            times.append(mm * 60.0 + ss + frac)
        if not times:
            continue
        raw_text = LRC_TIME_RE.sub("", line).strip()
        if not raw_text:
            continue
        txt, tr = split_inline_trans(raw_text)
        for t in times:
            rows.append({"start": t, "end": t + 11.5, "text": txt, "trans": tr})
    # Python timsort 稳定排序：同时间戳保持「原文在前、译文在后」
    rows.sort(key=lambda x: x["start"])
    return _normalize_lyric_ends(_pair_bilingual_rows(rows), duration), meta


def _pair_bilingual_rows(rows):
    """将时间戳差值 <=0.08s 的相邻两行自动配对为一条双语歌词（原文 + 译文）。"""
    if not rows:
        return []
    paired = []
    for r in rows:
        if (
            paired
            and not paired[-1].get("trans")
            and not r.get("trans")
            and abs(float(r["start"]) - float(paired[-1]["start"])) <= 0.08
            and r["text"] != paired[-1]["text"]
        ):
            paired[-1]["trans"] = r["text"]
            paired[-1]["end"] = max(float(paired[-1]["end"]), float(r["end"]))
        else:
            paired.append(dict(r))
    return paired


def _normalize_lyric_ends(rows, duration):
    if not rows:
        return []
    out = []
    for i, r in enumerate(rows):
        st = max(0.0, float(r["start"]))
        if i + 1 < len(rows):
            nxt = float(rows[i + 1]["start"])
            en = min(float(r.get("end", st + 5.0)), max(st + 0.3, nxt - 0.05))
        else:
            en = min(duration, max(st + 1.5, float(r.get("end", st + 5.0))))
        out.append({"start": st, "end": en, "text": r["text"], "trans": r.get("trans", "")})
    return out


# ── 音频解码与实时 48 频段 FFT 频谱分析 ─────────────────────────────────────────
def probe_audio_duration(audio_path, ffprobe_bin="ffprobe"):
    out = subprocess.check_output(
        [ffprobe_bin, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", audio_path],
        text=True,
    ).strip()
    return max(1.0, float(out))


def analyze_audio_features(audio_path, fps, total_frames, n_bars=48, ffmpeg_bin="ffmpeg"):
    """单次轻量解码 16kHz 单声道 float32，预计算每帧的平滑 RMS 能量与 48 频段对数频谱。"""
    sr = 16000
    cmd = [
        ffmpeg_bin, "-v", "error", "-i", audio_path,
        "-ac", "1", "-ar", str(sr), "-f", "f32le", "-",
    ]
    raw = subprocess.check_output(cmd)
    samples = np.frombuffer(raw, dtype=np.float32)
    if len(samples) < 512:
        return np.zeros(total_frames, dtype=np.float32), np.zeros((total_frames, n_bars), dtype=np.float32)

    fft_size = 1024
    hop = sr / float(fps)
    window = np.hanning(fft_size).astype(np.float32)
    freqs = np.fft.rfftfreq(fft_size, 1.0 / sr)

    # 65Hz ~ 6800Hz 对数频段映射（人声基频 + 泛音 + 伴奏鼓点全覆盖）
    edges = np.geomspace(65.0, 6800.0, n_bars + 1)
    band_bins = []
    for b in range(n_bars):
        idx = np.where((freqs >= edges[b]) & (freqs <= edges[b + 1]))[0]
        if len(idx) == 0:
            nearest = int(np.argmin(np.abs(freqs - 0.5 * (edges[b] + edges[b + 1]))))
            idx = np.array([nearest])
        band_bins.append(idx)

    rms_arr = np.zeros(total_frames, dtype=np.float32)
    spec_arr = np.zeros((total_frames, n_bars), dtype=np.float32)

    pad_s = np.pad(samples, (fft_size // 2, fft_size))
    for f_idx in range(total_frames):
        center = int(round(f_idx * hop)) + fft_size // 2
        seg = pad_s[center - fft_size // 2: center + fft_size // 2]
        if len(seg) < fft_size:
            seg = np.pad(seg, (0, fft_size - len(seg)))
        rms_arr[f_idx] = float(np.sqrt(np.mean(seg * seg) + 1e-12))
        mag = np.abs(np.fft.rfft(seg * window))
        for b, idxs in enumerate(band_bins):
            # 略抬高频视觉平衡，避免只有最左边几根低音柱跳动
            tilt = 0.72 + 0.55 * (b / max(1, n_bars - 1))
            val = float(np.mean(mag[idxs])) * tilt
            spec_arr[f_idx, b] = math.log1p(val * 3.8)

    # 按全局 P95 归一化，防止静音或高响度曲目频谱过扁/顶满
    rms_ref = float(np.percentile(rms_arr, 95)) + 1e-6
    rms_norm = np.clip(rms_arr / rms_ref, 0.0, 1.0)
    spec_ref = float(np.percentile(spec_arr, 97)) + 1e-6
    spec_norm = np.clip(spec_arr / spec_ref, 0.0, 1.0)

    # 快起慢落物理阻尼（像真实高端音频频谱仪）
    rms_smooth = np.zeros_like(rms_norm)
    spec_smooth = np.zeros_like(spec_norm)
    cur_r = 0.0
    cur_s = np.zeros(n_bars, dtype=np.float32)
    for i in range(total_frames):
        r = rms_norm[i]
        cur_r = cur_r * 0.55 + r * 0.45 if r > cur_r else cur_r * 0.84 + r * 0.16
        rms_smooth[i] = cur_r

        row = spec_norm[i]
        up = row > cur_s
        cur_s = np.where(up, cur_s * 0.42 + row * 0.58, cur_s * 0.80 + row * 0.20)
        # 相邻频段轻度空间平滑，视觉线条更温润优雅
        if n_bars >= 5:
            sm = cur_s.copy()
            sm[1:-1] = 0.2 * cur_s[:-2] + 0.6 * cur_s[1:-1] + 0.2 * cur_s[2:]
            spec_smooth[i] = sm
        else:
            spec_smooth[i] = cur_s

    return rms_smooth, spec_smooth


# ── 封面图加载、自适应配色提取与兜底程序化封面 ─────────────────────────────────
def generate_fallback_cover(title, size=800):
    """未提供封面图时，按歌名种子生成质感柔和的星夜水彩渐变封面。"""
    seed = sum((i + 1) * ord(ch) for i, ch in enumerate(title or "pet")) % 360
    h1 = (seed % 360) / 360.0
    h2 = ((seed + 52) % 360) / 360.0
    h3 = ((seed + 195) % 360) / 360.0
    c1 = np.array([int(x * 255) for x in colorsys.hsv_to_rgb(h1, 0.55, 0.42)], dtype=np.float32)
    c2 = np.array([int(x * 255) for x in colorsys.hsv_to_rgb(h2, 0.48, 0.78)], dtype=np.float32)
    c3 = np.array([int(x * 255) for x in colorsys.hsv_to_rgb(h3, 0.40, 0.90)], dtype=np.float32)

    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32) / float(size)
    g1 = np.clip(0.55 * yy + 0.45 * xx, 0.0, 1.0)[..., None]
    base = c1 * (1.0 - g1) + c2 * g1

    # 柔和光斑
    d1 = np.sqrt((xx - 0.36) ** 2 + (yy - 0.34) ** 2)
    orb1 = np.exp(-(d1 ** 2) / 0.10)[..., None]
    d2 = np.sqrt((xx - 0.68) ** 2 + (yy - 0.66) ** 2)
    orb2 = np.exp(-(d2 ** 2) / 0.14)[..., None]
    img_arr = np.clip(base + orb1 * (c3 - base) * 0.72 + orb2 * (c2 - base) * 0.5, 0, 255).astype(np.uint8)
    img = Image.fromarray(img_arr, mode="RGB")

    # 极简弦月几何剪影
    draw = ImageDraw.Draw(img, "RGBA")
    cx, cy, r = size // 2, size // 2, int(size * 0.24)
    draw.ellipse((cx - r, cy - r, cx + r, cy + r), fill=(255, 250, 238, 225))
    draw.ellipse((cx - int(r * 0.62), cy - int(r * 1.06), cx + int(r * 1.18), cy + int(r * 0.74)),
                 fill=(int(c1[0] * 0.85), int(c1[1] * 0.85), int(c1[2] * 0.85), 215))
    return img


def load_cover_square(cover_path, title, size=800):
    if cover_path and os.path.isfile(cover_path):
        im = Image.open(cover_path).convert("RGB")
        w, h = im.size
        side = min(w, h)
        left = (w - side) // 2
        top = (h - side) // 2
        im = im.crop((left, top, left + side, top + side))
        return im.resize((size, size), Image.Resampling.LANCZOS)
    return generate_fallback_cover(title, size=size)


def extract_palette(cover_img):
    """从封面提取一对和谐高亮主/辅强调色（确保在深色磨砂底上清晰高级）。"""
    small = cover_img.resize((64, 64), Image.Resampling.BILINEAR)
    arr = np.asarray(small, dtype=np.float32).reshape(-1, 3) / 255.0
    # 转 HSV 统计 18 个色相桶，按饱和度与适中亮度加权
    bins = np.zeros(18, dtype=np.float64)
    bin_cols = [np.zeros(3, dtype=np.float64) for _ in range(18)]
    for r, g, b in arr:
        h, s, v = colorsys.rgb_to_hsv(float(r), float(g), float(b))
        if s < 0.16 or v < 0.14:
            continue
        w = (s ** 1.4) * (0.4 + 0.6 * v)
        idx = int(h * 18) % 18
        bins[idx] += w
        bin_cols[idx] += np.array([r, g, b]) * w

    order = np.argsort(bins)[::-1]
    picked = []
    for idx in order:
        if bins[idx] <= 0:
            break
        if all(min(abs(idx - p), 18 - abs(idx - p)) >= 3 for p in picked):
            picked.append(int(idx))
        if len(picked) >= 2:
            break

    def polish_rgb(rgb_norm, fallback_rgb):
        if rgb_norm is None:
            return fallback_rgb
        h, s, v = colorsys.rgb_to_hsv(float(rgb_norm[0]), float(rgb_norm[1]), float(rgb_norm[2]))
        s = min(0.76, max(0.42, s * 1.10))
        v = min(0.95, max(0.78, v * 1.15))
        rr, gg, bb = colorsys.hsv_to_rgb(h, s, v)
        return (int(rr * 255), int(gg * 255), int(bb * 255))

    c1 = polish_rgb(bin_cols[picked[0]] / bins[picked[0]] if len(picked) >= 1 else None, (124, 212, 238))
    c2 = polish_rgb(bin_cols[picked[1]] / bins[picked[1]] if len(picked) >= 2 else None, (245, 198, 126))
    return c1, c2


# ── 高质量图形原语辅助函数 ─────────────────────────────────────────────────────
def alpha_composite_roi(canvas_rgb, overlay_rgba, x, y, alpha_scale=1.0):
    """将 RGBA 图层以 uint16 定点整数极速混合到 canvas_rgb 的 (x, y) 局部区域（零 float32 分配、零源图拷贝）。"""
    if alpha_scale <= 0.002:
        return
    oh, ow = overlay_rgba.shape[:2]
    ch, cw = canvas_rgb.shape[:2]
    x0, y0 = max(0, x), max(0, y)
    x1, y1 = min(cw, x + ow), min(ch, y + oh)
    if x1 <= x0 or y1 <= y0:
        return
    ox0, oy0 = x0 - x, y0 - y
    ox1, oy1 = ox0 + (x1 - x0), oy0 + (y1 - y0)

    src = overlay_rgba[oy0:oy1, ox0:ox1]
    a = src[..., 3:4].astype(np.uint16)
    if alpha_scale < 0.998:
        sc = int(round(min(1.0, max(0.0, float(alpha_scale))) * 256.0))
        if sc <= 0:
            return
        a = (a * sc + 128) >> 8
    # 映射到 0..256 定点权重：a256 = a + (a >> 7)，确保 a=255 -> 256, a=0 -> 0，全程位运算零除法！
    a256 = a + (a >> 7)
    inv256 = 256 - a256
    dst = canvas_rgb[y0:y1, x0:x1].astype(np.uint16)
    out = (src[..., :3].astype(np.uint16) * a256 + dst * inv256 + 128) >> 8
    canvas_rgb[y0:y1, x0:x1] = out.astype(np.uint8)


def make_circular_cover_rgba(cover_img, diameter, center_hole_r=0, border_px=0, border_color=(235, 240, 250, 210)):
    """4x 超采样生成边缘极致丝滑的圆形封面图（可选金属边框与中心轴孔）。"""
    ss = 2
    hi = diameter * ss
    sq = cover_img.resize((hi, hi), Image.Resampling.LANCZOS).convert("RGBA")
    mask = Image.new("L", (hi, hi), 0)
    md = ImageDraw.Draw(mask)
    md.ellipse((0, 0, hi - 1, hi - 1), fill=255)
    if center_hole_r > 0:
        hr = int(center_hole_r * ss)
        c = hi // 2
        md.ellipse((c - hr, c - hr, c + hr, c + hr), fill=0)

    out = Image.new("RGBA", (hi, hi), (0, 0, 0, 0))
    out.paste(sq, (0, 0), mask)
    if border_px > 0:
        bd = ImageDraw.Draw(out)
        bw = max(1, int(border_px * ss))
        bd.ellipse((bw // 2, bw // 2, hi - 1 - bw // 2, hi - 1 - bw // 2), outline=border_color, width=bw)
    return out.resize((diameter, diameter), Image.Resampling.LANCZOS)


def make_specular_glass_overlay(diameter):
    """固定方向柔光玻璃反光 + 极细高光环（叠在旋转封面之上，旋转时产生真实材质感）。"""
    yy, xx = np.mgrid[0:diameter, 0:diameter].astype(np.float32)
    c = (diameter - 1) * 0.5
    nx = (xx - c) / max(1.0, c)
    ny = (yy - c) / max(1.0, c)
    r2 = nx * nx + ny * ny
    inside = r2 <= 1.0

    # 对角双柔光带
    diag = (nx * 0.72 + ny * 0.69)
    band1 = np.exp(-((diag + 0.36) / 0.24) ** 2) * 0.16
    band2 = np.exp(-((diag - 0.52) / 0.14) ** 2) * 0.08
    # 边缘微弱环境暗角 + 内高光环
    r = np.sqrt(np.maximum(0.0, r2))
    rim_glow = np.exp(-((r - 0.965) / 0.022) ** 2) * 0.28 * np.clip(-ny * 0.6 + 0.5, 0.15, 1.0)

    alpha = np.where(inside, np.clip(band1 + band2 + rim_glow, 0.0, 0.42), 0.0)
    rgba = np.zeros((diameter, diameter, 4), dtype=np.uint8)
    rgba[..., 0] = 255
    rgba[..., 1] = 255
    rgba[..., 2] = 255
    rgba[..., 3] = (alpha * 255).astype(np.uint8)
    return rgba


def make_ambient_glow_patch(radius, color_rgb):
    """预渲染柔和径向光晕 RGBA，运行时只需按音量 RMS 缩放 alpha。"""
    d = radius * 2
    yy, xx = np.mgrid[0:d, 0:d].astype(np.float32)
    c = (d - 1) * 0.5
    r = np.sqrt(((xx - c) / max(1.0, c)) ** 2 + ((yy - c) / max(1.0, c)) ** 2)
    falloff = np.exp(-(r ** 2) / 0.28) * np.clip(1.0 - r, 0.0, 1.0)
    rgba = np.zeros((d, d, 4), dtype=np.uint8)
    rgba[..., 0] = color_rgb[0]
    rgba[..., 1] = color_rgb[1]
    rgba[..., 2] = color_rgb[2]
    rgba[..., 3] = np.clip(falloff * 255.0, 0, 255).astype(np.uint8)
    return rgba


# ── 背景底图 + 顶栏 + 底部框架预渲染 ──────────────────────────────────────────
def build_static_background(W, H, cover_img, accent1, accent2, args, fonts):
    S = W / 1920.0
    # 1. 1.16x 放大裁剪封面并做重度高斯虚化
    bg_w, bg_h = int(W * 1.16), int(H * 1.16)
    bg = cover_img.resize((max(bg_w, bg_h), max(bg_w, bg_h)), Image.Resampling.LANCZOS)
    cx, cy = bg.size[0] // 2, bg.size[1] // 2
    bg = bg.crop((cx - W // 2, cy - H // 2, cx - W // 2 + W, cy - H // 2 + H))
    bg = bg.filter(ImageFilter.GaussianBlur(radius=max(12, int(68 * S))))

    arr = np.asarray(bg, dtype=np.float32)
    # 2. 压暗调色（保证白色歌词对比度极高，同时保留封面色彩氛围）
    dark_tint = np.array([10.0, 14.0, 24.0], dtype=np.float32)
    arr = arr * 0.42 + dark_tint * 0.58

    # 3. 电影感暗角 + 左侧暖/主色微氛围光
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    nx = (xx - W * 0.48) / (W * 0.60)
    ny = (yy - H * 0.46) / (H * 0.62)
    vignette = np.clip(1.0 - 0.38 * (nx * nx + ny * ny), 0.52, 1.0)[..., None]
    arr *= vignette

    # 左下/右上轻微色彩呼应光斑
    d_left = ((xx - W * 0.24) / (W * 0.30)) ** 2 + ((yy - H * 0.46) / (H * 0.40)) ** 2
    d_right = ((xx - W * 0.80) / (W * 0.34)) ** 2 + ((yy - H * 0.22) / (H * 0.36)) ** 2
    arr += np.exp(-d_left)[..., None] * np.array(accent1, dtype=np.float32) * 0.11
    arr += np.exp(-d_right)[..., None] * np.array(accent2, dtype=np.float32) * 0.08

    # 极细微电影颗粒（消除 8-bit H.264 渐变色带）
    rng = np.random.default_rng(2026)
    noise = rng.normal(0.0, 1.8, size=(H, W, 1)).astype(np.float32)
    arr = np.clip(arr + noise, 0, 255).astype(np.uint8)
    img = Image.fromarray(arr, mode="RGB").convert("RGBA")
    draw = ImageDraw.Draw(img, "RGBA")

    # 4. 可选顶部角标（默认关闭，保持网易云极简全屏观感；仅显式传 --ai-badge / --mode-label 时绘制）
    pad_x = int(84 * S)
    top_y = int(38 * S)
    pill_h = int(40 * S)
    if args.ai_badge:
        badge_text = args.ai_badge
        bb = fonts["badge"].getbbox(badge_text)
        tw = bb[2] - bb[0]
        th = bb[3] - bb[1]
        pill_w = tw + int(54 * S)
        draw.rounded_rectangle(
            (pad_x, top_y, pad_x + pill_w, top_y + pill_h),
            radius=pill_h // 2,
            fill=(14, 19, 32, 132),
            outline=(255, 255, 255, 38),
            width=max(1, int(1.5 * S)),
        )
        dot_cx = pad_x + int(20 * S)
        dot_cy = top_y + pill_h // 2
        dot_r = max(3, int(5 * S))
        draw.ellipse((dot_cx - dot_r, dot_cy - dot_r, dot_cx + dot_r, dot_cy + dot_r),
                     fill=(accent1[0], accent1[1], accent1[2], 240))
        draw.text(
            (pad_x + int(34 * S), top_y + (pill_h - th) // 2 - bb[1]),
            badge_text,
            font=fonts["badge"],
            fill=(242, 246, 255, 228),
        )

    if args.mode_label:
        rb = fonts["badge"].getbbox(args.mode_label)
        rtw, rth = rb[2] - rb[0], rb[3] - rb[1]
        rpill_w = rtw + int(38 * S)
        rx0 = W - pad_x - rpill_w
        draw.rounded_rectangle(
            (rx0, top_y, W - pad_x, top_y + pill_h),
            radius=pill_h // 2,
            fill=(14, 19, 32, 118),
            outline=(255, 255, 255, 34),
            width=max(1, int(1.2 * S)),
        )
        draw.text(
            (rx0 + int(19 * S), top_y + (pill_h - rth) // 2 - rb[1]),
            args.mode_label,
            font=fonts["badge"],
            fill=(228, 234, 245, 212),
        )

    # 5. 右侧歌名与演唱信息区（加宽右侧歌词舞台，手机端大字号更清晰）
    right_x = int(848 * S)
    title_y = int(74 * S)
    title_str = args.title or "未命名曲目"
    max_title_w = int(986 * S)
    while len(title_str) > 4 and fonts["title"].getbbox(title_str)[2] > max_title_w:
        title_str = title_str[:-2] + "…"
    draw.text((right_x, title_y), title_str, font=fonts["title"], fill=(255, 255, 255, 252))

    sub_parts = [f"演唱：{args.singer}"]
    if args.artist and not args.original:
        sub_parts.append(f"原唱：{args.artist}")
    elif args.original:
        sub_parts.append("原创")
    sub_str = "   ·   ".join(sub_parts)
    draw.text((right_x, title_y + int(84 * S)), sub_str, font=fonts["subtitle"], fill=(232, 238, 248, 200))

    # 歌名下方纤细渐变分割线
    div_y = title_y + int(134 * S)
    draw.line((right_x, div_y, W - pad_x, div_y), fill=(255, 255, 255, 28), width=max(1, int(1.5 * S)))
    bar_w = int(132 * S)
    for dx in range(bar_w):
        t = dx / max(1, bar_w - 1)
        rc = int(accent1[0] * (1 - t) + accent2[0] * t)
        gc = int(accent1[1] * (1 - t) + accent2[1] * t)
        bc = int(accent1[2] * (1 - t) + accent2[2] * t)
        draw.line((right_x + dx, div_y - int(1 * S), right_x + dx, div_y + int(2 * S)), fill=(rc, gc, bc, 238))

    # 6. 可选底部微字声明（默认关闭，不占用画面空间）
    if args.disclaimer:
        foot_y = int(1038 * S)
        db = fonts["footer"].getbbox(args.disclaimer)
        dw = db[2] - db[0]
        draw.text((W - pad_x - dw, foot_y), args.disclaimer, font=fonts["footer"], fill=(225, 232, 245, 118))

    return img.convert("RGB")


def eval_spin_angle_deg(t_sec, duration, period_sec=24.0):
    """网易云舒缓黑胶转速（默认 24s/圈 = 15°/s），带开场 0.9s 柔和加速与结尾 1.0s 柔停缓冲。"""
    omega = 360.0 / max(4.0, float(period_sec))
    ramp_in = min(0.9, duration * 0.15)
    ramp_out = min(1.0, duration * 0.15)
    t_mid_end = max(ramp_in, duration - ramp_out)

    # 分段精确积分角速度，保证角度绝对连续无跳变
    def integral(t):
        t = max(0.0, min(duration, t))
        if t <= ramp_in and ramp_in > 1e-4:
            # 0.5*(1 - cos(pi*u/ramp_in)) 的原函数
            return omega * (0.5 * t - (ramp_in / (2.0 * math.pi)) * math.sin(math.pi * t / ramp_in))
        ang = omega * (0.5 * ramp_in)
        if t <= t_mid_end:
            return ang + omega * (t - ramp_in)
        ang += omega * (t_mid_end - ramp_in)
        u = t - t_mid_end
        if ramp_out > 1e-4:
            # 0.5*(1 + cos(pi*u/ramp_out)) 的原函数
            ang += omega * (0.5 * u + (ramp_out / (2.0 * math.pi)) * math.sin(math.pi * u / ramp_out))
        return ang

    return -(integral(t_sec) % 360.0)


# ── 主题 A：复古透明磁带机组件（双卷轴 + 中央旋转封面碟窗） ────────────────────
class CassetteDeckRenderer:
    def __init__(self, W, H, cover_img, accent1, accent2, args, fonts, duration=120.0):
        self.S = W / 1920.0
        S = self.S
        self.duration = duration
        self.spin_period = float(args.spin_period)
        self.cx = int(434 * S)
        self.cy = int(496 * S)
        self.shell_w = int(712 * S)
        self.shell_h = int(464 * S)
        self.sx0 = self.cx - self.shell_w // 2
        self.sy0 = self.cy - self.shell_h // 2

        self.accent1 = accent1
        self.accent2 = accent2

        # 呼吸光晕
        self.glow_r = int(420 * S)
        self.glow_patch = make_ambient_glow_patch(self.glow_r, accent1)

        # 磁带左右卷轴中心与尺寸
        self.win_cy = self.sy0 + int(268 * S)
        self.left_reel_xy = (self.sx0 + int(156 * S), self.win_cy)
        self.right_reel_xy = (self.sx0 + self.shell_w - int(156 * S), self.win_cy)
        self.reel_hub_d = int(90 * S)
        self.tape_r_min = int(56 * S)
        self.tape_r_max = int(88 * S)
        self.reel_sprite = self._build_reel_sprite(self.reel_hub_d)

        # 中央旋转封面圆窗
        self.disc_d = int(264 * S)
        self.disc_xy = (self.cx, self.win_cy)
        self.cover_disc_pil = make_circular_cover_rgba(
            cover_img,
            self.disc_d,
            center_hole_r=int(10 * S),
            border_px=max(2, int(3.5 * S)),
            border_color=(240, 244, 252, 220),
        )
        self.disc_sheen = make_specular_glass_overlay(self.disc_d)
        self.disc_spindle = self._build_center_cap(int(36 * S))

        # 磁带外壳前景与背板（分层绘制：背板 -> 卷带+双卷轴 -> 玻璃反光 -> 中央旋转封面碟窗）
        self.shell_back, self.shell_front, self.shell_pad = self._build_shell_layers(args, fonts)

    def _build_reel_sprite(self, diameter):
        ss = 2
        hi = diameter * ss
        img = Image.new("RGBA", (hi, hi), (0, 0, 0, 0))
        d = ImageDraw.Draw(img)
        c = hi // 2
        r_out = int(hi * 0.46)
        r_mid = int(hi * 0.30)
        r_in = int(hi * 0.18)

        # 外金属环
        d.ellipse((c - r_out, c - r_out, c + r_out, c + r_out), fill=(228, 232, 240, 240), outline=(140, 148, 162, 220), width=3)
        # 镂空内腔
        d.ellipse((c - r_mid, c - r_mid, c + r_mid, c + r_mid), fill=(24, 28, 38, 255))
        # 6 个经典磁带齿轮齿
        for k in range(6):
            ang = k * (math.pi / 3.0)
            x1 = c + math.cos(ang) * (r_in - 1)
            y1 = c + math.sin(ang) * (r_in - 1)
            x2 = c + math.cos(ang) * (r_mid + 3)
            y2 = c + math.sin(ang) * (r_mid + 3)
            d.line((x1, y1, x2, y2), fill=(245, 247, 252, 255), width=max(4, int(hi * 0.068)))
        # 中心小圆环
        d.ellipse((c - r_in, c - r_in, c + r_in, c + r_in), fill=(18, 22, 32, 255), outline=(210, 218, 230, 180), width=2)
        return img.resize((diameter, diameter), Image.Resampling.LANCZOS)

    def _build_center_cap(self, d_px):
        ss = 2
        hi = d_px * ss
        img = Image.new("RGBA", (hi, hi), (0, 0, 0, 0))
        dr = ImageDraw.Draw(img)
        c = hi // 2
        r1 = int(hi * 0.46)
        r2 = int(hi * 0.24)
        dr.ellipse((c - r1, c - r1, c + r1, c + r1), fill=(235, 240, 248, 235), outline=(120, 128, 144, 210), width=2)
        dr.ellipse((c - r2, c - r2, c + r2, c + r2), fill=(20, 24, 34, 255))
        return np.asarray(img.resize((d_px, d_px), Image.Resampling.LANCZOS))

    def _build_shell_layers(self, args, fonts):
        S = self.S
        pad = int(42 * S)
        cw = self.shell_w + pad * 2
        ch = self.shell_h + pad * 2

        # --- Layer 1: 投影 + 半透明磨砂外壳 + 顶部经典贴纸区 + 内凹透明带仓 ---
        back = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
        # 外投影
        shad = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
        sd = ImageDraw.Draw(shad)
        sd.rounded_rectangle((pad, pad + int(14 * S), pad + self.shell_w, pad + self.shell_h + int(14 * S)),
                             radius=int(30 * S), fill=(0, 0, 0, 145))
        shad = shad.filter(ImageFilter.GaussianBlur(radius=max(6, int(22 * S))))
        back = Image.alpha_composite(back, shad)

        dr = ImageDraw.Draw(back, "RGBA")
        # 磨砂深烟灰亚克力外壳
        dr.rounded_rectangle(
            (pad, pad, pad + self.shell_w, pad + self.shell_h),
            radius=int(28 * S),
            fill=(24, 29, 42, 206),
            outline=(255, 255, 255, 56),
            width=max(1, int(2 * S)),
        )
        # 顶部细腻斜向玻璃反光
        dr.rounded_rectangle(
            (pad + int(4 * S), pad + int(4 * S), pad + self.shell_w - int(4 * S), pad + int(116 * S)),
            radius=int(24 * S),
            fill=(255, 255, 255, 14),
        )

        # 顶部经典磁带纸质磨砂标签区
        lx0, ly0 = pad + int(34 * S), pad + int(26 * S)
        lx1, ly1 = pad + self.shell_w - int(34 * S), pad + int(96 * S)
        dr.rounded_rectangle((lx0, ly0, lx1, ly1), radius=int(12 * S), fill=(246, 243, 236, 232), outline=(255, 255, 255, 190), width=1)
        # 贴纸顶部双色渐变丝带
        ribbon_h = max(4, int(6 * S))
        for rx in range(lx0 + int(10 * S), lx1 - int(10 * S)):
            t = (rx - lx0) / max(1, lx1 - lx0)
            rc = int(self.accent1[0] * (1 - t) + self.accent2[0] * t)
            gc = int(self.accent1[1] * (1 - t) + self.accent2[1] * t)
            bc = int(self.accent1[2] * (1 - t) + self.accent2[2] * t)
            dr.line((rx, ly0 + int(2 * S), rx, ly0 + int(2 * S) + ribbon_h), fill=(rc, gc, bc, 248))

        # 标签文字：左侧 SIDE A 胶囊 + 歌名，右侧 C-90 · AI COVER
        side_box = (lx0 + int(16 * S), ly0 + int(20 * S), lx0 + int(98 * S), ly0 + int(54 * S))
        dr.rounded_rectangle(side_box, radius=int(6 * S), fill=(24, 29, 42, 242))
        sb = fonts["label_sm"].getbbox("SIDE A")
        dr.text(
            (side_box[0] + (side_box[2] - side_box[0] - (sb[2] - sb[0])) // 2,
             side_box[1] + (side_box[3] - side_box[1] - (sb[3] - sb[1])) // 2 - sb[1]),
            "SIDE A",
            font=fonts["label_sm"],
            fill=(248, 246, 240, 255),
        )

        tape_title = args.title or "UNTITLED"
        max_tw = int(340 * S)
        while len(tape_title) > 4 and fonts["label_title"].getbbox(tape_title)[2] > max_tw:
            tape_title = tape_title[:-2] + "…"
        tb = fonts["label_title"].getbbox(tape_title)
        dr.text(
            (lx0 + int(114 * S), ly0 + int(37 * S) - (tb[3] - tb[1]) // 2 - tb[1]),
            tape_title,
            font=fonts["label_title"],
            fill=(28, 33, 46, 248),
        )

        spec_txt = "C-90 · ORIGINAL" if args.original else "C-90 · HI-FI"
        spb = fonts["label_mono"].getbbox(spec_txt)
        dr.text(
            (lx1 - int(18 * S) - (spb[2] - spb[0]), ly0 + int(38 * S) - (spb[3] - spb[1]) // 2 - spb[1]),
            spec_txt,
            font=fonts["label_mono"],
            fill=(76, 84, 102, 232),
        )

        # 中部透明磁带仓窗口
        wx0, wy0 = pad + int(42 * S), pad + int(126 * S)
        wx1, wy1 = pad + self.shell_w - int(42 * S), pad + int(398 * S)
        dr.rounded_rectangle(
            (wx0, wy0, wx1, wy1),
            radius=int(24 * S),
            fill=(10, 13, 21, 226),
            outline=(255, 255, 255, 36),
            width=max(1, int(1.5 * S)),
        )
        # 仓内微妙的水平磁带参考刻度线
        for tick in range(9):
            tx = wx0 + int(90 * S + tick * ((wx1 - wx0 - int(180 * S)) / 8.0))
            dr.line((tx, wy0 + int(14 * S), tx, wy0 + int(24 * S)), fill=(255, 255, 255, 42), width=1)
            dr.line((tx, wy1 - int(24 * S), tx, wy1 - int(14 * S)), fill=(255, 255, 255, 42), width=1)

        # 底部磁带经典梯形读磁头凹槽桥
        trap = [
            (pad + int(130 * S), pad + self.shell_h),
            (pad + int(164 * S), pad + int(412 * S)),
            (pad + self.shell_w - int(164 * S), pad + int(412 * S)),
            (pad + self.shell_w - int(130 * S), pad + self.shell_h),
        ]
        dr.polygon(trap, fill=(16, 20, 31, 232), outline=(255, 255, 255, 38))
        # 读头定位孔
        for hx in (pad + int(214 * S), pad + self.shell_w - int(214 * S)):
            hy = pad + int(452 * S)
            hr = int(11 * S)
            dr.ellipse((hx - hr, hy - hr, hx + hr, hy + hr), fill=(7, 9, 15, 255), outline=(255, 255, 255, 45), width=1)
        for hx in (pad + int(276 * S), pad + self.shell_w - int(276 * S)):
            hy = pad + int(456 * S)
            hr = int(7 * S)
            dr.ellipse((hx - hr, hy - hr, hx + hr, hy + hr), fill=(7, 9, 15, 255), outline=(255, 255, 255, 40), width=1)

        # 底部微刻字
        emboss = "STEREO HI-FI"
        eb = fonts["micro"].getbbox(emboss)
        dr.text(
            (pad + (self.shell_w - (eb[2] - eb[0])) // 2, pad + int(424 * S) - eb[1]),
            emboss,
            font=fonts["micro"],
            fill=(210, 220, 238, 118),
        )

        # 四个金属十字小螺丝
        sr = max(4, int(7.5 * S))
        for scx, scy in [
            (pad + int(22 * S), pad + int(22 * S)),
            (pad + self.shell_w - int(22 * S), pad + int(22 * S)),
            (pad + int(22 * S), pad + self.shell_h - int(22 * S)),
            (pad + self.shell_w - int(22 * S), pad + self.shell_h - int(22 * S)),
        ]:
            dr.ellipse((scx - sr, scy - sr, scx + sr, scy + sr), fill=(165, 174, 192, 185), outline=(55, 62, 76, 220), width=1)
            dr.line((scx - sr // 2, scy, scx + sr // 2, scy), fill=(48, 54, 68, 220), width=1)
            dr.line((scx, scy - sr // 2, scx, scy + sr // 2), fill=(48, 54, 68, 220), width=1)

        # --- Layer 2: 叠在卷轴之上、旋转封面圆窗之下的柔影托环 ---
        front = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
        fd = ImageDraw.Draw(front, "RGBA")
        dcx = pad + self.shell_w // 2
        dcy = pad + int(268 * S)
        # 中央旋转封面碟窗的柔和暗影托底（让封面像悬浮在磁带正中的精致唱片窗）
        disc_shad = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
        dsd = ImageDraw.Draw(disc_shad)
        rr = self.disc_d // 2 + int(6 * S)
        dsd.ellipse((dcx - rr, dcy - rr + int(6 * S), dcx + rr, dcy + rr + int(6 * S)), fill=(0, 0, 0, 175))
        disc_shad = disc_shad.filter(ImageFilter.GaussianBlur(radius=max(4, int(14 * S))))
        front = Image.alpha_composite(front, disc_shad)
        fd = ImageDraw.Draw(front, "RGBA")
        # 精致外圈金属装饰环
        rr2 = self.disc_d // 2 + int(7 * S)
        fd.ellipse((dcx - rr2, dcy - rr2, dcx + rr2, dcy + rr2), fill=(18, 22, 32, 240), outline=(255, 255, 255, 86), width=max(1, int(2 * S)))

        return np.asarray(back), np.asarray(front), pad

    def render_frame(self, canvas_rgb, t_sec, progress, rms_val):
        S = self.S
        # 1. 呼吸氛围光晕
        glow = self.glow_patch.copy()
        glow_gain = 0.24 + 0.24 * rms_val
        glow[..., 3] = np.clip(glow[..., 3].astype(np.float32) * glow_gain, 0, 255).astype(np.uint8)
        alpha_composite_roi(canvas_rgb, glow, self.cx - self.glow_r, self.cy - self.glow_r)

        # 2. 磁带背板与外壳
        alpha_composite_roi(canvas_rgb, self.shell_back, self.sx0 - self.shell_pad, self.sy0 - self.shell_pad)

        # 3. 动态磁带卷带厚度 + 旋转双六齿卷轴
        p = max(0.0, min(1.0, progress))
        r_left = int(self.tape_r_max * (1.0 - 0.34 * p))
        r_right = int(self.tape_r_min + (self.tape_r_max - self.tape_r_min) * (0.20 + 0.80 * p))
        self._draw_tape_pack(canvas_rgb, self.left_reel_xy, r_left)
        self._draw_tape_pack(canvas_rgb, self.right_reel_xy, r_right)

        # 左/右卷轴舒缓转动，中央封面按网易云 24s/圈 舒缓旋转
        ang_l = eval_spin_angle_deg(t_sec, self.duration, period_sec=self.spin_period * 1.15)
        ang_r = eval_spin_angle_deg(t_sec, self.duration, period_sec=self.spin_period * 1.25)
        reel_l = np.asarray(self.reel_sprite.rotate(ang_l, resample=Image.Resampling.BILINEAR))
        reel_r = np.asarray(self.reel_sprite.rotate(ang_r, resample=Image.Resampling.BILINEAR))
        half_r = self.reel_hub_d // 2
        alpha_composite_roi(canvas_rgb, reel_l, self.left_reel_xy[0] - half_r, self.left_reel_xy[1] - half_r)
        alpha_composite_roi(canvas_rgb, reel_r, self.right_reel_xy[0] - half_r, self.right_reel_xy[1] - half_r)

        # 4. 中央悬浮封面托座
        alpha_composite_roi(canvas_rgb, self.shell_front, self.sx0 - self.shell_pad, self.sy0 - self.shell_pad)

        # 5. 中央旋转封面碟（默认 24s/圈 = 15°/s 舒缓顺时针旋转）+ 固定玻璃高光 + 金属轴心帽
        disc_ang = eval_spin_angle_deg(t_sec, self.duration, period_sec=self.spin_period)
        rot_disc = np.asarray(self.cover_disc_pil.rotate(disc_ang, resample=Image.Resampling.BILINEAR))
        dx0 = self.disc_xy[0] - self.disc_d // 2
        dy0 = self.disc_xy[1] - self.disc_d // 2
        alpha_composite_roi(canvas_rgb, rot_disc, dx0, dy0)
        alpha_composite_roi(canvas_rgb, self.disc_sheen, dx0, dy0)
        cap_r = self.disc_spindle.shape[0] // 2
        alpha_composite_roi(canvas_rgb, self.disc_spindle, self.disc_xy[0] - cap_r, self.disc_xy[1] - cap_r)

    def _draw_tape_pack(self, canvas_rgb, center_xy, radius):
        """在卷轴背后绘制深棕黑磁带卷包（极轻 NumPy 圆盘绘制）。"""
        cx, cy = center_xy
        d = radius * 2 + 2
        yy, xx = np.mgrid[0:d, 0:d].astype(np.float32) - (d - 1) * 0.5
        rr = np.sqrt(xx * xx + yy * yy)
        # 软边缘抗锯齿
        alpha = np.clip(radius - rr + 0.8, 0.0, 1.0)
        # 同心细微带纹
        ring = 0.88 + 0.12 * np.sin(rr * 1.15)
        rgba = np.zeros((d, d, 4), dtype=np.uint8)
        rgba[..., 0] = np.clip(38 * ring, 0, 255).astype(np.uint8)
        rgba[..., 1] = np.clip(30 * ring, 0, 255).astype(np.uint8)
        rgba[..., 2] = np.clip(32 * ring, 0, 255).astype(np.uint8)
        rgba[..., 3] = (alpha * 242).astype(np.uint8)
        alpha_composite_roi(canvas_rgb, rgba, cx - d // 2, cy - d // 2)


# ── 主题 B：网易云经典黑胶唱片机组件 ──────────────────────────────────────────
class VinylDeckRenderer:
    def __init__(self, W, H, cover_img, accent1, accent2, duration=120.0, spin_period=24.0):
        self.S = W / 1920.0
        S = self.S
        self.duration = duration
        self.spin_period = float(spin_period)
        self.cx = int(432 * S)
        self.cy = int(498 * S)
        self.disc_d = int(624 * S)
        self.cover_d = int(414 * S)

        self.glow_r = int(416 * S)
        self.glow_patch = make_ambient_glow_patch(self.glow_r, accent1)

        # 外圈磨砂玻璃环 + 投影
        self.halo_pad = int(50 * S)
        self.halo_rgba = self._build_outer_halo()

        # 旋转部分（黑胶纹路盘 + 圆形封面合二为一预渲染，每帧仅一次旋转！）
        self.vinyl_pil = self._build_vinyl_with_cover(cover_img)

        # 固定部分（柔光高光层 + 经典金属唱针）
        self.sheen_rgba = make_specular_glass_overlay(self.disc_d)
        self.tonearm_rgba, self.tonearm_xy = self._build_tonearm()

    def _build_outer_halo(self):
        S = self.S
        d = self.disc_d + self.halo_pad * 2
        ss = 2
        hi = d * ss
        img = Image.new("RGBA", (hi, hi), (0, 0, 0, 0))
        shad = Image.new("RGBA", (hi, hi), (0, 0, 0, 0))
        sd = ImageDraw.Draw(shad)
        c = hi // 2
        r_out = int((self.disc_d // 2 + int(18 * S)) * ss)
        sd.ellipse((c - r_out, c - r_out + int(14 * S * ss), c + r_out, c + r_out + int(14 * S * ss)), fill=(0, 0, 0, 145))
        shad = shad.filter(ImageFilter.GaussianBlur(radius=max(8, int(20 * S * ss))))
        img = Image.alpha_composite(img, shad)
        dr = ImageDraw.Draw(img, "RGBA")
        dr.ellipse((c - r_out, c - r_out, c + r_out, c + r_out), fill=(255, 255, 255, 22), outline=(255, 255, 255, 52), width=max(2, int(2 * S * ss)))
        return np.asarray(img.resize((d, d), Image.Resampling.LANCZOS))

    def _build_vinyl_with_cover(self, cover_img):
        S = self.S
        d = self.disc_d
        yy, xx = np.mgrid[0:d, 0:d].astype(np.float32)
        c = (d - 1) * 0.5
        r = np.sqrt((xx - c) ** 2 + (yy - c) ** 2)
        r_max = d * 0.5 - 1.0
        alpha = np.clip(r_max - r + 0.8, 0.0, 1.0)

        # 同心黑胶细密纹路
        groove = 18.0 + 7.5 * np.sin(r * (1.85 / max(0.3, S))) + 3.5 * np.sin(r * (0.45 / max(0.3, S)))
        # 唱片边缘微高亮倒角
        edge_hl = np.exp(-((r - (r_max - 2.0 * S)) / max(1.2, 2.2 * S)) ** 2) * 38.0
        val = np.clip(groove + edge_hl, 8, 90)

        rgba = np.zeros((d, d, 4), dtype=np.uint8)
        rgba[..., 0] = val.astype(np.uint8)
        rgba[..., 1] = (val * 1.02).astype(np.uint8)
        rgba[..., 2] = (val * 1.08).astype(np.uint8)
        rgba[..., 3] = (alpha * 255).astype(np.uint8)
        vinyl = Image.fromarray(rgba, mode="RGBA")

        # 粘贴 4x 超采样圆形封面
        cov = make_circular_cover_rgba(
            cover_img,
            self.cover_d,
            center_hole_r=int(12 * S),
            border_px=max(2, int(4 * S)),
            border_color=(24, 28, 38, 240),
        )
        off = (d - self.cover_d) // 2
        vinyl.alpha_composite(cov, (off, off))

        # 中心金属小轴环
        dr = ImageDraw.Draw(vinyl, "RGBA")
        cc = d // 2
        r1 = int(17 * S)
        r2 = int(9 * S)
        dr.ellipse((cc - r1, cc - r1, cc + r1, cc + r1), fill=(215, 222, 236, 225), outline=(65, 72, 88, 220), width=max(1, int(2 * S)))
        dr.ellipse((cc - r2, cc - r2, cc + r2, cc + r2), fill=(16, 20, 28, 255))
        return vinyl

    def _build_tonearm(self):
        """绘制网易云标志性右侧悬臂金属唱针（等比适配 676px 大黑胶）。"""
        S = self.S
        tw, th = int(268 * S), int(400 * S)
        ss = 2
        img = Image.new("RGBA", (tw * ss, th * ss), (0, 0, 0, 0))
        dr = ImageDraw.Draw(img, "RGBA")

        # 唱针坐标（在局部画布内）
        p0 = (int(190 * S * ss), int(50 * S * ss))   # 顶部转轴
        p1 = (int(156 * S * ss), int(258 * S * ss))  # 弯折点
        p2 = (int(76 * S * ss), int(342 * S * ss))   # 唱头位置

        # 唱臂投影
        off_sh = int(9 * S * ss)
        dr.line([(p0[0] + off_sh, p0[1] + off_sh), (p1[0] + off_sh, p1[1] + off_sh), (p2[0] + off_sh, p2[1] + off_sh)],
                fill=(0, 0, 0, 105), width=int(14 * S * ss), joint="curve")
        # 金属主杆 + 细高光
        dr.line([p0, p1, p2], fill=(214, 220, 232, 245), width=int(12 * S * ss), joint="curve")
        dr.line([(p0[0] - 2, p0[1]), (p1[0] - 2, p1[1]), (p2[0] - 2, p2[1])],
                fill=(255, 255, 255, 218), width=max(2, int(4 * S * ss)), joint="curve")

        # 唱头（黑色金属盒）
        hx, hy = p2
        head = [
            (hx - int(20 * S * ss), hy - int(10 * S * ss)),
            (hx + int(12 * S * ss), hy - int(30 * S * ss)),
            (hx + int(40 * S * ss), hy + int(4 * S * ss)),
            (hx + int(8 * S * ss), hy + int(26 * S * ss)),
        ]
        dr.polygon(head, fill=(38, 44, 58, 252), outline=(220, 226, 240, 215))

        # 顶部圆形转轴底座
        r_base = int(38 * S * ss)
        r_mid = int(22 * S * ss)
        r_dot = int(9 * S * ss)
        dr.ellipse((p0[0] - r_base, p0[1] - r_base, p0[0] + r_base, p0[1] + r_base),
                   fill=(232, 237, 246, 245), outline=(140, 148, 165, 220), width=max(2, int(3 * S * ss)))
        dr.ellipse((p0[0] - r_mid, p0[1] - r_mid, p0[0] + r_mid, p0[1] + r_mid),
                   fill=(170, 178, 194, 245))
        dr.ellipse((p0[0] - r_dot, p0[1] - r_dot, p0[0] + r_dot, p0[1] + r_dot),
                   fill=(52, 58, 72, 255))

        out = img.resize((tw, th), Image.Resampling.LANCZOS)
        # 放置到黑胶盘右上方，唱头精准落在 624px 黑胶外缘引沟处
        xy = (self.cx + int(134 * S), self.cy - int(366 * S))
        return np.asarray(out), xy

    def render_frame(self, canvas_rgb, t_sec, progress, rms_val):
        # 1. 呼吸氛围光晕
        glow = self.glow_patch.copy()
        glow_gain = 0.24 + 0.22 * rms_val
        glow[..., 3] = np.clip(glow[..., 3].astype(np.float32) * glow_gain, 0, 255).astype(np.uint8)
        alpha_composite_roi(canvas_rgb, glow, self.cx - self.glow_r, self.cy - self.glow_r)

        # 2. 外圈磨砂玻璃托环
        hx = self.cx - self.halo_rgba.shape[1] // 2
        hy = self.cy - self.halo_rgba.shape[0] // 2
        alpha_composite_roi(canvas_rgb, self.halo_rgba, hx, hy)

        # 3. 网易云舒缓顺时针旋转（默认 24s/圈 = 15°/s，带平滑起停缓冲）
        ang = eval_spin_angle_deg(t_sec, self.duration, period_sec=self.spin_period)
        rot = np.asarray(self.vinyl_pil.rotate(ang, resample=Image.Resampling.BILINEAR))
        dx0 = self.cx - self.disc_d // 2
        dy0 = self.cy - self.disc_d // 2
        alpha_composite_roi(canvas_rgb, rot, dx0, dy0)

        # 4. 固定柔光反光 + 唱针
        alpha_composite_roi(canvas_rgb, self.sheen_rgba, dx0, dy0)
        alpha_composite_roi(canvas_rgb, self.tonearm_rgba, self.tonearm_xy[0], self.tonearm_xy[1])


# ── 右侧网易云级丝滑滚动歌词引擎（大字号移动端友好 + 自动双语原文/译文排版） ────
class LyricsViewportRenderer:
    def __init__(self, W, H, lyrics, accent1, fonts):
        self.S = W / 1920.0
        S = self.S
        self.x = int(844 * S)
        self.y = int(224 * S)
        self.w = int(1004 * S)
        self.h = int(720 * S)
        self.focus_y = int(self.h * 0.40)
        self.accent1 = accent1
        self.lyrics = lyrics
        self.is_bilingual = any(bool(r.get("trans")) for r in lyrics)

        # 预计算上下羽化渐变蒙版（适度收窄渐隐带，让手机端上下预览句更清晰）
        mask = np.ones(self.h, dtype=np.float32)
        top_fade = int(96 * S)
        bot_fade = int(124 * S)
        if top_fade > 0:
            u = np.linspace(0.0, 1.0, top_fade, dtype=np.float32)
            mask[:top_fade] = 0.5 * (1.0 - np.cos(math.pi * u))
        if bot_fade > 0:
            u = np.linspace(0.0, 1.0, bot_fade, dtype=np.float32)
            mask[-bot_fade:] = 0.5 * (1.0 + np.cos(math.pi * u))
        self.v_mask = mask[:, None]

        # 预渲染每一句歌词的「普通态」与「高亮聚焦态」Sprite（支持单语超大字与双语原文+译文）
        self.items = []
        cursor_y = 0
        max_line_w = self.w - int(28 * S)
        f_act_main = fonts["lyric_bi_active"] if self.is_bilingual else fonts["lyric_active"]
        f_dim_main = fonts["lyric_bi_dim"] if self.is_bilingual else fonts["lyric_dim"]
        f_act_tr = fonts["lyric_bi_trans_active"]
        f_dim_tr = fonts["lyric_bi_trans_dim"]
        item_gap = int(34 * S) if self.is_bilingual else int(36 * S)

        for row in lyrics:
            orig_lines = self._wrap_text(row["text"], f_act_main, max_line_w)
            trans_str = str(row.get("trans") or "").strip()
            trans_lines = self._wrap_text(trans_str, f_act_tr, max_line_w) if trans_str else []
            sp_inact, sp_act, item_h = self._render_line_pair(
                orig_lines, trans_lines, f_dim_main, f_act_main, f_dim_tr, f_act_tr
            )
            self.items.append({
                "start": row["start"],
                "end": row["end"],
                "y": cursor_y,
                "h": item_h,
                "center_y": cursor_y + item_h * 0.5,
                "dim": sp_inact,
                "act": sp_act,
            })
            cursor_y += item_h + item_gap

        # 无歌词时的优雅提示 Sprite
        self.empty_sprite = self._render_empty_card(fonts) if not self.items else None

        # 滚动动画状态
        self._cur_idx = -1
        self._scroll_from = self.items[0]["center_y"] if self.items else 0.0
        self._scroll_to = self._scroll_from
        self._scroll_t0 = -10.0

    def _wrap_text(self, text, font, max_w):
        text = str(text or "").strip()
        if not text:
            return [""]
        if font.getbbox(text)[2] <= max_w:
            return [text]
        # 优先在空格处折行，否则按字符数均分两行
        if " " in text and len(text.split()) >= 2:
            words = text.split()
            l1, l2 = [], []
            for w in words:
                cand = " ".join(l1 + [w])
                if not l1 or font.getbbox(cand)[2] <= max_w:
                    l1.append(w)
                else:
                    l2.append(w)
            if l2:
                return [" ".join(l1), " ".join(l2)]
        # 中/日文按视觉宽度自然折半
        mid = len(text) // 2
        best = mid
        for k in range(max(1, mid - 5), min(len(text) - 1, mid + 6)):
            if font.getbbox(text[:k])[2] <= max_w and font.getbbox(text[k:])[2] <= max_w:
                best = k
                break
        return [text[:best].strip(), text[best:].strip()]

    def _render_line_pair(self, orig_lines, trans_lines, f_dim, f_act, f_dim_tr, f_act_tr):
        S = self.S
        line_gap = int(14 * S)
        trans_gap = int(11 * S)
        pad_y = int(12 * S)
        pad_x = int(14 * S)

        # 按高亮字体测量统一行盒高度，切换时零上下抖动
        orig_heights = [f_act.getbbox(ln or "月")[3] - f_act.getbbox(ln or "月")[1] for ln in orig_lines]
        tr_heights = [f_act_tr.getbbox(ln or "月")[3] - f_act_tr.getbbox(ln or "月")[1] for ln in trans_lines]

        total_h = pad_y * 2 + sum(orig_heights) + line_gap * max(0, len(orig_lines) - 1)
        if tr_heights:
            total_h += trans_gap + sum(tr_heights) + int(8 * S) * max(0, len(tr_heights) - 1)

        # 普通态（纯净柔和半透明白，手机端更清晰可读）
        im_dim = Image.new("RGBA", (self.w, total_h), (0, 0, 0, 0))
        dd = ImageDraw.Draw(im_dim, "RGBA")
        y_cur = pad_y
        for idx, ln in enumerate(orig_lines):
            bb = f_dim.getbbox(ln or "月")
            lh = bb[3] - bb[1]
            y_off = y_cur + (orig_heights[idx] - lh) // 2 - bb[1]
            dd.text((pad_x, y_off), ln, font=f_dim, fill=(244, 248, 255, 162))
            y_cur += orig_heights[idx] + line_gap
        if trans_lines:
            y_cur = y_cur - line_gap + trans_gap
            for idx, ln in enumerate(trans_lines):
                bb = f_dim_tr.getbbox(ln or "月")
                lh = bb[3] - bb[1]
                y_off = y_cur + (tr_heights[idx] - lh) // 2 - bb[1]
                dd.text((pad_x, y_off), ln, font=f_dim_tr, fill=(224, 234, 248, 122))
                y_cur += tr_heights[idx] + int(8 * S)

        # 高亮聚焦态（原文纯净亮白 + 柔和主色光晕；译文清晰透亮白紧贴下方）
        glow = Image.new("RGBA", (self.w, total_h), (0, 0, 0, 0))
        gd = ImageDraw.Draw(glow, "RGBA")
        y_cur = pad_y
        for idx, ln in enumerate(orig_lines):
            bb = f_act.getbbox(ln or "月")
            y_off = y_cur - bb[1]
            gd.text((pad_x, y_off), ln, font=f_act, fill=(self.accent1[0], self.accent1[1], self.accent1[2], 148))
            y_cur += orig_heights[idx] + line_gap
        glow = glow.filter(ImageFilter.GaussianBlur(radius=max(3, int(9 * S))))

        im_act = Image.new("RGBA", (self.w, total_h), (0, 0, 0, 0))
        im_act = Image.alpha_composite(im_act, glow)
        ad = ImageDraw.Draw(im_act, "RGBA")
        y_cur = pad_y
        for idx, ln in enumerate(orig_lines):
            bb = f_act.getbbox(ln or "月")
            y_off = y_cur - bb[1]
            ad.text((pad_x, y_off), ln, font=f_act, fill=(255, 255, 255, 255))
            y_cur += orig_heights[idx] + line_gap
        if trans_lines:
            y_cur = y_cur - line_gap + trans_gap
            for idx, ln in enumerate(trans_lines):
                bb = f_act_tr.getbbox(ln or "月")
                y_off = y_cur - bb[1]
                ad.text((pad_x, y_off), ln, font=f_act_tr, fill=(238, 245, 255, 232))
                y_cur += tr_heights[idx] + int(8 * S)

        return np.asarray(im_dim), np.asarray(im_act), total_h

    def _render_empty_card(self, fonts):
        S = self.S
        im = Image.new("RGBA", (self.w, self.h), (0, 0, 0, 0))
        dr = ImageDraw.Draw(im, "RGBA")
        dr.text((int(14 * S), int(210 * S)), "纯享音频模式  ·  聆听中", font=fonts["lyric_active"], fill=(255, 255, 255, 218))
        dr.text((int(14 * S), int(274 * S)), "未提供 LRC 歌词文件，可在渲染时传入 --lrc 启用逐句同步滚动歌词",
                font=fonts["subtitle"], fill=(224, 232, 245, 138))
        return np.asarray(im)

    def _find_active_state(self, t_sec):
        """返回 (active_idx, is_interlude, upcoming_idx, blend_alpha_for_active)。"""
        if not self.items:
            return -1, False, -1, 0.0
        # 还在第一句之前（前奏期）
        if t_sec < self.items[0]["start"] - 0.12:
            is_intro = (self.items[0]["start"] - t_sec) > 0.6
            return -1, is_intro, 0, 0.0

        active = 0
        for i, it in enumerate(self.items):
            if t_sec >= it["start"] - 0.08:
                active = i
            else:
                break

        cur = self.items[active]
        # 检测较长间奏（当前句唱完超 1.8s 且离下句还有 >2.0s）
        if active + 1 < len(self.items):
            nxt = self.items[active + 1]
            if t_sec > cur["end"] + 1.6 and (nxt["start"] - t_sec) > 1.2 and (nxt["start"] - cur["end"]) > 4.2:
                return active, True, active + 1, 0.0

        # 刚切入本句时 0.26s 平滑亮起
        dt = max(0.0, t_sec - (cur["start"] - 0.08))
        u = min(1.0, dt / 0.26)
        focus_alpha = 1.0 - (1.0 - u) ** 3
        return active, False, active, focus_alpha

    def render_frame(self, canvas_rgb, t_sec):
        if self.empty_sprite is not None:
            alpha_composite_roi(canvas_rgb, self.empty_sprite, self.x, self.y)
            return

        S = self.S
        active_idx, is_interlude, upcoming_idx, focus_alpha = self._find_active_state(t_sec)
        target_idx = upcoming_idx if (active_idx < 0 or is_interlude) else active_idx
        target_y = self.items[max(0, target_idx)]["center_y"]

        # 若焦点行切换，启动 0.42s 三次缓出平滑滚动
        if target_idx != self._cur_idx:
            cur_scroll = self._eval_scroll(t_sec)
            self._scroll_from = cur_scroll
            self._scroll_to = target_y
            self._scroll_t0 = t_sec
            self._cur_idx = target_idx

        scroll_center = self._eval_scroll(t_sec)
        # 直接在目标视口 RGB 切片上用直通 alpha 混合，彻底避免二次预乘发黑！
        roi = canvas_rgb[self.y:self.y + self.h, self.x:self.x + self.w].astype(np.float32)

        def blend_sprite(sp_rgba, draw_y, extra_gain=1.0):
            sh, sw = sp_rgba.shape[:2]
            y0 = max(0, draw_y)
            y1 = min(self.h, draw_y + sh)
            if y1 <= y0:
                return
            sy0 = y0 - draw_y
            sy1 = sy0 + (y1 - y0)
            src = sp_rgba[sy0:sy1]
            a = (src[..., 3].astype(np.float32) * (extra_gain / 255.0)) * self.v_mask[y0:y1]
            a3 = a[..., None]
            roi[y0:y1, :sw] = src[..., :3].astype(np.float32) * a3 + roi[y0:y1, :sw] * (1.0 - a3)

        # 绘制可见范围内的每一句
        for i, it in enumerate(self.items):
            draw_y = int(round(self.focus_y + (it["y"] - scroll_center)))
            if draw_y + it["h"] < 0 or draw_y >= self.h:
                continue

            if i == active_idx and not is_interlude:
                if focus_alpha >= 0.99:
                    blend_sprite(it["act"], draw_y, 1.0)
                else:
                    if focus_alpha < 0.99:
                        blend_sprite(it["dim"], draw_y, 1.0 - focus_alpha)
                    if focus_alpha > 0.01:
                        blend_sprite(it["act"], draw_y, focus_alpha)
            else:
                blend_sprite(it["dim"], draw_y, 1.0)

        # 前奏 / 长间奏三点呼吸律动动画（高亮柔和发光圆点）
        if is_interlude:
            dot_y = max(int(28 * S), int(self.focus_y - 60 * S))
            dot_x0 = int(28 * S)
            dot_gap = int(28 * S)
            col = np.array([self.accent1[0], self.accent1[1], self.accent1[2]], dtype=np.float32)
            col_bright = col * 0.45 + 255.0 * 0.55
            for k in range(3):
                phase = 0.5 + 0.5 * math.sin(t_sec * 4.2 - k * 0.9)
                r_dot = max(4, int((5.2 + 2.8 * phase) * S))
                al = 0.42 + 0.56 * phase
                cx = dot_x0 + k * dot_gap
                cy = dot_y
                y_lo, y_hi = max(0, cy - r_dot - 3), min(self.h, cy + r_dot + 4)
                x_lo, x_hi = max(0, cx - r_dot - 3), min(self.w, cx + r_dot + 4)
                yy, xx = np.mgrid[y_lo:y_hi, x_lo:x_hi]
                rr = np.sqrt((xx - cx) ** 2 + (yy - cy) ** 2)
                da = np.clip(r_dot - rr + 0.8, 0.0, 1.0) * al * self.v_mask[yy, 0]
                if da.size:
                    roi[y_lo:y_hi, x_lo:x_hi] = col_bright * da[..., None] + roi[y_lo:y_hi, x_lo:x_hi] * (1.0 - da[..., None])

        canvas_rgb[self.y:self.y + self.h, self.x:self.x + self.w] = np.clip(roi, 0, 255).astype(np.uint8)

    def _eval_scroll(self, t_sec):
        dt = t_sec - self._scroll_t0
        if dt <= 0.0:
            return self._scroll_from
        if dt >= 0.42:
            return self._scroll_to
        u = dt / 0.42
        ease = 1.0 - (1.0 - u) ** 3
        return self._scroll_from + (self._scroll_to - self._scroll_from) * ease


# ── 底部极简进度条（可选 --spectrum 附加细微律动频谱） ─────────────────────────
class BottomPlayerBarRenderer:
    def __init__(self, W, H, duration, accent1, accent2, fonts, n_bars=48, show_spectrum=False):
        self.S = W / 1920.0
        S = self.S
        self.W = W
        self.show_spectrum = bool(show_spectrum)
        self.pad_x = int(84 * S)
        self.y0 = int(930 * S) if self.show_spectrum else int(970 * S)
        self.h = int(102 * S) if self.show_spectrum else int(62 * S)
        self.duration = duration
        self.accent1 = np.array(accent1, dtype=np.float32)
        self.accent2 = np.array(accent2, dtype=np.float32)
        self.fonts = fonts
        self.n_bars = n_bars

        self.total_str = self._fmt_mmss(duration)
        self._last_sec_int = -1
        self._cur_time_sprite = None
        self._total_time_sprite = self._render_time_sprite(self.total_str, align_right=True)

        # 进度条几何
        self.bar_x0 = self.pad_x + int(102 * S)
        self.bar_x1 = W - self.pad_x - int(102 * S)
        self.bar_y = int(70 * S) if self.show_spectrum else int(28 * S)
        self.bar_h = max(4, int(6 * S))

        # 频谱条预计算颜色梯度（仅 --spectrum 开启时绘制）
        self.spec_y_base = int(52 * S)
        self.spec_max_h = int(42 * S)
        self.bar_cols = []
        for i in range(n_bars):
            u = i / max(1, n_bars - 1)
            c = self.accent1 * (1.0 - u) + self.accent2 * u
            self.bar_cols.append((int(c[0]), int(c[1]), int(c[2]), 182))

    @staticmethod
    def _fmt_mmss(sec):
        s = max(0, int(sec))
        return f"{s // 60:02d}:{s % 60:02d}"

    def _render_time_sprite(self, text, align_right=False):
        S = self.S
        w, h = int(96 * S), int(34 * S)
        im = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        dr = ImageDraw.Draw(im, "RGBA")
        bb = self.fonts["mono"].getbbox(text)
        tw, th = bb[2] - bb[0], bb[3] - bb[1]
        tx = w - tw if align_right else 0
        ty = (h - th) // 2 - bb[1]
        dr.text((tx, ty), text, font=self.fonts["mono"], fill=(228, 234, 246, 198))
        return np.asarray(im)

    def render_frame(self, canvas_rgb, t_sec, progress, spec_row):
        S = self.S
        strip = Image.new("RGBA", (self.W, self.h), (0, 0, 0, 0))
        dr = ImageDraw.Draw(strip, "RGBA")

        # 1. 可选 48 频段柔和律动柱（默认关闭，保持网易云极简进度条）
        if self.show_spectrum:
            total_span = self.W - self.pad_x * 2
            step = total_span / float(self.n_bars)
            bar_w = max(3, int(step * 0.46))
            for i in range(self.n_bars):
                val = float(spec_row[i]) if i < len(spec_row) else 0.0
                bh = max(int(3.5 * S), int((val ** 1.05) * self.spec_max_h))
                bx0 = int(self.pad_x + i * step + (step - bar_w) * 0.5)
                by0 = self.spec_y_base - bh
                dr.rounded_rectangle((bx0, by0, bx0 + bar_w, self.spec_y_base), radius=max(1, bar_w // 2), fill=self.bar_cols[i])

        # 2. 进度条底轨
        r_track = max(2, self.bar_h // 2)
        dr.rounded_rectangle(
            (self.bar_x0, self.bar_y, self.bar_x1, self.bar_y + self.bar_h),
            radius=r_track,
            fill=(255, 255, 255, 42),
        )
        # 渐变高亮已播段
        p = max(0.0, min(1.0, progress))
        fill_w = int((self.bar_x1 - self.bar_x0) * p)
        if fill_w > 2:
            # 轻量化分段绘制渐变进度条（24 段视觉完全无接缝且极快）
            segs = max(1, min(28, fill_w // 8))
            for k in range(segs):
                sx0 = self.bar_x0 + int(fill_w * k / segs)
                sx1 = self.bar_x0 + int(fill_w * (k + 1) / segs) + 1
                u = (k + 0.5) / max(1, segs)
                c = self.accent1 * (1.0 - u) + self.accent2 * u
                dr.rounded_rectangle(
                    (sx0, self.bar_y, min(self.bar_x0 + fill_w, sx1), self.bar_y + self.bar_h),
                    radius=r_track,
                    fill=(int(c[0]), int(c[1]), int(c[2]), 245),
                )
        # 发光进度圆点
        knob_x = self.bar_x0 + fill_w
        knob_y = self.bar_y + self.bar_h // 2
        kr_glow = int(12 * S)
        kr_core = max(4, int(6.5 * S))
        c_end = self.accent1 * (1.0 - p) + self.accent2 * p
        dr.ellipse((knob_x - kr_glow, knob_y - kr_glow, knob_x + kr_glow, knob_y + kr_glow),
                   fill=(int(c_end[0]), int(c_end[1]), int(c_end[2]), 82))
        dr.ellipse((knob_x - kr_core, knob_y - kr_core, knob_x + kr_core, knob_y + kr_core),
                   fill=(255, 255, 255, 255))

        strip_np = np.asarray(strip)
        alpha_composite_roi(canvas_rgb, strip_np, 0, self.y0)

        # 3. 缓存每秒刷新一次的当前/总时长时间戳
        sec_int = min(int(self.duration), max(0, int(t_sec)))
        if sec_int != self._last_sec_int or self._cur_time_sprite is None:
            self._last_sec_int = sec_int
            self._cur_time_sprite = self._render_time_sprite(self._fmt_mmss(sec_int), align_right=False)
        ty = self.y0 + self.bar_y + self.bar_h // 2 - self._cur_time_sprite.shape[0] // 2
        alpha_composite_roi(canvas_rgb, self._cur_time_sprite, self.pad_x, ty)
        alpha_composite_roi(canvas_rgb, self._total_time_sprite, self.W - self.pad_x - self._total_time_sprite.shape[1], ty)


class StreamingClipReader:
    """低内存流式视频片段解码器（零 OpenCV 依赖，仅用 ffmpeg rawvideo 管道 + 2 帧滑动缓冲 ~12MB 内存）。
    严格单向顺播（绝不倒放 ping-pong），帧间 uint16 定点线性混合确保慢放顺滑连贯。"""

    def __init__(self, video_path, width, height, ffmpeg_bin="ffmpeg", ffprobe_bin="ffprobe"):
        self.path = video_path
        self.W = int(width)
        self.H = int(height)
        self.ffmpeg_bin = ffmpeg_bin
        self.ffprobe_bin = ffprobe_bin
        self.frame_bytes = self.W * self.H * 3
        self.duration, self.src_fps, self.nb_frames = self._probe()
        self._proc = None
        self._prev_idx = -1
        self._prev_frame = None
        self._cur_idx = -1
        self._cur_frame = None
        self._first_frame = None
        self._eof = False

    def _probe(self):
        dur = 10.0
        fps = 24.0
        try:
            out = subprocess.check_output(
                [
                    self.ffprobe_bin, "-v", "error",
                    "-select_streams", "v:0",
                    "-show_entries", "stream=r_frame_rate,nb_frames,duration:format=duration",
                    "-of", "json",
                    self.path,
                ],
                stderr=subprocess.DEVNULL,
                text=True,
                timeout=15,
            )
            info = json.loads(out or "{}")
            st = (info.get("streams") or [{}])[0]
            fmt = info.get("format") or {}
            d_raw = st.get("duration") or fmt.get("duration")
            if d_raw:
                dur = max(0.5, float(d_raw))
            rfr = str(st.get("r_frame_rate") or "24/1")
            if "/" in rfr:
                a, b = rfr.split("/", 1)
                if float(b) > 0:
                    fps = max(1.0, min(120.0, float(a) / float(b)))
            elif rfr:
                fps = max(1.0, min(120.0, float(rfr)))
            nb_raw = st.get("nb_frames")
            if nb_raw and str(nb_raw).isdigit() and int(nb_raw) >= 2:
                return dur, fps, int(nb_raw)
        except Exception:
            pass
        return dur, fps, max(2, int(round(dur * fps)))

    def _vf_scale(self):
        return f"scale={self.W}:{self.H}:force_original_aspect_ratio=increase:flags=bicubic,crop={self.W}:{self.H}"

    def _decode_single_frame_at(self, sec):
        t = max(0.0, min(max(0.0, self.duration - 0.05), float(sec)))
        cmd = [
            self.ffmpeg_bin, "-v", "error",
            "-ss", f"{t:.3f}",
            "-i", self.path,
            "-frames:v", "1",
            "-vf", self._vf_scale(),
            "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
        ]
        try:
            raw = subprocess.check_output(cmd, timeout=25)
            if len(raw) >= self.frame_bytes:
                return np.frombuffer(raw[:self.frame_bytes], dtype=np.uint8).reshape((self.H, self.W, 3)).copy()
        except Exception:
            pass
        return None

    def get_first_frame(self):
        if self._first_frame is None:
            self._first_frame = self._decode_single_frame_at(0.0)
        return None if self._first_frame is None else self._first_frame.copy()

    def _start_pipe(self):
        self._close_pipe()
        cmd = [
            self.ffmpeg_bin, "-v", "error",
            "-i", self.path,
            "-vf", self._vf_scale(),
            "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
        ]
        self._proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=self.frame_bytes * 2)
        self._prev_idx = -1
        self._prev_frame = None
        self._cur_idx = -1
        self._cur_frame = None
        self._eof = False

    def _read_exact(self, n):
        if self._proc is None or self._proc.stdout is None:
            return b""
        chunks = []
        rem = n
        while rem > 0:
            chunk = self._proc.stdout.read(rem)
            if not chunk:
                break
            chunks.append(chunk)
            rem -= len(chunk)
        return b"".join(chunks)

    def _advance_one(self):
        if self._eof or self._proc is None:
            return False
        raw = self._read_exact(self.frame_bytes)
        if len(raw) < self.frame_bytes:
            self._eof = True
            return False
        arr = np.frombuffer(raw, dtype=np.uint8).reshape((self.H, self.W, 3)).copy()
        self._prev_idx = self._cur_idx
        self._prev_frame = self._cur_frame
        self._cur_idx += 1
        self._cur_frame = arr
        if self._cur_idx == 0 and self._first_frame is None:
            self._first_frame = arr.copy()
        return True

    def get_frame_at_u(self, u):
        u_clamped = max(0.0, min(1.0, float(u)))
        exact = u_clamped * max(1, self.nb_frames - 1)
        idx0 = int(exact)
        idx1 = min(self.nb_frames - 1, idx0 + 1)
        frac = exact - idx0

        # 随机跳帧（例如 --dump-frame 单帧导出或回溯）直接用快速单帧定位，避免浪费整段解码
        if self._proc is None and idx0 > 6:
            return self._decode_single_frame_at(u_clamped * self.duration)
        if self._proc is not None and idx0 < max(0, self._prev_idx):
            return self._decode_single_frame_at(u_clamped * self.duration)

        if self._proc is None:
            self._start_pipe()
            if not self._advance_one():
                return self.get_first_frame()

        while not self._eof and self._cur_idx < idx1:
            if not self._advance_one():
                break

        if self._cur_frame is None:
            return self.get_first_frame()

        if idx0 == self._prev_idx and idx1 == self._cur_idx and self._prev_frame is not None and frac > 0.01 and frac < 0.99:
            w = int(round(frac * 256.0))
            inv = 256 - w
            return ((self._prev_frame.astype(np.uint16) * inv + self._cur_frame.astype(np.uint16) * w + 128) >> 8).astype(np.uint8)
        if idx0 == self._prev_idx and self._prev_frame is not None and frac <= 0.01:
            return self._prev_frame.copy()
        return self._cur_frame.copy()

    def _close_pipe(self):
        if self._proc is not None:
            try:
                if self._proc.stdout:
                    self._proc.stdout.close()
            except Exception:
                pass
            try:
                self._proc.terminate()
                self._proc.wait(timeout=2)
            except Exception:
                try:
                    self._proc.kill()
                except Exception:
                    pass
            self._proc = None

    def close(self):
        self._close_pipe()
        self._prev_frame = None
        self._cur_frame = None
        self._first_frame = None


# ── 主题 C：电影感多幕绘本 LYRIC FILM（支持 Clean Cinema 全幅无红框模式 + Seedance 动态视频片段混排 + 精美插画零额度无缝降级） ──
class StorybookMVRenderer:
    def __init__(self, W, H, scene_paths, cover_img, lyrics, accent1, accent2, args, fonts, duration=120.0, video_clip_paths=None):
        self.W = W
        self.H = H
        self.S = W / 1920.0
        S = self.S
        self.duration = max(1.0, float(duration))
        self.spin_period = float(args.spin_period)
        self.hook_sec = max(0.0, float(getattr(args, "hook_sec", 0.0) or 0.0))
        self.requested_by = str(getattr(args, "requested_by", "") or "").strip()
        self.clean_cinema = bool(getattr(args, "clean_cinema", False))
        self.accent1 = accent1
        self.accent2 = accent2
        self.fonts = fonts
        self.lyrics = lyrics
        self.is_bilingual = any(bool(r.get("trans")) for r in lyrics)

        # 1. 画幅布局：Clean Cinema 为 16:9 满幅全屏纯净电影画面（无黑边/无红框/无 128K HUD）；传统模式保留 2.23:1 宽银幕字幕台
        if self.clean_cinema:
            self.bar_top = 0
            self.bar_bot = 0
            self.stage_y0 = 0
            self.stage_y1 = H
            self.stage_h = H
        else:
            self.bar_top = int(68 * S)
            self.bar_bot = int(152 * S)
            self.stage_y0 = self.bar_top
            self.stage_y1 = H - self.bar_bot
            self.stage_h = self.stage_y1 - self.stage_y0
        self.bar_bg = np.array([6, 8, 14], dtype=np.uint8)

        # 2. 加载多幕 16:9 场景插画（支持最多 12 幕）+ 可选逐幕动态视频片段（空槽无缝回退静态插画 Ken Burns）
        self.ov_w = int(round(W * 1.10))
        self.ov_h = int(round(self.stage_h * 1.10))
        valid_paths = [p for p in (scene_paths or []) if p and os.path.isfile(p)]
        if not valid_paths and args.cover and os.path.isfile(args.cover):
            valid_paths = [args.cover]
        self.scenes = []
        if valid_paths:
            for p in valid_paths[:12]:
                self.scenes.append(self._load_scene_overscan(p))
        else:
            self.scenes.append(self._fit_overscan_pil(cover_img))

        self.video_readers = []
        raw_clips = list(video_clip_paths or [])
        for idx in range(len(self.scenes)):
            cp = raw_clips[idx].strip() if idx < len(raw_clips) and raw_clips[idx] else ""
            if cp and os.path.isfile(cp) and os.path.getsize(cp) > 100 * 1024:
                self.video_readers.append(
                    StreamingClipReader(cp, self.W, self.stage_h, ffmpeg_bin=args.ffmpeg, ffprobe_bin=args.ffprobe)
                )
            else:
                self.video_readers.append(None)
        self.has_video_clips = any(r is not None for r in self.video_readers)
        self._active_video_idx = -1
        if self.has_video_clips:
            n_vid = sum(1 for r in self.video_readers if r is not None)
            print(f"[mv-renderer] 🎬 启用动态动画混排模式：{n_vid}/{len(self.scenes)} 幕使用真实动画片段（其余幕自动精美插画 Ken Burns 兜底）", file=sys.stderr)

        # 3. 轻柔画幅暗角（仅预计算上下左右 4 条窄边带的 uint16 定点参数，跳过中间 ~59% 零暗角区！）
        yy = np.linspace(0.0, 1.0, self.stage_h, dtype=np.float32)[:, None]
        xx = np.linspace(-1.0, 1.0, W, dtype=np.float32)[None, :]
        edge_v = np.clip((0.12 - yy) / 0.12, 0.0, 1.0) ** 1.7 * 0.24 + np.clip((yy - 0.86) / 0.14, 0.0, 1.0) ** 1.6 * 0.30
        edge_h = np.clip((np.abs(xx) - 0.80) / 0.20, 0.0, 1.0) ** 1.8 * 0.16
        vig_alpha = np.clip(edge_v + edge_h, 0.0, 0.42)[..., None]
        vig_tint = np.array([5.0, 8.0, 16.0], dtype=np.float32)[None, None, :]
        self._vig_top_end = min(self.stage_h, int(math.ceil(0.12 * self.stage_h)) + 1)
        self._vig_bot_start = max(self._vig_top_end, int(math.floor(0.86 * self.stage_h)))
        self._vig_left_end = min(W, int(math.ceil(0.10 * W)) + 1)
        self._vig_right_start = max(self._vig_left_end, int(math.floor(0.90 * W)))

        def _pack_vig(va):
            inv = np.round((1.0 - va) * 256.0).astype(np.uint16)
            add = np.round(vig_tint * va * 256.0 + 128.0).astype(np.uint16)
            return inv, add

        self._vig_top = _pack_vig(vig_alpha[:self._vig_top_end, :])
        self._vig_bot = _pack_vig(vig_alpha[self._vig_bot_start:, :])
        self._vig_left = _pack_vig(vig_alpha[self._vig_top_end:self._vig_bot_start, :self._vig_left_end])
        self._vig_right = _pack_vig(vig_alpha[self._vig_top_end:self._vig_bot_start, self._vig_right_start:])

        # 高潮音量呼吸微光掩码（预量化 uint16，仅在副歌高能量 rms > 0.38 时启用，零 float32 拷贝）
        rad = np.sqrt((xx * 0.9) ** 2 + ((yy - 0.5) * 1.9) ** 2)
        bloom_mask = np.clip((rad - 0.55) / 0.65, 0.0, 1.0) ** 1.6 * 0.18
        self._bloom_u16 = np.round(bloom_mask * 256.0).astype(np.uint16)
        bloom_col = np.array([255.0, 214.0, 138.0], dtype=np.float32) * 0.65 + np.array(accent1, dtype=np.float32) * 0.35
        self._bloom_col_u16 = np.round(bloom_col).astype(np.uint16)[None, None, :]

        # 4. 漂浮星尘与微光粒子（在纯净宽银幕画幅内轻盈飘散）
        rng = np.random.default_rng(20261128)
        self.particle_sprites = [
            self._make_particle_sprite(max(6, int(r * S)), accent1 if i % 2 == 0 else accent2)
            for i, r in enumerate([10, 14, 18, 22])
        ]
        self.particles = []
        for idx in range(34):
            self.particles.append({
                "x0": float(rng.uniform(0.03, 0.97)) * W,
                "y0": float(rng.uniform(0.0, 1.0)) * self.stage_h,
                "vy": float(rng.uniform(14.0, 34.0)) * S,
                "amp": float(rng.uniform(12.0, 36.0)) * S,
                "freq": float(rng.uniform(0.35, 0.95)),
                "phase": float(rng.uniform(0.0, math.tau)),
                "alpha": float(rng.uniform(0.28, 0.72)),
                "sp": idx % len(self.particle_sprites),
            })

        # 5. 顶栏与取景框：Clean Cinema 模式完全去除顶栏黑边、128K HUD 与四角取景框，仅留右上角极简水印 + 底部柔和字幕压暗带
        if self.clean_cinema:
            self.top_bar_base = None
            self.viewfinder_corners = []
            self.hook_topbar_rgba = None
            self._clean_brand_rgba, self._clean_brand_xy = self._build_clean_brand_sprite(args, fonts)
            self._clean_scrim_start = int(H * 0.76)
            scrim_h = H - self._clean_scrim_start
            sy = np.linspace(0.0, 1.0, scrim_h, dtype=np.float32)[:, None]
            scrim_a = np.clip((sy ** 1.45) * 0.62, 0.0, 0.62)[..., None]
            scrim_tint = np.array([4.0, 6.0, 12.0], dtype=np.float32)[None, None, :]
            self._clean_scrim_inv = np.round((1.0 - scrim_a) * 256.0).astype(np.uint16)
            self._clean_scrim_add = np.round(scrim_tint * scrim_a * 256.0 + 128.0).astype(np.uint16)
        else:
            self.top_bar_base, self.viewfinder_corners = self._build_viewfinder_parts(args, fonts)
            self.hook_topbar_rgba = self._build_hook_topbar(fonts) if self.hook_sec > 0.5 else None
            self._clean_brand_rgba, self._clean_brand_xy = None, (0, 0)
            self._clean_scrim_start = H
        self._ctx_lock = threading.Lock()
        self._last_ctx_k = -1
        self._ctx_hud_sprite = None

        # 6. 片头电影主标卡（前奏留白足够时柔和淡入淡出）与片尾 Staff / 一键三连引导卡（提升完播率与互动率）
        first_ly_start = lyrics[0]["start"] if lyrics else 6.0
        self.intro_talk_start = max(0.0, float(getattr(args, "intro_talk_start", 0.0) or 0.0))
        self.intro_talk_end = max(0.0, float(getattr(args, "intro_talk_end", 0.0) or 0.0))
        self.outro_talk_start = max(0.0, float(getattr(args, "outro_talk_start", 0.0) or 0.0))
        self.outro_talk_end = max(0.0, float(getattr(args, "outro_talk_end", 0.0) or 0.0))

        if self.hook_sec > 0.5:
            main_first = next((r["start"] for r in lyrics if r["start"] > self.hook_sec + 1.5), self.hook_sec + 6.0)
            self.intro_card_start = self.hook_sec + 0.45
            self.intro_card_end = min(main_first - 0.55, self.intro_card_start + 5.2)
        else:
            self.intro_card_start = 0.45
            target_intro_end = max(5.4, self.intro_talk_end + 0.25) if self.intro_talk_end > self.intro_talk_start else (4.2 if self.clean_cinema else 5.4)
            self.intro_card_end = min(first_ly_start - 0.55, target_intro_end)
        self.intro_card_rgba = self._build_intro_title_card(args, fonts) if (self.intro_card_end - self.intro_card_start >= 2.2) else None

        last_ly_end = lyrics[-1]["end"] if lyrics else (self.duration - 10.0)
        if self.outro_talk_end > self.outro_talk_start + 0.4:
            min_safe = (lyrics[-1]["end"] + 0.9) if lyrics else 0.0
            self.outro_card_start = max(min_safe, self.outro_talk_start - 0.7)
            self.outro_card_rgba = self._build_outro_staff_card(args, fonts)
        else:
            self.outro_card_start = last_ly_end + 3.2
            self.outro_card_rgba = self._build_outro_staff_card(args, fonts) if (not self.clean_cinema and self.duration - self.outro_card_start >= 4.5) else None

        # 6.5 预渲染小鲸鲸开场/片尾口播分段字幕（按标点与字数比例切分，同步出现在底部字幕区）
        self.talk_items = []
        self.ly_w = int(1780 * S)
        self.ly_x = (W - self.ly_w) // 2
        self.ly_center_y = (H - int(104 * S)) if self.clean_cinema else (self.stage_y1 + (self.bar_bot - int(10 * S)) // 2)
        max_w = self.ly_w - int(40 * S)
        intro_talk_txt = str(getattr(args, "intro_talk_text", "") or "").strip()
        if intro_talk_txt and self.intro_talk_end > self.intro_talk_start + 0.3:
            self.talk_items.extend(self._build_talk_items(intro_talk_txt, self.intro_talk_start, self.intro_talk_end, args.singer, fonts, max_w, warm=False))
        outro_talk_txt = str(getattr(args, "outro_talk_text", "") or "").strip()
        if outro_talk_txt and self.outro_talk_end > self.outro_talk_start + 0.3:
            self.talk_items.extend(self._build_talk_items(outro_talk_txt, self.outro_talk_start, self.outro_talk_end, args.singer, fonts, max_w, warm=True))

        # 7. 预渲染底部纯黑宽银幕字幕台的大字号歌词 Sprite（普通白光版 + 副歌暖金高亮版，手机端 100% 锐利）
        self.ly_items = []
        f_main = fonts["sb_bi_main"] if self.is_bilingual else fonts["sb_main"]
        f_tr = fonts["sb_bi_trans"]
        f_next = fonts["sb_next"]
        for row in lyrics:
            orig_lines = self._wrap_centered(row["text"], f_main, max_w)
            tr_str = str(row.get("trans") or "").strip()
            tr_lines = self._wrap_centered(tr_str, f_tr, max_w) if tr_str else []
            sp_act = self._render_center_lyric(orig_lines, tr_lines, f_main, f_tr, climax=False)
            sp_climax = self._render_center_lyric(orig_lines, tr_lines, f_main, f_tr, climax=True)
            next_txt = row["text"] if not tr_str else f"{row['text']}  ·  {tr_str}"
            if f_next.getbbox(next_txt)[2] > max_w:
                next_txt = tr_str or row["text"]
            sp_next = self._render_next_preview(next_txt, f_next, max_w)
            self.ly_items.append({
                "start": row["start"],
                "end": row["end"],
                "act": sp_act,
                "climax": sp_climax,
                "next": sp_next,
            })

        # 8. 底部 4px 极细进度条与微声浪颜色梯度预计算
        u_bar = np.linspace(0.0, 1.0, W, dtype=np.float32)[:, None]
        self.prog_grad = np.clip(
            np.array([98.0, 214.0, 255.0], dtype=np.float32)[None, :] * (1.0 - u_bar)
            + np.array([255.0, 212.0, 118.0], dtype=np.float32)[None, :] * u_bar,
            0, 255,
        ).astype(np.uint8)
        self.smooth_wave = np.zeros(32, dtype=np.float32)
        self._wave_cols_u16 = np.array(
            [
                [
                    int(112 * (1 - k / 31.0) + 255 * (k / 31.0)),
                    int(218 * (1 - k / 31.0) + 214 * (k / 31.0)),
                    int(255 * (1 - k / 31.0) + 128 * (k / 31.0)),
                ]
                for k in range(32)
            ],
            dtype=np.uint16,
        )

    def _fit_overscan_pil(self, im):
        im = im.convert("RGB")
        iw, ih = im.size
        target = self.ov_w / float(self.ov_h)
        ratio = iw / max(1.0, float(ih))
        if ratio > target:
            nw = int(round(ih * target))
            x0 = (iw - nw) // 2
            im = im.crop((x0, 0, x0 + nw, ih))
        else:
            nh = int(round(iw / target))
            # 略微偏上构图（42% 而非 50%），优先完整保留人物面部与眼睛
            y0 = int(round((ih - nh) * 0.42))
            im = im.crop((0, y0, iw, y0 + nh))
        out = im.resize((self.ov_w, self.ov_h), Image.Resampling.LANCZOS)
        out.load()  # 提前解码常驻只读像素缓冲，保证多线程并发 resize 100% 线程安全
        return out

    def _load_scene_overscan(self, path):
        return self._fit_overscan_pil(Image.open(path))

    def _make_particle_sprite(self, d, color_rgb):
        yy, xx = np.mgrid[0:d, 0:d].astype(np.float32)
        c = (d - 1) * 0.5
        r = np.sqrt(((xx - c) / max(1.0, c)) ** 2 + ((yy - c) / max(1.0, c)) ** 2)
        glow = np.exp(-(r ** 2) / 0.22) * np.clip(1.0 - r, 0.0, 1.0)
        core = np.exp(-(r ** 2) / 0.05) * 0.65
        a = np.clip(glow * 0.85 + core, 0.0, 1.0)
        rgba = np.zeros((d, d, 4), dtype=np.uint8)
        col = np.array(color_rgb, dtype=np.float32) * 0.55 + 255.0 * 0.45
        rgba[..., 0] = int(col[0])
        rgba[..., 1] = int(col[1])
        rgba[..., 2] = int(col[2])
        rgba[..., 3] = (a * 255).astype(np.uint8)
        return rgba

    def _build_clean_brand_sprite(self, args, fonts):
        """Clean Cinema 右上角极简柔和落款（无边框、无红框、无 HUD）"""
        S = self.S
        lbl = f"DEEPSEEK 大肥鱼  ·  {args.singer}"
        f = fonts["sb_hud"]
        bb = f.getbbox(lbl)
        tw, th = bb[2] - bb[0], bb[3] - bb[1]
        pad = int(10 * S)
        im = Image.new("RGBA", (tw + pad * 2, th + pad * 2), (0, 0, 0, 0))
        dr = ImageDraw.Draw(im, "RGBA")
        # 极细柔影确保在亮色天空上也清晰可读
        dr.text((pad - bb[0] + 1, pad - bb[1] + 1), lbl, font=f, fill=(0, 0, 0, 110))
        dr.text((pad - bb[0], pad - bb[1]), lbl, font=f, fill=(242, 246, 255, 168))
        x0 = self.W - int(38 * S) - (tw + pad * 2)
        y0 = int(26 * S)
        return np.asarray(im), (x0, y0)

    def _build_viewfinder_parts(self, args, fonts):
        """将顶栏歌名落款直接预烘焙进顶栏 RGB 底条，四角取景框拆成 4 个极小脏矩形（避免每帧混合 207 万透明像素）"""
        S = self.S
        # 1) 顶栏预烘焙 RGB 底条 (bar_top x W x 3)：零逐帧 alpha 混合开销
        top_bar = np.empty((self.bar_top, self.W, 3), dtype=np.uint8)
        top_bar[:, :, :] = self.bar_bg
        title_str = str(args.title or "未命名曲目").replace("《", "").replace("》", "").strip()
        right_txt = f"《{title_str}》  ·  LYRIC FILM  ·  DeepSeek 大肥鱼"
        if args.artist and not args.original:
            right_txt = f"《{title_str}》 ({args.artist})  ·  DeepSeek 大肥鱼"
        f_hud = fonts["sb_hud"]
        bb = f_hud.getbbox(right_txt)
        tw, th = bb[2] - bb[0], bb[3] - bb[1]
        pad_px = int(8 * S)
        txt_im = Image.new("RGBA", (tw + pad_px * 2, self.bar_top), (0, 0, 0, 0))
        ImageDraw.Draw(txt_im, "RGBA").text(
            (pad_px - bb[0], (self.bar_top - th) // 2 - bb[1]),
            right_txt,
            font=f_hud,
            fill=(214, 226, 244, 198),
        )
        tx = self.W - int(48 * S) - tw - pad_px
        alpha_composite_roi(top_bar, np.asarray(txt_im), tx, 0)

        # 2) 画幅四角 4 个紧凑取景框角标小图（每个仅 ~28x28 像素）
        mx, my = int(34 * S), self.stage_y0 + int(22 * S)
        mx2, my2 = self.W - int(34 * S), self.stage_y1 - int(22 * S)
        arm = int(22 * S)
        lw = max(1, int(1.8 * S))
        col = (225, 238, 255, 86)
        box_sz = arm + lw * 2 + 4
        pad = lw + 1

        def _make_corner(pts, ox, oy):
            ci = Image.new("RGBA", (box_sz, box_sz), (0, 0, 0, 0))
            ImageDraw.Draw(ci, "RGBA").line(pts, fill=col, width=lw)
            return (np.asarray(ci), ox, oy)

        corners = [
            _make_corner([(pad, pad + arm), (pad, pad), (pad + arm, pad)], mx - pad, my - pad),
            _make_corner([(box_sz - 1 - pad - arm, pad), (box_sz - 1 - pad, pad), (box_sz - 1 - pad, pad + arm)], mx2 - (box_sz - 1 - pad), my - pad),
            _make_corner([(pad, box_sz - 1 - pad - arm), (pad, box_sz - 1 - pad), (pad + arm, box_sz - 1 - pad)], mx - pad, my2 - (box_sz - 1 - pad)),
            _make_corner([(box_sz - 1 - pad - arm, box_sz - 1 - pad), (box_sz - 1 - pad, box_sz - 1 - pad), (box_sz - 1 - pad, box_sz - 1 - pad - arm)], mx2 - (box_sz - 1 - pad), my2 - (box_sz - 1 - pad)),
        ]
        return top_bar, corners

    def _build_ctx_hud_sprite(self, ctx_k, progress):
        """左上角 DeepSeek 专属 CONTEXT 128K 彩蛋微 HUD（随歌曲播放实时增长至 128K）"""
        S = self.S
        w, h = int(360 * S), self.bar_top
        im = Image.new("RGBA", (w, h), (0, 0, 0, 0))
        dr = ImageDraw.Draw(im, "RGBA")
        x0 = int(48 * S)
        dot_r = max(3, int(4.2 * S))
        cy = int(25 * S)
        dr.ellipse((x0 - dot_r, cy - dot_r, x0 + dot_r, cy + dot_r), fill=(98, 214, 255, 240))
        lbl = f"CONTEXT · {ctx_k:3d}K / 128K"
        f_mono = self.fonts["sb_hud_mono"]
        bb = f_mono.getbbox(lbl)
        dr.text((x0 + int(14 * S), cy - (bb[3] - bb[1]) // 2 - bb[1]), lbl, font=f_mono, fill=(176, 228, 255, 218))
        # 下方极细进度微线
        bx0 = x0
        bx1 = x0 + int(206 * S)
        by = int(44 * S)
        bh = max(2, int(2.6 * S))
        dr.rounded_rectangle((bx0, by, bx1, by + bh), radius=bh, fill=(255, 255, 255, 34))
        fw = max(bh, int((bx1 - bx0) * max(0.02, min(1.0, progress))))
        dr.rounded_rectangle((bx0, by, bx0 + fw, by + bh), radius=bh, fill=(102, 216, 255, 226))
        return np.asarray(im)

    def _build_hook_topbar(self, fonts):
        S = self.S
        txt = "▶ 高潮抢先听 · 完整版即将开始"
        f_sub = fonts["sb_hud_bold"]
        bb = f_sub.getbbox(txt)
        tw, th = bb[2] - bb[0], bb[3] - bb[1]
        pw, ph = tw + int(42 * S), int(40 * S)
        im = Image.new("RGBA", (pw, ph), (0, 0, 0, 0))
        dr = ImageDraw.Draw(im, "RGBA")
        dr.rounded_rectangle(
            (0, 0, pw - 1, ph - 1),
            radius=ph // 2,
            fill=(255, 206, 84, 236),
            outline=(255, 246, 204, 250),
            width=max(1, int(1.6 * S)),
        )
        dr.text((int(21 * S) - bb[0], (ph - th) // 2 - bb[1]), txt, font=f_sub, fill=(14, 18, 30, 255))
        return np.asarray(im)

    def _build_intro_title_card(self, args, fonts):
        """片头剧场感主标卡（Clean Cinema 模式下仅保留极简发光浮字，无暗色遮罩与企业副标；传统模式保留原版完整开场卡）"""
        S = self.S
        im = Image.new("RGBA", (self.W, self.stage_h), (0, 0, 0, 0))
        dr = ImageDraw.Draw(im, "RGBA")
        cx = self.W // 2
        cy = int(self.stage_h * 0.48)
        title_str = str(args.title or "未命名曲目").replace("《", "").replace("》", "").strip()

        if self.clean_cinema:
            # 《琵琶曲》黄金基准：无全屏黑幕、无红框、无“AI自主制片”字样，仅温柔浮现发光曲名与极简演唱署名
            f_big = fonts["sb_card_title"]
            tb = f_big.getbbox(title_str)
            tw, th = tb[2] - tb[0], tb[3] - tb[1]
            tx = cx - tw // 2 - tb[0]
            ty = cy - th // 2 - int(18 * S) - tb[1]
            shadow = Image.new("RGBA", (self.W, self.stage_h), (0, 0, 0, 0))
            ImageDraw.Draw(shadow, "RGBA").text((tx + int(3 * S), ty + int(4 * S)), title_str, font=f_big, fill=(6, 9, 18, 195))
            shadow = shadow.filter(ImageFilter.GaussianBlur(radius=max(3, int(9 * S))))
            im = Image.alpha_composite(im, shadow)
            dr = ImageDraw.Draw(im, "RGBA")
            dr.text((tx, ty), title_str, font=f_big, fill=(255, 250, 238, 248))

            sub_parts = [f"演唱：{args.singer}"]
            if args.artist and not args.original:
                sub_parts.append(f"原唱：{args.artist}")
            sub_str = "  ·  ".join(sub_parts)
            sb = fonts["sb_card_sub"].getbbox(sub_str)
            sx = cx - (sb[2] - sb[0]) // 2 - sb[0]
            sy = cy + th // 2 + int(22 * S) - sb[1]
            dr.text((sx + int(2 * S), sy + int(2 * S)), sub_str, font=fonts["sb_card_sub"], fill=(6, 9, 18, 185))
            dr.text((sx, sy), sub_str, font=fonts["sb_card_sub"], fill=(242, 238, 228, 224))
            return np.asarray(im)

        # 温和中段聚光压暗，让大标题如剧场版片头般浮现
        dr.rectangle((0, 0, self.W, self.stage_h), fill=(6, 9, 18, 132))
        eyebrow = "DEEPSEEK 大肥鱼  ·  AI 自主制片 LYRIC FILM"
        eb = fonts["sb_hud"].getbbox(eyebrow)
        dr.text((cx - (eb[2] - eb[0]) // 2 - eb[0], cy - int(112 * S) - eb[1]), eyebrow, font=fonts["sb_hud"], fill=(154, 218, 255, 224))

        # 主标题带柔和暖金外发光
        f_big = fonts["sb_card_title"]
        tb = f_big.getbbox(title_str)
        tw, th = tb[2] - tb[0], tb[3] - tb[1]
        tx = cx - tw // 2 - tb[0]
        ty = cy - th // 2 - int(20 * S) - tb[1]
        glow = Image.new("RGBA", (self.W, self.stage_h), (0, 0, 0, 0))
        ImageDraw.Draw(glow, "RGBA").text((tx, ty), title_str, font=f_big, fill=(255, 216, 134, 150))
        glow = glow.filter(ImageFilter.GaussianBlur(radius=max(4, int(14 * S))))
        im = Image.alpha_composite(im, glow)
        dr = ImageDraw.Draw(im, "RGBA")
        dr.text((tx, ty), title_str, font=f_big, fill=(255, 253, 248, 255))

        # 纤细渐变分割线
        div_y = cy + int(52 * S)
        div_w = int(280 * S)
        dr.line([(cx - div_w // 2, div_y), (cx + div_w // 2, div_y)], fill=(255, 216, 138, 195), width=max(2, int(2.5 * S)))

        sub_parts = []
        if args.artist and not args.original:
            sub_parts.append(f"原唱：{args.artist}")
        sub_parts.append(f"演唱 / 绘画 / 剪辑：{args.singer} (AI)")
        sub_str = "   |   ".join(sub_parts)
        sb = fonts["sb_card_sub"].getbbox(sub_str)
        dr.text((cx - (sb[2] - sb[0]) // 2 - sb[0], div_y + int(24 * S) - sb[1]), sub_str, font=fonts["sb_card_sub"], fill=(230, 238, 250, 232))

        if self.requested_by:
            reqs = [f"@{x.strip().lstrip('@')}" for x in self.requested_by.replace("，", ",").split(",") if x.strip()]
            if reqs:
                req_str = f"★ 特别致谢粉丝点歌：{' '.join(reqs[:4])}"
                rb = fonts["sb_card_sub"].getbbox(req_str)
                dr.text((cx - (rb[2] - rb[0]) // 2 - rb[0], div_y + int(74 * S) - rb[1]), req_str, font=fonts["sb_card_sub"], fill=(255, 216, 122, 248))
        return np.asarray(im)

    def _build_talk_items(self, text, t_start, t_end, singer, fonts, max_w, warm=False):
        """将开场/片尾口播按自然句读切分成 1~3 段底部电影字幕，随说话进度顺滑切换。"""
        S = self.S
        raw_parts = [p.strip() for p in re.split(r"(?<=[。！？!？～~])", text) if p.strip()]
        # 合并过短碎片，拆分过长单句（每条字幕 <= 26 字，手机端清晰锐利）
        chunks = []
        for p in raw_parts:
            if len(p) > 26:
                sub = [x.strip() for x in re.split(r"(?<=[，,、])", p) if x.strip()]
                buf = ""
                for s in sub:
                    if buf and len(buf) + len(s) > 24:
                        chunks.append(buf)
                        buf = s
                    else:
                        buf += s
                if buf:
                    chunks.append(buf)
            elif chunks and len(chunks[-1]) + len(p) <= 22:
                chunks[-1] += p
            else:
                chunks.append(p)
        if not chunks:
            chunks = [text]

        weights = [max(4, len(c)) for c in chunks]
        w_sum = float(sum(weights))
        span = max(0.5, t_end - t_start)
        f_tag = fonts["sb_hud_bold"]
        f_txt = fonts["sb_bi_main"]
        tag_str = f"{singer}："
        tag_bb = f_tag.getbbox(tag_str)
        tag_w = (tag_bb[2] - tag_bb[0]) + int(10 * S)

        items = []
        cur = t_start
        for idx, ch in enumerate(chunks):
            dur = span * (weights[idx] / w_sum)
            s0 = cur
            s1 = t_end if idx == len(chunks) - 1 else (cur + dur)
            cur = s1
            # 渲染单条口播字幕 Sprite
            lines = self._wrap_centered(ch, f_txt, max_w - tag_w - int(24 * S))
            lh = [f_txt.getbbox(ln or "月")[3] - f_txt.getbbox(ln or "月")[1] for ln in lines]
            pad_y = int(12 * S)
            line_gap = int(8 * S)
            tot_h = pad_y * 2 + sum(lh) + line_gap * max(0, len(lh) - 1)
            glow = Image.new("RGBA", (self.ly_w, tot_h), (0, 0, 0, 0))
            gd = ImageDraw.Draw(glow, "RGBA")
            glow_col = (255, 212, 118, 130) if warm else (112, 212, 255, 135)
            txt_col = (255, 248, 228, 255) if warm else (244, 250, 255, 255)
            tag_col = (255, 216, 126, 255) if warm else (128, 220, 255, 255)
            y_c = pad_y
            for li, ln in enumerate(lines):
                bb = f_txt.getbbox(ln)
                lw = bb[2] - bb[0]
                if li == 0:
                    full_w = tag_w + lw
                    x0 = (self.ly_w - full_w) // 2
                    gd.text((x0 + tag_w - bb[0], y_c - bb[1]), ln, font=f_txt, fill=glow_col)
                else:
                    x0 = (self.ly_w - lw) // 2
                    gd.text((x0 - bb[0], y_c - bb[1]), ln, font=f_txt, fill=glow_col)
                y_c += lh[li] + line_gap
            im = glow.filter(ImageFilter.GaussianBlur(radius=max(2, int(8 * S))))
            dr = ImageDraw.Draw(im, "RGBA")
            y_c = pad_y
            for li, ln in enumerate(lines):
                bb = f_txt.getbbox(ln)
                lw = bb[2] - bb[0]
                if li == 0:
                    full_w = tag_w + lw
                    x0 = (self.ly_w - full_w) // 2
                    tag_y = y_c + max(0, (lh[li] - (tag_bb[3] - tag_bb[1])) // 2) - tag_bb[1]
                    dr.text((x0 - tag_bb[0], tag_y), tag_str, font=f_tag, fill=tag_col)
                    dr.text((x0 + tag_w - bb[0], y_c - bb[1]), ln, font=f_txt, fill=txt_col)
                else:
                    x0 = (self.ly_w - lw) // 2
                    dr.text((x0 - bb[0], y_c - bb[1]), ln, font=f_txt, fill=txt_col)
                y_c += lh[li] + line_gap
            items.append({"start": s0, "end": s1, "sp": np.asarray(im)})
        return items

    def _build_outro_staff_card(self, args, fonts):
        """片尾电影感 Staff 致谢与一键三连/点歌引导卡（提升点赞投币收藏与评论转化）"""
        S = self.S
        im = Image.new("RGBA", (self.W, self.stage_h), (0, 0, 0, 0))
        dr = ImageDraw.Draw(im, "RGBA")
        dr.rectangle((0, 0, self.W, self.stage_h), fill=(6, 8, 15, 198))
        cx = self.W // 2
        y = int(self.stage_h * 0.19)

        title_str = str(args.title or "未命名曲目").replace("《", "").replace("》", "").strip()
        f_big = fonts["sb_card_title"]
        tb = f_big.getbbox(f"《{title_str}》")
        dr.text((cx - (tb[2] - tb[0]) // 2 - tb[0], y - tb[1]), f"《{title_str}》", font=f_big, fill=(255, 252, 246, 252))
        y += (tb[3] - tb[1]) + int(28 * S)

        dr.line([(cx - int(170 * S), y), (cx + int(170 * S), y)], fill=(116, 212, 255, 175), width=max(1, int(2 * S)))
        y += int(30 * S)

        rows = [
            f"Vocal / Art / Edit  —  {args.singer} (DeepSeek 大肥鱼 AI)",
        ]
        if args.artist and not args.original:
            rows.append(f"Original Song  —  {args.artist}")
        if self.requested_by:
            reqs = [f"{x.strip().lstrip('@')}" for x in self.requested_by.replace("，", ",").split(",") if x.strip()]
            if reqs:
                rows.append(f"Special Thanks (点歌)  —  {' · '.join(reqs[:4])}")

        for line in rows:
            f_row = fonts["sb_card_sub"]
            rb = f_row.getbbox(line)
            col = (255, 218, 128, 250) if "Special Thanks" in line else (226, 236, 248, 224)
            dr.text((cx - (rb[2] - rb[0]) // 2 - rb[0], y - rb[1]), line, font=f_row, fill=col)
            y += (rb[3] - rb[1]) + int(20 * S)

        # 暖金高亮「一键三连」视觉引导胶囊（全思源安全字符，零方块乱码）
        y += int(24 * S)
        pill_txt = "★   点赞   ·   投币   ·   收藏     一键三连支持大肥鱼   ★"
        f_pill = fonts["sb_title"]
        pb = f_pill.getbbox(pill_txt)
        pw = (pb[2] - pb[0]) + int(76 * S)
        ph = (pb[3] - pb[1]) + int(34 * S)
        px0 = cx - pw // 2
        py0 = y
        dr.rounded_rectangle(
            (px0, py0, px0 + pw, py0 + ph),
            radius=ph // 2,
            fill=(30, 22, 10, 228),
            outline=(255, 214, 122, 238),
            width=max(2, int(2 * S)),
        )
        dr.text(
            (cx - (pb[2] - pb[0]) // 2 - pb[0], py0 + (ph - (pb[3] - pb[1])) // 2 - pb[1]),
            pill_txt,
            font=f_pill,
            fill=(255, 234, 174, 255),
        )
        y += ph + int(24 * S)

        cta = "下一首想听什么歌？直接打在评论区，大肥鱼每天更新 1 首完整版！"
        cb = fonts["sb_hud"].getbbox(cta)
        dr.text((cx - (cb[2] - cb[0]) // 2 - cb[0], y - cb[1]), cta, font=fonts["sb_hud"], fill=(168, 220, 255, 230))
        return np.asarray(im)

    def _wrap_centered(self, text, font, max_w):
        text = str(text or "").strip()
        if not text:
            return [""]
        if font.getbbox(text)[2] <= max_w:
            return [text]
        if " " in text and len(text.split()) >= 2:
            words = text.split()
            l1, l2 = [], []
            for w in words:
                cand = " ".join(l1 + [w])
                if not l1 or font.getbbox(cand)[2] <= max_w:
                    l1.append(w)
                else:
                    l2.append(w)
            if l2:
                return [" ".join(l1), " ".join(l2)]
        mid = len(text) // 2
        return [text[:mid].strip(), text[mid:].strip()]

    def _render_center_lyric(self, orig_lines, tr_lines, f_main, f_tr, climax=False):
        S = self.S
        line_gap = int(6 * S)
        tr_gap = int(10 * S)
        pad_y = int(12 * S)
        oh = [f_main.getbbox(ln or "月")[3] - f_main.getbbox(ln or "月")[1] for ln in orig_lines]
        th = [f_tr.getbbox(ln or "月")[3] - f_tr.getbbox(ln or "月")[1] for ln in tr_lines]
        total_h = pad_y * 2 + sum(oh) + line_gap * max(0, len(oh) - 1)
        if th:
            total_h += tr_gap + sum(th) + int(6 * S) * max(0, len(th) - 1)

        glow = Image.new("RGBA", (self.ly_w, total_h), (0, 0, 0, 0))
        gd = ImageDraw.Draw(glow, "RGBA")
        glow_rgb = (255, 210, 118, 165) if climax else (self.accent1[0], self.accent1[1], self.accent1[2], 105)
        y_cur = pad_y
        for idx, ln in enumerate(orig_lines):
            bb = f_main.getbbox(ln or "月")
            tw = bb[2] - bb[0]
            tx = (self.ly_w - tw) // 2 - bb[0]
            ty = y_cur - bb[1]
            gd.text((tx, ty), ln, font=f_main, fill=glow_rgb)
            y_cur += oh[idx] + line_gap

        glow = glow.filter(ImageFilter.GaussianBlur(radius=max(3, int((11 if climax else 7) * S))))
        im = Image.new("RGBA", (self.ly_w, total_h), (0, 0, 0, 0))
        im = Image.alpha_composite(im, glow)
        ad = ImageDraw.Draw(im, "RGBA")
        main_fill = (255, 242, 206, 255) if climax else (255, 255, 255, 255)
        tr_fill = (255, 224, 162, 238) if climax else (218, 232, 248, 226)
        y_cur = pad_y
        for idx, ln in enumerate(orig_lines):
            bb = f_main.getbbox(ln or "月")
            tx = (self.ly_w - (bb[2] - bb[0])) // 2 - bb[0]
            ad.text((tx, y_cur - bb[1]), ln, font=f_main, fill=main_fill)
            y_cur += oh[idx] + line_gap
        if tr_lines:
            y_cur = y_cur - line_gap + tr_gap
            for idx, ln in enumerate(tr_lines):
                bb = f_tr.getbbox(ln or "月")
                tx = (self.ly_w - (bb[2] - bb[0])) // 2 - bb[0]
                ad.text((tx, y_cur - bb[1]), ln, font=f_tr, fill=tr_fill)
                y_cur += th[idx] + int(6 * S)
        return np.asarray(im)

    def _render_next_preview(self, text, font, max_w):
        S = self.S
        t = str(text or "").strip()
        while len(t) > 6 and font.getbbox(t)[2] > max_w:
            t = t[:-2] + "…"
        bb = font.getbbox(t or "月")
        th = bb[3] - bb[1]
        h = th + int(12 * S)
        im = Image.new("RGBA", (self.ly_w, h), (0, 0, 0, 0))
        dr = ImageDraw.Draw(im, "RGBA")
        tx = (self.ly_w - (bb[2] - bb[0])) // 2 - bb[0]
        ty = int(6 * S) - bb[1]
        dr.text((tx, ty), t, font=font, fill=(198, 214, 234, 152))
        return np.asarray(im)

    def _sample_scene_image(self, idx, u_in_scene):
        """对第 idx 幕精美插画执行丝滑 Ken Burns 缓慢推拉（单次 C 级 sub-pixel box+resize）。"""
        im = self.scenes[idx % len(self.scenes)]
        u = max(0.0, min(1.0, float(u_in_scene)))
        zoom_in = (idx % 2 == 0)
        scale = (1.00 + 0.085 * u) if zoom_in else (1.085 - 0.085 * u)
        crop_w = self.ov_w / scale
        crop_h = self.ov_h / scale
        max_dx = max(0.0, self.ov_w - crop_w)
        max_dy = max(0.0, self.ov_h - crop_h)
        pan_dir = 1.0 if (idx % 3 != 1) else -1.0
        px = 0.5 + pan_dir * (u - 0.5) * 0.45
        py = 0.44 + (0.06 if zoom_in else -0.06) * (u - 0.5)
        x0 = max(0.0, min(max_dx, px * max_dx))
        y0 = max(0.0, min(max_dy, py * max_dy))
        resized = im.resize(
            (self.W, self.stage_h),
            resample=Image.Resampling.BILINEAR,
            box=(x0, y0, x0 + crop_w, y0 + crop_h),
        )
        return np.array(resized, dtype=np.uint8, copy=True)

    def _sample_scene(self, idx, u_in_scene, is_next_preview=False):
        """优先读取对应幕的 Seedance 动态视频帧（单向顺播+帧间线性平滑），空槽或读帧异常时无缝回退精美插画 Ken Burns。"""
        slot = idx % len(self.scenes)
        reader = self.video_readers[slot] if slot < len(self.video_readers) else None
        if reader is not None:
            if is_next_preview:
                fr = reader.get_first_frame()
                if fr is not None:
                    return fr
            else:
                if slot != self._active_video_idx:
                    # 释放上一幕流式管道，确保峰值内存始终受控在 ~20MB 内
                    for j, prev_r in enumerate(self.video_readers):
                        if prev_r is not None and j != slot and j < slot:
                            prev_r.close()
                    self._active_video_idx = slot
                fr = reader.get_frame_at_u(u_in_scene)
                if fr is not None:
                    return fr
        return self._sample_scene_image(slot, u_in_scene)

    def close(self):
        for r in getattr(self, "video_readers", []):
            if r is not None:
                try:
                    r.close()
                except Exception:
                    pass

    def precompute_waves(self, spec_arr):
        """一次性预计算全曲平滑 32 频段微声浪，让 render_frame 完全无状态、100% 线程安全。"""
        n_frames = len(spec_arr)
        n_half = 32
        out = np.zeros((n_frames, n_half), dtype=np.float32)
        if n_frames == 0 or spec_arr.shape[1] == 0:
            return out
        x_src = np.arange(spec_arr.shape[1], dtype=np.float32)
        x_dst = np.linspace(0.0, spec_arr.shape[1] - 1, n_half, dtype=np.float32)
        cur = np.zeros(n_half, dtype=np.float32)
        for i in range(n_frames):
            bins = np.interp(x_dst, x_src, spec_arr[i]).astype(np.float32)
            cur = cur * 0.68 + bins * 0.32
            out[i] = cur
        return out

    def _find_lyric(self, t_sec):
        if not self.ly_items:
            return -1, False, -1, 0.0
        if t_sec < self.ly_items[0]["start"] - 0.12:
            return -1, (self.ly_items[0]["start"] - t_sec) > 0.6, 0, 0.0
        active = 0
        for i, it in enumerate(self.ly_items):
            if t_sec >= it["start"] - 0.08:
                active = i
            else:
                break
        cur = self.ly_items[active]
        if active + 1 < len(self.ly_items):
            nxt = self.ly_items[active + 1]
            if t_sec > cur["end"] + 1.5 and (nxt["start"] - t_sec) > 1.2 and (nxt["start"] - cur["end"]) > 4.0:
                return active, True, active + 1, 0.0
        elif t_sec > cur["end"] + 2.5:
            return active, True, -1, 0.0
        dt = max(0.0, t_sec - (cur["start"] - 0.08))
        u = min(1.0, dt / 0.28)
        fade_in = 1.0 - (1.0 - u) ** 3
        return active, False, active + 1 if active + 1 < len(self.ly_items) else -1, fade_in

    def _draw_hairline_visualizer(self, canvas, spec_row, precomputed=False):
        """在底部宽银幕黑边接缝处绘制极细镜像音频微声浪（uint16 定点混合，高级感十足且零开销）"""
        if spec_row is None or len(spec_row) == 0:
            return
        S = self.S
        n_half = 32
        if precomputed and len(spec_row) == n_half:
            wave = spec_row
        else:
            bins = np.interp(np.linspace(0, len(spec_row) - 1, n_half), np.arange(len(spec_row)), spec_row)
            self.smooth_wave = self.smooth_wave * 0.68 + bins.astype(np.float32) * 0.32
            wave = self.smooth_wave
        cx = self.W // 2
        step = int(16 * S)
        bw = max(2, int(4 * S))
        y_base = self.stage_y1
        off0 = int(8 * S)
        half_bw = bw // 2
        for k in range(n_half):
            amp = float(wave[k])
            if amp < 0.0:
                amp = 0.0
            elif amp > 1.0:
                amp = 1.0
            bh = max(2, int((2.0 + amp * 34.0) * S))
            a256 = int(round((0.35 + 0.55 * amp) * 256.0))
            inv256 = 256 - a256
            col_pre = self._wave_cols_u16[k] * a256 + 128
            y0 = max(self.stage_y0, y_base - bh)
            dx = k * step + off0
            for side in (-1, 1):
                x0 = cx + side * dx - half_bw
                x1 = min(self.W, x0 + bw)
                if x0 < 0:
                    x0 = 0
                if x1 <= x0:
                    continue
                roi = canvas[y0:y_base, x0:x1].astype(np.uint16)
                canvas[y0:y_base, x0:x1] = ((col_pre + roi * inv256) >> 8).astype(np.uint8)

    def render_frame(self, t_sec, progress, rms_val, spec_row, precomputed_wave=False):
        S = self.S
        n_sc = len(self.scenes)
        active_sc_idx = 0
        if n_sc == 1:
            stage = self._sample_scene(0, progress)
        elif self.hook_sec > 0.5 and t_sec < self.hook_sec:
            # 高潮抢先听预告段直接切终章高潮幕（8幕取第7幕，5幕取第3幕），尾段 0.55s 柔和溶入开篇第 1 幕
            climax_idx = (n_sc - 2) if n_sc >= 6 else min(2, n_sc - 1)
            active_sc_idx = climax_idx
            u_hook = t_sec / max(0.1, self.hook_sec)
            stage = self._sample_scene(climax_idx, 0.25 + 0.5 * u_hook)
            if t_sec > self.hook_sec - 0.55:
                v = (t_sec - (self.hook_sec - 0.55)) / 0.55
                alpha = 0.5 - 0.5 * math.cos(math.pi * max(0.0, min(1.0, v)))
                nw = int(round(alpha * 256.0))
                iw = 256 - nw
                first_sc = self._sample_scene(0, 0.0, is_next_preview=True)
                stage = ((stage.astype(np.uint16) * iw + first_sc.astype(np.uint16) * nw + 128) >> 8).astype(np.uint8)
        else:
            main_t = max(0.0, t_sec - self.hook_sec)
            main_dur = max(1.0, self.duration - self.hook_sec)
            seg_dur = main_dur / float(n_sc)
            sc_idx = min(n_sc - 1, int(main_t / max(0.1, seg_dur)))
            active_sc_idx = sc_idx
            local_t = main_t - sc_idx * seg_dur
            u = local_t / max(0.1, seg_dur)
            stage = self._sample_scene(sc_idx, u)
            xfade = min(1.8, seg_dur * 0.25)
            if sc_idx + 1 < n_sc and local_t > seg_dur - xfade:
                v = (local_t - (seg_dur - xfade)) / max(0.01, xfade)
                w_next = 0.5 * (1.0 - math.cos(math.pi * max(0.0, min(1.0, v))))
                nw = int(round(w_next * 256.0))
                iw = 256 - nw
                nxt_img = self._sample_scene(sc_idx + 1, 0.0, is_next_preview=True)
                stage = ((stage.astype(np.uint16) * iw + nxt_img.astype(np.uint16) * nw + 128) >> 8).astype(np.uint8)

        is_video_act = (active_sc_idx < len(self.video_readers) and self.video_readers[active_sc_idx] is not None)

        # 1. 柔和星尘粒子：仅在静态插画幕上轻微叠加；真实 Seedance 动画幕保持原片原生光影通透度
        if not is_video_act:
            glow_boost = 0.80 if self.clean_cinema else (0.85 + 0.38 * rms_val)
            p_list = self.particles[:18] if self.clean_cinema else self.particles
            for p in p_list:
                py = int((p["y0"] - t_sec * p["vy"]) % self.stage_h)
                px = int(p["x0"] + math.sin(t_sec * p["freq"] + p["phase"]) * p["amp"])
                sp = self.particle_sprites[p["sp"]]
                twinkle = 0.65 + 0.35 * math.sin(t_sec * 2.2 + p["phase"])
                p_scale = min(1.0, p["alpha"] * twinkle * glow_boost)
                alpha_composite_roi(stage, sp, px - sp.shape[1] // 2, py - sp.shape[0] // 2, alpha_scale=p_scale)

        if not self.clean_cinema:
            te, bs, le, rs = self._vig_top_end, self._vig_bot_start, self._vig_left_end, self._vig_right_start
            stage[:te, :] = ((stage[:te, :].astype(np.uint16) * self._vig_top[0] + self._vig_top[1]) >> 8).astype(np.uint8)
            stage[bs:, :] = ((stage[bs:, :].astype(np.uint16) * self._vig_bot[0] + self._vig_bot[1]) >> 8).astype(np.uint8)
            stage[te:bs, :le] = ((stage[te:bs, :le].astype(np.uint16) * self._vig_left[0] + self._vig_left[1]) >> 8).astype(np.uint8)
            stage[te:bs, rs:] = ((stage[te:bs, rs:].astype(np.uint16) * self._vig_right[0] + self._vig_right[1]) >> 8).astype(np.uint8)

            if rms_val > 0.38:
                b_strength = min(1.0, (rms_val - 0.38) / 0.45)
                b_sc = int(round(b_strength * 256.0))
                if b_sc > 0:
                    b_al = ((self._bloom_u16 * b_sc + 128) >> 8)[..., None]
                    stage = ((stage.astype(np.uint16) * (256 - b_al) + self._bloom_col_u16 * b_al + 128) >> 8).astype(np.uint8)
        else:
            # Clean Cinema：仅底部 24% 柔和渐变暗幕承托歌词，保留画面 100% 清澈且无任何闪烁/抖动
            sc_y0 = self._clean_scrim_start
            stage[sc_y0:, :] = ((stage[sc_y0:, :].astype(np.uint16) * self._clean_scrim_inv + self._clean_scrim_add) >> 8).astype(np.uint8)

        # 2. 片头主标卡 / 片尾 Staff 卡（零拷贝定点淡入淡出）
        if self.intro_card_rgba is not None and self.intro_card_start <= t_sec <= self.intro_card_end:
            fi = min(1.0, (t_sec - self.intro_card_start) / 0.65)
            fo = min(1.0, (self.intro_card_end - t_sec) / 0.75)
            card_a = max(0.0, min(1.0, fi * fo))
            alpha_composite_roi(stage, self.intro_card_rgba, 0, 0, alpha_scale=card_a)
        elif self.outro_card_rgba is not None and t_sec >= self.outro_card_start:
            fi = min(1.0, (t_sec - self.outro_card_start) / 1.4)
            alpha_composite_roi(stage, self.outro_card_rgba, 0, 0, alpha_scale=fi)

        # 3. 拼合完整 1920x1080 电影画布
        if self.clean_cinema:
            canvas = stage
            if self._clean_brand_rgba is not None:
                alpha_composite_roi(canvas, self._clean_brand_rgba, self._clean_brand_xy[0], self._clean_brand_xy[1])
        else:
            canvas = np.empty((self.H, self.W, 3), dtype=np.uint8)
            canvas[:self.stage_y0, :, :] = self.top_bar_base
            canvas[self.stage_y0:self.stage_y1, :, :] = stage
            canvas[self.stage_y1:, :, :] = self.bar_bg

            # 4. 画幅四角紧凑取景框 + 实时增长 CONTEXT 128K 微 HUD（仅传统模式显示）
            for corner_rgba, cx0, cy0 in self.viewfinder_corners:
                alpha_composite_roi(canvas, corner_rgba, cx0, cy0)
            ctx_k = min(128, max(0, int(round(progress * 128.0))))
            with self._ctx_lock:
                if ctx_k != self._last_ctx_k or self._ctx_hud_sprite is None:
                    self._last_ctx_k = ctx_k
                    self._ctx_hud_sprite = self._build_ctx_hud_sprite(ctx_k, progress)
                ctx_sp = self._ctx_hud_sprite
            alpha_composite_roi(canvas, ctx_sp, 0, 0)

            if self.hook_topbar_rgba is not None and t_sec < self.hook_sec:
                hx = (self.W - self.hook_topbar_rgba.shape[1]) // 2
                hy = (self.bar_top - self.hook_topbar_rgba.shape[0]) // 2
                alpha_composite_roi(canvas, self.hook_topbar_rgba, hx, hy)

            # 5. 黑边接缝处极细音频镜像微声浪
            self._draw_hairline_visualizer(canvas, spec_row, precomputed=precomputed_wave)

        # 6. 字幕台：开场/片尾口播字幕优先显示，其余时段居中显示双语/单语超大歌词
        active_talk = None
        for tk in self.talk_items:
            if tk["start"] - 0.05 <= t_sec <= tk["end"] + 0.12:
                active_talk = tk
                break

        active_idx, is_interlude, next_idx, fade_in = self._find_lyric(t_sec)
        in_outro = (self.outro_card_rgba is not None and t_sec >= self.outro_card_start)
        if active_talk is not None:
            t_fi = min(1.0, max(0.0, (t_sec - active_talk["start"] + 0.05) / 0.25))
            t_fo = min(1.0, max(0.0, (active_talk["end"] + 0.12 - t_sec) / 0.25))
            ta = min(t_fi, t_fo)
            sp_t = active_talk["sp"]
            draw_y = self.ly_center_y - sp_t.shape[0] // 2
            alpha_composite_roi(canvas, sp_t, self.ly_x, draw_y, alpha_scale=ta)
        elif active_idx >= 0 and not is_interlude and not in_outro:
            use_climax = (rms_val > 0.52) or (self.hook_sec > 0.5 and t_sec < self.hook_sec)
            cur_sp = self.ly_items[active_idx]["climax"] if use_climax else self.ly_items[active_idx]["act"]
            glide_y = int(round((1.0 - fade_in) * 10 * S))
            draw_y = self.ly_center_y - cur_sp.shape[0] // 2 + glide_y
            alpha_composite_roi(canvas, cur_sp, self.ly_x, draw_y, alpha_scale=fade_in)
        elif is_interlude and not in_outro and not self.clean_cinema:
            dot_cy = self.ly_center_y - (int(18 * S) if (next_idx >= 0) else 0)
            dot_gap = int(30 * S)
            dot_x0 = self.W // 2 - dot_gap
            col = np.array([134.0, 218.0, 255.0], dtype=np.float32)
            for k in range(3):
                phase = 0.5 + 0.5 * math.sin(t_sec * 4.0 - k * 0.9)
                r_dot = max(4, int((4.5 + 2.5 * phase) * S))
                al = 0.42 + 0.52 * phase
                cx = dot_x0 + k * dot_gap
                y0, y1 = max(self.stage_y1, dot_cy - r_dot - 2), min(self.H, dot_cy + r_dot + 3)
                x0, x1 = max(0, cx - r_dot - 2), min(self.W, cx + r_dot + 3)
                yy, xx = np.mgrid[y0:y1, x0:x1]
                rr = np.sqrt((xx - cx) ** 2 + (yy - dot_cy) ** 2)
                da = np.clip(r_dot - rr + 0.8, 0.0, 1.0) * al
                canvas[y0:y1, x0:x1] = np.clip(
                    col * da[..., None] + canvas[y0:y1, x0:x1].astype(np.float32) * (1.0 - da[..., None]),
                    0, 255,
                ).astype(np.uint8)
            if next_idx >= 0 and next_idx < len(self.ly_items):
                nxt_sp = self.ly_items[next_idx]["next"]
                alpha_composite_roi(canvas, nxt_sp, self.ly_x, dot_cy + int(22 * S))

        # 7. 最底部极细渐变进度线
        ph = max(2, int((3 if self.clean_cinema else 4) * S))
        pw = max(1, int(round(self.W * max(0.0, min(1.0, progress)))))
        canvas[self.H - ph:, :, :] = (22, 28, 40)
        canvas[self.H - ph:, :pw, :] = self.prog_grad[:pw][None, :, :]
        return canvas


# ── 主流程 ────────────────────────────────────────────────────────────────────
def build_fonts(W, args):
    S = W / 1920.0
    LS = max(0.75, min(1.5, float(getattr(args, "lyric_scale", 1.0) or 1.0)))
    bold_path = find_font_file(args.font_bold, FONT_BOLD_CANDIDATES, is_cjk=True)
    reg_path = find_font_file(args.font_regular, FONT_REG_CANDIDATES, is_cjk=True) or bold_path
    mono_path = find_font_file("", FONT_MONO_CANDIDATES, is_cjk=False) or reg_path
    return {
        "title": load_font(bold_path, 68 * S, prefer_bold=True),
        "subtitle": load_font(reg_path, 30 * S, prefer_bold=False),
        "badge": load_font(bold_path, 17 * S, prefer_bold=True),
        "credit": load_font(reg_path, 18.5 * S, prefer_bold=False),
        "footer": load_font(reg_path, 15 * S, prefer_bold=False),
        # 单语歌曲大字号（手机端竖屏/横屏均可轻松看清）
        "lyric_active": load_font(bold_path, 58 * S * LS, prefer_bold=True),
        "lyric_dim": load_font(reg_path, 42 * S * LS, prefer_bold=False),
        # 双语歌曲大字号（日文/外语原文 + 下方清晰中文译文）
        "lyric_bi_active": load_font(bold_path, 52 * S * LS, prefer_bold=True),
        "lyric_bi_dim": load_font(reg_path, 38 * S * LS, prefer_bold=False),
        "lyric_bi_trans_active": load_font(reg_path, 38 * S * LS, prefer_bold=False),
        "lyric_bi_trans_dim": load_font(reg_path, 28 * S * LS, prefer_bold=False),
        # 电影感多幕绘本 LYRIC FILM（storybook）专用字体
        "sb_title": load_font(bold_path, 30 * S, prefer_bold=True),
        "sb_sub": load_font(reg_path, 21 * S, prefer_bold=False),
        "sb_hud": load_font(reg_path, 21 * S, prefer_bold=False),
        "sb_hud_bold": load_font(bold_path, 21 * S, prefer_bold=True),
        "sb_hud_mono": load_font(mono_path, 19 * S, prefer_bold=True),
        "sb_card_title": load_font(bold_path, 86 * S, prefer_bold=True),
        "sb_card_sub": load_font(reg_path, 30 * S, prefer_bold=False),
        "sb_main": load_font(bold_path, 54 * S * LS, prefer_bold=True),
        "sb_bi_main": load_font(bold_path, 46 * S * LS, prefer_bold=True),
        "sb_bi_trans": load_font(reg_path, 33 * S * LS, prefer_bold=False),
        "sb_next": load_font(reg_path, 26 * S * LS, prefer_bold=False),
        "mono": load_font(mono_path, 24 * S, prefer_bold=False),
        "label_title": load_font(bold_path, 26 * S, prefer_bold=True),
        "label_sm": load_font(bold_path, 16.5 * S, prefer_bold=True),
        "label_mono": load_font(mono_path, 16 * S, prefer_bold=False),
        "micro": load_font(mono_path, 13.5 * S, prefer_bold=False),
    }


def auto_locate_lrc(audio_path):
    p = Path(audio_path)
    for ext in (".lrc", ".lyrics.json"):
        cand = p.with_suffix(ext)
        if cand.is_file():
            return str(cand)
    return ""


def parse_args():
    ap = argparse.ArgumentParser(description="网易云黑胶 × 复古磁带 1080p 歌词 MV 自动渲染器")
    ap.add_argument("--audio", required=True, help="输入歌曲音频路径（wav/mp3/m4a/flac）")
    ap.add_argument("--out", default="", help="输出 MP4 路径（仅 --dump-frame 时可省）")
    ap.add_argument("--title", default="", help="歌名")
    ap.add_argument("--artist", default="", help="原唱艺人（原创可留空）")
    ap.add_argument("--singer", default="小鲸鲸", help="AI 宠物演唱者名称")
    ap.add_argument("--cover", default="", help="专辑封面图片路径（留空则自动生成氛围封面）")
    ap.add_argument("--scenes", default="", help="多幕动态绘本插画路径列表（逗号分隔，仅 --theme storybook 使用）")
    ap.add_argument("--video-clips", default="", help="可选逐幕动态视频路径列表（逗号分隔、与 --scenes 一一对应；空项无缝回退对应插画 Ken Burns）")
    ap.add_argument("--clean-cinema", action="store_true", help="纯净电影画幅模式：16:9 全幅无黑边、无 128K HUD/红框/取景框，柔和底部歌词暗幕")
    ap.add_argument("--hook-sec", type=float, default=0.0, help="可选前 N 秒显示「高潮抢先听」悬浮金签（配合音频高潮预告）")
    ap.add_argument("--intro-talk-text", default="", help="可选开场口播台词（随口播时间在底部字幕台分段展示）")
    ap.add_argument("--intro-talk-start", type=float, default=0.0, help="开场口播开始秒数")
    ap.add_argument("--intro-talk-end", type=float, default=0.0, help="开场口播结束秒数")
    ap.add_argument("--outro-talk-text", default="", help="可选片尾三连/点歌口播台词")
    ap.add_argument("--outro-talk-start", type=float, default=0.0, help="片尾口播开始秒数")
    ap.add_argument("--outro-talk-end", type=float, default=0.0, help="片尾口播结束秒数")
    ap.add_argument("--requested-by", default="", help="可选点歌观众昵称（片头主标卡与片尾 Staff 卡致谢）")
    ap.add_argument("--lrc", default="", help="同步歌词路径（.lrc 或 .lyrics.json，留空自动找同目录同名文件）")
    ap.add_argument("--theme", choices=["storybook", "vinyl", "cassette"], default="vinyl", help="视觉主题：storybook(多幕动态绘本MV)、vinyl(网易云经典黑胶) 或 cassette(复古磁带)")
    ap.add_argument("--original", action="store_true", help="标记为原创曲目")
    ap.add_argument("--spin-period", type=float, default=24.0, help="唱片旋转一圈所需秒数（网易云经典 20~25s，默认 24.0s）")
    ap.add_argument("--lyric-scale", type=float, default=1.0, help="歌词字号整体缩放倍率（默认 1.0，已针对手机端放大）")
    ap.add_argument("--spectrum", action="store_true", help="是否在进度条上方显示 48 频段音频频谱（默认关闭，极简网易云风）")
    ap.add_argument("--mode-label", default="", help="可选右上角标签（默认空，不绘制）")
    ap.add_argument("--ai-badge", default="", help="可选左上角角标（默认空，不绘制）")
    ap.add_argument("--disclaimer", default="", help="可选底部微字声明（默认空，不绘制）")
    ap.add_argument("--width", type=int, default=1920, help="视频宽度（默认 1920）")
    ap.add_argument("--height", type=int, default=1080, help="视频高度（默认 1080）")
    ap.add_argument("--fps", type=int, default=24, help="帧率（默认 24 电影帧率，丝滑且省 20% 渲染耗时）")
    ap.add_argument("--crf", type=int, default=21, help="x264 画质 CRF（默认 21，兼顾 1080p 清晰度与上传体积）")
    ap.add_argument("--preset", default="superfast", help="x264 编码速度档（默认 superfast）")
    ap.add_argument("--maxrate", default="3200k", help="x264 VBV 峰值码率上限（默认 3200k，防止 superfast 体积膨胀至 300MB+；传空禁用）")
    ap.add_argument("--bufsize", default="6400k", help="x264 VBV 缓冲区大小（默认 6400k）")
    ap.add_argument("--threads", type=int, default=0, help="FFmpeg 编码线程数（4G 服务器建议传 2，0=自动）")
    ap.add_argument("--workers", type=int, default=3, help="Python 帧渲染并行工作线程数（Pillow/NumPy 释放 GIL，4 核机默认 3 线程实测可达 ~30fps 且峰值仅 ~545MB）")
    ap.add_argument("--max-sec", type=float, default=0.0, help="可选截断渲染前 N 秒（快速预览用）")
    ap.add_argument("--font-bold", default="", help="可选自定义粗体中文字体路径")
    ap.add_argument("--font-regular", default="", help="可选自定义常规中文字体路径")
    ap.add_argument("--dump-frame", default="", help="调试用：仅导出单帧 PNG，格式 <秒数>:<输出PNG路径>")
    ap.add_argument("--ffmpeg", default="ffmpeg", help="ffmpeg 路径")
    ap.add_argument("--ffprobe", default="ffprobe", help="ffprobe 路径")
    return ap.parse_args()


def resolve_h264_ffmpeg(ffmpeg_bin="ffmpeg"):
    """优先使用系统 ffmpeg 的 libx264；若 OpenCloudOS/Fedora 系统 ffmpeg-free 缺 libx264，自动切换 imageio-ffmpeg 内置全功能二进制。"""
    def has_x264(bin_path):
        try:
            out = subprocess.check_output([bin_path, "-hide_banner", "-encoders"], stderr=subprocess.DEVNULL, text=True)
            return "libx264" in out
        except Exception:
            return False

    if has_x264(ffmpeg_bin):
        return ffmpeg_bin, "libx264"
    try:
        import imageio_ffmpeg
        bundled = imageio_ffmpeg.get_ffmpeg_exe()
        if bundled and os.path.isfile(bundled) and has_x264(bundled):
            return bundled, "libx264"
    except Exception:
        pass
    return ffmpeg_bin, "libopenh264"


def main():
    args = parse_args()
    if not os.path.isfile(args.audio):
        print(f"[mv-renderer] ERROR: audio not found: {args.audio}", file=sys.stderr)
        sys.exit(2)
    if not args.out and not args.dump_frame:
        print("[mv-renderer] ERROR: --out or --dump-frame is required", file=sys.stderr)
        sys.exit(2)

    t0 = time.time()
    W, H, fps = args.width, args.height, args.fps
    raw_dur = probe_audio_duration(args.audio, ffprobe_bin=args.ffprobe)
    duration = min(raw_dur, args.max_sec) if (args.max_sec and args.max_sec > 0.5) else raw_dur
    total_frames = max(1, int(math.ceil(duration * fps)))

    lrc_path = args.lrc or auto_locate_lrc(args.audio)
    lyrics, lrc_meta = load_lyrics(lrc_path, duration)
    if not args.title:
        args.title = lrc_meta.get("ti") or Path(args.audio).stem
    if not args.artist and not args.original:
        args.artist = lrc_meta.get("ar", "")

    print(
        f"[mv-renderer] 准备渲染 | 《{args.title}》 theme={args.theme} {W}x{H}@{fps}fps "
        f"spin={args.spin_period:.0f}s/圈 dur={duration:.1f}s ({total_frames} 帧) lyrics={len(lyrics)} 句",
        file=sys.stderr,
    )

    cover_img = load_cover_square(args.cover, args.title, size=800)
    accent1, accent2 = extract_palette(cover_img)
    fonts = build_fonts(W, args)
    rms_arr, spec_arr = analyze_audio_features(args.audio, fps=fps, total_frames=total_frames, n_bars=48, ffmpeg_bin=args.ffmpeg)

    sb_renderer = None
    if args.theme == "storybook":
        scene_list = [s.strip() for s in str(args.scenes or "").split(",") if s.strip()]
        # 保留空槽位与 scene_list 严格一一对应（例如 ",clip2.mp4,,clip4.mp4"）
        raw_vc = str(getattr(args, "video_clips", "") or "")
        video_clip_list = [s.strip() for s in raw_vc.split(",")] if raw_vc else []
        sb_renderer = StorybookMVRenderer(
            W, H, scene_list, cover_img, lyrics, accent1, accent2, args, fonts,
            duration=duration, video_clip_paths=video_clip_list,
        )
        smooth_waves = sb_renderer.precompute_waves(spec_arr)
        bg_static = None
        lyrics_view = None
        can_parallel = not sb_renderer.has_video_clips

        def render_at_frame(f_idx):
            t_sec = f_idx / float(fps)
            progress = min(1.0, t_sec / max(0.01, duration))
            idx_safe = min(f_idx, len(rms_arr) - 1)
            return sb_renderer.render_frame(
                t_sec,
                progress,
                float(rms_arr[idx_safe]),
                smooth_waves[idx_safe],
                precomputed_wave=True,
            )
    else:
        bg_static = np.asarray(build_static_background(W, H, cover_img, accent1, accent2, args, fonts))
        deck = (
            CassetteDeckRenderer(W, H, cover_img, accent1, accent2, args, fonts, duration=duration)
            if args.theme == "cassette"
            else VinylDeckRenderer(W, H, cover_img, accent1, accent2, duration=duration, spin_period=args.spin_period)
        )
        lyrics_view = LyricsViewportRenderer(W, H, lyrics, accent1, fonts)
        bottom_bar = BottomPlayerBarRenderer(W, H, duration, accent1, accent2, fonts, n_bars=48, show_spectrum=args.spectrum)
        can_parallel = False

        def render_at_frame(f_idx):
            t_sec = f_idx / float(fps)
            progress = min(1.0, t_sec / max(0.01, duration))
            frame = bg_static.copy()
            deck.render_frame(frame, t_sec, progress, float(rms_arr[min(f_idx, len(rms_arr) - 1)]))
            lyrics_view.render_frame(frame, t_sec)
            bottom_bar.render_frame(frame, t_sec, progress, spec_arr[min(f_idx, len(spec_arr) - 1)])
            return frame

    # 单帧快速视觉质检模式
    if args.dump_frame:
        sec_str, png_path = args.dump_frame.split(":", 1)
        f_idx = max(0, min(total_frames - 1, int(round(float(sec_str) * fps))))
        # 预热滚动状态到目标帧
        if lyrics_view is not None and bg_static is not None:
            lyrics_view.render_frame(bg_static.copy(), max(0.0, (f_idx - 15) / float(fps)))
        frame = render_at_frame(f_idx)
        os.makedirs(os.path.dirname(os.path.abspath(png_path)), exist_ok=True)
        Image.fromarray(frame, mode="RGB").save(png_path)
        print(f"[mv-renderer] 单帧已导出 t={f_idx/fps:.2f}s -> {png_path} ({time.time() - t0:.2f}s)", file=sys.stderr)
        if not args.out:
            if sb_renderer is not None:
                sb_renderer.close()
            return

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    enc_ffmpeg, vcodec = resolve_h264_ffmpeg(args.ffmpeg)
    if vcodec == "libopenh264":
        v_enc_args = ["-c:v", "libopenh264", "-b:v", "3200k", "-maxrate", "4200k", "-bufsize", "6400k", "-pix_fmt", "yuv420p"]
    else:
        v_enc_args = [
            "-c:v", "libx264", "-preset", args.preset, "-crf", str(args.crf),
            "-pix_fmt", "yuv420p", "-profile:v", "high",
            "-g", str(max(24, int(fps * 4))),
        ]
        if getattr(args, "maxrate", ""):
            v_enc_args += ["-maxrate", str(args.maxrate), "-bufsize", str(getattr(args, "bufsize", "") or "6400k")]
    workers = max(1, min(4, int(getattr(args, "workers", 2) or 1))) if (can_parallel and total_frames >= 24) else 1
    print(f"[mv-renderer] 视频编码器: {vcodec} ({os.path.basename(enc_ffmpeg)}, preset={args.preset}, workers={workers})", file=sys.stderr)
    ff_cmd = [
        enc_ffmpeg, "-y", "-loglevel", "error",
        "-f", "rawvideo", "-vcodec", "rawvideo",
        "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(fps),
        "-i", "-",
        "-i", args.audio,
        "-t", f"{duration:.3f}",
        "-map", "0:v:0", "-map", "1:a:0",
        *v_enc_args,
        "-c:a", "aac", "-b:a", "256k", "-ar", "48000",
        "-movflags", "+faststart",
        "-shortest",
    ]
    if args.threads and args.threads > 0:
        ff_cmd += ["-threads", str(args.threads)]
    ff_cmd.append(args.out)

    proc = subprocess.Popen(ff_cmd, stdin=subprocess.PIPE, bufsize=W * H * 3)
    try:
        report_every = max(1, total_frames // 10)
        if workers > 1:
            # 滑动窗口多线程渲染（Pillow/NumPy 释放 GIL，最多预渲染 workers*2+1 帧，零内存膨胀 + 严格顺序写入）
            max_inflight = workers * 2 + 1
            pending = deque()
            next_submit = 0
            with ThreadPoolExecutor(max_workers=workers) as pool:
                while next_submit < total_frames and len(pending) < max_inflight:
                    pending.append((next_submit, pool.submit(render_at_frame, next_submit)))
                    next_submit += 1
                while pending:
                    f_idx, fut = pending.popleft()
                    frame = fut.result()
                    if next_submit < total_frames:
                        pending.append((next_submit, pool.submit(render_at_frame, next_submit)))
                        next_submit += 1
                    proc.stdin.write(memoryview(frame))
                    if (f_idx + 1) % report_every == 0 or f_idx + 1 == total_frames:
                        elapsed = time.time() - t0
                        pct = int(round((f_idx + 1) * 100.0 / total_frames))
                        speed = (f_idx + 1) / max(0.01, elapsed)
                        print(f"[mv-renderer] 渲染进度 {pct:3d}% ({f_idx + 1}/{total_frames} 帧, {speed:.1f} fps)", file=sys.stderr)
        else:
            for f_idx in range(total_frames):
                frame = render_at_frame(f_idx)
                proc.stdin.write(memoryview(frame))
                if (f_idx + 1) % report_every == 0 or f_idx + 1 == total_frames:
                    elapsed = time.time() - t0
                    pct = int(round((f_idx + 1) * 100.0 / total_frames))
                    speed = (f_idx + 1) / max(0.01, elapsed)
                    print(f"[mv-renderer] 渲染进度 {pct:3d}% ({f_idx + 1}/{total_frames} 帧, {speed:.1f} fps)", file=sys.stderr)
        proc.stdin.close()
        ret = proc.wait()
        if ret != 0:
            raise RuntimeError(f"ffmpeg exited with code {ret}")
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass
        raise
    finally:
        if sb_renderer is not None:
            sb_renderer.close()

    size_mb = os.path.getsize(args.out) / (1024 * 1024)
    print(f"[mv-renderer] 完成 -> {args.out} ({size_mb:.2f} MB, 总耗时 {time.time() - t0:.1f}s)", file=sys.stderr)


if __name__ == "__main__":
    main()
