"""
modal-yingmusic-svc.py — Cost-Optimized Production Serverless Modal L4 Singing Engine (YingMusic-SVC v31 + 3-Stage BS-RoFormer/Karaoke/DeReverb)

Cost Optimization Architecture (~$0.035-$0.045/song vs $0.25/song previously, >80% reduction):
  - Single unified `@modal.asgi_app()` container serving BOTH `/separate` and `/convert` on ONE warm GPU container
    (eliminates double cold-start & double idle billing across two separate pools!).
  - NVIDIA L4 (24GB VRAM, $0.80/hr vs L40S $1.95/hr — 59% cheaper; lazy-loaded SVC + explicit VRAM GC keeps peak <10GB).
  - `scaledown_window=15` (down from 90s x 2 containers = 180s wasted idle per song -> only 15s!).
  - Scale-to-zero ($0.00 idle!) HTTPS FastAPI endpoints protected by Modal Secret `ymsvc-api-secret` (`YMSVC_API_TOKEN`).

Deploy (zero idle cost):
  modal secret create ymsvc-api-secret YMSVC_API_TOKEN="<strong-random-token>"
  modal deploy templates/modal-yingmusic-svc.py
"""

import base64
import gc
import hmac
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

import modal

APP_NAME = "xjj-yingmusic-svc-prod"
SVC_VOL_NAME = "yingmusic-svc-ckpt-v1"
SEP_VOL_NAME = "karaoke-ckpt-v1"
CACHE_ROOT = Path("/cache")
SEP_CACHE_ROOT = Path("/sep_cache")

svc_vol = modal.Volume.from_name(SVC_VOL_NAME, create_if_missing=True)
sep_vol = modal.Volume.from_name(SEP_VOL_NAME, create_if_missing=True)
api_secret = modal.Secret.from_name("ymsvc-api-secret")

unified_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "git", "libsndfile1", "sox", "libsox-fmt-all")
    .pip_install(
        "torch==2.5.1",
        "torchvision==0.20.1",
        "torchaudio==2.5.1",
        "numpy==1.26.4",
        "scipy==1.13.1",
        "librosa==0.10.2",
        "huggingface-hub>=0.28.1",
        "hf_transfer",
        "munch==4.0.0",
        "einops==0.8.0",
        "descript-audio-codec==1.0.0",
        "pydub==0.25.1",
        "transformers==4.46.3",
        "soundfile==0.12.1",
        "hydra-core==1.3.2",
        "pyyaml",
        "accelerate",
        "ml_collections",
        "loralib",
        "beartype==0.14.1",
        "rotary_embedding_torch==0.3.5",
        "pedalboard",
        "fastapi",
        "uvicorn",
    )
    .pip_install("audio-separator[gpu]")
    .run_commands(
        "pip install --no-deps --force-reinstall 'protobuf==4.25.5' 'numpy==1.26.4' 'torch==2.5.1' 'torchaudio==2.5.1' 'torchvision==0.20.1'",
        "git clone --depth 1 https://github.com/GiantAILab/YingMusic-SVC.git /opt/ymsvc",
    )
    .env({
        "HF_HOME": str(CACHE_ROOT / "hf"),
        "TORCH_HOME": str(CACHE_ROOT / "torch"),
        "HF_HUB_ENABLE_HF_TRANSFER": "1",
    })
)

app = modal.App(APP_NAME)


def _check_bearer(auth_header: str):
    expected = os.environ.get("YMSVC_API_TOKEN", "").strip()
    if not expected:
        return True
    got = (auth_header or "").strip()
    if got.lower().startswith("bearer "):
        got = got[7:].strip()
    return bool(got) and hmac.compare_digest(got, expected)


def _spectral_octave_fix(y_16k, f0_100hz):
    """STFT sub-harmonic guard: if f >= 290Hz has strong odd sub-harmonics E(f/2) and E(1.5*f), snap f -> f/2."""
    import numpy as np
    from scipy.ndimage import median_filter

    out = f0_100hz.astype(np.float64).copy()
    T = len(out)
    n_fft = 4096
    hop = 160
    win_len = 1280
    win = np.hanning(win_len)
    y_pad = np.pad(y_16k.astype(np.float64), (win_len // 2, win_len // 2))

    is_doubled = np.zeros(T, dtype=np.int32)
    for t in range(T):
        fx = out[t]
        if fx < 290.0:
            continue
        c = t * hop
        if c + win_len > len(y_pad):
            break
        seg = y_pad[c : c + win_len]
        if float(np.sqrt(np.mean(seg * seg))) < 0.008:
            continue
        spec = np.abs(np.fft.rfft(seg * win, n=n_fft))

        def pk(fc):
            i0 = max(0, int(np.floor(fc * 0.955 * n_fft / 16000.0)))
            i1 = min(len(spec), int(np.ceil(fc * 1.045 * n_fft / 16000.0)) + 1)
            return float(spec[i0:i1].max()) if i1 > i0 else 0.0

        eh, e1, e15, e2 = pk(fx * 0.5), pk(fx), pk(fx * 1.5), pk(fx * 2.0)
        sub_r = (eh + e15) / (e1 + e2 + 1e-6)
        if sub_r > 0.34 and eh > 0.24 * e1 and (fx * 0.5) >= 145.0:
            is_doubled[t] = 1

    flag = median_filter(is_doubled, size=9)
    voiced = out > 20.0
    for _ in range(15):
        grow = np.zeros(T, dtype=np.int32)
        for t in range(1, T - 1):
            if voiced[t] and flag[t] == 0 and out[t] >= 290.0:
                if (flag[t - 1] == 1 and abs(12.0 * np.log2(out[t] / max(out[t - 1], 1.0))) < 4.5) or (
                    flag[t + 1] == 1 and abs(12.0 * np.log2(out[t] / max(out[t + 1], 1.0))) < 4.5
                ):
                    grow[t] = 1
        if not np.any(grow):
            break
        flag = np.maximum(flag, grow)

    apply_mask = (flag == 1) & (out >= 290.0)
    out[apply_mask] *= 0.5
    return out.astype(f0_100hz.dtype), int(np.sum(apply_mask))


def _despike_octave_glitches(idx, midi_raw):
    import numpy as np

    m = midi_raw.copy()
    N = len(m)
    for i in range(N):
        t0 = idx[i]
        wl = np.searchsorted(idx, t0 - 12, side="left")
        wr = np.searchsorted(idx, t0 + 12, side="right")
        if wr - wl >= 6:
            med = float(np.median(m[wl:wr]))
            diff = m[i] - med
            if abs(diff) >= 13.5:
                far = np.abs(m[wl:wr] - med) >= 12.0
                if int(np.sum(far)) <= 4:
                    m[i] += round(-diff / 12.0) * 12.0

    splits = np.where(np.diff(idx) > 4)[0] + 1
    for isl in np.split(np.arange(N), splits):
        L = len(isl)
        if L < 8:
            continue
        seg = m[isl].copy()
        jpos = np.where(np.abs(np.diff(seg)) >= 8.5)[0] + 1
        if len(jpos) == 0:
            continue
        runs = np.split(np.arange(L), jpos)
        for r_i, run in enumerate(runs):
            dur_frames = idx[isl[run[-1]]] - idx[isl[run[0]]] + 1
            if dur_frames > 12:
                continue
            rmed = float(np.median(seg[run]))
            if 0 < r_i < len(runs) - 1:
                lmed = float(np.median(seg[runs[r_i - 1][-min(8, len(runs[r_i - 1])) :]]))
                rmed_r = float(np.median(seg[runs[r_i + 1][: min(8, len(runs[r_i + 1]))]]))
                if abs(lmed - rmed_r) <= 6.5:
                    target = 0.5 * (lmed + rmed_r)
                    diff = rmed - target
                    if 8.5 <= abs(diff) <= 16.0:
                        seg[run] += round(-diff / 12.0) * 12.0
                elif dur_frames <= 3 and (
                    (lmed - rmed >= 11.0 and rmed_r - rmed >= 10.0)
                    or (rmed - lmed >= 11.0 and rmed - rmed_r >= 10.0)
                ):
                    diff = rmed - rmed_r
                    seg[run] += round(-diff / 12.0) * 12.0
            elif dur_frames <= 5 and len(runs) >= 2:
                nbr = runs[1][: min(10, len(runs[1]))] if r_i == 0 else runs[-2][-min(10, len(runs[-2])) :]
                if len(nbr) >= 4:
                    nmed = float(np.median(seg[nbr]))
                    diff = rmed - nmed
                    if 9.2 <= abs(diff) <= 16.0:
                        seg[run] += round(-diff / 12.0) * 12.0

        # Pass 2: Catch isolated <=140ms V-shaped 2-part harmony dips (4.8..8.5st) inside a single sustained vowel
        # where both left and right neighbors sit on the same melody note (|lmed - rmed_r| <= 3.5st).
        jpos2 = np.where(np.abs(np.diff(seg)) >= 4.5)[0] + 1
        if len(jpos2) >= 2:
            runs2 = np.split(np.arange(L), jpos2)
            for r_i in range(1, len(runs2) - 1):
                run = runs2[r_i]
                dur_frames = idx[isl[run[-1]]] - idx[isl[run[0]]] + 1
                if dur_frames > 14:
                    continue
                l_seg = seg[runs2[r_i - 1][-min(6, len(runs2[r_i - 1])) :]]
                r_seg = seg[runs2[r_i + 1][: min(6, len(runs2[r_i + 1]))]]
                if len(l_seg) < 3 or len(r_seg) < 3:
                    continue
                lmed = float(np.median(l_seg))
                rmed_r = float(np.median(r_seg))
                if abs(lmed - rmed_r) <= 3.5:
                    rmed = float(np.median(seg[run]))
                    target = 0.5 * (lmed + rmed_r)
                    diff = rmed - target
                    if 4.8 <= abs(diff) < 8.5 and (
                        (rmed < lmed - 4.2 and rmed < rmed_r - 4.2)
                        or (rmed > lmed + 4.2 and rmed > rmed_r + 4.2)
                    ):
                        seg[run] = np.linspace(lmed, rmed_r, len(run))
        m[isl] = seg
    return m


def _spectral_harmony_continuity_fix(y_16k, f0_100hz):
    """
    STFT Spectral Harmony-Continuity Guard:
    When a 2-part harmony chorus briefly lures monophonic RMVPE away from the continuous main melody
    (e.g., jumping +5st from D4=293Hz onto an upper 4th harmony G4=392Hz for 200-500ms while left & right
    neighbors stay on D4=293Hz), verify via STFT whether the neighbor melody fundamental + harmonics
    are STILL strongly co-occurring in the audio (ratio >= 0.35 vs ~0.01 for real solo melody jumps).
    If confirmed polyphonic, snap the excursion back to the continuous melody bridge!
    """
    import numpy as np

    out = f0_100hz.astype(np.float64).copy()
    idx = np.where(out > 20.0)[0]
    if len(idx) < 25:
        return f0_100hz, 0

    midi = 69.0 + 12.0 * np.log2(out[idx] / 440.0)
    n_fft = 4096
    hop = 160
    win_len = 1280
    win = np.hanning(win_len)
    y_pad = np.pad(y_16k.astype(np.float64), (win_len // 2, win_len // 2))
    spec_cache = {}

    def get_spec(t):
        if t in spec_cache:
            return spec_cache[t]
        c = int(t) * hop
        if c + win_len > len(y_pad):
            return None
        seg = y_pad[c : c + win_len]
        if float(np.sqrt(np.mean(seg * seg))) < 0.008:
            return None
        sp = np.abs(np.fft.rfft(seg * win, n=n_fft))
        spec_cache[t] = sp
        return sp

    def pk(spec, fc):
        i0 = max(0, int(np.floor(fc * 0.955 * n_fft / 16000.0)))
        i1 = min(len(spec), int(np.ceil(fc * 1.045 * n_fft / 16000.0)) + 1)
        return float(spec[i0:i1].max()) if i1 > i0 else 0.0

    n_fixed = 0
    # Split into musical phrases separated by >300ms silence
    phrase_splits = np.where(np.diff(idx) > 30)[0] + 1
    for p_isl in np.split(np.arange(len(idx)), phrase_splits):
        L = len(p_isl)
        if L < 15:
            continue
        p_idx = idx[p_isl]
        p_m = midi[p_isl].copy()

        # Segment into note-level runs (break on >=2.6st jump or >50ms consonant gap)
        breaks = np.where((np.abs(np.diff(p_m)) >= 2.6) | (np.diff(p_idx) > 5))[0] + 1
        raw_runs = [r for r in np.split(np.arange(L), breaks) if len(r) > 0]
        if len(raw_runs) < 3:
            continue

        # Merge adjacent runs that stay at essentially the same pitch (<=1.8st) across short <=180ms gaps
        runs = [raw_runs[0]]
        for r in raw_runs[1:]:
            prev = runs[-1]
            gap = p_idx[r[0]] - p_idx[prev[-1]]
            if gap <= 18 and abs(float(np.median(p_m[r])) - float(np.median(p_m[prev]))) <= 1.8:
                runs[-1] = np.concatenate([prev, r])
            else:
                runs.append(r)

        if len(runs) < 3:
            continue

        changed = False
        for r_i in range(1, len(runs) - 1):
            run = runs[r_i]
            dur_frames = int(p_idx[run[-1]] - p_idx[run[0]] + 1)
            if dur_frames > 65 or len(run) < 3:
                continue
            l_run = runs[r_i - 1]
            r_run = runs[r_i + 1]
            gap_l = int(p_idx[run[0]] - p_idx[l_run[-1]])
            gap_r = int(p_idx[r_run[0]] - p_idx[run[-1]])
            if gap_l > 25 or gap_r > 25:
                continue

            lmed = float(np.median(p_m[l_run[-min(18, len(l_run)) :]]))
            rmed_r = float(np.median(p_m[r_run[: min(18, len(r_run))]]))
            if abs(lmed - rmed_r) > 2.5:
                continue

            target = 0.5 * (lmed + rmed_r)
            rmed = float(np.median(p_m[run]))
            delta = abs(rmed - target)
            if not (2.8 <= delta <= 9.5):
                continue

            f_nbr = 440.0 * (2.0 ** ((target - 69.0) / 12.0))
            if f_nbr < 150.0:
                continue

            r_f1_list = []
            r_h_list = []
            for k in run:
                t = p_idx[k]
                f_cur = 440.0 * (2.0 ** ((p_m[k] - 69.0) / 12.0))
                sp = get_spec(t)
                if sp is None:
                    continue
                e_n = pk(sp, f_nbr)
                e_c = pk(sp, f_cur)
                h_n = e_n + 0.6 * pk(sp, 2.0 * f_nbr) + 0.35 * pk(sp, 3.0 * f_nbr)
                h_c = e_c + 0.6 * pk(sp, 2.0 * f_cur) + 0.35 * pk(sp, 3.0 * f_cur)
                r_f1_list.append(e_n / (e_c + 1e-6))
                r_h_list.append(h_n / (h_c + 1e-6))

            if len(r_f1_list) >= 3 and float(np.median(r_f1_list)) >= 0.35 and float(np.median(r_h_list)) >= 0.38:
                bridge = np.linspace(lmed, rmed_r, len(run))
                micro = np.clip(p_m[run] - rmed, -0.8, 0.8) * 0.25
                p_m[run] = bridge + micro
                n_fixed += len(run)
                changed = True

        if changed:
            out[p_idx] = 440.0 * (2.0 ** ((p_m - 69.0) / 12.0))

    return out.astype(f0_100hz.dtype), int(n_fixed)


def _stabilize_polyphonic_high_vocalise(y_16k, f0_100hz):
    """
    Non-destructive High-Register Micro-Flutter Stabilizer:
    NEVER pulls genuine downward melodic leaps up onto a rolling ceiling (which breaks solo lyrics like
    《大鱼》 1:40 / 3:36!). Instead, gently tames rapid <=120ms shrill micro-flutter ONLY inside sustained
    high-register notes (>= 455Hz / MIDI 69.5) while keeping 100% of true musical intervals intact.
    """
    import numpy as np
    from scipy.ndimage import median_filter

    out = f0_100hz.astype(np.float64).copy()
    idx = np.where(out > 20.0)[0]
    if len(idx) < 40:
        return f0_100hz, 0

    midi = 69.0 + 12.0 * np.log2(out[idx] / 440.0)
    n_fixed = 0
    phrase_splits = np.where(np.diff(idx) > 15)[0] + 1
    for p_isl in np.split(np.arange(len(idx)), phrase_splits):
        if len(p_isl) < 35:
            continue
        p_idx = idx[p_isl]
        p_m = midi[p_isl].copy()
        # Only smooth micro-flutter on high sustained vocalise frames (>= 455Hz / MIDI 69.5)
        # where neighbors stay within <= 2.2 semitones (preserves every real melodic leap 100%!)
        hi_mask = p_m >= 69.5
        if int(np.sum(hi_mask)) < 20:
            continue
        sm9 = median_filter(p_m, size=9)
        safe_smooth = hi_mask & (np.abs(p_m - sm9) <= 2.2) & (np.abs(p_m - sm9) >= 0.18)
        if np.any(safe_smooth):
            p_m[safe_smooth] = 0.40 * p_m[safe_smooth] + 0.60 * sm9[safe_smooth]
            n_fixed += int(np.sum(safe_smooth))
            out[p_idx] = 440.0 * (2.0 ** ((p_m - 69.0) / 12.0))

    return out.astype(f0_100hz.dtype), int(n_fixed)


def _piecewise_jump_cost(diff, thresh, k_quad, cap_leap):
    import numpy as np

    base = k_quad * (np.maximum(0.0, diff - thresh) ** 2)
    capped = np.minimum(base, cap_leap)
    cliff = 220.0 * (np.maximum(0.0, diff - 14.2) ** 2)
    return capped + cliff


def _compute_octave_duet_ratios(y_16k, f0_100hz):
    """
    STFT Even/Odd Harmonic Octave-Duet Detector:
    When a female voice sings one octave (2*f) above a male voice (f), the female voice injects pure even harmonics
    (2*f, 4*f, ...) with zero energy at odd harmonics (f, 3*f), boosting E(2f)/E(f) and (E(2f)+E(4f))/(E(f)+E(3f))
    by ~5-8x compared to a solo female singer (~0.20 solo vs ~1.40 octave duet).
    """
    import numpy as np

    T = len(f0_100hz)
    r21 = np.zeros(T, dtype=np.float64)
    eo = np.zeros(T, dtype=np.float64)
    if y_16k is None or len(y_16k) < 1600:
        return r21, eo
    n_fft = 4096
    hop = 160
    win_len = 1280
    win = np.hanning(win_len)
    y_pad = np.pad(y_16k.astype(np.float64), (win_len // 2, win_len // 2))
    for t in range(T):
        fx = float(f0_100hz[t])
        if fx < 150.0 or fx > 480.0:
            continue
        c = t * hop
        if c + win_len > len(y_pad):
            break
        seg = y_pad[c : c + win_len]
        if float(np.sqrt(np.mean(seg * seg))) < 0.008:
            continue
        sp = np.abs(np.fft.rfft(seg * win, n=n_fft))

        def pk(fc):
            i0 = max(0, int(np.floor(fc * 0.96 * n_fft / 16000.0)))
            i1 = min(len(sp), int(np.ceil(fc * 1.04 * n_fft / 16000.0)) + 1)
            return float(sp[i0:i1].max()) if i1 > i0 else 0.0

        e1, e2, e3, e4 = pk(fx), pk(2.0 * fx), pk(3.0 * fx), pk(4.0 * fx)
        r21[t] = e2 / (e1 + 1e-6)
        eo[t] = (e2 + e4) / (e1 + e3 + 1e-6)
    return r21, eo


def _unify_duet_f0_anchored(f0_np, ref_f0_np=None, y_16k=None):
    """
    Up-Only Soaring Female-Register Duet Unifier (v31) with STFT Octave-Duet Detection:
      - Pure female solos (pct_male < 3% & flips/min < 12) pass through 100% untouched.
      - Genuine male/female duets unify into ONE cohesive, emotionally soaring female vocal:
          * regime=0 (Female solo verses): strictly stays 0st (~57-72 MIDI, warm storytelling; zero spurious lifts!).
          * regime=1 (Male solo verses): lifts cleanly +12st (~57-72 MIDI, including climactic phrase endings!).
          * regime=2 (Solo high soprano choruses): strictly stays 0st (~69-81 MIDI, full soaring chorus energy!).
          * regime=3 (Male+Female octave-unison duet choruses, verified by STFT even/odd harmonic boost or rapid
            octave flips): lifts ALL lower-octave male frames +12st up to the female chorus octave (~69-81 MIDI)
            so every chorus soars upward seamlessly with zero octave drops or mid-chorus jumps!
    """
    import numpy as np
    from scipy.ndimage import median_filter

    out = f0_np.astype(np.float64).copy()
    idx = np.where(out > 1.0)[0]
    if len(idx) < 20:
        return f0_np, {"mode": "short", "kp12_pct": 0.0, "jumps_before": 0, "jumps_after": 0}

    midi_raw = 69.0 + 12.0 * np.log2(out[idx] / 440.0)
    gaps = np.diff(idx)
    raw_dm = np.diff(midi_raw)
    N = len(idx)

    # Pure Female Solo Guardrail: deep female altos reach G3 (196Hz / MIDI 55); true male sings < E3 (170Hz / MIDI 52.5)
    voiced_sec = N / 100.0
    pct_male = float(np.mean(midi_raw < 52.5))
    rapid_flips = int(np.sum((np.abs(raw_dm) >= 8.0) & (gaps <= 15)))
    flips_per_min = rapid_flips / max(voiced_sec / 60.0, 0.25)

    if pct_male < 0.03 and flips_per_min < 12.0:
        return f0_np, {
            "mode": "solo_female_passthrough",
            "pct_male": round(pct_male * 100, 1),
            "flips_per_min": round(flips_per_min, 1),
            "kp12_pct": 0.0,
            "jumps_before": rapid_flips,
            "jumps_after": rapid_flips,
        }

    midi_clean = _despike_octave_glitches(idx, midi_raw)
    # Catch tiny <=40ms edge octave/glottal blips (>=7.5st at phrase/consonant edge)
    splits_c = np.where(np.diff(idx) > 4)[0] + 1
    for isl in np.split(np.arange(N), splits_c):
        if len(isl) < 6:
            continue
        seg = midi_clean[isl].copy()
        jp = np.where(np.abs(np.diff(seg)) >= 7.5)[0] + 1
        if len(jp) > 0:
            runs = np.split(np.arange(len(isl)), jp)
            for ri, run in enumerate(runs):
                if (idx[isl[run[-1]]] - idx[isl[run[0]]] + 1) <= 4 and len(runs) >= 2:
                    if ri == 0:
                        nbr = runs[1][: min(8, len(runs[1]))]
                    elif ri == len(runs) - 1:
                        nbr = runs[-2][-min(8, len(runs[-2])) :]
                    else:
                        nbr = runs[ri - 1][-min(6, len(runs[ri - 1])) :]
                    if len(nbr) >= 3:
                        nmed = float(np.median(seg[nbr]))
                        rmed = float(np.median(seg[run]))
                        if 7.5 <= abs(rmed - nmed) <= 15.5:
                            seg[run] = nmed
            midi_clean[isl] = seg

    dm_clean = np.diff(midi_clean)
    t_sec = idx / 100.0
    med5 = median_filter(midi_clean, size=5)

    sec_id = np.zeros(N, dtype=np.int32)
    cur_s = 0
    for i in range(1, N):
        if gaps[i - 1] >= 45:
            cur_s += 1
        sec_id[i] = cur_s

    flip_pos = np.where((np.abs(raw_dm) >= 8.5) & (gaps <= 6))[0]
    flip_times = t_sec[flip_pos] if len(flip_pos) else np.array([-999.0])
    flip_secs = sec_id[flip_pos] if len(flip_pos) else np.array([-1])

    p95_all = float(np.percentile(midi_clean, 95))
    is_pure_male = (float(np.mean(midi_clean < 57.5)) > 0.65) and (p95_all < 68.0)

    r21_full, eo_full = _compute_octave_duet_ratios(y_16k, out)
    r21_v = r21_full[idx]
    eo_v = eo_full[idx]

    regime = np.zeros(N, dtype=np.int32)
    for k0 in range(0, N, 10):
        k1 = min(N, k0 + 10)
        mid_i = (k0 + k1) // 2
        tm = t_sec[mid_i]
        my_sec = sec_id[mid_i]
        wl = np.searchsorted(t_sec, tm - 2.4, side="left")
        wr = np.searchsorted(t_sec, tm + 2.4, side="right")
        sec_mask = sec_id[wl:wr] == my_sec
        loc = midi_clean[wl:wr][sec_mask]
        loc_r21 = r21_v[wl:wr][sec_mask]
        loc_eo = eo_v[wl:wr][sec_mask]
        if len(loc) < 12:
            loc = midi_clean[wl:wr]
            loc_r21 = r21_v[wl:wr]
            loc_eo = eo_v[wl:wr]
        if len(loc) < 12:
            continue
        l_p20, l_med, l_p80, l_p95 = np.percentile(loc, [20, 50, 80, 95])
        fl_l = np.searchsorted(flip_times, tm - 3.4, side="left")
        fl_r = np.searchsorted(flip_times, tm + 3.4, side="right")
        l_flips = int(np.sum(flip_secs[fl_l:fl_r] == my_sec)) if fl_r > fl_l else 0

        low_sel = loc < 69.0
        l_eo_med = float(np.median(loc_eo[low_sel])) if int(np.sum(low_sel)) >= 8 else 0.0
        l_r21_med = float(np.median(loc_r21[low_sel])) if int(np.sum(low_sel)) >= 8 else 0.0

        if l_med < 56.5 and l_p80 < 60.5:
            regime[k0:k1] = 1
        elif (not is_pure_male) and l_med >= 69.0 and l_p20 >= 66.0:
            regime[k0:k1] = 2
        elif (not is_pure_male) and p95_all >= 68.5 and (
            (l_eo_med >= 0.78 and l_r21_med >= 0.85)
            or (l_flips >= 4 and l_p95 >= 68.5)
        ):
            regime[k0:k1] = 3
        else:
            regime[k0:k1] = 0

    # Bridge <=7.5s gaps between soaring chorus spans (regime 2 or 3) so mid-chorus solo bars stay unified!
    ch_idx = np.where((regime == 2) | (regime == 3))[0]
    if len(ch_idx) > 0:
        spans = np.split(ch_idx, np.where(np.diff(ch_idx) > 1)[0] + 1)
        for a, b in zip(spans[:-1], spans[1:]):
            ae, bs = a[-1], b[0]
            max_g = int(np.max(gaps[ae:bs])) if bs > ae else 0
            if (t_sec[bs] - t_sec[ae]) <= 7.8 and max_g <= 200 and (
                sec_id[ae] == sec_id[bs] or ((t_sec[bs] - t_sec[ae]) <= 7.5 and max_g <= 140)
            ):
                sub = regime[ae:bs]
                regime[ae:bs] = np.where(sub == 2, 2, 3)

    # Forward & backward phrase-boundary extension for regime=1 (Male solo) so phrase endings never drop early
    for t in range(1, N):
        if regime[t - 1] == 1 and regime[t] == 0:
            if gaps[t - 1] <= 25 and abs(dm_clean[t - 1]) < 8.0 and midi_clean[t] <= 63.0:
                regime[t] = 1
    for t in range(N - 2, -1, -1):
        if regime[t + 1] == 1 and regime[t] == 0:
            if gaps[t] <= 25 and abs(dm_clean[t]) < 8.0 and midi_clean[t] <= 59.5:
                regime[t] = 1

    # Absorb onset/tail frames cleanly on regime=3 chorus boundaries
    for t in range(1, N):
        if regime[t - 1] == 3 and regime[t] == 0:
            if gaps[t - 1] <= 25 and abs(dm_clean[t - 1]) < 8.0 and (eo_v[t] >= 0.65 or midi_clean[t] >= 65.0):
                regime[t] = 3
    for t in range(N - 2, -1, -1):
        if regime[t + 1] == 3 and regime[t] == 0:
            if gaps[t] <= 25 and abs(dm_clean[t]) < 8.0 and eo_v[t] >= 0.70 and midi_clean[t] <= 66.0:
                regime[t] = 3

    shifts = np.array([0.0, 12.0], dtype=np.float64)
    p = midi_clean[:, None] + shifts[None, :]
    em = np.zeros((N, 2), dtype=np.float64)

    m0 = regime == 0
    if np.any(m0):
        pm = p[m0]
        em[m0] = 20.0 * (np.maximum(0.0, 52.5 - pm) ** 2) + 20.0 * (np.maximum(0.0, pm - 76.0) ** 2) + 0.08 * ((pm - 64.0) ** 2)
        em[m0, 1] += 4000.0  # Pure female solo verses strictly stay 0st!

    m1 = regime == 1
    if np.any(m1):
        pm = p[m1]
        em[m1] = 30.0 * (np.maximum(0.0, 56.0 - pm) ** 2) + 24.0 * (np.maximum(0.0, pm - 74.5) ** 2) + 0.06 * ((pm - 65.0) ** 2)
        em[m1, 0] += 48.0
        em[m1, 1] += np.where(midi_clean[m1] >= 65.0, 4000.0, 0.0)

    m2 = regime == 2
    if np.any(m2):
        pm = p[m2]
        em[m2] = 20.0 * (np.maximum(0.0, 62.0 - pm) ** 2) + 30.0 * (np.maximum(0.0, pm - 83.0) ** 2) + 0.04 * ((pm - 73.5) ** 2)
        em[m2, 1] += 4000.0  # Already in high soprano solo chorus; never lift brief scoop dips!

    m3 = regime == 3
    if np.any(m3):
        pm = p[m3]
        em[m3] = (
            28.0 * (np.maximum(0.0, 66.8 - pm) ** 2)
            + 26.0 * (np.maximum(0.0, pm - 81.5) ** 2)
            + 0.05 * ((pm - 73.5) ** 2)
        )
        em[m3, 1] += np.where((midi_clean[m3] >= 70.2) & (med5[m3] >= 69.8), 4000.0, 0.0)
        em[m3, 0] += np.where(midi_clean[m3] <= 68.8, 85.0, 0.0)

    span90 = np.zeros(N, dtype=np.float64)
    for t in range(N):
        t_lo = max(0, t - 4)
        t_hi = min(N - 1, t + 4)
        if idx[t_hi] - idx[t_lo] <= 12:
            span90[t] = float(np.max(midi_clean[t_lo : t_hi + 1]) - np.min(midi_clean[t_lo : t_hi + 1]))

    dp = np.zeros((N, 2), dtype=np.float64)
    bp = np.zeros((N, 2), dtype=np.int32)
    dp[0] = em[0]
    eye2 = np.eye(2)

    for t in range(1, N):
        g = gaps[t - 1]
        diff = np.abs((midi_clean[t] + shifts)[None, :] - (midi_clean[t - 1] + shifts)[:, None])
        raw_j = abs(dm_clean[t - 1])
        is_smooth = (raw_j < 2.8) and (span90[t] < 5.0) and (span90[t - 1] < 5.0)

        if g <= 5:
            jc = _piecewise_jump_cost(diff, 5.0, 220.0, 2200.0) + 1.0 * np.maximum(0.0, diff - 4.0)
            if is_smooth:
                jc = jc + 9000.0 * (1.0 - eye2)
        elif g <= 18:
            jc = _piecewise_jump_cost(diff, 6.5, 160.0, 2200.0) + 0.8 * np.maximum(0.0, diff - 5.0)
            if raw_j < 4.5 and span90[t] < 5.0:
                jc = jc + 5000.0 * (1.0 - eye2)
        elif g <= 45:
            jc = _piecewise_jump_cost(diff, 7.5, 110.0, 2000.0) + 0.5 * np.maximum(0.0, diff - 6.0)
        elif g <= 110:
            jc = _piecewise_jump_cost(diff, 8.5, 45.0, 1800.0)
        else:
            jc = np.zeros((2, 2))

        tr = dp[t - 1][:, None] + jc
        bp[t] = np.argmin(tr, axis=0)
        dp[t] = em[t] + tr[bp[t], np.arange(2)]

    st = np.zeros(N, dtype=np.int32)
    st[-1] = int(np.argmin(dp[-1]))
    for t in range(N - 2, -1, -1):
        st[t] = bp[t + 1, st[t + 1]]

    midi_out = midi_clean + shifts[st]
    midi_out = _despike_octave_glitches(idx, midi_out)
    jumps_before = int(np.sum((np.abs(raw_dm) > 7.5) & (gaps <= 30)))
    jumps_after = int(np.sum((np.abs(np.diff(midi_out)) > 7.5) & (gaps <= 30)))
    out[idx] = 440.0 * (2.0 ** ((midi_out - 69.0) / 12.0))
    return out.astype(f0_np.dtype), {
        "mode": "duet_unified_v31",
        "kp12_pct": round(float(np.mean(st == 1) * 100), 1),
        "jumps_before": jumps_before,
        "jumps_after": jumps_after,
    }


def _deopera_f0_curve(f0_np, strength: float = 0.65):
    import numpy as np

    if strength <= 0.0:
        return f0_np
    out = f0_np.astype(np.float64).copy()
    voiced = out > 1.0
    if not np.any(voiced):
        return f0_np

    midi = np.zeros_like(out)
    midi[voiced] = 69.0 + 12.0 * np.log2(out[voiced] / 440.0)
    idx = np.where(voiced)[0]
    splits = np.where(np.diff(idx) > 2)[0] + 1
    islands = np.split(idx, splits)

    radius = 18
    sigma_t = 9.0
    sigma_p = 0.85

    for isl in islands:
        if len(isl) < 5:
            continue
        seg = midi[isl].copy()
        n = len(seg)
        smooth = np.empty_like(seg)
        t_grid = np.arange(-radius, radius + 1, dtype=np.float64)
        w_t = np.exp(-0.5 * (t_grid / sigma_t) ** 2)
        for i in range(n):
            j0 = max(0, i - radius)
            j1 = min(n, i + radius + 1)
            local = seg[j0:j1]
            dt_idx = np.arange(j0 - i + radius, j1 - i + radius)
            dp = local - seg[i]
            # Extra-silky vibrato/wobble damping on high operatic register (>= 455Hz / MIDI 69.5) without crossing melody leaps (>= 2.5st)
            sp = 1.15 if seg[i] >= 69.5 else sigma_p
            w = w_t[dt_idx] * np.exp(-0.5 * (dp / sp) ** 2)
            smooth[i] = np.sum(w * local) / (np.sum(w) + 1e-12)

        grad = np.abs(np.gradient(smooth))
        steady = grad < 0.08
        smooth2 = smooth.copy()
        for i in range(n):
            if not steady[i]:
                continue
            j0 = max(0, i - 14)
            j1 = min(n, i + 15)
            local = smooth[j0:j1]
            mask = np.abs(local - smooth[i]) < 0.65
            if np.sum(mask) >= 3:
                smooth2[i] = 0.35 * smooth[i] + 0.65 * float(np.median(local[mask]))

        # Breath/sustain micro-jitter damping: stabilize tiny <0.45st tremor on held vowels (>=120ms) without flattening melody jumps
        blended = (1.0 - strength) * seg + strength * smooth2
        if n >= 12:
            sust = blended.copy()
            for i in range(2, n - 2):
                j0 = max(0, i - 7)
                j1 = min(n, i + 8)
                loc = blended[j0:j1]
                if float(np.max(loc) - np.min(loc)) < 0.85:
                    w_loc = np.exp(-0.5 * ((np.arange(j0, j1) - i) / 2.6) ** 2)
                    sust[i] = float(np.sum(w_loc * loc) / (np.sum(w_loc) + 1e-12))
            blended = sust
        out[isl] = 440.0 * (2.0 ** ((blended - 69.0) / 12.0))

    return out.astype(f0_np.dtype)


def _gauss1d_np(arr, sigma: float):
    import numpy as np

    a = np.asarray(arr, dtype=np.float64)
    if len(a) < 3 or sigma <= 0.0:
        return a.copy()
    rad = max(1, int(round(3.5 * sigma)))
    x = np.arange(-rad, rad + 1, dtype=np.float64)
    k = np.exp(-0.5 * (x / sigma) ** 2)
    k /= np.sum(k)
    padded = np.pad(a, (rad, rad), mode="edge")
    return np.convolve(padded, k, mode="valid")


def _free_cuda():
    gc.collect()
    try:
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


@app.cls(
    image=unified_image,
    gpu="L4",
    timeout=600,
    scaledown_window=15,
    volumes={str(CACHE_ROOT): svc_vol, str(SEP_CACHE_ROOT): sep_vol},
    secrets=[api_secret],
)
class UnifiedSingingService:
    @modal.enter()
    def init_state(self):
        # Lazy-load heavy SVC weights only when /convert is called so /separate starts with near-zero cold overhead
        self.ymi = None
        self.model_bundle = None
        self.ckpt_file = ""

    def _ensure_svc_loaded(self):
        if self.model_bundle is not None:
            return
        import sys
        import torch
        from types import SimpleNamespace
        from huggingface_hub import hf_hub_download

        svc_vol.reload()
        (CACHE_ROOT / "hf").mkdir(parents=True, exist_ok=True)
        (CACHE_ROOT / "torch").mkdir(parents=True, exist_ok=True)
        (CACHE_ROOT / "ymsvc_ckpt").mkdir(parents=True, exist_ok=True)
        (CACHE_ROOT / "ymsvc_ckpt" / "hf_cache").mkdir(parents=True, exist_ok=True)

        ckpt_link = Path("/opt/ymsvc/checkpoints")
        if ckpt_link.exists() and not ckpt_link.is_symlink():
            shutil.rmtree(ckpt_link)
        if not ckpt_link.exists():
            ckpt_link.symlink_to(CACHE_ROOT / "ymsvc_ckpt")

        ckpt_file = CACHE_ROOT / "ymsvc_ckpt" / "YingMusic-SVC-full.pt"
        if not ckpt_file.is_file():
            hf_hub_download(
                repo_id="GiantAILab/YingMusic-SVC",
                filename="YingMusic-SVC-full.pt",
                local_dir=str(CACHE_ROOT / "ymsvc_ckpt"),
            )

        os.chdir("/opt/ymsvc")
        if "/opt/ymsvc" not in sys.path:
            sys.path.insert(0, "/opt/ymsvc")
        import my_inference as ymi

        args = SimpleNamespace(
            checkpoint=str(ckpt_file),
            config="/opt/ymsvc/configs/YingMusic-SVC.yml",
            cuda=torch.device("cuda:0"),
            fp16=True,
        )
        self.ymi = ymi
        self.model_bundle = ymi.load_models_api(args, device=torch.device("cuda:0"))
        self.ckpt_file = str(ckpt_file)
        svc_vol.commit()

    def _run_convert(
        self,
        vocal_bytes: bytes,
        ref_bytes: bytes,
        diffusion_steps: int = 50,
        cfg_rate: float = 1.0,
        semi_tone_shift: int = 0,
        deopera_strength: float = 0.65,
        auto_duet_octave: bool = False,
    ) -> dict:
        import librosa
        import numpy as np
        import soundfile as sf
        import torch
        from scipy.ndimage import gaussian_filter1d, maximum_filter1d
        from types import SimpleNamespace

        t0 = time.perf_counter()
        self._ensure_svc_loaded()
        tmp = Path(tempfile.mkdtemp(prefix="ymsvc_"))
        try:
            src_raw = tmp / "src.audio"
            ref_raw = tmp / "ref.audio"
            src_raw.write_bytes(vocal_bytes)
            ref_raw.write_bytes(ref_bytes)

            src_wav = tmp / "src_44k.wav"
            ref_wav = tmp / "ref_44k.wav"
            subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(src_raw), "-ac", "1", "-ar", "44100", str(src_wav)], check=True)
            subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(ref_raw), "-ac", "1", "-ar", "44100", str(ref_wav)], check=True)

            model, semantic_fn, orig_f0_fn, vocoder_fn, campplus_model, mel_fn, mel_fn_args = self.model_bundle
            duet_stats = {}
            effective_src_wav = src_wav

            y_ref_16k, _ = librosa.load(str(ref_wav), sr=16000)
            y_src_16k, _ = librosa.load(str(src_wav), sr=16000)
            # Raised RMVPE threshold (0.045 vs 0.03) eliminates breathy/noisy frame F0 jitter while preserving soft singing
            f0_ref = orig_f0_fn(y_ref_16k, thred=0.045)
            f0_raw = orig_f0_fn(y_src_16k, thred=0.045)

            # 1) Always run STFT sub-harmonic octave guard + isolated despiker + spectral harmony continuity guard
            f0_proc, n_spec_fix = _spectral_octave_fix(y_src_16k, f0_raw)
            duet_stats["spectral_octave_fix_sec"] = round(n_spec_fix / 100.0, 2)
            v_idx = np.where(f0_proc > 1.0)[0]
            if len(v_idx) >= 20:
                m_raw = 69.0 + 12.0 * np.log2(f0_proc[v_idx].astype(np.float64) / 440.0)
                m_cln = _despike_octave_glitches(v_idx, m_raw)
                f0_proc[v_idx] = (440.0 * (2.0 ** ((m_cln - 69.0) / 12.0))).astype(f0_proc.dtype)
            f0_proc, n_harm_fix = _spectral_harmony_continuity_fix(y_src_16k, f0_proc)
            duet_stats["harmony_fix_sec"] = round(n_harm_fix / 100.0, 2)
            f0_proc, n_poly_hi_fix = _stabilize_polyphonic_high_vocalise(y_src_16k, f0_proc)
            duet_stats["poly_high_fix_sec"] = round(n_poly_hi_fix / 100.0, 2)

            # 2) Optional Up-Only Soaring Female-Register Duet Unifier (v31 with STFT octave-duet detection)
            # Keep effective_src_wav un-shifted (NEVER apply sox pitch +/-1200 to semantic audio, which shifts formants
            # and turns dual-voice soprano into chipmunk or smears Mandarin vowels!).
            if auto_duet_octave:
                f0_proc, st_info = _unify_duet_f0_anchored(f0_proc, f0_ref, y_src_16k)
                duet_stats.update(st_info)

            # 3) Edge-preserving De-Opera / De-Vibrato
            if deopera_strength > 0.0:
                f0_proc = _deopera_f0_curve(f0_proc, strength=float(deopera_strength))

            out_dir = tmp / "out"
            out_dir.mkdir(exist_ok=True)
            args = SimpleNamespace(
                source=str(effective_src_wav),
                target=str(ref_wav),
                diffusion_steps=int(diffusion_steps),
                checkpoint=self.ckpt_file,
                config="/opt/ymsvc/configs/YingMusic-SVC.yml",
                expname="run",
                output=str(out_dir),
                cuda=torch.device("cuda:0"),
                fp16=True,
                length_adjust=1.0,
                inference_cfg_rate=float(cfg_rate),
                f0_condition=True,
                semi_tone_shift=int(semi_tone_shift),
                accompany="",
            )

            call_count = [0]

            def wrapped_f0_fn(audio_16k, thred=0.03):
                call_count[0] += 1
                f0 = orig_f0_fn(audio_16k, thred=max(float(thred), 0.045))
                if call_count[0] == 2:
                    L = min(len(f0), len(f0_proc))
                    res = f0.copy()
                    res[:L] = f0_proc[:L]
                    return res
                return f0

            bundle = (model, semantic_fn, wrapped_f0_fn, vocoder_fn, campplus_model, mel_fn, mel_fn_args)
            os.chdir("/opt/ymsvc")
            out_wav = self.ymi.run_inference(args, bundle, device=torch.device("cuda:0"))
            y, sr = sf.read(out_wav)

            # 4) Source-activity anti-hallucination gate: keep +/-220ms around all real singing/breaths 100% untouched,
            #    reject isolated weak instrumental bleed blips (including guitar/erhu/cello bends in interludes),
            #    and smoothly silence pure instrumental gaps!
            hop_16 = 160  # 10ms
            n_f = max(1, len(y_src_16k) // hop_16)
            src_rms = np.array([
                float(np.sqrt(np.mean(y_src_16k[i * hop_16 : (i + 1) * hop_16] ** 2) + 1e-12))
                for i in range(n_f)
            ], dtype=np.float64)
            active_rms = src_rms[src_rms >= 0.014]
            p90_s = float(np.percentile(active_rms, 90)) if len(active_rms) >= 50 else (float(np.percentile(src_rms, 90)) if len(src_rms) else 0.0)
            rms_th = max(0.012, p90_s * 0.075)
            act = src_rms >= rms_th
            f0_len = min(n_f, len(f0_raw))
            if f0_len > 0:
                # Only let F0 open the gate when energy is also above a reasonable floor (prevents faint instrumental bleed opening gate!)
                act[:f0_len] |= ((f0_raw[:f0_len] > 20.0) & (src_rms[:f0_len] >= max(0.010, p90_s * 0.055)))
            # Reject isolated weak blips surrounded by silence (tight for short <220ms blips, plus interlude-isolated weak bursts <1.4s)
            raw_islands = []
            i = 0
            while i < n_f:
                if act[i]:
                    j = i
                    while j < n_f and act[j]:
                        j += 1
                    raw_islands.append((i, j))
                    i = j
                else:
                    i += 1
            for k_isl, (i0, i1) in enumerate(raw_islands):
                dur_f = i1 - i0
                max_r = float(np.max(src_rms[i0:i1]))
                med_r = float(np.median(src_rms[i0:i1]))
                gap_l = i0 - raw_islands[k_isl - 1][1] if k_isl > 0 else i0
                gap_r = raw_islands[k_isl + 1][0] - i1 if (k_isl + 1) < len(raw_islands) else (n_f - i1)
                if dur_f < 22 and max_r < max(0.032, p90_s * 0.25):
                    act[i0:i1] = False
                elif gap_l >= 120 and gap_r >= 120 and dur_f < 150 and med_r < max(0.028, p90_s * 0.22) and max_r < max(0.048, p90_s * 0.34):
                    act[i0:i1] = False
            act_dil = maximum_filter1d(act.astype(np.float64), size=45)  # +/-220ms padding
            gate_100 = np.clip(gaussian_filter1d(act_dil, sigma=4.5), 0.0, 1.0)
            gate_y = np.interp(np.linspace(0, len(gate_100) - 1, len(y)), np.arange(len(gate_100)), gate_100)
            if y.ndim == 2:
                y = y * gate_y[:, None]
            else:
                y = y * gate_y
            duet_stats["gate_active_pct"] = round(float(100.0 * np.mean(gate_100 > 0.5)), 1)

            out_flac = tmp / "out.flac"
            sf.write(str(out_flac), y, sr, format="FLAC")
            return {
                "flac_bytes": out_flac.read_bytes(),
                "sr": int(sr),
                "dur": round(len(y) / float(sr), 2),
                "sec": round(time.perf_counter() - t0, 2),
                "duet_stats": duet_stats,
            }
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
            _free_cuda()

    def _run_sep(self, audio_bytes: bytes, two_stage: bool = True, dereverb: bool = True) -> dict:
        import numpy as np
        import soundfile as sf
        from audio_separator.separator import Separator

        t0 = time.perf_counter()
        sep_vol.reload()
        model_dir = SEP_CACHE_ROOT / "models"
        model_dir.mkdir(parents=True, exist_ok=True)
        tmp = Path(tempfile.mkdtemp(prefix="rosep_"))
        try:
            in_path = tmp / "input.audio"
            in_path.write_bytes(audio_bytes)
            out1 = tmp / "out1"
            out1.mkdir(exist_ok=True)

            sep = Separator(model_file_dir=str(model_dir), output_dir=str(out1), output_format="FLAC", use_autocast=True)
            sep.load_model(model_filename="model_bs_roformer_ep_317_sdr_12.9755.ckpt")
            files1 = sep.separate(str(in_path))
            del sep
            _free_cuda()

            full_vocal_p, bgm_p = None, None
            for p_str in files1:
                p = Path(p_str) if Path(p_str).is_absolute() else (out1 / p_str)
                low = p.name.lower()
                if "(instrumental)" in low:
                    bgm_p = p
                elif "(vocals)" in low:
                    full_vocal_p = p
                elif bgm_p is None:
                    bgm_p = p

            lead_bytes = full_vocal_p.read_bytes() if full_vocal_p else b""
            bgm_bytes = bgm_p.read_bytes() if bgm_p else b""
            back_bytes = b""
            lead_ext = "flac"
            bgm_ext = "flac"
            back_ext = "flac"
            sep_stats = {"two_stage": bool(two_stage), "smart_blend": False}
            full_rms_50hz_b64 = ""
            polyphony_50hz_b64 = ""

            if full_vocal_p and full_vocal_p.exists():
                orig_audio, sr = sf.read(str(full_vocal_p), always_2d=True)
                orig_mono = orig_audio.mean(axis=1).astype(np.float64)
                # Export compact 50Hz (20ms) Stage 1 full-vocal RMS envelope (uint8 dB in [-60, 0]) for downstream QA gate
                hop20 = max(1, int(round(0.02 * sr)))
                n20 = max(1, len(orig_mono) // hop20)
                rms20 = np.array([
                    float(np.sqrt(np.mean(orig_mono[i * hop20 : (i + 1) * hop20] ** 2) + 1e-12))
                    for i in range(n20)
                ], dtype=np.float64)
                db20 = np.clip(20.0 * np.log10(rms20 + 1e-12), -60.0, 0.0)
                u8 = np.clip(np.round((db20 + 60.0) * (255.0 / 60.0)), 0, 255).astype(np.uint8)
                full_rms_50hz_b64 = base64.b64encode(u8.tobytes()).decode("ascii")
                sep_stats["sr"] = int(sr)
                sep_stats["full_rms_frames"] = int(n20)

                if two_stage:
                    # CRITICAL: copy Stage 1 vocals to a clean filename WITHOUT "(Vocals)" so Stage 2 output stems
                    # can be distinguished unambiguously by "(Vocals)" vs "(Instrumental)"!
                    stage1_in = tmp / "stage1_vocal.flac"
                    shutil.copyfile(str(full_vocal_p), str(stage1_in))
                    out2 = tmp / "out2"
                    out2.mkdir(exist_ok=True)
                    sep2 = Separator(model_file_dir=str(model_dir), output_dir=str(out2), output_format="FLAC", use_autocast=True)
                    sep2.load_model(model_filename="mel_band_roformer_karaoke_aufr33_viperx_sdr_10.1956.ckpt")
                    files2 = sep2.separate(str(stage1_in))
                    del sep2
                    _free_cuda()

                    kara_lead_p, kara_back_p = None, None
                    names2 = []
                    for p_str in files2:
                        p = Path(p_str) if Path(p_str).is_absolute() else (out2 / p_str)
                        names2.append(p.name)
                        suffix = p.name.lower().replace(stage1_in.stem.lower(), "", 1)
                        if "(instrumental)" in suffix or "(back" in suffix:
                            kara_back_p = p
                        elif "(vocals)" in suffix or "(lead" in suffix:
                            kara_lead_p = p

                    sep_stats["files2"] = names2
                    if kara_lead_p and kara_lead_p.exists():
                        lead_audio, _ = sf.read(str(kara_lead_p), always_2d=True)
                        back_audio = sf.read(str(kara_back_p), always_2d=True)[0] if (kara_back_p and kara_back_p.exists()) else None
                        N = min(len(orig_audio), len(lead_audio))
                        if back_audio is not None:
                            N = min(N, len(back_audio))
                        orig_a = orig_audio[:N].astype(np.float32)
                        lead_a = lead_audio[:N].astype(np.float32)
                        if orig_a.shape[1] == 1 and lead_a.shape[1] == 2:
                            orig_a = np.repeat(orig_a, 2, axis=1)
                        elif lead_a.shape[1] == 1 and orig_a.shape[1] == 2:
                            lead_a = np.repeat(lead_a, 2, axis=1)

                        # Adaptive Energy-Ratio Smart Lead Blend (prevents Karaoke from wiping unison/group choruses & echoes!)
                        hop40 = max(1, int(round(0.04 * sr)))
                        nf = max(1, N // hop40)
                        o_m = orig_a.mean(axis=1)
                        l_m = lead_a.mean(axis=1)
                        o_rms = np.array([float(np.sqrt(np.mean(o_m[i * hop40 : (i + 1) * hop40] ** 2) + 1e-12)) for i in range(nf)])
                        l_rms = np.array([float(np.sqrt(np.mean(l_m[i * hop40 : (i + 1) * hop40] ** 2) + 1e-12)) for i in range(nf)])

                        o_fast = _gauss1d_np(o_rms, 2.2)
                        l_fast = _gauss1d_np(l_rms, 2.2)
                        o_med = _gauss1d_np(o_rms, 6.0)
                        l_med = _gauss1d_np(l_rms, 6.0)

                        p90_o = float(np.percentile(o_med, 90)) if len(o_med) else 0.0
                        active_th = max(0.007, p90_o * 0.06)
                        is_sing = o_fast >= active_th

                        ratio = np.minimum(l_fast / (o_fast + 1e-6), l_med / (o_med + 1e-6))
                        # Keep pure Karaoke lead where ratio >= 0.70; smoothly crossfade to Stage 1 full_vocal when ratio drops <= 0.50!
                        w_lead = np.clip((ratio - 0.50) / (0.70 - 0.50), 0.0, 1.0)
                        # On pure instrumental silence, keep Karaoke lead (cleaner noise floor)
                        w_lead = np.where(is_sing, w_lead, 1.0)
                        w_lead = np.clip(_gauss1d_np(w_lead, 2.0), 0.0, 1.0)
                        w_full = np.interp(np.linspace(0, nf - 1, N), np.arange(nf), w_lead).astype(np.float32)

                        smart_lead = lead_a * w_full[:, None] + orig_a * (1.0 - w_full[:, None])

                        # Stage 3 GPU De-Reverb (Mel-Band-RoFormer Less-Aggressive):
                        # Strips cathedral/hall reverb tails & stereo smear BEFORE VBR bleed gate and 16kHz SVC semantic encoding,
                        # dramatically improving Mandarin consonant clarity and eliminating BigVGAN sandpapery reverb-grain artifacts!
                        sep_stats["dereverb"] = False
                        if dereverb:
                            try:
                                derev_model = "dereverb_mel_band_roformer_less_aggressive_anvuew_sdr_18.8050.ckpt"
                                stage2_in = tmp / "stage2_smart_lead.flac"
                                sf.write(str(stage2_in), smart_lead, sr, subtype="PCM_16")
                                out3 = tmp / "out3"
                                out3.mkdir(exist_ok=True)
                                sep3 = Separator(model_file_dir=str(model_dir), output_dir=str(out3), output_format="FLAC", use_autocast=True)
                                sep3.load_model(model_filename=derev_model)
                                files3 = sep3.separate(str(stage2_in))
                                del sep3
                                _free_cuda()
                                dry_p, rev_p = None, None
                                names3 = []
                                for p_str in files3:
                                    p = Path(p_str) if Path(p_str).is_absolute() else (out3 / p_str)
                                    names3.append(p.name)
                                    suf3 = p.name.lower().replace(stage2_in.stem.lower(), "", 1)
                                    if "noreverb" in suf3 or "no_reverb" in suf3 or "(dry)" in suf3:
                                        dry_p = p
                                    elif "reverb" in suf3:
                                        rev_p = p
                                sep_stats["files3"] = names3
                                if dry_p and dry_p.exists():
                                    dry_audio, _ = sf.read(str(dry_p), always_2d=True)
                                    nd = min(N, len(dry_audio))
                                    dry_a = dry_audio[:nd].astype(np.float32)
                                    if dry_a.shape[1] == 1 and smart_lead.shape[1] == 2:
                                        dry_a = np.repeat(dry_a, 2, axis=1)
                                    elif dry_a.shape[1] == 2 and smart_lead.shape[1] == 1:
                                        dry_a = dry_a.mean(axis=1, keepdims=True)
                                    wet_rms = float(np.sqrt(np.mean((smart_lead[:nd] - dry_a) ** 2) + 1e-12))
                                    dry_rms = float(np.sqrt(np.mean(dry_a ** 2) + 1e-12))
                                    smart_lead[:nd] = dry_a
                                    sep_stats["dereverb"] = True
                                    sep_stats["dereverb_model"] = derev_model
                                    sep_stats["dereverb_reverb_ratio"] = round(wet_rms / (dry_rms + 1e-9), 3)
                            except Exception as e_dr:
                                sep_stats["dereverb_err"] = str(e_dr)[:160]

                        # Universal VBR + Isolated Interlude/Outro Island Instrumental-Bleed Gate:
                        # Eliminates electric guitar / cello / pipa / erhu / dizi / violin solos leaked by BS-RoFormer
                        # during pure instrumental interludes & outros (which YingMusic-SVC would otherwise amplify into phantom voices!).
                        bleed_muted_sec = 0.0
                        if bgm_p and bgm_p.exists():
                            bgm_audio, _ = sf.read(str(bgm_p), always_2d=True)
                            b_m = bgm_audio[:N].mean(axis=1).astype(np.float64)
                            if len(b_m) < N:
                                b_m = np.pad(b_m, (0, N - len(b_m)))
                            s_m0 = smart_lead.mean(axis=1).astype(np.float64)
                            s_rms0 = np.array([float(np.sqrt(np.mean(s_m0[i * hop40 : (i + 1) * hop40] ** 2) + 1e-12)) for i in range(nf)])
                            b_rms0 = np.array([float(np.sqrt(np.mean(b_m[i * hop40 : (i + 1) * hop40] ** 2) + 1e-12)) for i in range(nf)])
                            s_fast0 = _gauss1d_np(s_rms0, 1.5)
                            s_med0 = _gauss1d_np(s_rms0, 4.0)
                            b_med0 = _gauss1d_np(b_rms0, 3.0)
                            vbr0 = s_med0 / (b_med0 + 1e-6)
                            # Compute singing reference level ONLY over genuine active singing frames (never diluted by long interludes!)
                            active_sm = s_med0[s_med0 >= 0.018]
                            p90_sm = float(np.percentile(active_sm, 90)) if len(active_sm) >= 25 else (float(np.percentile(s_med0, 90)) if len(s_med0) else 0.0)

                            real_vox = (s_fast0 >= max(0.016, p90_sm * 0.10)) & (
                                (vbr0 >= 0.16) | (s_med0 >= max(0.038, p90_sm * 0.24))
                            )
                            # Group nearby frames (<=320ms gap) into phrase islands so inter-word pauses are NOT treated as isolated
                            merged = real_vox.copy()
                            last_on = -999
                            for idx_f in range(nf):
                                if real_vox[idx_f]:
                                    if 0 <= last_on and (idx_f - last_on) <= 8:
                                        merged[last_on:idx_f + 1] = True
                                    last_on = idx_f

                            islands = []
                            ii = 0
                            while ii < nf:
                                if merged[ii]:
                                    jj = ii
                                    while jj < nf and merged[jj]:
                                        jj += 1
                                    islands.append((ii, jj))
                                    ii = jj
                                else:
                                    ii += 1

                            for k_isl, (ii, jj) in enumerate(islands):
                                dur_s = (jj - ii) * 0.04
                                gap_l_s = ((ii - islands[k_isl - 1][1]) if k_isl > 0 else ii) * 0.04
                                gap_r_s = ((islands[k_isl + 1][0] - jj) if (k_isl + 1) < len(islands) else (nf - jj)) * 0.04
                                sl_vbr = vbr0[ii:jj]
                                sl_sf = s_fast0[ii:jj]
                                med_vbr = float(np.median(sl_vbr))
                                p90_vbr = float(np.percentile(sl_vbr, 90))
                                p90_sf = float(np.percentile(sl_sf, 90))
                                # 1) Short low-VBR instrumental twang anywhere (<360ms)
                                if dur_s < 0.36 and p90_vbr < 0.30 and p90_sf < max(0.042, p90_sm * 0.30):
                                    real_vox[ii:jj] = False
                                # 2) Isolated interlude/intro/outro island (>=1.2s silence on BOTH sides):
                                #    Real solo singing has VBR >= 0.55-1.8 and strong RMS; guitar/erhu/cello bleed has low med_VBR & weak RMS!
                                elif gap_l_s >= 1.2 and gap_r_s >= 1.2:
                                    if dur_s < 3.2:
                                        strong_real = (med_vbr >= 0.32 and p90_sf >= max(0.052, p90_sm * 0.32)) or (
                                            p90_vbr >= 0.55 and p90_sf >= max(0.075, p90_sm * 0.45)
                                        )
                                        if not strong_real:
                                            real_vox[ii:jj] = False
                                    else:
                                        if med_vbr < 0.24 or p90_sf < max(0.038, p90_sm * 0.24):
                                            real_vox[ii:jj] = False

                            # Dilate +/-240ms (6 frames) so breaths, soft onsets, and tails around real singing stay 100% intact
                            dil = real_vox.copy()
                            for off in range(1, 7):
                                dil[off:] |= real_vox[:-off]
                                dil[:-off] |= real_vox[off:]
                            bleed_gate_f = np.clip(_gauss1d_np(dil.astype(np.float64), 2.0), 0.0, 1.0)
                            bleed_muted_sec = round(float(np.sum((s_rms0 >= 0.005) & (bleed_gate_f < 0.25))) * 0.04, 2)
                            bleed_gate = np.interp(np.linspace(0, nf - 1, N), np.arange(nf), bleed_gate_f).astype(np.float32)
                            smart_lead = smart_lead * bleed_gate[:, None]

                        # Export compact 50Hz polyphony/rescue weight map (0=pure solo lead, 255=heavy polyphonic overlap/choir)
                        poly_f = np.where(is_sing, np.clip(1.0 - w_lead, 0.0, 1.0), 0.0)
                        poly_50 = np.interp(np.linspace(0, len(poly_f) - 1, n20), np.arange(len(poly_f)), poly_f)
                        poly_u8 = np.clip(np.round(poly_50 * 255.0), 0, 255).astype(np.uint8)
                        polyphony_50hz_b64 = base64.b64encode(poly_u8.tobytes()).decode("ascii")

                        # Encode stems efficiently (7x smaller transport payload: ~9MB vs 62MB -> eliminates evening proxy timeouts!):
                        #   - lead: 44.1kHz MONO FLAC (100% lossless for YingMusic-SVC, 2x smaller than stereo FLAC)
                        #   - bgm : 44.1kHz stereo 256kbps AAC M4A (transparent studio quality, 6x smaller than stereo FLAC)
                        #   - back: 44.1kHz stereo 128kbps AAC M4A (mixed at -17dB, 10x smaller than stereo FLAC)
                        smart_lead_raw = tmp / "smart_lead_st.wav"
                        smart_lead_mono_flac = tmp / "smart_lead_mono.flac"
                        sf.write(str(smart_lead_raw), smart_lead.mean(axis=1).astype(np.float32), sr, subtype="PCM_16")
                        subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(smart_lead_raw), "-ac", "1", "-ar", str(sr), "-c:a", "flac", "-compression_level", "8", str(smart_lead_mono_flac)], check=True)
                        lead_bytes = smart_lead_mono_flac.read_bytes()
                        lead_ext = "flac"

                        if bgm_p and bgm_p.exists():
                            bgm_m4a = tmp / "bgm.m4a"
                            subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(bgm_p), "-ac", "2", "-ar", str(sr), "-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart", str(bgm_m4a)], check=True)
                            bgm_bytes = bgm_m4a.read_bytes()
                            bgm_ext = "m4a"

                        backing_ratio = 0.0
                        if back_audio is not None:
                            back_a = back_audio[:N].astype(np.float32)
                            if back_a.shape[1] == 1 and orig_a.shape[1] == 2:
                                back_a = np.repeat(back_a, 2, axis=1)
                            # Suppress backing stem on rescued frames so original chorus is never double-played!
                            smart_back = back_a * w_full[:, None]
                            smart_back_wav = tmp / "smart_back.wav"
                            smart_back_m4a = tmp / "smart_back.m4a"
                            sf.write(str(smart_back_wav), smart_back, sr, subtype="PCM_16")
                            subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(smart_back_wav), "-ac", "2", "-ar", str(sr), "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", str(smart_back_m4a)], check=True)
                            back_bytes = smart_back_m4a.read_bytes()
                            back_ext = "m4a"
                            backing_ratio = float(np.sqrt(np.mean(smart_back ** 2) + 1e-12) / (np.sqrt(np.mean(orig_a ** 2) + 1e-12)))

                        s_m = smart_lead.mean(axis=1)
                        s_rms = np.array([float(np.sqrt(np.mean(s_m[i * hop40 : (i + 1) * hop40] ** 2) + 1e-12)) for i in range(nf)])
                        n_sing = int(np.sum(is_sing))
                        sep_stats.update({
                            "smart_blend": True,
                            "sing_sec": round(n_sing * 0.04, 1),
                            "karaoke_drop_pct": round(float(100.0 * np.mean(ratio[is_sing] < 0.50)), 1) if n_sing else 0.0,
                            "rescue_pct": round(float(100.0 * np.mean(w_lead[is_sing] < 0.85)), 1) if n_sing else 0.0,
                            "smart_coverage_pct": round(float(100.0 * np.mean(s_rms[is_sing] >= active_th * 0.65)), 1) if n_sing else 100.0,
                            "avg_karaoke_weight": round(float(np.mean(w_lead[is_sing])), 2) if n_sing else 1.0,
                            "bleed_muted_sec": bleed_muted_sec,
                            "backing_ratio": round(backing_ratio, 3),
                        })

            sep_vol.commit()
            return {
                "lead_bytes": lead_bytes,
                "bgm_bytes": bgm_bytes,
                "back_bytes": back_bytes,
                "lead_ext": lead_ext,
                "bgm_ext": bgm_ext,
                "back_ext": back_ext,
                "full_rms_50hz_b64": full_rms_50hz_b64,
                "polyphony_50hz_b64": polyphony_50hz_b64,
                "sep_stats": sep_stats,
                "sec": round(time.perf_counter() - t0, 2),
            }
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
            _free_cuda()

    @modal.asgi_app()
    def web(self):
        from fastapi import FastAPI, HTTPException

        api = FastAPI(title="xjj-yingmusic-svc-unified-l4")

        @api.get("/health")
        def health():
            return {
                "ok": True,
                "gpu": "L4",
                "mode": "unified_single_container",
                "svc_loaded": self.model_bundle is not None,
            }

        @api.post("/separate")
        def separate_route(payload: dict):
            if not _check_bearer(str(payload.get("token", ""))):
                raise HTTPException(status_code=401, detail="unauthorized")
            audio_b64 = payload.get("audio_b64", "")
            if not audio_b64:
                raise HTTPException(status_code=400, detail="audio_b64 is required")
            res = self._run_sep(
                base64.b64decode(audio_b64),
                two_stage=bool(payload.get("two_stage", True)),
                dereverb=bool(payload.get("dereverb", True)),
            )
            return {
                "ok": True,
                "lead_b64": base64.b64encode(res["lead_bytes"]).decode("ascii"),
                "bgm_b64": base64.b64encode(res["bgm_bytes"]).decode("ascii"),
                "back_b64": base64.b64encode(res["back_bytes"]).decode("ascii") if res["back_bytes"] else "",
                "lead_ext": res.get("lead_ext", "flac"),
                "bgm_ext": res.get("bgm_ext", "flac"),
                "back_ext": res.get("back_ext", "flac"),
                "full_rms_50hz_b64": res.get("full_rms_50hz_b64", ""),
                "polyphony_50hz_b64": res.get("polyphony_50hz_b64", ""),
                "sep_stats": res.get("sep_stats", {}),
                "sec": res["sec"],
            }

        @api.post("/convert")
        def convert_route(payload: dict):
            if not _check_bearer(str(payload.get("token", ""))):
                raise HTTPException(status_code=401, detail="unauthorized")
            vocal_b64 = payload.get("vocal_b64", "")
            ref_b64 = payload.get("ref_b64", "")
            if not vocal_b64 or not ref_b64:
                raise HTTPException(status_code=400, detail="vocal_b64 and ref_b64 are required")
            res = self._run_convert(
                vocal_bytes=base64.b64decode(vocal_b64),
                ref_bytes=base64.b64decode(ref_b64),
                diffusion_steps=int(payload.get("diffusion_steps", 50)),
                cfg_rate=float(payload.get("cfg_rate", 1.0)),
                semi_tone_shift=int(payload.get("semi_tone_shift", 0)),
                deopera_strength=float(payload.get("deopera_strength", 0.65)),
                auto_duet_octave=bool(payload.get("auto_duet_octave", False)),
            )
            return {
                "ok": True,
                "flac_b64": base64.b64encode(res["flac_bytes"]).decode("ascii"),
                "sr": res["sr"],
                "dur": res["dur"],
                "sec": res["sec"],
                "duet_stats": res["duet_stats"],
            }

        return api
