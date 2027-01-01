#!/usr/bin/env python3
"""
vocal-humanizer.py — 「活人感」声乐微瑕疵与生活场景声学引擎（纯 CPU，~2 秒处理 35 秒歌声）

核心理念：
  RVC 只换了“音色”，却完整保留了录音棚原唱的 ±0 音分修音、死板节拍网格与无换气感。
  本引擎基于 Praat TD-PSOLA（无金属味、清辅音零损伤）对干声注入真实普通人的声乐微瑕疵：
    1. 慢速有机音准漂移（1/f 平滑游走，绝非高频机械抖动）
    2. 起音懒滑入（Lazy Scoop）+ 长音尾音气短下坠（Breath-Decay Sag）
    3. 高音区吃力感（Top 18% 高音轻度偏低 + 轻气声张力）
    4. 可控 1~2 处可爱小跑调名场面（平滑余弦钟形偏离后自然找回调）
    5. 微节拍松弛（清唱弹性拖放；伴奏模式采用零累积漂移微松弛，绝不脱拍）
    6. 真人换气/急促偷换气系统（支持真声呼吸库 + 女声声道三共振峰拟真吸气）
    7. 生活化声学空间（手机近麦清唱 / 房间外放伴奏跟唱 / KTV 包厢）+ 同声纹前后口白无缝衔接
"""

import argparse
import gc
import glob
import json
import math
import os
import sys
import numpy as np
import soundfile as sf
from scipy import signal
from scipy.ndimage import gaussian_filter, gaussian_filter1d
import parselmouth
from parselmouth.praat import call


LEVEL_PRESETS = {
    'studio': {
        'drift_cents': 0.0,
        'scoop_cents': 0.0,
        'sag_cents': 0.0,
        'high_flat_cents': 0.0,
        'offkey_count': 0,
        'offkey_cents': 0.0,
        'rubato_amt': 0.0,
        'breath_db': -30.5,
        'stolen_breaths': 0,
        'high_air_db': -60.0,
        'skip_pre_tdpsola': True,
    },
    'subtle': {
        'drift_cents': 12.0,
        'scoop_cents': 18.0,
        'sag_cents': 12.0,
        'high_flat_cents': 8.0,
        'offkey_count': 1,
        'offkey_cents': 28.0,
        'rubato_amt': 0.020,
        'breath_db': -27.5,
        'stolen_breaths': 0,
        'high_air_db': -38.0,
    },
    'natural': {
        'drift_cents': 16.0,
        'scoop_cents': 22.0,
        'sag_cents': 16.0,
        'high_flat_cents': 10.0,
        'offkey_count': 2,
        'offkey_cents': 38.0,
        'rubato_amt': 0.030,
        'breath_db': -26.0,
        'stolen_breaths': 1,
        'high_air_db': -36.0,
    },
    'casual': {
        'drift_cents': 22.0,
        'scoop_cents': 28.0,
        'sag_cents': 20.0,
        'high_flat_cents': 12.0,
        'offkey_count': 2,
        'offkey_cents': 46.0,
        'rubato_amt': 0.040,
        'breath_db': -23.5,
        'stolen_breaths': 1,
        'high_air_db': -34.0,
    },
    'offkey': {
        'drift_cents': 30.0,
        'scoop_cents': 36.0,
        'sag_cents': 26.0,
        'high_flat_cents': 18.0,
        'offkey_count': 3,
        'offkey_cents': 58.0,
        'rubato_amt': 0.050,
        'breath_db': -22.0,
        'stolen_breaths': 2,
        'high_air_db': -32.0,
    },
}


def load_mono(path, target_sr=44100):
    data, sr = sf.read(path, dtype='float64', always_2d=True)
    mono = np.mean(data, axis=1)
    if sr != target_sr:
        g = math.gcd(sr, target_sr)
        mono = signal.resample_poly(mono, target_sr // g, sr // g)
    return mono.astype(np.float64), target_sr


def load_stereo_mid_side(path, target_sr=44100):
    """读取音频并返回 (mid, side, is_stereo)，供主唱提纯与多人合唱/宽声场检测使用"""
    data, sr = sf.read(path, dtype='float64', always_2d=True)
    if data.shape[1] >= 2:
        left, right = data[:, 0], data[:, 1]
        if sr != target_sr:
            g = math.gcd(sr, target_sr)
            left = signal.resample_poly(left, target_sr // g, sr // g)
            right = signal.resample_poly(right, target_sr // g, sr // g)
        return 0.5 * (left + right), 0.5 * (left - right), True
    mono = data[:, 0]
    if sr != target_sr:
        g = math.gcd(sr, target_sr)
        mono = signal.resample_poly(mono, target_sr // g, sr // g)
    return mono, np.zeros_like(mono), False


def load_stereo(path, target_sr=44100):
    """读取立体声音频，返回 shape=(N, 2) float64，供 studio_mv 高保真立体声混音使用。"""
    data, sr = sf.read(path, dtype='float64', always_2d=True)
    if data.shape[1] >= 2:
        left, right = data[:, 0], data[:, 1]
    else:
        left, right = data[:, 0], data[:, 0].copy()
    if sr != target_sr:
        g = math.gcd(sr, target_sr)
        left = signal.resample_poly(left, target_sr // g, sr // g)
        right = signal.resample_poly(right, target_sr // g, sr // g)
    return np.stack([left, right], axis=1).astype(np.float64), target_sr


def _run_mdx_onnx_stereo(mix_f32, model_path, n_fft, hop, dim_f, dim_t, compensate=1.0, overlap=0.25):
    """通用低内存 CPU MDX-Net ONNX 立体声推理器（float32 + 关内存池，4GB VPS 零 OOM）"""
    import onnxruntime as ort

    n_samples = mix_f32.shape[1]
    pad_stft = n_fft // 2
    win_f32 = np.hanning(n_fft + 1)[:-1].astype(np.float32)
    n_bins = n_fft // 2 + 1
    full_len = (dim_t - 1) * hop + n_fft
    win_sq = win_f32 * win_f32
    norm_istft = np.zeros(full_len, dtype=np.float32)
    for ti in range(dim_t):
        s_i = ti * hop
        norm_istft[s_i:s_i + n_fft] += win_sq
    norm_istft = np.maximum(norm_istft, 1e-8)

    def stft_mdx(x):
        out = np.zeros((4, dim_f, dim_t), dtype=np.float32)
        for ch in range(2):
            xp = np.pad(x[ch], (pad_stft, pad_stft), mode='reflect')
            frames = np.lib.stride_tricks.sliding_window_view(xp, n_fft)[::hop][:dim_t]
            spec = np.fft.rfft(frames * win_f32[None, :], axis=-1).T[:dim_f, :]
            out[2 * ch] = spec.real.astype(np.float32)
            out[2 * ch + 1] = spec.imag.astype(np.float32)
        return out[None, ...]

    def istft_mdx(spec4, target_len):
        out = np.zeros((2, target_len), dtype=np.float32)
        for ch in range(2):
            cpx = np.zeros((n_bins, dim_t), dtype=np.complex64)
            cpx[:dim_f, :] = spec4[0, 2 * ch] + 1j * spec4[0, 2 * ch + 1]
            frames = np.fft.irfft(cpx.T, n=n_fft, axis=-1).astype(np.float32) * win_f32[None, :]
            buf = np.zeros(full_len, dtype=np.float32)
            for ti in range(dim_t):
                s_i = ti * hop
                buf[s_i:s_i + n_fft] += frames[ti]
            buf /= norm_istft
            out[ch] = buf[pad_stft:pad_stft + target_len]
        return out

    chunk_size = hop * (dim_t - 1)
    step = int(chunk_size * (1.0 - overlap))
    trim = chunk_size // 4
    padded = np.pad(mix_f32, ((0, 0), (trim, trim)), mode='reflect')
    total = padded.shape[1]

    sess_opts = ort.SessionOptions()
    sess_opts.intra_op_num_threads = 3
    sess_opts.inter_op_num_threads = 1
    sess_opts.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    sess_opts.enable_cpu_mem_arena = False
    sess_opts.enable_mem_pattern = False
    sess = ort.InferenceSession(model_path, sess_options=sess_opts, providers=['CPUExecutionProvider'])
    in_name = sess.get_inputs()[0].name

    fade = chunk_size - step
    win_chunk = np.ones(chunk_size, dtype=np.float32)
    if fade > 0:
        ramp = (0.5 - 0.5 * np.cos(np.pi * np.arange(fade) / fade)).astype(np.float32)
        win_chunk[:fade] = ramp
        win_chunk[-fade:] = ramp[::-1]

    acc = np.zeros_like(padded, dtype=np.float32)
    w_sum = np.zeros(total, dtype=np.float32)
    pos = 0
    n_chunks = 0
    while pos < total:
        end = pos + chunk_size
        if end <= total:
            seg = padded[:, pos:end]
            valid = chunk_size
        else:
            valid = total - pos
            seg = np.pad(padded[:, pos:total], ((0, 0), (0, chunk_size - valid)), mode='constant')
        spec_out = sess.run(None, {in_name: stft_mdx(seg)})[0]
        rec = istft_mdx(spec_out, chunk_size) * compensate
        acc[:, pos:pos + valid] += rec[:, :valid] * win_chunk[:valid][None, :]
        w_sum[pos:pos + valid] += win_chunk[:valid]
        n_chunks += 1
        if end >= total:
            break
        pos += step

    primary = (acc / np.maximum(w_sum, 1e-8)[None, :])[:, trim:trim + n_samples]
    return primary, n_chunks


def separate_uvr_karaoke(full_mix_path, out_lead_path, demucs_vocal_path='', out_backing_path='',
                         model_path='/opt/qq-cover/models/UVR_MDXNET_KARA_2.onnx', overlap=0.12, sr=44100):
    """
    UVR MDX-Net Karaoke 2 (UVR_MDXNET_KARA_2.onnx) 主唱/和声分离（纯 CPU onnxruntime，全曲 ~90 秒）：
      - 必须在完整原曲混音 (full_mix) 上运行（模型原生训练域，绝不切碎主唱乐句），
        将宽声场合唱/多声部和声/叠加念白彻底剥离出主唱轨，送进单音轨 RVC 的是 100% 纯净单声部主唱！
      - 若同时传入 demucs_vocal_path，精确计算纯净立体声和声层 backing_only = demucs_vocal - uvr_lead
        （零鼓点/零弦乐漏音），供 post_rvc 以 -11dB 轻柔叠回立体声伴奏，保留合唱与念白氛围感。
    """
    if not os.path.exists(model_path):
        return {'used_uvr': False, 'reason': f'model_missing:{model_path}'}
    try:
        import onnxruntime  # noqa: F401
    except Exception as e:
        return {'used_uvr': False, 'reason': f'onnxruntime_missing:{e}'}

    mix_st, _ = load_stereo(full_mix_path, sr)
    mix = mix_st.T.astype(np.float32)  # (2, N) float32 省 50% 内存防 4GB 云主机 OOM
    del mix_st

    # UVR_MDXNET_KARA_2.onnx 官方注册表精确参数 (tail_10MB_md5=1d64a6d2c30f709b8c9b4ce1366d96ee)
    karaoke, n_chunks = _run_mdx_onnx_stereo(
        mix, model_path, n_fft=5120, hop=1024, dim_f=2048, dim_t=256, compensate=1.065, overlap=overlap
    )
    lead = mix - karaoke  # (2, N)

    os.makedirs(os.path.dirname(os.path.abspath(out_lead_path)), exist_ok=True)
    sf.write(out_lead_path, lead.T, sr, subtype='PCM_16')

    lead_rms = calc_rms(np.mean(lead, axis=0))
    backing_rms = 0.0
    backing_ratio = 0.0
    wrote_backing = False
    if out_backing_path and demucs_vocal_path and os.path.exists(demucs_vocal_path):
        dem_st, _ = load_stereo(demucs_vocal_path, sr)
        n = min(len(dem_st), lead.shape[1])
        back_only = dem_st[:n] - lead[:, :n].T
        b_hp, a_hp = signal.butter(2, 180.0 / (sr * 0.5), btype='high')
        b_lp, a_lp = signal.butter(2, 7000.0 / (sr * 0.5), btype='low')
        for ch in range(2):
            back_only[:, ch] = signal.lfilter(b_lp, a_lp, signal.lfilter(b_hp, a_hp, back_only[:, ch]))
        backing_rms = calc_rms(np.mean(back_only, axis=1))
        backing_ratio = backing_rms / (lead_rms + 1e-9)
        os.makedirs(os.path.dirname(os.path.abspath(out_backing_path)), exist_ok=True)
        sf.write(out_backing_path, back_only, sr, subtype='PCM_16')
        wrote_backing = True

    return {
        'used_uvr': True,
        'chunks': n_chunks,
        'lead_rms': round(lead_rms, 4),
        'backing_rms': round(backing_rms, 4),
        'backing_ratio': round(backing_ratio, 3),
        'wrote_backing': wrote_backing,
    }


def separate_uvr_dereverb(vocal_path, out_dry_path,
                          model_path='/opt/qq-cover/models/Reverb_HQ_By_FoxJoy.onnx', overlap=0.05, sr=44100):
    """
    UVR MDX-Net FoxJoy De-Reverb (Reverb_HQ_By_FoxJoy.onnx) 专业人声去混响（纯 CPU onnxruntime）：
      - 剥离古风/现场/大厅大混响尾音，防止湿混响在送入 RVC HuBERT 时糊掉中文清辅音吐字或导致戏腔颤音卡顿；
      - 官方注册表精确参数 (tail_10MB_md5=cd5b2989ad863f116c855db1dfe24e39):
        n_fft=6144, hop=1024, dim_f=3072, dim_t=512, compensate=1.035, primary_stem='Reverb' -> dry = input - reverb
    """
    if not os.path.exists(model_path):
        return {'used_dereverb': False, 'reason': f'model_missing:{model_path}'}
    try:
        import onnxruntime  # noqa: F401
    except Exception as e:
        return {'used_dereverb': False, 'reason': f'onnxruntime_missing:{e}'}

    vox_st, _ = load_stereo(vocal_path, sr)
    vox = vox_st.T.astype(np.float32)  # (2, N)
    del vox_st
    in_rms = calc_rms(np.mean(vox, axis=0))

    reverb, n_chunks = _run_mdx_onnx_stereo(
        vox, model_path, n_fft=6144, hop=1024, dim_f=3072, dim_t=512, compensate=1.035, overlap=overlap
    )
    dry = vox - reverb
    dry_rms = calc_rms(np.mean(dry, axis=0))
    rev_rms = calc_rms(np.mean(reverb, axis=0))

    # 安全防反相保护：若极端情况下 dry_rms 异常过低（< 35% 原干声），则退回轻度混合防掏空声音
    if dry_rms < in_rms * 0.35:
        dry = vox - reverb * 0.55
        dry_rms = calc_rms(np.mean(dry, axis=0))

    os.makedirs(os.path.dirname(os.path.abspath(out_dry_path)), exist_ok=True)
    sf.write(out_dry_path, dry.T, sr, subtype='PCM_16')
    return {
        'used_dereverb': True,
        'chunks': n_chunks,
        'in_rms': round(in_rms, 4),
        'dry_rms': round(dry_rms, 4),
        'reverb_rms': round(rev_rms, 4),
        'reverb_ratio': round(rev_rms / (in_rms + 1e-9), 3),
    }


def apply_vbr_bleed_gate(vocal_mono, inst_path, sr=44100):
    """
    通用 VBR + 孤立间奏/尾奏乐器漏音门禁（与 Modal RoFormer 端共用同一物理判据）：
    确保即便遇到 Demucs 本地降级兜底，也能彻底掐死间奏电吉他/二胡/笛子/尾奏大提琴独奏漏音！
    """
    if not inst_path or not os.path.exists(inst_path):
        return vocal_mono, 0.0
    inst_m, _ = load_mono(inst_path, sr)
    n = len(vocal_mono)
    if len(inst_m) < n:
        inst_m = np.pad(inst_m, (0, n - len(inst_m)))
    else:
        inst_m = inst_m[:n]
    hop40 = max(1, int(round(0.04 * sr)))
    nf = max(1, n // hop40)
    if nf < 20:
        return vocal_mono, 0.0
    s_rms0 = np.array([float(np.sqrt(np.mean(vocal_mono[i * hop40:(i + 1) * hop40] ** 2) + 1e-12)) for i in range(nf)])
    b_rms0 = np.array([float(np.sqrt(np.mean(inst_m[i * hop40:(i + 1) * hop40] ** 2) + 1e-12)) for i in range(nf)])
    s_fast0 = gaussian_filter1d(s_rms0, 1.5)
    s_med0 = gaussian_filter1d(s_rms0, 4.0)
    b_med0 = gaussian_filter1d(b_rms0, 3.0)
    vbr0 = s_med0 / (b_med0 + 1e-6)
    active_sm = s_med0[s_med0 >= 0.018]
    p90_sm = float(np.percentile(active_sm, 90)) if len(active_sm) >= 25 else float(np.percentile(s_med0, 90))

    real_vox = (s_fast0 >= max(0.016, p90_sm * 0.10)) & (
        (vbr0 >= 0.16) | (s_med0 >= max(0.038, p90_sm * 0.24))
    )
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
        if dur_s < 0.36 and p90_vbr < 0.30 and p90_sf < max(0.042, p90_sm * 0.30):
            real_vox[ii:jj] = False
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

    dil = real_vox.copy()
    for off in range(1, 7):
        dil[off:] |= real_vox[:-off]
        dil[:-off] |= real_vox[off:]
    bleed_gate_f = np.clip(gaussian_filter1d(dil.astype(np.float64), 2.0), 0.0, 1.0)
    muted_sec = round(float(np.sum((s_rms0 >= 0.005) & (bleed_gate_f < 0.25))) * 0.04, 2)
    gate = np.interp(np.linspace(0, nf - 1, n), np.arange(nf), bleed_gate_f)
    return vocal_mono * gate, muted_sec


def run_f0_qa_gate(rvc_vocal_path, orig_vocal_path, pitch_shift=0, sr=44100, stage1_rms_path='', inst_path=''):
    """
    自动 F0 八度跳变/卡顿 + 人声完整度 + 间奏鬼叫检测 + 超高音多声部识别（v2 全自动音质门禁）：
      - 对比 Pre-RVC 原主唱干声与 RVC/SVC 换声干声的 Praat F0 基频轨迹；
      - 对比 Stage 1 完整原人声包络与换声成品能量覆盖率，揪出任何 >=3s 丢声/副歌蒸发窗口；
      - 结合伴奏轨自动扫出纯间奏/尾奏中的低 VBR 乐器漏音鬼叫窗口 (phantom_windows)，输出 auto_mute_ranges 供 post_rvc 自动无痕静音；
      - 自动识别持续高音多声部重叠吟唱段 (polyphonic_high_windows)，输出 ethereal_high_ranges 供 post_rvc 自动空灵柔化。
    """
    import base64

    rvc, _ = load_mono(rvc_vocal_path, sr)
    orig, _ = load_mono(orig_vocal_path, sr)
    n = min(len(rvc), len(orig))
    if n < sr:
        return {
            'passed': True,
            'octave_glitch_pct': 0.0,
            'excess_jump_pct': 0.0,
            'vocal_coverage_pct': 100.0,
            'glitch_windows': [],
            'missing_windows': [],
            'summary': 'short_skip',
        }
    rvc = rvc[:n]
    orig = orig[:n]

    snd_o = parselmouth.Sound(orig, sampling_frequency=sr)
    snd_r = parselmouth.Sound(rvc, sampling_frequency=sr)
    # 提升上限至 1150Hz，避免 >950Hz 假声/多声部叠唱尖啸被 Praat 判成无声而漏检
    pit_o = snd_o.to_pitch(time_step=0.02, pitch_floor=70.0, pitch_ceiling=1150.0)
    pit_r = snd_r.to_pitch(time_step=0.02, pitch_floor=70.0, pitch_ceiling=1150.0)
    f_o = pit_o.selected_array['frequency']
    f_r = pit_r.selected_array['frequency']
    m_len = min(len(f_o), len(f_r))
    f_o = f_o[:m_len]
    f_r = f_r[:m_len]

    # 20ms (50Hz) 能量包络：用于 F0 门限与「人声完整度/副歌丢声」双检
    hop = max(1, int(sr * 0.02))
    e_r = np.array([calc_rms(rvc[i * hop:min(n, (i + 1) * hop)]) for i in range(m_len)], dtype=np.float64)
    e_o = np.array([calc_rms(orig[i * hop:min(n, (i + 1) * hop)]) for i in range(m_len)], dtype=np.float64)

    # 若传入 Modal Stage 1 (BS-RoFormer 未经 Karaoke 裁切) 的 50Hz 完整原人声包络，用它作覆盖率金标准！
    e_ref = e_o
    poly_50 = None
    if stage1_rms_path and os.path.exists(stage1_rms_path):
        try:
            with open(stage1_rms_path, 'r', encoding='utf-8') as f:
                s1 = json.load(f)
            b64 = str(s1.get('full_rms_50hz_b64', '') or '').strip()
            if b64:
                u8 = np.frombuffer(base64.b64decode(b64), dtype=np.uint8).astype(np.float64)
                if len(u8) >= 20:
                    db = -60.0 + u8 * (60.0 / 255.0)
                    lin = 10.0 ** (db / 20.0)
                    e_ref = np.interp(np.linspace(0, len(lin) - 1, m_len), np.arange(len(lin)), lin)
            pb64 = str(s1.get('polyphony_50hz_b64', '') or '').strip()
            if pb64:
                pu8 = np.frombuffer(base64.b64decode(pb64), dtype=np.uint8).astype(np.float64)
                if len(pu8) >= 20:
                    poly_50 = np.interp(np.linspace(0, len(pu8) - 1, m_len), np.arange(len(pu8)), pu8 / 255.0)
        except Exception:
            e_ref = e_o

    # 人声存活率 + 连续丢声窗口检测（彻底堵住“整段副歌蒸发却报 PASS”的漏洞！）
    ref_p90 = float(np.percentile(e_ref, 90)) if len(e_ref) else 0.0
    rvc_p90 = float(np.percentile(e_r, 90)) if len(e_r) else 0.0
    ref_active = e_ref >= max(0.014, ref_p90 * 0.16)
    rvc_active = e_r >= max(0.008, rvc_p90 * 0.10)
    n_ref_active = int(np.sum(ref_active))
    vocal_coverage_pct = float(100.0 * np.mean(rvc_active[ref_active])) if n_ref_active >= 25 else 100.0

    missing_windows = []
    total_dur_sec = n / float(sr)
    if n_ref_active >= 25:
        miss_win_f = int(3.0 / 0.02)
        miss_stride_f = int(1.0 / 0.02)
        for sf_i in range(0, m_len, miss_stride_f):
            ef_i = min(m_len, sf_i + miss_win_f)
            s_sec_c = sf_i * 0.02
            sl_ref = ref_active[sf_i:ef_i]
            n_ra = int(np.sum(sl_ref))
            if n_ra < int(0.55 * (ef_i - sf_i)) or n_ra < 45:
                continue
            # 忽略末尾最后 12 秒里的极弱伴奏/淡出尾音误报（仅当原唱能量明显低于 p90*0.35 时放过，主唱实唱段绝不放过）
            if s_sec_c >= max(0.0, total_dur_sec - 12.0) and float(np.percentile(e_ref[sf_i:ef_i], 80)) < max(0.025, ref_p90 * 0.35):
                continue
            sl_cov = float(100.0 * np.mean(rvc_active[sf_i:ef_i][sl_ref]))
            if sl_cov < 28.0:
                s_sec = int(round(s_sec_c))
                e_sec = int(round(ef_i * 0.02))
                if missing_windows and s_sec <= missing_windows[-1]['end_sec']:
                    missing_windows[-1]['end_sec'] = max(missing_windows[-1]['end_sec'], e_sec)
                    missing_windows[-1]['cov_pct'] = min(missing_windows[-1]['cov_pct'], round(sl_cov, 1))
                else:
                    missing_windows.append({
                        'start_sec': s_sec,
                        'end_sec': e_sec,
                        'cov_pct': round(sl_cov, 1),
                    })
    missing_windows = missing_windows[:10]
    has_long_missing = any((w['end_sec'] - w['start_sec']) >= 4 for w in missing_windows)

    e_th = max(0.010, float(np.percentile(e_r, 85)) * 0.14)
    both_voiced = (f_o > 75.0) & (f_r > 75.0) & (e_r >= e_th)
    n_voiced = int(np.sum(both_voiced))
    if n_voiced < 20:
        cov_ok = (vocal_coverage_pct >= 78.0) and (not has_long_missing)
        return {
            'passed': bool(cov_ok),
            'voiced_frames': n_voiced,
            'octave_glitch_pct': 0.0,
            'excess_jump_pct': 0.0,
            'vocal_coverage_pct': round(vocal_coverage_pct, 1),
            'glitch_windows': [],
            'missing_windows': missing_windows,
            'summary': f"{'PASS' if cov_ok else 'FAIL'} (few_voiced_frames, cov={vocal_coverage_pct:.1f}%, miss_wins={len(missing_windows)})",
        }

    expected = f_o[both_voiced] * (2.0 ** (float(pitch_shift) / 12.0))
    signed_err_st = 12.0 * np.log2((f_r[both_voiced] + 1e-6) / (expected + 1e-6))
    # 精准识别真正的 RVC/Seed-VC 异常（避免把 Praat 对原唱气声的半频误判冤枉成换声故障！）：
    #   1. 向下八度塌陷（男低音怪声）：原唱合法女声/目标音高 >= 210Hz，但换声跌落 > 7 半音且落入 < 180Hz 异常低频区；
    #   2. 向上倍频尖叫：原唱预期 <= 450Hz，但换声飙高 > 7 半音且冲破 > 760Hz 异常尖啸区；
    #   3. 多声部和声撕裂尖啸：换声冲破 > 920Hz 且偏离原唱 > 4 半音。
    r_v = f_r[both_voiced]
    bad_frame = (
        ((expected >= 210.0) & (signed_err_st < -7.0) & (r_v < 180.0))
        | ((expected <= 450.0) & (signed_err_st > 7.0) & (r_v > 760.0))
        | ((r_v > 920.0) & (signed_err_st > 4.0))
    )
    octave_glitch_pct = float(100.0 * np.mean(bad_frame))

    # 统计新增的连续剧烈跳变（排除原唱本身合法的大跳音程），并定位每帧局部震荡
    vo_idx = np.flatnonzero(both_voiced)
    vo_r = f_r[both_voiced]
    vo_o = f_o[both_voiced]
    step_r_st = np.abs(12.0 * np.log2((vo_r[1:] + 1e-6) / (vo_r[:-1] + 1e-6)))
    step_o_st = np.abs(12.0 * np.log2((vo_o[1:] + 1e-6) / (vo_o[:-1] + 1e-6)))
    j_r = float(100.0 * np.mean(step_r_st > 5.0))
    j_o = float(100.0 * np.mean(step_o_st > 5.0))
    excess_jump_pct = max(0.0, j_r - j_o)

    full_bad = np.zeros(m_len, dtype=bool)
    full_bad[both_voiced] = bad_frame
    full_excess_jump = np.zeros(m_len, dtype=bool)
    if len(vo_idx) > 1:
        near_adj = (vo_idx[1:] - vo_idx[:-1]) <= 4  # <= 80ms 相邻有声帧
        excess_j = near_adj & (step_r_st > 5.5) & (step_o_st < 4.0)
        full_excess_jump[vo_idx[1:][excess_j]] = True

    # 3 秒滑动窗口（步长 1.5s）精准揪出孤立 2~4 秒破音/多声部叠唱撕裂段，避免被整首 4 分钟平均值稀释！
    raw_wins = []
    win_f = int(3.0 / 0.02)
    stride_f = int(1.5 / 0.02)
    for start_f in range(0, m_len, stride_f):
        end_f = min(m_len, start_f + win_f)
        sl_v = both_voiced[start_f:end_f]
        if int(np.sum(sl_v)) < 12:
            continue
        sl_bad = float(100.0 * np.mean(full_bad[start_f:end_f][sl_v]))
        sl_jmp = float(100.0 * np.mean(full_excess_jump[start_f:end_f][sl_v]))
        if sl_bad >= 12.0 or sl_jmp >= 18.0 or (sl_bad + sl_jmp) >= 22.0:
            s_sec = int(round(start_f * 0.02))
            e_sec = int(round(end_f * 0.02))
            if raw_wins and s_sec <= raw_wins[-1]['end_sec']:
                raw_wins[-1]['end_sec'] = max(raw_wins[-1]['end_sec'], e_sec)
                raw_wins[-1]['bad_pct'] = max(raw_wins[-1]['bad_pct'], round(sl_bad, 1))
                raw_wins[-1]['jump_pct'] = max(raw_wins[-1]['jump_pct'], round(sl_jmp, 1))
            else:
                raw_wins.append({
                    'start_sec': s_sec,
                    'end_sec': e_sec,
                    'bad_pct': round(sl_bad, 1),
                    'jump_pct': round(sl_jmp, 1),
                })
    glitch_windows = raw_wins[:10]

    # 3) 间奏/尾奏鬼叫检测（phantom_windows）：结合伴奏轨 VBR 揪出孤立低置信乐器漏音，输出 auto_mute_ranges 供 post_rvc 自动静音！
    phantom_windows = []
    if inst_path and os.path.exists(inst_path):
        try:
            inst_m, _ = load_mono(inst_path, sr)
            if len(inst_m) < n:
                inst_m = np.pad(inst_m, (0, n - len(inst_m)))
            else:
                inst_m = inst_m[:n]
            e_b = np.array([calc_rms(inst_m[i * hop:min(n, (i + 1) * hop)]) for i in range(m_len)], dtype=np.float64)
            e_o_sm = gaussian_filter1d(e_o, 3.0)
            e_r_sm = gaussian_filter1d(e_r, 3.0)
            e_b_sm = gaussian_filter1d(e_b, 4.0)
            vbr_o = e_o_sm / (e_b_sm + 1e-6)
            act_o_vals = e_o_sm[e_o_sm >= 0.018]
            p90_ao = float(np.percentile(act_o_vals, 90)) if len(act_o_vals) >= 40 else float(np.percentile(e_o_sm, 90))
            r_on = e_r_sm >= max(0.014, rvc_p90 * 0.12)
            # 合并 <= 360ms (18 frames) 的词间短停顿
            r_merged = r_on.copy()
            last_t = -999
            for ti in range(m_len):
                if r_on[ti]:
                    if 0 <= last_t and (ti - last_t) <= 18:
                        r_merged[last_t:ti + 1] = True
                    last_t = ti
            r_isls = []
            ti = 0
            while ti < m_len:
                if r_merged[ti]:
                    tj = ti
                    while tj < m_len and r_merged[tj]:
                        tj += 1
                    r_isls.append((ti, tj))
                    ti = tj
                else:
                    ti += 1
            for k_i, (ti, tj) in enumerate(r_isls):
                dur_s = (tj - ti) * 0.02
                gl = ((ti - r_isls[k_i - 1][1]) if k_i > 0 else ti) * 0.02
                gr = ((r_isls[k_i + 1][0] - tj) if (k_i + 1) < len(r_isls) else (m_len - tj)) * 0.02
                if gl >= 0.9 and gr >= 0.9:
                    med_v = float(np.median(vbr_o[ti:tj]))
                    p90_v = float(np.percentile(vbr_o[ti:tj], 90))
                    p90_eo = float(np.percentile(e_o_sm[ti:tj], 90))
                    is_phantom = False
                    if dur_s < 3.4:
                        if not ((med_v >= 0.32 and p90_eo >= max(0.050, p90_ao * 0.30)) or (p90_v >= 0.55 and p90_eo >= max(0.072, p90_ao * 0.42))):
                            is_phantom = True
                    elif med_v < 0.22 or p90_eo < max(0.036, p90_ao * 0.22):
                        is_phantom = True
                    if is_phantom:
                        phantom_windows.append({
                            'start_sec': round(max(0.0, ti * 0.02 - 0.15), 2),
                            'end_sec': round(min(n / float(sr), tj * 0.02 + 0.15), 2),
                            'med_vbr': round(med_v, 3),
                        })
        except Exception:
            pass
    phantom_windows = phantom_windows[:12]
    auto_mute_ranges = ','.join(f"{w['start_sec']}:{w['end_sec']}" for w in phantom_windows)

    # 4) 高音空灵/包房混响切换默认关闭（用户明确反馈在 445Hz 边界来回切换会像反复进出闷沉的 KTV 包房，保持全曲一致干净音色！）
    #    仅在显式设置环境变量 ENABLE_ETHEREAL_HIGH=1 时才启用旧版高音大厅柔化
    ethereal_windows = []
    ethereal_high_ranges = ''
    if os.environ.get('ENABLE_ETHEREAL_HIGH') == '1':
        try:
            harm_o = snd_o.to_harmonicity(time_step=0.02, minimum_pitch=65.0)
            hnr_o = harm_o.values[0][:m_len]
            if len(hnr_o) < m_len:
                hnr_o = np.pad(hnr_o, (0, m_len - len(hnr_o)), constant_values=20.0)
            win_eh = int(4.0 / 0.02)
            stride_eh = int(1.0 / 0.02)
            for sf_i in range(0, max(1, m_len - win_eh + 1), stride_eh):
                ef_i = min(m_len, sf_i + win_eh)
                fr_sl = f_r[sf_i:ef_i]
                er_sl = e_r[sf_i:ef_i]
                v_mask = (fr_sl > 80.0) & (er_sl >= max(0.020, rvc_p90 * 0.20))
                if int(np.sum(v_mask)) < int(0.60 * (ef_i - sf_i)):
                    continue
                p75_f = float(np.percentile(fr_sl[v_mask], 75))
                p90_f = float(np.percentile(fr_sl[v_mask], 90))
                poly_mean = float(np.mean(poly_50[sf_i:ef_i][v_mask])) if poly_50 is not None else 0.0
                valid_hnr = hnr_o[sf_i:ef_i][v_mask & (hnr_o[sf_i:ef_i] > -40.0)]
                med_hnr = float(np.median(valid_hnr)) if len(valid_hnr) >= 10 else 18.0
                is_poly_high = (
                    (poly_mean >= 0.55 and p75_f >= 395.0)
                    or (poly_mean >= 0.45 and p75_f >= 445.0 and p90_f >= 525.0)
                    or (med_hnr < 13.5 and p75_f >= 445.0 and p90_f >= 550.0)
                    or (p90_f >= 640.0)
                )
                if is_poly_high:
                    s_sec = round(sf_i * 0.02, 2)
                    e_sec = round(ef_i * 0.02, 2)
                    if ethereal_windows and s_sec <= ethereal_windows[-1]['end_sec'] + 1.5:
                        ethereal_windows[-1]['end_sec'] = max(ethereal_windows[-1]['end_sec'], e_sec)
                        ethereal_windows[-1]['p90_hz'] = max(ethereal_windows[-1]['p90_hz'], round(p90_f, 1))
                    else:
                        ethereal_windows.append({'start_sec': s_sec, 'end_sec': e_sec, 'p90_hz': round(p90_f, 1), 'poly': round(poly_mean, 2)})
            ethereal_windows = [w for w in ethereal_windows if (w['end_sec'] - w['start_sec']) >= 5.5][:6]
        except Exception:
            ethereal_windows = []
        ethereal_high_ranges = ','.join(f"{max(0.0, w['start_sec'] - 0.3):.2f}:{w['end_sec'] + 0.4:.2f}" for w in ethereal_windows)

    # 收紧硬质检门禁：零八度跳变窗口 + 低全局跳变 + 人声覆盖 >= 84% + 无长丢声段
    passed = (
        (octave_glitch_pct < 2.2)
        and (excess_jump_pct < 2.0)
        and (vocal_coverage_pct >= 84.0)
        and (not has_long_missing)
        and (len(glitch_windows) == 0)
    )
    win_hint = ''
    if glitch_windows:
        win_tags = ','.join(f"{w['start_sec']}-{w['end_sec']}s" for w in glitch_windows[:4])
        win_hint += f" [glitch:{win_tags}]"
    if missing_windows:
        m_tags = ','.join(f"{w['start_sec']}-{w['end_sec']}s" for w in missing_windows[:4])
        win_hint += f" [missing:{m_tags}]"
    if phantom_windows:
        p_tags = ','.join(f"{w['start_sec']}-{w['end_sec']}s" for w in phantom_windows[:4])
        win_hint += f" [phantom_auto_mute:{p_tags}]"
    if ethereal_windows:
        e_tags = ','.join(f"{w['start_sec']}-{w['end_sec']}s" for w in ethereal_windows[:3])
        win_hint += f" [ethereal_high:{e_tags}]"
    summary = (
        f"{'PASS' if passed else 'FAIL'} "
        f"(cov={vocal_coverage_pct:.1f}%, octave_glitch={octave_glitch_pct:.1f}%, "
        f"excess_jump={excess_jump_pct:.1f}%, bad_wins={len(glitch_windows)}, miss_wins={len(missing_windows)}, "
        f"phantom={len(phantom_windows)}{win_hint})"
    )
    return {
        'passed': bool(passed),
        'voiced_frames': n_voiced,
        'vocal_coverage_pct': round(vocal_coverage_pct, 1),
        'octave_glitch_pct': round(octave_glitch_pct, 2),
        'excess_jump_pct': round(excess_jump_pct, 2),
        'glitch_windows': glitch_windows,
        'missing_windows': missing_windows,
        'phantom_windows': phantom_windows,
        'auto_mute_ranges': auto_mute_ranges,
        'ethereal_windows': ethereal_windows,
        'ethereal_high_ranges': ethereal_high_ranges,
        'summary': summary,
    }


def extract_clean_lead_vocal(path, target_sr=44100, gate_bleed=False, skip_wiener=False):
    """
    从 Demucs 立体声人声轨中提取纯净居中主唱干声：
      1. 普通模式：柔和平滑 STFT Mid/Side 维纳掩码抑制宽声场混响/合唱；
         studio_mv 高保真模式 (skip_wiener=True)：跳过 STFT 维纳掩码，采用零相位失真的纯净 Mid (0.5*(L+R))，
         彻底杜绝高音长音与假声翻折处出现水波相位伪影（多声部宽声场合唱交由 Post-RVC 立体声合唱护栏处理）；
      2. 95Hz 4阶高通：彻底切掉 Demucs 漏进的低频贝斯/大鼓/大提琴“嗡嗡”轰鸣；
      3. 可选乐句间漏音柔和门限：studio 模式仅对极安静纯底噪间隙轻度衰减，绝不误切气声/弱声尾音。
    """
    mid, side, is_stereo = load_stereo_mid_side(path, target_sr)
    if is_stereo and not skip_wiener:
        side_ratio = float(np.sum(side * side) / (np.sum(mid * mid) + 1e-9))
        if side_ratio > 0.045 and len(mid) > 4096:
            _, _, z_m = signal.stft(mid, fs=target_sr, nperseg=2048, noverlap=1536)
            _, _, z_s = signal.stft(side, fs=target_sr, nperseg=2048, noverlap=1536)
            pm = gaussian_filter(np.abs(z_m) ** 2, sigma=(1.4, 2.0))
            ps = gaussian_filter(np.abs(z_s) ** 2, sigma=(1.4, 2.0))
            mask = pm / (pm + 1.15 * ps + 1e-12)
            mask = np.clip(mask, 0.30, 1.0)
            _, lead = signal.istft(z_m * mask, fs=target_sr, nperseg=2048, noverlap=1536)
            if len(lead) >= len(mid):
                lead = lead[:len(mid)]
            else:
                lead = np.pad(lead, (0, len(mid) - len(lead)))
        else:
            lead = mid
    else:
        lead = mid

    lead = np.nan_to_num(lead.astype(np.float64), nan=0.0, posinf=0.0, neginf=0.0)
    # 95Hz 4阶高通切掉低频“嗡嗡”底噪
    b_hp, a_hp = signal.butter(4, 95.0 / (target_sr * 0.5), btype='high')
    lead = signal.lfilter(b_hp, a_hp, lead)

    if gate_bleed and len(lead) > target_sr:
        # studio 模式放宽检测阈值（0.045）并扩大保护边距（0.28s），绝不误切气声/假声起尾音
        th_ratio = 0.045 if skip_wiener else 0.080
        pad_sec = 0.28 if skip_wiener else 0.18
        phrases, _, _ = detect_phrases(lead, target_sr, hop_ms=15, min_gap_ms=220, thresh_ratio=th_ratio)
        if phrases:
            env = np.full(len(lead), 0.20, dtype=np.float64)  # 句间柔和衰减 -14dB
            pad = int(pad_sec * target_sr)
            for ps_t, pe_t in phrases:
                i0 = max(0, int(ps_t * target_sr) - pad)
                i1 = min(len(lead), int(pe_t * target_sr) + pad)
                env[i0:i1] = 1.0
            env = gaussian_filter1d(env, sigma=target_sr * 0.045)
            lead = lead * env

    return lead, target_sr


def calc_rms(x):
    if len(x) == 0:
        return 1e-6
    return float(np.sqrt(np.mean(x * x) + 1e-12))


def detect_phrases(y, sr, hop_ms=20, min_gap_ms=160, thresh_ratio=0.11):
    hop = int(sr * hop_ms / 1000)
    n_frames = max(1, len(y) // hop)
    rms = np.array([
        np.sqrt(np.mean(y[i * hop:(i + 1) * hop] ** 2) + 1e-12)
        for i in range(n_frames)
    ])
    rms_smooth = gaussian_filter1d(rms, sigma=2.0)
    p90 = float(np.percentile(rms_smooth, 90))
    thresh = max(0.008, p90 * thresh_ratio)
    active = rms_smooth >= thresh

    # 合并短于 min_gap_ms 的清辅音/字间停顿
    min_gap_frames = max(1, int(min_gap_ms / hop_ms))
    i = 0
    while i < len(active):
        if not active[i]:
            j = i
            while j < len(active) and not active[j]:
                j += 1
            if i > 0 and j < len(active) and (j - i) < min_gap_frames:
                active[i:j] = True
            i = j
        else:
            i += 1

    phrases = []
    i = 0
    while i < len(active):
        if active[i]:
            j = i
            while j < len(active) and active[j]:
                j += 1
            s = i * hop_ms / 1000.0
            e = j * hop_ms / 1000.0
            if e - s >= 0.16:
                phrases.append((s, e))
            i = j
        else:
            i += 1
    return phrases, rms_smooth, hop_ms


def find_phrase_locked_window(vocal, sr, min_dur=22.0, target_dur=40.0, max_dur=44.5, mid_raw=None, side_raw=None, max_internal_gap=0.0, allow_compact_gaps=False):
    """
    在 Demucs 分离出的纯净人声轨上做 10ms 级「按完整乐句锁边」裁剪定位：
      - 自动跳过开头 MV 电影对白/读白碎片（后面紧跟 >=4.5s 超长纯伴奏空档的短段）；
      - 起点严格落在完整首句之前的静音间隙（跳过被粗切片截断的残句，绝不从一句中间开唱）；
      - 遇到快节奏连唱超长段 (>8.5s) 自动按能量谷底细分句界，避免整段副歌粘成一句；
      - 终点严格落在完整乐句结尾后的静音间隙（严格 < 下一句起点 - 0.16s，绝不漏唱下一句半个字）；
      - 结合 Praat HNR 谐波清晰度 + 基频跳变率 + 逐句立体声宽度(Side/Mid 比)，精准识别多人合唱/喊麦混沌区并在其之前干净收尾！
    """
    total_dur = len(vocal) / float(sr)
    phrases, rms_s, hop_ms = detect_phrases(vocal, sr, hop_ms=15, min_gap_ms=220, thresh_ratio=0.075)
    if not phrases:
        return {
            'start': 0.0,
            'end': round(min(total_dur, target_dur), 3),
            'dur': round(min(total_dur, target_dur), 3),
            'phrases': 0,
            'avg_hnr': 0.0,
        }

    # 若快歌把整段粘成 >8.5s 超长句，在局部能量谷底细分句界（保证能切在合理乐句之间）
    refined = []
    for ps, pe in phrases:
        if pe - ps <= 8.5:
            refined.append((ps, pe))
            continue
        sub_phrases, _, _ = detect_phrases(
            vocal[int(ps * sr):int(pe * sr)], sr, hop_ms=15, min_gap_ms=100, thresh_ratio=0.16
        )
        if len(sub_phrases) >= 2:
            for sp, ep in sub_phrases:
                refined.append((ps + sp, ps + ep))
        else:
            refined.append((ps, pe))
    phrases = refined

    # 计算逐帧谐波清晰度 HNR 与基频连续性（识别多人喊麦/重合唱/说唱混沌段）
    hnr_vals, hnr_t0, hnr_dt = None, 0.0, 0.01
    f0_vals, f0_t0, f0_dt = None, 0.0, 0.01
    try:
        snd = parselmouth.Sound(vocal, sampling_frequency=sr)
        harm = call(snd, 'To Harmonicity (cc)', 0.01, 75, 0.1, 1.0)
        hnr_vals, hnr_t0, hnr_dt = harm.values[0], harm.x1, harm.dx
        pit = snd.to_pitch(time_step=0.01, pitch_floor=75, pitch_ceiling=680)
        f0_vals = pit.selected_array['frequency']
        f0_t0, f0_dt = pit.x1, pit.dx
    except Exception:
        pass

    def phrase_quality(ps_t, pe_t):
        hnr = 12.0
        if hnr_vals is not None and len(hnr_vals) > 0:
            i0 = max(0, int((ps_t - hnr_t0) / hnr_dt))
            i1 = min(len(hnr_vals), int((pe_t - hnr_t0) / hnr_dt) + 1)
            seg = hnr_vals[i0:i1]
            seg = seg[seg > -100.0]
            if len(seg) >= 3:
                hnr = float(np.median(seg))
        jump_rate = 0.0
        if f0_vals is not None and len(f0_vals) > 0:
            j0 = max(0, int((ps_t - f0_t0) / f0_dt))
            j1 = min(len(f0_vals), int((pe_t - f0_t0) / f0_dt) + 1)
            fseg = f0_vals[j0:j1]
            voiced = fseg[fseg > 0]
            if len(voiced) >= 6:
                diffs = np.abs(np.diff(np.log2(voiced + 1e-6))) * 12.0
                jump_rate = float(np.mean(diffs > 3.5))
        side_ratio = 0.0
        if mid_raw is not None and side_raw is not None and len(mid_raw) == len(side_raw):
            s0 = max(0, int(ps_t * sr))
            s1 = min(len(mid_raw), int(pe_t * sr))
            if s1 > s0 + 100:
                m_e = float(np.sum(mid_raw[s0:s1] ** 2)) + 1e-9
                s_e = float(np.sum(side_raw[s0:s1] ** 2))
                side_ratio = s_e / m_e
        return hnr, jump_rate, side_ratio

    p_quals = [phrase_quality(ps, pe) for ps, pe in phrases]
    p_hnrs = [q[0] for q in p_quals]
    p_jumps = [q[1] for q in p_quals]
    p_sides = [q[2] for q in p_quals]
    p_rms = []
    for ps_t, pe_t in phrases:
        s0 = max(0, int(ps_t * sr))
        s1 = min(len(vocal), int(pe_t * sr))
        if s1 > s0 + 40:
            p_rms.append(float(np.sqrt(np.mean(vocal[s0:s1] ** 2) + 1e-12)))
        else:
            p_rms.append(0.0)
    song_rms_p75 = float(np.percentile([r for r in p_rms if r > 1e-5], 75)) if any(r > 1e-5 for r in p_rms) else 1.0
    # 基线独唱立体声宽度（用于识别副歌突然切进多人大合唱/宽声场喊麦的跳变！）
    solo_side_base = float(np.percentile(p_sides[:max(2, len(p_sides) // 2)], 40)) if p_sides else 0.0

    def is_chaotic_phrase(idx_p):
        hnr_bad = p_hnrs[idx_p] < 9.2
        jump_bad = p_jumps[idx_p] > 0.12
        # 立体声宽度相对前面独唱段暴涨 (>2.4x 且绝对值 >0.22)，典型多人合唱/双声部重唱特征
        chorus_spike = (p_sides[idx_p] > max(0.24, solo_side_base * 2.4))
        return hnr_bad or jump_bad or chorus_spike

    def compute_bounds(s_idx, k_idx, max_lead=0.95):
        ps0_l = phrases[s_idx][0]
        prev_e = phrases[s_idx - 1][1] if s_idx > 0 else 0.0
        gb = max(0.0, ps0_l - prev_e)
        if s_idx == 0:
            lp = min(max_lead, gb)
        else:
            lp = min(max_lead, max(0.18, gb * 0.50))
            if ps0_l - lp < prev_e + 0.18:
                lp = max(0.05, ps0_l - (prev_e + 0.18))
        ts = max(0.0, ps0_l - lp)

        pe_k = phrases[k_idx][1]
        ns = phrases[k_idx + 1][0] if k_idx + 1 < len(phrases) else total_dur
        ga = max(0.0, ns - pe_k)
        tp = min(1.05, max(0.16, ga * 0.55))
        if k_idx + 1 < len(phrases):
            max_se = ns - 0.16
            te = min(pe_k + tp, max_se)
            if te <= pe_k + 0.03:
                return None
        else:
            te = min(total_dur, pe_k + 1.00)
        return ts, te, gb, ga

    # ── 高潮精剪模式（max_internal_gap > 0）：
    #    - allow_compact_gaps=True（默认 B 站高潮精剪）：允许跨越 <=2 段纯伴奏间奏以保留「铺垫+高潮」完整叙事，
    #      按「间奏无痕剪短至 ~1.9s 后的有效时长」打分，避免把前段铺垫整段砍掉只剩 18 秒！
    #    - allow_compact_gaps=False：严格单连续唱段岛，严禁跨岛。──
    if max_internal_gap and max_internal_gap > 0.5:
        islands = []
        isl_start = 0
        for idx_p in range(len(phrases) - 1):
            gap_i = phrases[idx_p + 1][0] - phrases[idx_p][1]
            if gap_i > max_internal_gap:
                islands.append((isl_start, idx_p))
                isl_start = idx_p + 1
        islands.append((isl_start, len(phrases) - 1))

        valid_islands = []
        for a, b in islands:
            span = phrases[b][1] - phrases[a][0]
            if span >= 5.0 and (b - a + 1) >= 2:
                valid_islands.append((a, b, span))
        if not valid_islands:
            valid_islands = [(a, b, phrases[b][1] - phrases[a][0]) for a, b in islands]

        if allow_compact_gaps:
            # 枚举全曲逻辑完整的起止乐句对 (s_idx, k_idx)，最多跨越 2 段可无痕剪短的间奏
            best_cand = None
            best_score = -1e9
            keep_g = 1.9
            for s_idx in range(len(phrases)):
                if (phrases[s_idx][1] - phrases[s_idx][0]) < 0.35:
                    continue
                if s_idx == 0 and len(phrases) >= 2 and phrases[0][0] < 0.15:
                    continue
                for k_idx in range(s_idx, len(phrases)):
                    bnds = compute_bounds(s_idx, k_idx, max_lead=0.55)
                    if bnds is None:
                        continue
                    ts, te, gb, ga = bnds
                    raw_dur = te - ts
                    if raw_dur > max_dur + 48.0:
                        break
                    in_gaps = [max(0.0, phrases[j + 1][0] - phrases[j][1]) for j in range(s_idx, k_idx)]
                    long_gaps = [g for g in in_gaps if g > max_internal_gap]
                    if len(long_gaps) > 2:
                        break
                    saved_sec = sum(max(0.0, g - keep_g) for g in long_gaps)
                    eff_dur = raw_dur - saved_sec
                    if eff_dur < min_dur or eff_dur > max_dur:
                        continue

                    max_ig_after = max([min(g, keep_g) if g > max_internal_gap else g for g in in_gaps], default=0.0)
                    active_v = sum(max(0.0, phrases[j][1] - phrases[j][0]) for j in range(s_idx, k_idx + 1))
                    v_ratio = active_v / max(1.0, eff_dur)

                    start_bonus = 30.0 if (s_idx == 0 or gb >= 1.2) else (12.0 if gb >= 0.55 else -10.0)
                    end_bonus = 38.0 if (k_idx == len(phrases) - 1 or ga >= 1.4) else (18.0 if ga >= 0.75 else -12.0)
                    seg_rms = float(np.median(p_rms[s_idx:k_idx + 1]))
                    energy_ratio = seg_rms / max(1e-6, song_rms_p75)
                    chorus_energy_bonus = min(34.0, energy_ratio * 26.0)
                    pos_frac = ts / max(1.0, total_dur)
                    chorus_pos_bonus = 22.0 if (0.12 <= pos_frac <= 0.78) else 10.0
                    density_bonus = (v_ratio - 0.55) * 60.0
                    dur_penalty = abs(eff_dur - target_dur) * 0.75
                    # 轻微偏好少切刀（0 刀微优于 1 刀，但完整 40s 铺垫+副歌远胜 18s 单段）
                    cut_penalty = len(long_gaps) * 6.0
                    kept_k = k_idx - s_idx + 1
                    stanza_bonus = 14.0 if (kept_k >= 4 and kept_k % 4 == 0) else (5.0 if kept_k % 2 == 0 else -4.0)
                    chaos_pen = sum(24.0 + (phrases[j][1] - phrases[j][0]) * 3.0 for j in range(s_idx, k_idx + 1) if is_chaotic_phrase(j))

                    sc = start_bonus + end_bonus + chorus_energy_bonus + chorus_pos_bonus + density_bonus + stanza_bonus - dur_penalty - cut_penalty - chaos_pen
                    if sc > best_score:
                        best_score = sc
                        best_cand = (s_idx, k_idx, ts, te, max_ig_after, v_ratio, float(np.mean(p_hnrs[s_idx:k_idx + 1])), eff_dur, len(long_gaps))

            if best_cand is not None:
                start_idx, end_idx, trim_start, trim_end, max_ig, v_ratio, avg_h, eff_dur, n_cuts = best_cand
                kept = end_idx - start_idx + 1
                phrases_detail = []
                for idx_p, (ps_t, pe_t) in enumerate(phrases):
                    nxt = phrases[idx_p + 1][0] if idx_p + 1 < len(phrases) else total_dur
                    phrases_detail.append({
                        'idx': idx_p,
                        'start': round(float(ps_t), 3),
                        'end': round(float(pe_t), 3),
                        'dur': round(float(pe_t - ps_t), 3),
                        'gap_after': round(float(max(0.0, nxt - pe_t)), 3),
                        'hnr': round(float(p_hnrs[idx_p]), 1),
                        'rms': round(float(p_rms[idx_p]), 4),
                        'side_ratio': round(float(p_sides[idx_p]), 3),
                        'chaotic': bool(is_chaotic_phrase(idx_p)),
                    })
                return {
                    'start': round(float(trim_start), 3),
                    'end': round(float(trim_end), 3),
                    'dur': round(float(trim_end - trim_start), 3),
                    'effective_dur': round(float(eff_dur), 3),
                    'planned_interlude_cuts': int(n_cuts),
                    'start_idx': int(start_idx),
                    'end_idx': int(end_idx),
                    'phrases': int(kept),
                    'total_phrases': int(len(phrases)),
                    'total_dur': round(float(total_dur), 3),
                    'avg_hnr': round(float(avg_h), 1),
                    'max_internal_gap': round(float(max_ig), 2),
                    'vocal_active_ratio': round(float(v_ratio), 3),
                    'islands': [{'start_idx': a, 'end_idx': b, 'start': round(phrases[a][0], 2), 'end': round(phrases[b][1], 2), 'dur': round(sp, 2)} for a, b, sp in valid_islands],
                    'phrases_detail': phrases_detail,
                }

        # 非剪间奏模式或未找到可压缩长窗口时：回退纯单连续唱段岛选择
        longest_isl = max((x[2] for x in valid_islands), default=0.0)
        eff_min = min_dur if longest_isl >= min_dur else max(15.0, min(min_dur, longest_isl * 0.85))

        best_cand = None
        best_score = -1e9
        for isl_a, isl_b, _ in valid_islands:
            for s_idx in range(isl_a, isl_b + 1):
                if (phrases[s_idx][1] - phrases[s_idx][0]) < 0.35:
                    continue
                if s_idx == 0 and len(phrases) >= 2 and phrases[0][0] < 0.15 and s_idx < isl_b:
                    continue
                for k_idx in range(s_idx, isl_b + 1):
                    bnds = compute_bounds(s_idx, k_idx, max_lead=0.55)
                    if bnds is None:
                        continue
                    ts, te, gb, ga = bnds
                    dur_k = te - ts
                    if dur_k < eff_min or dur_k > max_dur:
                        continue

                    in_gaps = [max(0.0, phrases[j + 1][0] - phrases[j][1]) for j in range(s_idx, k_idx)]
                    max_ig = max(in_gaps) if in_gaps else 0.0
                    active_v = sum(max(0.0, phrases[j][1] - phrases[j][0]) for j in range(s_idx, k_idx + 1))
                    v_ratio = active_v / max(1.0, dur_k)

                    start_bonus = 30.0 if (s_idx == isl_a or gb >= 1.2) else (12.0 if gb >= 0.55 else -8.0)
                    end_bonus = 38.0 if (k_idx == isl_b or ga >= 1.4) else (18.0 if ga >= 0.75 else -10.0)
                    seg_rms = float(np.median(p_rms[s_idx:k_idx + 1]))
                    energy_ratio = seg_rms / max(1e-6, song_rms_p75)
                    chorus_energy_bonus = min(34.0, energy_ratio * 26.0)
                    pos_frac = ts / max(1.0, total_dur)
                    chorus_pos_bonus = 24.0 if (0.18 <= pos_frac <= 0.85) else (10.0 if pos_frac < 0.18 else 6.0)
                    density_bonus = (v_ratio - 0.55) * 65.0 - max(0.0, max_ig - 2.6) * 8.0
                    dur_penalty = abs(dur_k - target_dur) * 0.65
                    kept_k = k_idx - s_idx + 1
                    stanza_bonus = 14.0 if (kept_k >= 4 and kept_k % 4 == 0) else (5.0 if kept_k % 2 == 0 else -4.0)
                    chaos_pen = sum(24.0 + (phrases[j][1] - phrases[j][0]) * 3.0 for j in range(s_idx, k_idx + 1) if is_chaotic_phrase(j))

                    sc = start_bonus + end_bonus + chorus_energy_bonus + chorus_pos_bonus + density_bonus + stanza_bonus - dur_penalty - chaos_pen
                    if sc > best_score:
                        best_score = sc
                        best_cand = (s_idx, k_idx, ts, te, max_ig, v_ratio, float(np.mean(p_hnrs[s_idx:k_idx + 1])))

        if best_cand is not None:
            start_idx, end_idx, trim_start, trim_end, max_ig, v_ratio, avg_h = best_cand
            kept = end_idx - start_idx + 1
            phrases_detail = []
            for idx_p, (ps_t, pe_t) in enumerate(phrases):
                nxt = phrases[idx_p + 1][0] if idx_p + 1 < len(phrases) else total_dur
                phrases_detail.append({
                    'idx': idx_p,
                    'start': round(float(ps_t), 3),
                    'end': round(float(pe_t), 3),
                    'dur': round(float(pe_t - ps_t), 3),
                    'gap_after': round(float(max(0.0, nxt - pe_t)), 3),
                    'hnr': round(float(p_hnrs[idx_p]), 1),
                    'rms': round(float(p_rms[idx_p]), 4),
                    'side_ratio': round(float(p_sides[idx_p]), 3),
                    'chaotic': bool(is_chaotic_phrase(idx_p)),
                })
            return {
                'start': round(float(trim_start), 3),
                'end': round(float(trim_end), 3),
                'dur': round(float(trim_end - trim_start), 3),
                'start_idx': int(start_idx),
                'end_idx': int(end_idx),
                'phrases': int(kept),
                'total_phrases': int(len(phrases)),
                'total_dur': round(float(total_dur), 3),
                'avg_hnr': round(float(avg_h), 1),
                'max_internal_gap': round(float(max_ig), 2),
                'vocal_active_ratio': round(float(v_ratio), 3),
                'islands': [{'start_idx': a, 'end_idx': b, 'start': round(phrases[a][0], 2), 'end': round(phrases[b][1], 2), 'dur': round(sp, 2)} for a, b, sp in valid_islands],
                'phrases_detail': phrases_detail,
            }

    # 1) 起点：跳过开头残句 + 跳过 MV 电影台词开场（后面紧跟 >=4.5s 超长纯伴奏停顿的短段）
    start_idx = 0
    if len(phrases) >= 2 and phrases[0][0] < 0.18:
        start_idx = 1
    while start_idx + 1 < len(phrases):
        ps_cur, pe_cur = phrases[start_idx]
        gap_next = phrases[start_idx + 1][0] - pe_cur
        remaining_after = total_dur - phrases[start_idx + 1][0]
        is_mv_dialogue_intro = (gap_next >= 4.5 and (pe_cur - ps_cur) <= 5.5 and remaining_after >= min_dur)
        if (pe_cur - ps_cur) < 0.45 or is_mv_dialogue_intro:
            start_idx += 1
        else:
            break

    ps0 = phrases[start_idx][0]
    prev_end = phrases[start_idx - 1][1] if start_idx > 0 else 0.0
    gap_before = max(0.0, ps0 - prev_end)
    if start_idx == 0:
        lead_pad = min(0.95, gap_before)
    else:
        lead_pad = min(0.95, max(0.20, gap_before * 0.55))
        if ps0 - lead_pad < prev_end + 0.18:
            lead_pad = max(0.05, ps0 - (prev_end + 0.18))
    trim_start = max(0.0, ps0 - lead_pad)

    # 2) 终点：枚举完整乐句结尾，综合打分（段落级长停顿强加分 + 四句/偶数乐段结构加分 + 贴近目标时长 + 避开多人合唱/喊麦混沌尾段）
    best_k = None
    best_score = -1e9
    for k in range(start_idx, len(phrases)):
        pe_k = phrases[k][1]
        next_start = phrases[k + 1][0] if k + 1 < len(phrases) else total_dur
        gap_after = max(0.0, next_start - pe_k)
        tail_pad = min(1.10, max(0.16, gap_after * 0.55))
        if k + 1 < len(phrases):
            max_safe_end = next_start - 0.16
            cand_end = min(pe_k + tail_pad, max_safe_end)
            if cand_end <= pe_k + 0.03:
                continue
        else:
            cand_end = min(total_dur, pe_k + 1.05)

        dur_k = cand_end - trim_start
        if dur_k < min_dur or dur_k > max_dur:
            continue

        # 段落级大停顿（进间奏/换主副歌通常 >=1.3s~2.2s）远高于普通句间换气（0.4~0.8s），避免停在四句段落的第 3 句！
        if k == len(phrases) - 1:
            gap_bonus = 62.0
        elif gap_after >= 2.20:
            gap_bonus = 68.0
        elif gap_after >= 1.35:
            gap_bonus = 50.0
        elif gap_after >= 0.75:
            gap_bonus = 28.0
        elif gap_after >= 0.40:
            gap_bonus = 16.0
        elif gap_after >= 0.22:
            gap_bonus = 6.0
        else:
            gap_bonus = -14.0

        # 华语流行/民谣经典 4 句/8 句乐段结构偏好（作为无歌词降级兜底时的结构锚）
        kept_k = k - start_idx + 1
        stanza_cadence_bonus = 18.0 if (kept_k >= 4 and kept_k % 4 == 0) else (7.0 if (kept_k >= 2 and kept_k % 2 == 0) else -6.0)
        # 放缓时长惩罚斜率，宁可多唱 6~10 秒把完整 4 句乐段唱完，也不要为了卡死秒数在第 3 句腰斩！
        dur_penalty = abs(dur_k - target_dur) * 0.65

        chaos_penalty = 0.0
        for idx_p in range(start_idx, k + 1):
            span_p = phrases[idx_p][1] - phrases[idx_p][0]
            if is_chaotic_phrase(idx_p):
                chaos_penalty += 28.0 + span_p * 3.5
        next_is_chaos = (k + 1 < len(phrases)) and is_chaotic_phrase(k + 1)
        stop_before_chaos_bonus = 36.0 if next_is_chaos else 0.0

        score = gap_bonus + stanza_cadence_bonus + stop_before_chaos_bonus - dur_penalty - chaos_penalty
        if score > best_score:
            best_score = score
            best_k = (k, cand_end, gap_after, float(np.mean(p_hnrs[start_idx:k + 1])))

    if best_k is None:
        for k in range(len(phrases) - 1, start_idx - 1, -1):
            pe_k = phrases[k][1]
            next_start = phrases[k + 1][0] if k + 1 < len(phrases) else total_dur
            cand_end = min(pe_k + 0.50, next_start - 0.14) if k + 1 < len(phrases) else min(total_dur, pe_k + 0.95)
            if cand_end - trim_start <= max_dur and cand_end > trim_start + 12.0:
                best_k = (k, cand_end, max(0.0, next_start - pe_k), float(np.mean(p_hnrs[start_idx:k + 1])))
                break

    if best_k is None:
        trim_end = min(total_dur, trim_start + max_dur)
        avg_h = float(np.mean(p_hnrs)) if p_hnrs else 10.0
        end_idx = len(phrases) - 1
        kept = len(phrases)
    else:
        end_idx, trim_end, _, avg_h = best_k
        kept = end_idx - start_idx + 1

    phrases_detail = []
    for idx_p, (ps_t, pe_t) in enumerate(phrases):
        nxt = phrases[idx_p + 1][0] if idx_p + 1 < len(phrases) else total_dur
        phrases_detail.append({
            'idx': idx_p,
            'start': round(float(ps_t), 3),
            'end': round(float(pe_t), 3),
            'dur': round(float(pe_t - ps_t), 3),
            'gap_after': round(float(max(0.0, nxt - pe_t)), 3),
            'hnr': round(float(p_hnrs[idx_p]), 1),
            'side_ratio': round(float(p_sides[idx_p]), 3),
            'chaotic': bool(is_chaotic_phrase(idx_p)),
        })

    return {
        'start': round(float(trim_start), 3),
        'end': round(float(trim_end), 3),
        'dur': round(float(trim_end - trim_start), 3),
        'start_idx': int(start_idx),
        'end_idx': int(end_idx),
        'phrases': int(kept),
        'total_phrases': len(phrases),
        'avg_hnr': round(avg_h, 1),
        'total_dur': round(float(total_dur), 3),
        'phrases_detail': phrases_detail,
    }


def _estimate_beat_period(inst_mono, sr):
    """基于伴奏 10ms 瞬态能量自相关估算乐曲单拍周期 (0.33s~0.78s ≈ 77~182 BPM)。"""
    hop = max(1, int(sr * 0.01))
    n = len(inst_mono) // hop
    if n < 220:
        return 0.48
    frames = inst_mono[:n * hop].reshape(n, hop)
    rms = np.sqrt(np.mean(frames ** 2, axis=1) + 1e-12)
    onset = np.maximum(0.0, np.diff(rms))
    onset = onset - float(np.mean(onset))
    norm = float(np.dot(onset, onset))
    if norm < 1e-9:
        return 0.48
    max_lag = min(len(onset) - 1, 82)
    min_lag = 33  # ~182 BPM
    best_lag = 48
    best_score = -1e9
    for lag in range(min_lag, min(max_lag, 79)):
        c1 = float(np.dot(onset[:-lag], onset[lag:])) / norm
        # 2x 倍周期强协同（4/4 拍稳定确认）
        c2 = float(np.dot(onset[:-2 * lag], onset[2 * lag:])) / norm if 2 * lag < len(onset) else 0.0
        # 轻微偏向常见流行/国风 95~145 BPM 区间 (lag 41..63)
        prior = 0.06 if (41 <= lag <= 63) else 0.0
        sc = c1 * 0.72 + c2 * 0.28 + prior
        if sc > best_score:
            best_score = sc
            best_lag = lag
    return float(best_lag) * 0.01


def _spectral_vec_8band(mono, sr, center_sec, win_sec=0.28):
    c = int(round(center_sec * sr))
    hw = max(256, int(round(win_sec * 0.5 * sr)))
    i0 = max(0, c - hw)
    i1 = min(len(mono), c + hw)
    seg = mono[i0:i1]
    if len(seg) < 64:
        return np.zeros(8, dtype=np.float64)
    w = np.hanning(len(seg))
    spec = np.abs(np.fft.rfft(seg * w)) + 1e-7
    freqs = np.fft.rfftfreq(len(seg), 1.0 / sr)
    edges = [50, 120, 260, 520, 1050, 2100, 4200, 8400, 16000]
    v = np.zeros(8, dtype=np.float64)
    for b in range(8):
        m = (freqs >= edges[b]) & (freqs < edges[b + 1])
        v[b] = math.log10(float(np.mean(spec[m])) + 1e-7) if np.any(m) else -6.0
    nrm = float(np.linalg.norm(v)) + 1e-9
    return v / nrm


def _splice_equal_power(arr, cuts_samples, is_vocal=False, sr=44100):
    """按严格倒序执行等功率(cos/sin)交叉淡化拼接，保证 0 爆音、0 音量凹陷、多轨采样 100% 对齐。"""
    out = arr.copy()
    for a_i, b_i, xf_n in sorted(cuts_samples, key=lambda x: x[0], reverse=True):
        if b_i <= a_i or b_i >= len(out):
            continue
        half = xf_n // 2
        left_end = min(len(out), a_i + half)
        right_start = max(0, b_i - (xf_n - half))
        actual_xf = min(xf_n, left_end, len(out) - right_start)
        if actual_xf < 16:
            out = np.concatenate([out[:a_i], out[b_i:]], axis=0)
            continue
        u = np.linspace(0.0, math.pi * 0.5, actual_xf, dtype=np.float32)
        fade_out = np.cos(u)
        fade_in = np.sin(u)
        if out.ndim == 2:
            fade_out = fade_out[:, None]
            fade_in = fade_in[:, None]
        seg_l = out[:left_end - actual_xf]
        xf_l = out[left_end - actual_xf:left_end]
        xf_r = out[right_start:right_start + actual_xf]
        seg_r = out[right_start + actual_xf:]
        mixed = xf_l * fade_out + xf_r * fade_in
        if is_vocal:
            # 接缝正中位于纯间奏静音段：对人声轨接缝中心 ±0.12s 做柔和零衰减，彻底防残余漏音咔哒声
            mute_r = min(actual_xf // 2, int(0.12 * sr))
            if mute_r > 8:
                mid = actual_xf // 2
                ramp = 0.5 * (1.0 - np.cos(np.linspace(0.0, math.pi, mute_r, dtype=np.float32)))
                if out.ndim == 2:
                    ramp = ramp[:, None]
                mixed[mid - mute_r:mid] *= (1.0 - ramp)
                mixed[mid:mid + mute_r] *= ramp
        out = np.concatenate([seg_l, mixed, seg_r], axis=0)
    return out


def compact_long_interludes(
    vocal_path,
    out_vocal_path,
    inst_path='',
    out_inst_path='',
    backing_path='',
    out_backing_path='',
    max_gap=4.2,
    keep_gap=1.9,
    sr=44100,
):
    """
    高潮精剪「节拍对齐无痕剪短纯伴奏间奏」引擎：
      - 保留完整的前段铺垫与后段高潮人声（不暴力砍掉整段主歌/预副歌）；
      - 自动检出人声轨中所有 > max_gap 秒（默认 4.2s）的纯伴奏无人声间奏；
      - 测算伴奏局部 BPM，按整小节(4拍)或半小节(2拍)对齐裁剪长度，同时搜索频谱最贴合的拼接点，
        保留前句自然尾音 (>=0.72s) 与下句副歌起拍过门 (>=0.85s)，做等功率(cos/sin)交叉淡化；
      - 对 vocal / inst / backing 三轨应用 100% 相同的采样级切点，零相位漂移！
    """
    v_data, v_sr = sf.read(vocal_path, always_2d=True, dtype='float32')
    if v_sr != sr:
        v_data = np.stack([signal.resample_poly(v_data[:, c], sr, v_sr).astype(np.float32) for c in range(v_data.shape[1])], axis=1)
    orig_dur = len(v_data) / float(sr)

    clean_lead, _ = extract_clean_lead_vocal(vocal_path, sr, gate_bleed=False)
    phrases, _, _ = detect_phrases(clean_lead, sr, hop_ms=15, min_gap_ms=220, thresh_ratio=0.075)
    if len(phrases) < 2:
        return {'compacted': False, 'reason': 'too_few_phrases', 'cuts': [], 'orig_dur': round(orig_dur, 3), 'new_dur': round(orig_dur, 3)}

    long_gaps = []
    for i in range(len(phrases) - 1):
        g_start = phrases[i][1]
        g_end = phrases[i + 1][0]
        g_len = g_end - g_start
        if g_len > max_gap:
            long_gaps.append((g_start, g_end, g_len))

    if not long_gaps:
        return {'compacted': False, 'reason': 'no_long_interlude', 'cuts': [], 'orig_dur': round(orig_dur, 3), 'new_dur': round(orig_dur, 3)}

    i_data = None
    if inst_path and os.path.exists(inst_path):
        i_data, i_sr = sf.read(inst_path, always_2d=True, dtype='float32')
        if i_sr != sr:
            i_data = np.stack([signal.resample_poly(i_data[:, c], sr, i_sr).astype(np.float32) for c in range(i_data.shape[1])], axis=1)
        if len(i_data) != len(v_data):
            m = min(len(i_data), len(v_data))
            i_data = i_data[:m]
            v_data = v_data[:m]

    b_data = None
    if backing_path and os.path.exists(backing_path):
        b_data, b_sr = sf.read(backing_path, always_2d=True, dtype='float32')
        if b_sr != sr:
            b_data = np.stack([signal.resample_poly(b_data[:, c], sr, b_sr).astype(np.float32) for c in range(b_data.shape[1])], axis=1)
        if len(b_data) != len(v_data):
            m = min(len(b_data), len(v_data))
            b_data = b_data[:m]

    ref_mono = np.mean(i_data, axis=1) if i_data is not None else np.mean(v_data, axis=1)
    beat_sec = _estimate_beat_period(ref_mono, sr)
    bpm = round(60.0 / max(0.25, beat_sec), 1)
    half_bar = 2.0 * beat_sec
    xfade_sec = min(0.45, max(0.22, beat_sec * 0.70))

    cuts_samples = []
    cuts_meta = []
    for g_start, g_end, g_len in long_gaps:
        safe_l = g_start + 0.72
        safe_r = g_end - 0.85
        max_rem = safe_r - safe_l
        if max_rem < 1.2:
            continue
        # 寻找整小节(优先 4 拍偶数倍 half_bar)或半小节对齐的裁剪长度，使保留停顿落在 1.25s~2.85s 自然过渡区
        best_rem = None
        best_rem_score = -1e9
        max_k = int(math.floor(max_rem / half_bar))
        for k in range(1, max_k + 1):
            rem = k * half_bar
            kept = g_len - rem
            if kept < 1.20 or kept > 3.10:
                continue
            whole_bar_bonus = 1.2 if (k % 2 == 0) else 0.0
            sc = whole_bar_bonus - abs(kept - keep_gap) * 1.4
            if sc > best_rem_score:
                best_rem_score = sc
                best_rem = rem
        if best_rem is None:
            best_rem = min(max_rem, max(1.2, g_len - keep_gap))

        # 在 [safe_l, safe_r - best_rem] 中搜索频谱过渡最自然的精确接缝点
        span_search = max(0.0, (safe_r - best_rem) - safe_l)
        n_steps = max(1, min(60, int(span_search / 0.05) + 1))
        best_a = safe_l + span_search * 0.35
        best_sim = -1e9
        for si in range(n_steps):
            ta = safe_l + (span_search * si / max(1, n_steps - 1)) if n_steps > 1 else safe_l
            tb = ta + best_rem
            va = _spectral_vec_8band(ref_mono, sr, ta)
            vb = _spectral_vec_8band(ref_mono, sr, tb)
            sim = float(np.dot(va, vb))
            # 略微偏好给后段副歌多留 ~1.0~1.4s 过门起势
            lead_in = g_end - tb
            lead_bonus = 0.06 if (0.95 <= lead_in <= 1.55) else 0.0
            if sim + lead_bonus > best_sim:
                best_sim = sim + lead_bonus
                best_a = ta

        best_b = best_a + best_rem
        xf_n = int(round(min(xfade_sec, (best_a - g_start) * 0.8, (g_end - best_b) * 0.8) * sr))
        xf_n = max(128, xf_n)
        cuts_samples.append((int(round(best_a * sr)), int(round(best_b * sr)), xf_n))
        cuts_meta.append({
            'gap_start': round(float(g_start), 2),
            'gap_end': round(float(g_end), 2),
            'orig_gap': round(float(g_len), 2),
            'cut_from': round(float(best_a), 2),
            'cut_to': round(float(best_b), 2),
            'removed': round(float(best_rem), 2),
            'kept_gap': round(float(g_len - best_rem), 2),
            'xfade': round(float(xf_n / sr), 3),
        })

    if not cuts_samples:
        return {'compacted': False, 'reason': 'no_cuttable_gap', 'cuts': [], 'orig_dur': round(orig_dur, 3), 'new_dur': round(orig_dur, 3)}

    v_out = _splice_equal_power(v_data, cuts_samples, is_vocal=True, sr=sr)
    os.makedirs(os.path.dirname(os.path.abspath(out_vocal_path)), exist_ok=True)
    sf.write(out_vocal_path, v_out if v_out.shape[1] > 1 else v_out[:, 0], sr, subtype='PCM_16')

    wrote_inst = False
    if i_data is not None and out_inst_path:
        i_out = _splice_equal_power(i_data, cuts_samples, is_vocal=False, sr=sr)
        os.makedirs(os.path.dirname(os.path.abspath(out_inst_path)), exist_ok=True)
        sf.write(out_inst_path, i_out, sr, subtype='PCM_16')
        wrote_inst = True

    wrote_backing = False
    if b_data is not None and out_backing_path:
        b_out = _splice_equal_power(b_data, cuts_samples, is_vocal=False, sr=sr)
        os.makedirs(os.path.dirname(os.path.abspath(out_backing_path)), exist_ok=True)
        sf.write(out_backing_path, b_out, sr, subtype='PCM_16')
        wrote_backing = True

    # 复验剪后最大内部空档
    new_dur = len(v_out) / float(sr)
    v_mono_new = np.mean(v_out, axis=1)
    p_new, _, _ = detect_phrases(v_mono_new, sr, hop_ms=15, min_gap_ms=220, thresh_ratio=0.075)
    max_gap_after = max([max(0.0, p_new[i + 1][0] - p_new[i][1]) for i in range(len(p_new) - 1)], default=0.0)
    return {
        'compacted': True,
        'beat_sec': round(beat_sec, 3),
        'bpm': bpm,
        'cuts': cuts_meta,
        'orig_dur': round(orig_dur, 3),
        'new_dur': round(new_dur, 3),
        'max_internal_gap_after': round(float(max_gap_after), 2),
        'wrote_inst': wrote_inst,
        'wrote_backing': wrote_backing,
    }


def synth_female_breath(sr, dur_s, rng, deep=False, exhale=False):
    """女声声道三共振峰拟真呼吸/换气合成（平滑气流感，无刺耳白噪）"""
    n = max(64, int(sr * dur_s))
    white = rng.standard_normal(n)

    # 粉红化底噪
    b_pink, a_pink = signal.butter(1, 1400 / (sr * 0.5), btype='low')
    base = signal.lfilter(b_pink, a_pink, white)

    # 女声吸气/呼气声道共振峰（微随机化，避免每次换气一模一样）
    if exhale:
        f1, f2, f3 = rng.uniform(700, 900), rng.uniform(1900, 2300), rng.uniform(3500, 4100)
    elif deep:
        f1, f2, f3 = rng.uniform(950, 1180), rng.uniform(2550, 3050), rng.uniform(4300, 5000)
    else:
        f1, f2, f3 = rng.uniform(1050, 1300), rng.uniform(2750, 3300), rng.uniform(4600, 5400)

    def bp(x, fc, q):
        w0 = min(0.92, max(0.02, fc / (sr * 0.5)))
        b, a = signal.iirpeak(w0, q)
        return signal.lfilter(b, a, x)

    breath = 0.65 * bp(base, f1, 1.6) + 0.55 * bp(base, f2, 2.0) + 0.18 * bp(white, f3, 2.4)
    # 柔和低通 3400Hz，彻底去掉“呲呲蒸汽声”，只留温暖自然的真实吸气声
    b_hp, a_hp = signal.butter(2, 320 / (sr * 0.5), btype='high')
    b_lp, a_lp = signal.butter(2, 3400 / (sr * 0.5), btype='low')
    breath = signal.lfilter(b_lp, a_lp, signal.lfilter(b_hp, a_hp, breath))

    # 非对称自然包络（吸气：渐强到 60% 处后迅速闭声门收住；呼气：快起慢落）
    t = np.linspace(0.0, 1.0, n)
    if exhale:
        env = np.maximum(0.0, np.sin(np.pi * np.minimum(1.0, t / 0.25) * 0.5)) * np.exp(-3.2 * np.maximum(0.0, t - 0.12))
    else:
        peak = 0.62 if deep else 0.55
        u1 = np.clip(t / peak, 0.0, 1.0)
        u2 = np.clip((t - peak) / (1.0 - peak), 0.0, 1.0)
        env = np.where(
            t < peak,
            np.maximum(0.0, np.sin(0.5 * np.pi * u1)) ** 1.35,
            np.maximum(0.0, np.cos(0.5 * np.pi * u2)) ** 1.8
        )
    breath = np.nan_to_num(breath * env, nan=0.0, posinf=0.0, neginf=0.0)
    # 归一化到 RMS = 1.0，方便外部按 dB 精确混入
    return breath / (calc_rms(breath) + 1e-9)


def load_real_breaths(breath_dir, sr):
    clips = []
    if not breath_dir or not os.path.isdir(breath_dir):
        return clips
    for p in sorted(glob.glob(os.path.join(breath_dir, '*.wav'))):
        try:
            x, _ = load_mono(p, sr)
            if 0.08 * sr <= len(x) <= 0.6 * sr:
                x = x / (calc_rms(x) + 1e-9)
                clips.append(x)
        except Exception:
            pass
    return clips


def humanize_pitch_and_timing(y, sr, phrases, preset, mode, rng):
    """基于 Praat TD-PSOLA 修改基频曲线与微节拍（清辅音无损；高音区自动退让防电音撕裂）"""
    if preset.get('skip_pre_tdpsola') or (
        preset.get('drift_cents', 0) <= 0.1
        and preset.get('scoop_cents', 0) <= 0.1
        and preset.get('offkey_count', 0) <= 0
        and preset.get('rubato_amt', 0) <= 0.001
    ):
        return y.copy(), np.zeros_like(y)

    snd = parselmouth.Sound(y, sampling_frequency=sr)
    dur_total = snd.get_total_duration()
    # 提高 Praat 基频上限到 920Hz（覆盖 E5~A5 女声强混/假声高音），避免 650Hz 截断触发倍频塌陷变电音！
    manip = call(snd, 'To Manipulation', 0.01, 85, 920)
    pt = call(manip, 'Extract pitch tier')
    n_pts = call(pt, 'Get number of points')

    if n_pts < 5:
        return y.copy(), np.zeros_like(y)

    times = np.array([call(pt, 'Get time from index', i) for i in range(1, n_pts + 1)], dtype=np.float64)
    freqs = np.array([call(pt, 'Get value at index', i) for i in range(1, n_pts + 1)], dtype=np.float64)

    p82_f0 = float(np.percentile(freqs, 82))
    med_f0 = float(np.median(freqs))

    # 1) 全曲慢速 1/f 有机音准游走（带宽 ~0.4Hz，绝非电音高频抖动）
    grid_n = max(50, int(dur_total * 50))
    grid_t = np.linspace(0.0, dur_total, grid_n)
    raw_walk = rng.standard_normal(grid_n)
    smooth_walk = gaussian_filter1d(raw_walk, sigma=28.0)  # ~0.56s 平滑窗口
    smooth_walk = smooth_walk / (np.max(np.abs(smooth_walk)) + 1e-9) * preset['drift_cents']

    # 2) 随机挑选 1~3 个非首句的有声过渡片段作为“可爱小跑调名场面”
    bells = []
    eligible = [p for idx, p in enumerate(phrases) if idx > 0 and (p[1] - p[0]) >= 0.75]
    rng.shuffle(eligible)
    for ps, pe in eligible[:preset['offkey_count']]:
        span = pe - ps
        b_dur = float(rng.uniform(0.45, min(0.85, span * 0.65)))
        b_center = float(rng.uniform(ps + b_dur * 0.55, pe - b_dur * 0.45))
        # 真人跑调约 70% 偏低、30% 偏高
        sign = -1.0 if rng.random() < 0.70 else 1.0
        amp = sign * float(rng.uniform(preset['offkey_cents'] * 0.72, preset['offkey_cents']))
        bells.append((b_center, b_dur, amp))

    # 3) 逐点计算最终音分偏移（>450Hz 女声高音区自动平滑退让到 0，彻底消除高音 TD-PSOLA 金属电音）
    new_pt = call('Create PitchTier', 'human', 0.0, dur_total)
    high_mask_t = np.zeros(len(y), dtype=np.float64)

    for t_i, f0_i in zip(times, freqs):
        dc = float(np.interp(t_i, grid_t, smooth_walk))

        # 所属乐句：起音懒滑入 + 尾音气息下坠
        for ps, pe in phrases:
            if ps - 0.03 <= t_i <= pe + 0.03:
                dt_start = max(0.0, t_i - ps)
                if dt_start <= 0.22:
                    dc -= preset['scoop_cents'] * math.exp(-dt_start / 0.08)
                dt_end = max(0.0, pe - t_i)
                if (pe - ps) >= 0.85 and dt_end <= 0.28:
                    u = 1.0 - (dt_end / 0.28)
                    dc -= preset['sag_cents'] * (u ** 1.65)
                break

        # 高音区保护：中音高段微柔和，进入强高音区（>450Hz）平滑把 pitch warp 退让到 0，杜绝破音电音感
        if f0_i > p82_f0 and preset['high_flat_cents'] > 0:
            excess = min(1.0, (f0_i - p82_f0) / max(55.0, p82_f0 * 0.32))
            dc -= preset['high_flat_cents'] * excess * 0.5
            idx_s = max(0, min(len(y) - 1, int(t_i * sr)))
            s0, s1 = max(0, idx_s - int(0.015 * sr)), min(len(y), idx_s + int(0.015 * sr))
            high_mask_t[s0:s1] = np.maximum(high_mask_t[s0:s1], excess)

        # 可控小跑调钟形曲线
        for bc, bd, bamp in bells:
            if abs(t_i - bc) <= bd * 0.5:
                u = (t_i - (bc - bd * 0.5)) / bd
                dc += bamp * 0.5 * (1.0 - math.cos(2.0 * math.pi * u))

        if f0_i > 440.0:
            # 440Hz -> 580Hz 平滑衰减至 0，高潮高音 100% 保持原汁原味无相位抖动
            taper = max(0.0, min(1.0, (580.0 - f0_i) / 140.0))
            dc *= taper

        dc = max(-72.0, min(60.0, dc))
        new_f0 = max(75.0, min(900.0, f0_i * (2.0 ** (dc / 1200.0))))
        call(new_pt, 'Add point', float(t_i), float(new_f0))

    call([manip, new_pt], 'Replace pitch tier')

    # 4) 微节拍松弛（DurationTier）
    dur_tier = call('Create DurationTier', 'rubato', 0.0, dur_total)
    amt = preset['rubato_amt']
    if mode == 'acappella':
        # 清唱模式：乐句可自由微加速/放慢，情绪更自然
        for ps, pe in phrases:
            if pe - ps < 0.35:
                continue
            factor = float(rng.uniform(1.0 - amt * 1.1, 1.0 + amt * 1.35))
            mid = 0.5 * (ps + pe)
            call(dur_tier, 'Add point', max(0.005, ps), 1.0)
            call(dur_tier, 'Add point', mid, factor)
            call(dur_tier, 'Add point', min(dur_total - 0.005, pe), 1.0)
    else:
        # 带伴奏模式：句内前半微拖、后半微追（总时长守恒，绝不脱拍！）
        for ps, pe in phrases:
            span = pe - ps
            if span < 0.65:
                continue
            delta = float(rng.uniform(-amt * 0.75, amt * 0.85))
            call(dur_tier, 'Add point', max(0.005, ps), 1.0)
            call(dur_tier, 'Add point', ps + span * 0.28, 1.0 + delta)
            call(dur_tier, 'Add point', ps + span * 0.72, 1.0 - delta)
            call(dur_tier, 'Add point', min(dur_total - 0.005, pe), 1.0)

    call([manip, dur_tier], 'Replace duration tier')
    out_snd = call(manip, 'Get resynthesis (overlap-add)')
    out_y = out_snd.values[0].astype(np.float64)

    # 精确对齐原长（带伴奏时确保 1 毫秒都不飘）
    if mode != 'acappella':
        if len(out_y) > len(y):
            out_y = out_y[:len(y)]
        elif len(out_y) < len(y):
            out_y = np.pad(out_y, (0, len(y) - len(out_y)))
    high_mask = gaussian_filter1d(high_mask_t, sigma=sr * 0.03)
    if len(high_mask) != len(out_y):
        high_mask = np.interp(np.linspace(0, 1, len(out_y)), np.linspace(0, 1, len(high_mask)), high_mask)
    return out_y, high_mask


def inject_breaths_and_air(y, sr, phrases, high_mask, preset, real_breaths, rng):
    out = y.copy()
    vocal_rms = calc_rms(y[np.abs(y) > 0.015]) if np.any(np.abs(y) > 0.015) else calc_rms(y)
    base_gain = vocal_rms * (10.0 ** (preset['breath_db'] / 20.0))

    def get_breath(dur_s, deep=False, exhale=False):
        if real_breaths and not exhale and rng.random() < 0.45:
            clip = real_breaths[int(rng.integers(0, len(real_breaths)))]
            target_n = max(64, int(sr * dur_s))
            if len(clip) != target_n:
                clip = signal.resample(clip, target_n)
            return clip
        return synth_female_breath(sr, dur_s, rng, deep=deep, exhale=exhale)

    def mix_at(arr, clip, start_idx, gain):
        n = len(clip)
        s0 = max(0, start_idx)
        c0 = s0 - start_idx
        s1 = min(len(arr), start_idx + n)
        c1 = c0 + (s1 - s0)
        if s1 > s0 and c1 > c0:
            arr[s0:s1] += clip[c0:c1] * gain

    # 1) 乐句前真实吸气声（只在真正停顿 ≥0.36s 处轻柔出现，上限随歌曲时长线性扩展，绝不密集刷屏）
    max_breaths = max(5, min(22, int(round((len(y) / float(sr)) / 9.5))))
    breath_placed = 0
    for idx, (ps, pe) in enumerate(phrases):
        if breath_placed >= max_breaths:
            break
        prev_end = phrases[idx - 1][1] if idx > 0 else 0.0
        gap = ps - prev_end
        if idx == 0 and ps < 0.28:
            continue
        is_long_next = (pe - ps) >= 2.2
        if gap < (0.32 if is_long_next else 0.46):
            continue
        # 非长句随机跳过一半，模拟真人并不是每句话前都大喘气
        if not is_long_next and rng.random() < 0.45:
            continue
        b_dur = min(gap * 0.62, float(rng.uniform(0.20, 0.29) if is_long_next else rng.uniform(0.14, 0.20)))
        if b_dur < 0.13:
            continue
        gain = base_gain * (1.22 if is_long_next else rng.uniform(0.65, 0.92))
        breath = get_breath(b_dur, deep=is_long_next, exhale=False)
        lead = float(rng.uniform(0.035, 0.065))
        start_idx = int((ps - b_dur - lead) * sr)
        # 若原干声在该句前已自带明显呼吸声，避免叠加变双倍喘气
        chk0 = max(0, start_idx)
        chk1 = min(len(out), start_idx + int(b_dur * sr))
        if chk1 > chk0 and calc_rms(out[chk0:chk1]) > vocal_rms * 0.055:
            continue
        mix_at(out, breath, start_idx, gain)
        breath_placed += 1

    # 2) 不那么标准的“句中急促偷换气”（仅挑超长乐句的能量低谷处柔和插入）
    if preset['stolen_breaths'] > 0:
        long_phrases = [(ps, pe) for (ps, pe) in phrases if (pe - ps) >= 3.2]
        rng.shuffle(long_phrases)
        for ps, pe in long_phrases[:preset['stolen_breaths']]:
            i0 = int((ps + (pe - ps) * 0.48) * sr)
            i1 = int((ps + (pe - ps) * 0.76) * sr)
            if i1 - i0 < int(0.3 * sr):
                continue
            win = int(0.08 * sr)
            step = int(0.02 * sr)
            best_pos = i0
            best_e = 1e9
            for pos in range(i0, i1 - win, step):
                e = float(np.mean(out[pos:pos + win] ** 2))
                if e < best_e:
                    best_e = e
                    best_pos = pos
            # 轻柔压低 130ms 并插入一次 145ms 急吸气
            duck_n = int(0.13 * sr)
            s0 = max(0, best_pos)
            s1 = min(len(out), s0 + duck_n)
            if s1 - s0 > 64:
                t_u = np.linspace(0.0, 1.0, s1 - s0)
                duck_curve = 1.0 - 0.82 * (0.5 * (1.0 - np.cos(2.0 * np.pi * t_u)))
                out[s0:s1] *= duck_curve
                b_quick = get_breath(0.145, deep=False, exhale=False)
                mix_at(out, b_quick, s0 - int(0.01 * sr), base_gain * 1.15)

    # 3) 整段唱完后的轻叹呼气
    if phrases:
        last_end = phrases[-1][1]
        if last_end + 0.25 < len(out) / sr:
            exh = get_breath(0.24, deep=False, exhale=True)
            mix_at(out, exh, int((last_end + 0.05) * sr), base_gain * 0.65)

    # 4) 高音区轻气声张力
    if np.max(high_mask) > 0.05:
        air = rng.standard_normal(len(out))
        b_hp, a_hp = signal.butter(2, 2600 / (sr * 0.5), btype='high')
        b_lp, a_lp = signal.butter(2, 6800 / (sr * 0.5), btype='low')
        air = signal.lfilter(b_lp, a_lp, signal.lfilter(b_hp, a_hp, air))
        air = air / (calc_rms(air) + 1e-9)
        air_gain = vocal_rms * (10.0 ** (preset['high_air_db'] / 20.0))
        out += air * high_mask * air_gain

    return out


def apply_peaking_eq(x, sr, fc, q, gain_db):
    """标准 RBJ 参量峰值均衡器（正值提亮、负值精准挖槽去浑浊/让出人声频段）"""
    if abs(gain_db) < 0.05:
        return x
    A = 10.0 ** (gain_db / 40.0)
    w0 = 2.0 * math.pi * min(sr * 0.46, max(20.0, fc)) / sr
    alpha = math.sin(w0) / (2.0 * q)
    b0 = 1.0 + alpha * A
    b1 = -2.0 * math.cos(w0)
    b2 = 1.0 - alpha * A
    a0 = 1.0 + alpha / A
    a1 = -2.0 * math.cos(w0)
    a2 = 1.0 - alpha / A
    b = np.array([b0 / a0, b1 / a0, b2 / a0], dtype=np.float64)
    a = np.array([1.0, a1 / a0, a2 / a0], dtype=np.float64)
    return signal.lfilter(b, a, x)


def apply_soft_vocal_compressor(x, sr, thresh_db=-16.0, ratio=2.6, knee_db=6.0, attack_ms=10.0, release_ms=95.0):
    """
    柔膝平滑人声动态压缩器（零谐波失真！）：
    在混音前温柔按住高潮飙高音的突发峰值，让副歌高音饱满圆润不炸麦、不破音。
    """
    hop = max(1, int(sr * 0.005))  # 5ms 帧包络，高速无锯齿
    n = max(1, len(x) // hop)
    env = np.array([
        np.sqrt(np.mean(x[i * hop:(i + 1) * hop] ** 2) + 1e-12)
        for i in range(n)
    ], dtype=np.float64)
    # 先归一化包络参考到全局有声 P75 响度，让阈值不受原始音量大小影响
    nonzero = env[env > 1e-4]
    if len(nonzero) < 4:
        return x
    ref_rms = float(np.percentile(nonzero, 75)) + 1e-9
    env_db = 20.0 * np.log10(env / ref_rms + 1e-9) - 16.0  # 使 P75 有声段落在 -16dB 附近

    # 软拐点增益衰减曲线
    over = env_db - thresh_db
    gr_db = np.zeros_like(over)
    half_k = knee_db * 0.5
    in_knee = (over > -half_k) & (over < half_k)
    above = over >= half_k
    gr_db[in_knee] = -((1.0 - 1.0 / ratio) * ((over[in_knee] + half_k) ** 2) / (2.0 * max(0.5, knee_db)))
    gr_db[above] = -((1.0 - 1.0 / ratio) * over[above])

    # 平滑快起慢落（attack/release 一阶递归滤波）
    a_atk = math.exp(-5.0 / max(2.0, attack_ms))
    a_rel = math.exp(-5.0 / max(15.0, release_ms))
    smooth_gr = np.zeros_like(gr_db)
    cur = 0.0
    for i, target in enumerate(gr_db):
        alpha = a_atk if target < cur else a_rel
        cur = alpha * cur + (1.0 - alpha) * target
        smooth_gr[i] = cur

    gain_frames = 10.0 ** (smooth_gr / 20.0)
    gain = np.interp(np.linspace(0, n - 1, len(x)), np.arange(n), gain_frames)
    return x * gain


def apply_phone_mic_and_room(y, sr, room_style='bedroom', orig_dry_vocal=None):
    """QQ 聊天近麦/KTV 温润声学链 v2（继承 P2 慢攻保护 + 动态去刺耳 + 清辅音护航 + 无嗡鸣房间早反射）"""
    # 0) 慢速乐句级 Vocal Rider 稳住气息起伏，慢攻柔膝压缩保护中文辅音字头
    x = apply_vocal_phrase_rider(y, sr, max_db=2.4)
    rms_before = calc_active_percentile_rms(x, sr, pct=75, win_ms=200)
    x = apply_soft_vocal_compressor(x, sr, thresh_db=-16.5, ratio=2.3, knee_db=7.5, attack_ms=22.0, release_ms=120.0)
    rms_after = calc_active_percentile_rms(x, sr, pct=75, win_ms=200)
    if rms_after > 1e-6 and rms_before > 1e-6:
        x = x * min(1.28, rms_before / rms_after)
    if orig_dry_vocal is not None:
        x = apply_unvoiced_consonant_guard(x, orig_dry_vocal, sr, blend=0.16)
    # 1) 温暖自然近麦频响（保留胸声厚度，不再挖薄 280Hz 或硬拉 2.6kHz 刺耳点）+ 动态去尖刺/去齿音
    b_hp, a_hp = signal.butter(2, 95 / (sr * 0.5), btype='high')
    b_lp, a_lp = signal.butter(2, 11800 / (sr * 0.5), btype='low')
    x = signal.lfilter(b_lp, a_lp, signal.lfilter(b_hp, a_hp, x))
    x = apply_peaking_eq(x, sr, 210.0, 0.90, +0.6)
    x = apply_peaking_eq(x, sr, 310.0, 1.35, -0.9)
    x = _dynamic_band_tamer(x, sr, 2300.0, 4700.0, ratio_thresh=0.30, max_cut_db=-3.8, hop_ms=10.0, atk_ms=8.0, rel_ms=85.0)
    x = _dynamic_band_tamer(x, sr, 5600.0, 9800.0, ratio_thresh=0.22, max_cut_db=-4.0, hop_ms=5.0, atk_ms=3.0, rel_ms=45.0)

    # 2) 无梳状“嗡嗡”共振的自然早反射：反射总线先 380Hz 高通去低频轰鸣，并采用正负极性交替质数延迟
    wet = np.zeros_like(x)
    if room_style == 'ktv':
        taps = [(0.019, 0.16), (0.037, -0.12), (0.067, 0.09), (0.109, -0.06), (0.163, 0.04)]
        damp_fc = 3400
    else:
        taps = [(0.013, 0.085), (0.029, -0.055), (0.047, 0.035)]
        damp_fc = 3600

    for d_s, g in taps:
        d = int(d_s * sr)
        if d < len(x):
            wet[d:] += x[:-d] * g
    b_whp, a_whp = signal.butter(2, 380 / (sr * 0.5), btype='high')
    b_wlp, a_wlp = signal.butter(2, damp_fc / (sr * 0.5), btype='low')
    wet = signal.lfilter(b_wlp, a_wlp, signal.lfilter(b_whp, a_whp, wet))
    return x + wet


def apply_dual_zone_highnote_blend(v_norm, v_high, sr, thresh_hz=435.0):
    """
    乐句级锁定双音区高音无痕融声（绝不在长音中间 50/50 混叠产生重音相位抖动！）：
      - 常规音区 (F0 < 435Hz)：100% 保留原调明亮清晰的小鲸鲸 RVC 人声；
      - 飙高音连段 (F0 >= 435Hz，如 Bb4=466Hz、D5=588Hz)：自动向外桥接 1.8s 内的相邻高音连段，
        整段高潮乐句 100% 锁定 (w=1.0) 在「240Hz高通去低声部和声 + -5/+5 半音甜区换声」的纯净高音轨上，
        只在句间气息处做 70ms 极短切轨，杜绝两路不同相位 RVC 叠加产生重音相位失真！
    """
    n = min(len(v_norm), len(v_high))
    if n < sr:
        return v_norm
    v_norm = v_norm[:n]
    v_high = v_high[:n]
    try:
        from scipy.ndimage import binary_opening, binary_closing, maximum_filter1d
        snd = parselmouth.Sound(v_norm, sampling_frequency=sr)
        pit = snd.to_pitch(time_step=0.02, pitch_floor=75.0, pitch_ceiling=980.0)
        f0 = pit.selected_array['frequency']
        nf = len(f0)
        if nf < 5:
            return v_norm
        # 1) 识别 >= 435Hz 高音帧，滤除孤立 40ms 误检噪声
        raw_mask = f0 >= thresh_hz
        clean_mask = binary_opening(raw_mask, structure=np.ones(4))
        if not np.any(clean_mask):
            return v_norm
        # 2) 桥接 <= 1.8 秒（90 帧）的高音段间隙，保证整段高潮连句（如 わたしは466Hz -> 笑えない588Hz）全程 100% 锁定不反复横跳！
        bridged = binary_closing(clean_mask, structure=np.ones(91))
        # 3) 前后各外扩 260ms（13 帧）把起音与尾音完整包进高音轨，只在气口处做 70ms 极短切轨防相位叠加
        dilated = maximum_filter1d(bridged.astype(np.float64), size=27, mode='nearest')
        smooth_w = gaussian_filter1d(dilated, sigma=1.6)  # ~32ms sigma -> ~70ms 干脆切轨，高音内 100% 纯 1.0！
        smooth_w = np.clip(smooth_w, 0.0, 1.0)
        if float(np.max(smooth_w)) < 0.5:
            return v_norm
        t_axis = np.linspace(0, nf - 1, n)
        w = np.interp(t_axis, np.arange(nf), smooth_w)
        hi_mask = w > 0.85
        n_rms = calc_rms(v_norm[hi_mask]) if np.any(hi_mask) else 1.0
        h_rms = calc_rms(v_high[hi_mask]) if np.any(hi_mask) else 1.0
        gain_match = float(np.clip(n_rms / (h_rms + 1e-9), 0.72, 1.38))
        return v_norm * (1.0 - w) + (v_high * gain_match) * w
    except Exception:
        return v_norm


def apply_polyphonic_choir_rescue(vox_st, orig_vocal_st, sr):
    """
    自动多声部立体声合唱护栏（解决单音轨 RVC 遇到多声部和声/尾奏大合唱时转成跑调怪声的顽疾）：
      - 对比逐帧立体声宽度 Side/Mid 能量比相对于本曲独唱基线（p35）的跃升；
      - 独唱段 100% 保持小鲸鲸人声，多声部宽声场合唱段（如尾奏多部ららら和声）350ms 丝滑过渡为柔和温暖的立体声和声背景铺底。
    """
    n = min(len(vox_st), len(orig_vocal_st))
    if n < sr * 2:
        return vox_st
    orig_st = orig_vocal_st[:n]
    mid = 0.5 * (orig_st[:, 0] + orig_st[:, 1])
    side = 0.5 * (orig_st[:, 0] - orig_st[:, 1])
    hop = int(sr * 0.04)
    nf = max(1, n // hop)
    mid_e = np.array([float(np.sum(mid[i * hop:(i + 1) * hop] ** 2)) for i in range(nf)], dtype=np.float64)
    side_e = np.array([float(np.sum(side[i * hop:(i + 1) * hop] ** 2)) for i in range(nf)], dtype=np.float64)
    active = mid_e > (float(np.percentile(mid_e, 85)) * 0.04 + 1e-7)
    if np.sum(active) < 10:
        return vox_st

    sr_arr = np.where(active, side_e / (mid_e + 1e-7), 0.0)
    solo_base = float(np.percentile(sr_arr[active], 35))
    # 触发阈值：立体声宽度显著高于独唱基线且绝对值达到多声部宽声场水平
    lo_th = max(0.080, solo_base * 2.5)
    hi_th = max(lo_th + 0.065, solo_base * 4.2)
    sr_sm = gaussian_filter1d(sr_arr, sigma=6.5)  # ~0.5s 持续平滑，绝不误伤瞬时混响
    choir_f = np.clip((sr_sm - lo_th) / max(0.03, hi_th - lo_th), 0.0, 1.0)
    choir_f = gaussian_filter1d(choir_f, sigma=5.0)
    if float(np.max(choir_f)) < 0.08:
        return vox_st

    choir_w = np.interp(np.linspace(0, nf - 1, n), np.arange(nf), choir_f)
    choir_bed = np.zeros_like(orig_st)
    b_hp, a_hp = signal.butter(2, 160.0 / (sr * 0.5), btype='high')
    b_lp, a_lp = signal.butter(2, 8500.0 / (sr * 0.5), btype='low')
    for ch in range(2):
        c = signal.lfilter(b_lp, a_lp, signal.lfilter(b_hp, a_hp, orig_st[:, ch]))
        choir_bed[:, ch] = apply_peaking_eq(c, sr, 3200.0, 1.2, -2.5)
    # 按当前曲人声主响度精准匹配合唱铺底响度（柔和退后 -2.8 dB 呈现电影原声合唱空间感）
    vox_ref = calc_active_percentile_rms(np.mean(vox_st[:n], axis=1), sr, pct=75, win_ms=200)
    bed_ref = calc_active_percentile_rms(np.mean(choir_bed, axis=1), sr, pct=75, win_ms=200)
    bed_gain = float(np.clip((vox_ref * 0.74) / (bed_ref + 1e-9), 0.35, 1.45))
    choir_bed = choir_bed * bed_gain

    out = vox_st.copy()
    out[:n] = vox_st[:n] * (1.0 - 0.86 * choir_w[:, None]) + choir_bed * (0.96 * choir_w[:, None])
    return out


def apply_vocal_phrase_rider(y, sr, max_db=3.0):
    """慢速乐句级电平骑乘（Vocal Rider）：平滑托起气声/弱唱段、轻压过爆句，稳住整体气息起伏且绝不抬高静音底噪。"""
    n = len(y)
    if n < sr:
        return y
    hop = max(1, int(sr * 0.02))  # 20ms
    nf = max(1, n // hop)
    rms = np.array([float(np.sqrt(np.mean(y[i * hop:(i + 1) * hop] ** 2) + 1e-12)) for i in range(nf)], dtype=np.float64)
    active = rms[rms > 0.008]
    if len(active) < 25:
        return y
    target = float(np.percentile(active, 70))
    floor_th = max(0.008, target * 0.14)
    env = gaussian_filter1d(rms, sigma=10.0)  # ~200ms 慢速乐句包络，完全放过字头瞬态
    # 仅在有效发声区执行温柔骑乘（0.45 温和比例），静音区平滑归回 1.0
    max_lin = 10.0 ** (max_db / 20.0)
    min_lin = 10.0 ** (-max_db / 20.0)
    raw_gain = np.where(env >= floor_th, np.clip((target / (env + 1e-9)) ** 0.45, min_lin, max_lin), 1.0)
    act_w = np.clip((env - floor_th * 0.7) / (floor_th * 1.1 + 1e-9), 0.0, 1.0)
    gain_f = 1.0 + act_w * (raw_gain - 1.0)
    gain_f = gaussian_filter1d(gain_f, sigma=8.0)
    gain_s = np.interp(np.linspace(0, nf - 1, n), np.arange(nf), gain_f)
    return y * gain_s


def _dynamic_band_tamer(x, sr, lo_hz, hi_hz, ratio_thresh, max_cut_db, hop_ms=10.0, atk_ms=8.0, rel_ms=85.0):
    """通用录音棚动态 EQ / 真分频去齿音：仅当指定频段能量占比冲高时按响度动态压制，温和段落 100% 透亮无损。"""
    n = len(x)
    if n < sr // 2:
        return x
    nyq = sr * 0.5
    sos = signal.butter(4, [max(40.0, lo_hz) / nyq, min(nyq * 0.94, hi_hz) / nyq], btype='band', output='sos')
    band = signal.sosfilt(sos, x)
    hop = max(1, int(round(sr * hop_ms / 1000.0)))
    nf = max(1, n // hop)
    b_rms = np.array([float(np.sqrt(np.mean(band[i * hop:(i + 1) * hop] ** 2) + 1e-12)) for i in range(nf)], dtype=np.float64)
    f_rms = np.array([float(np.sqrt(np.mean(x[i * hop:(i + 1) * hop] ** 2) + 1e-12)) for i in range(nf)], dtype=np.float64)
    active = f_rms[f_rms > 0.008]
    if len(active) < 15:
        return x
    p75 = float(np.percentile(active, 75))
    ratio = b_rms / (f_rms + 1e-6)
    level_w = np.clip((f_rms - p75 * 0.12) / (p75 * 0.45 + 1e-9), 0.0, 1.0)
    excess = np.clip((ratio - ratio_thresh) / max(0.08, ratio_thresh * 0.95), 0.0, 1.0) * level_w
    target_db = excess * float(max_cut_db)  # negative dB

    # 非对称快攻慢放包络追踪
    atk_a = math.exp(-hop_ms / max(1.0, atk_ms))
    rel_a = math.exp(-hop_ms / max(5.0, rel_ms))
    env_db = np.zeros(nf, dtype=np.float64)
    cur = 0.0
    for i in range(nf):
        td = target_db[i]
        if td < cur:
            cur = atk_a * cur + (1.0 - atk_a) * td
        else:
            cur = rel_a * cur + (1.0 - rel_a) * td
        env_db[i] = cur
    gain_lin = 10.0 ** (env_db / 20.0)
    g_s = np.interp(np.linspace(0, nf - 1, n), np.arange(nf), gain_lin)
    g_s -= 1.0
    band *= g_s
    del g_s
    out = x + band
    del band
    return out


def apply_unvoiced_consonant_guard(vox_mono, orig_dry_mono, sr, blend=0.20):
    """
    清辅音瞬态保护旁路（P2-B）：
      仅抓取原曲去混响干声中「纯无基频清辅音爆破/摩擦帧」（高过零率 + 4.2-12kHz 主导 + 低频 <650Hz 极弱），
      不含任何原唱音色共振峰，以极轻比例补回 SVC 16kHz 语义编码损失的字头锐度（s/sh/x/q/ch/zh/t/p/k）。
    """
    if orig_dry_mono is None or blend <= 0.005:
        return vox_mono
    n = min(len(vox_mono), len(orig_dry_mono))
    if n < sr:
        return vox_mono
    orig = orig_dry_mono[:n].astype(np.float64)
    vox = vox_mono[:n].astype(np.float64)

    nyq = sr * 0.5
    sos_hi = signal.butter(4, [4200.0 / nyq, min(12200.0, nyq * 0.94) / nyq], btype='band', output='sos')
    sos_lo = signal.butter(3, [80.0 / nyq, 650.0 / nyq], btype='band', output='sos')
    orig_hi = signal.sosfilt(sos_hi, orig)
    orig_lo = signal.sosfilt(sos_lo, orig)

    hop = max(1, int(round(sr * 0.010)))  # 10ms 帧精度抓住 15-40ms 清辅音字头
    nf = max(1, n // hop)
    e_tot = np.empty(nf, dtype=np.float64)
    e_hi = np.empty(nf, dtype=np.float64)
    e_lo = np.empty(nf, dtype=np.float64)
    zcr = np.empty(nf, dtype=np.float64)
    v_rms = np.empty(nf, dtype=np.float64)
    for i in range(nf):
        s0, s1 = i * hop, (i + 1) * hop
        seg = orig[s0:s1]
        e_tot[i] = math.sqrt(float(np.mean(seg * seg)) + 1e-12)
        e_hi[i] = math.sqrt(float(np.mean(orig_hi[s0:s1] ** 2)) + 1e-12)
        e_lo[i] = math.sqrt(float(np.mean(orig_lo[s0:s1] ** 2)) + 1e-12)
        zcr[i] = float(np.mean(seg[:-1] * seg[1:] < 0)) if len(seg) > 1 else 0.0
        v_rms[i] = math.sqrt(float(np.mean(vox[s0:s1] ** 2)) + 1e-12)
    del orig_lo, orig

    act_o = e_tot[e_tot > 0.005]
    act_v = v_rms[v_rms > 0.005]
    if len(act_o) < 20 or len(act_v) < 20:
        del orig_hi, vox
        return vox_mono
    p75_o = float(np.percentile(act_o, 75))
    p75_v = float(np.percentile(act_v, 75))

    # 仅在 SVC 人声临近活跃区（±120ms）才允许回融清辅音，彻底杜绝把被门禁静音的乐器杂音漏回来！
    from scipy.ndimage import maximum_filter1d
    vox_near = maximum_filter1d((v_rms >= max(0.006, p75_v * 0.06)).astype(np.int32), size=25) > 0
    is_unvoiced = (
        vox_near
        & (e_tot >= max(0.004, p75_o * 0.045))
        & (zcr >= 0.16)
        & ((e_hi / (e_tot + 1e-6)) >= 0.36)
        & ((e_lo / (e_tot + 1e-6)) <= 0.22)
    )
    if int(np.sum(is_unvoiced)) < 3:
        del orig_hi, vox
        return vox_mono
    mask_f = np.clip(gaussian_filter1d(is_unvoiced.astype(np.float64), sigma=0.9), 0.0, 1.0)
    mask_s = np.interp(np.linspace(0, nf - 1, n), np.arange(nf), mask_f)
    scale = float(np.clip(p75_v / (p75_o + 1e-9), 0.45, 1.85)) * float(blend)
    orig_hi *= mask_s
    del mask_s
    orig_hi *= scale
    orig_hi += vox
    del vox
    if len(vox_mono) == n:
        return orig_hi
    out = vox_mono.copy()
    out[:n] = orig_hi
    del orig_hi
    return out


def apply_velvet_plate_reverb(x, sr, rt60=0.88, predelay_ms=18.0, wet_mix=0.095):
    """
    真立体声丝绒噪板式卷积混响（Velvet-Noise Studio Plate IR）：
      彻底取代 6 抽头离散延迟线，零梳状金属共振尾音，高密自然立体声扩散 + 高频柔顺阻尼。
    """
    n = len(x)
    if n < sr // 2 or wet_mix <= 0.002:
        return np.stack([x, x], axis=1)
    ir_len = int(round(sr * max(0.35, min(1.8, rt60 * 1.15))))
    pre_n = int(round(sr * predelay_ms / 1000.0))
    rng = np.random.default_rng(20261214)

    def _make_plate_ir(seed_offset):
        r = np.random.default_rng(20261214 + seed_offset)
        ir = np.zeros(ir_len, dtype=np.float64)
        # 约 2200 脉冲/秒的高密丝绒噪序列（平滑无颗粒感）
        grid = max(8, int(round(sr / 2200.0)))
        usable = max(1, (ir_len - pre_n) // grid)
        pos = pre_n + np.arange(usable) * grid + r.integers(0, grid, size=usable)
        pos = pos[pos < ir_len]
        signs = r.choice([-1.0, 1.0], size=len(pos))
        t_s = (pos - pre_n) / float(sr)
        decay = np.exp(-6.9078 * t_s / max(0.2, rt60))
        # 柔和 22ms 起振避免生硬直撞
        buildup = np.clip(t_s / 0.022, 0.0, 1.0)
        ir[pos] = signs * decay * buildup
        # 暖板阻尼：切掉 260Hz 以下混浊低频 + 温柔滚降 4.4kHz 以上高频刺感
        b_hp, a_hp = signal.butter(2, 260.0 / (sr * 0.5), btype='high')
        b_lp, a_lp = signal.butter(2, 4400.0 / (sr * 0.5), btype='low')
        ir = signal.lfilter(b_lp, a_lp, signal.lfilter(b_hp, a_hp, ir))
        # 归一化能量使卷积湿声 RMS 精确匹配干声
        ir /= (math.sqrt(float(np.sum(ir * ir)) + 1e-12))
        return ir

    ir_l = _make_plate_ir(17)
    ir_r = _make_plate_ir(53)
    # Overlap-add convolution: mathematically identical to fftconvolve (<1e-14), ~100x lower RAM on 5-min+ tracks!
    wet_l = signal.oaconvolve(x, ir_l, mode='full')[:n]
    wet_r = signal.oaconvolve(x, ir_r, mode='full')[:n]
    out = np.stack([x + wet_l * wet_mix, x + wet_r * wet_mix], axis=1)
    del wet_l, wet_r, ir_l, ir_r
    return out


def apply_studio_mv_vocal(y, sr, orig_dry_vocal=None):
    """
    B 站高保真 MV 录音棚人声润色链 v2（专治 尖锐 / 气息不稳 / 杂音 / 吐字不清，返回立体声 shape=(N, 2)）：
      1. 乐句级慢速 Vocal Rider（±3dB 平稳气息起伏，不抬高底噪）；
      2. 慢攻柔膝压缩（attack=24ms 完整放过中文清辅音字头瞬态，绝不拍糊吐字；makeup 上限 1.32x）；
      3. 清辅音瞬态保护旁路（P2-B：从去混响原曲干声补回 4.2-12kHz 纯清辅音清晰度，0 串入原唱音色）；
      4. 温润胸声保留 EQ（不再挖薄 260Hz、不再硬提 10.8kHz 尖刺）；
      5. 真动态 EQ（2.3-4.7kHz 仅在高音尖刺冲高时下压）+ 真分频去齿音（5.6-9.8kHz）；
      6. 丝绒噪板式立体声卷积混响（9.5% 柔润空间粘合，零 6-tap 金属梳状尾音）。
    """
    # 1. 慢速 Vocal Rider 稳住乐句气息与弱唱起伏
    x = apply_vocal_phrase_rider(y, sr, max_db=3.0)

    # 2. 慢攻柔膝压缩（attack=24ms 保护字头瞬态清晰度，保守补增益防放大气息毛刺）
    rms_before = calc_active_percentile_rms(x, sr, pct=75, win_ms=200)
    x = apply_soft_vocal_compressor(x, sr, thresh_db=-17.5, ratio=2.3, knee_db=8.0, attack_ms=24.0, release_ms=130.0)
    rms_after = calc_active_percentile_rms(x, sr, pct=75, win_ms=200)
    if rms_after > 1e-6 and rms_before > 1e-6:
        x = x * min(1.32, rms_before / rms_after)

    # 3. 清辅音瞬态保护旁路（提升中文咬字清晰度）
    if orig_dry_vocal is not None:
        x = apply_unvoiced_consonant_guard(x, orig_dry_vocal, sr, blend=0.20)

    # 4. 温润胸声 EQ（保留中低频温暖厚度、去除超低频隆隆声与刺耳超高频，绝不挖空 260Hz / 绝不拉尖 10.8kHz）
    b_hp, a_hp = signal.butter(2, 82.0 / (sr * 0.5), btype='high')
    b_lp, a_lp = signal.butter(2, 15000.0 / (sr * 0.5), btype='low')
    x = signal.lfilter(b_lp, a_lp, signal.lfilter(b_hp, a_hp, x))
    x = apply_peaking_eq(x, sr, 210.0, 0.85, +0.9)   # 轻柔温暖胸声厚度
    x = apply_peaking_eq(x, sr, 320.0, 1.40, -0.8)   # 极轻清理盒音浑浊

    # 5. 真动态高频尖刺压制（2.3-4.7kHz）+ 真分频动态去齿音（5.6-9.8kHz）
    x = _dynamic_band_tamer(x, sr, 2300.0, 4700.0, ratio_thresh=0.30, max_cut_db=-4.2, hop_ms=10.0, atk_ms=8.0, rel_ms=85.0)
    x = _dynamic_band_tamer(x, sr, 5600.0, 9800.0, ratio_thresh=0.22, max_cut_db=-4.5, hop_ms=5.0, atk_ms=3.0, rel_ms=45.0)

    # 6. 丝绒噪板式立体声卷积混响（丝滑融合立体声伴奏，彻底消除 6-tap 金属尾音）
    return apply_velvet_plate_reverb(x, sr, rt60=0.88, predelay_ms=18.0, wet_mix=0.095)


def apply_studio_mv_bgm(inst_st, sr):
    """保留全频宽立体声伴奏质感，仅轻柔挖出人声频段凹槽（不再砍成单声道小音箱闷声）。"""
    out = np.zeros_like(inst_st)
    b_hp, a_hp = signal.butter(2, 36.0 / (sr * 0.5), btype='high')
    for ch in range(2):
        c = signal.lfilter(b_hp, a_hp, inst_st[:, ch])
        c = apply_peaking_eq(c, sr, 360.0, 1.0, -1.6)
        c = apply_peaking_eq(c, sr, 2400.0, 1.15, -2.0)
        out[:, ch] = c
    return out


def apply_room_speaker_bgm(inst, sr, mode='bedroom_bgm'):
    """把伴奏滤成清晰不抢麦的「房间外放/KTV 伴奏」（精准挖出人声频段，彻底消除嗡嗡盖人声）"""
    if mode == 'ktv':
        b_hp, a_hp = signal.butter(2, 95 / (sr * 0.5), btype='high')
        b_lp, a_lp = signal.butter(2, 10500 / (sr * 0.5), btype='low')
        x = signal.lfilter(b_lp, a_lp, signal.lfilter(b_hp, a_hp, inst))
        x = apply_peaking_eq(x, sr, 320.0, 1.0, -2.5)
        x = apply_peaking_eq(x, sr, 2400.0, 1.2, -2.5)
        return x
    # bedroom_bgm：小音箱外放感（220Hz 切掉低音轰鸣 + 350Hz/2.4kHz 人声避让凹槽 + 高通交替反射零嗡鸣）
    b_hp, a_hp = signal.butter(2, 220 / (sr * 0.5), btype='high')
    b_lp, a_lp = signal.butter(2, 7500 / (sr * 0.5), btype='low')
    x = signal.lfilter(b_lp, a_lp, signal.lfilter(b_hp, a_hp, inst))
    x = apply_peaking_eq(x, sr, 350.0, 1.0, -3.5)
    x = apply_peaking_eq(x, sr, 2400.0, 1.2, -3.0)
    wet = np.zeros_like(x)
    for d_s, g in [(0.017, 0.10), (0.037, -0.065), (0.059, 0.04)]:
        d = int(d_s * sr)
        if d < len(x):
            wet[d:] += x[:-d] * g
    b_whp, a_whp = signal.butter(2, 400 / (sr * 0.5), btype='high')
    wet = signal.lfilter(b_whp, a_whp, wet)
    return x + wet


def calc_active_percentile_rms(x, sr, pct=75, win_ms=200):
    """用分帧 P75 响度衡量伴奏能量，避免前奏安静导致副歌响度被错误拉爆"""
    hop = max(1, int(sr * win_ms / 1000))
    n = len(x) // hop
    if n < 3:
        return calc_rms(x)
    frames = np.array([np.sqrt(np.mean(x[i * hop:(i + 1) * hop] ** 2) + 1e-12) for i in range(n)])
    nonzero = frames[frames > 1e-4]
    if len(nonzero) < 2:
        return calc_rms(x)
    return float(np.percentile(nonzero, pct))


def apply_vocal_sidechain_ducking(inst, vocal, sr, duck_db=-2.5):
    """温和人声侧链避让（兼容单声道与立体声伴奏）：开口唱时伴奏自动柔和压低，句间停顿自然回升"""
    v_mono = np.mean(vocal, axis=1) if vocal.ndim == 2 else vocal
    if len(inst) != len(v_mono) or len(inst) < sr:
        return inst
    hop = int(sr * 0.02)
    n = max(1, len(v_mono) // hop)
    v_rms = np.array([np.sqrt(np.mean(v_mono[i * hop:(i + 1) * hop] ** 2) + 1e-12) for i in range(n)])
    v_smooth = gaussian_filter1d(v_rms, sigma=4.0)
    p85 = float(np.percentile(v_smooth, 85)) + 1e-9
    activity = np.clip((v_smooth - p85 * 0.12) / (p85 * 0.45), 0.0, 1.0)
    activity = gaussian_filter1d(activity, sigma=5.0)  # ~100ms 平滑释放
    duck_lin = 10.0 ** (duck_db / 20.0)
    gain_frames = 1.0 - activity * (1.0 - duck_lin)
    gain = np.interp(np.linspace(0, n - 1, len(inst)), np.arange(n), gain_frames)
    return inst * (gain[:, None] if inst.ndim == 2 else gain)


def soft_limit(x, sr=44100, target_rms=0.14, ceiling=0.89):
    """
    透明零谐波失真前瞻真峰值限制器（彻底替换旧版全局 RMS + tanh 削波破音！）：
      1. 按有声段 P75 响度定级（不再因 5 分钟全曲前奏/间奏安静而把副歌拉爆 +6dB！）；
      2. 纯净平滑包络增益控制（6ms 前瞻滑动最大峰值 + 80ms 平滑释放）锁死峰值 <= ceiling (-1.0 dBFS)，
         绝不用 tanh 非线性削波，高潮飙高音零破音、零炸麦！
    """
    from scipy.ndimage import maximum_filter1d
    mono_ref = np.mean(x, axis=1) if x.ndim == 2 else x
    cur = calc_active_percentile_rms(mono_ref, sr, pct=75, win_ms=200)
    del mono_ref
    if cur > 1e-6:
        # 上限控制增益不超过使 P99.5 飙破 1.45 的安全范围
        gain_rms = target_rms / cur
        x = x * gain_rms

    # 透明前瞻峰值限制器（无任何非线性谐波失真！）
    abs_peak = np.max(np.abs(x), axis=1) if x.ndim == 2 else np.abs(x)
    if float(np.max(abs_peak)) <= ceiling:
        del abs_peak
        return x

    lookahead = max(16, int(sr * 0.008))  # 8ms 前瞻
    peak_env = maximum_filter1d(abs_peak, size=lookahead, mode='nearest')
    del abs_peak
    # 降采样到 2ms 帧做快起慢落平滑，速度极快且绝对不产生爆音台阶
    hop = max(1, int(sr * 0.002))
    n = max(1, (len(peak_env) + hop - 1) // hop)
    f_peak = np.array([
        float(np.max(peak_env[i * hop:min(len(peak_env), (i + 1) * hop)]))
        for i in range(n)
    ], dtype=np.float64)
    del peak_env
    desired_g = np.where(f_peak > ceiling, ceiling / (f_peak + 1e-12), 1.0)
    # 快起（几乎瞬时接住前瞻峰值）+ 慢放（85ms 丝滑回升）
    a_rel = math.exp(-2.0 / 85.0)
    smooth_g = np.ones_like(desired_g)
    g_cur = 1.0
    for i, dg in enumerate(desired_g):
        if dg < g_cur:
            g_cur = dg
        else:
            g_cur = a_rel * g_cur + (1.0 - a_rel) * dg
        smooth_g[i] = g_cur
    gain_sample = np.interp(np.linspace(0, n - 1, len(x)), np.arange(n), smooth_g)
    if x.ndim == 2:
        x *= gain_sample[:, None]
    else:
        x *= gain_sample
    del gain_sample
    # 终极微距安全兜底（正常已完全 <= ceiling，仅防插值 0.01 过冲）
    final_peak = float(np.max(np.abs(x)) + 1e-12)
    if final_peak > 0.94:
        x *= (0.94 / final_peak)
    return x


def _trim_speech_edges(x, sr, thresh_ratio=0.04, pad_sec=0.08):
    """裁去 TTS 语音头尾多余静音，保留柔和呼吸起止边距。"""
    if len(x) < int(sr * 0.2):
        return x
    hop = max(1, int(sr * 0.01))
    nf = max(1, len(x) // hop)
    rms = np.array([float(np.sqrt(np.mean(x[i * hop:(i + 1) * hop] ** 2) + 1e-12)) for i in range(nf)])
    peak_r = float(np.percentile(rms, 95))
    th = max(0.004, peak_r * thresh_ratio)
    idx = np.where(rms >= th)[0]
    if len(idx) == 0:
        return x
    pad = int(pad_sec * sr)
    i0 = max(0, int(idx[0]) * hop - pad)
    i1 = min(len(x), int(idx[-1] + 1) * hop + pad)
    out = x[i0:i1].copy()
    fade = min(int(0.025 * sr), len(out) // 6)
    if fade > 4:
        out[:fade] *= np.linspace(0.0, 1.0, fade)
        out[-fade:] *= np.linspace(1.0, 0.0, fade)
    return out


def _process_mv_spoken_voice(mono, sr, target_rms, mood='warm'):
    """把小鲸鲸口播声音处理到与 studio_mv 歌声完全同款的温暖立体声录音棚麦/空间，消除唱转说断层。"""
    x = _trim_speech_edges(mono, sr)
    b_hp, a_hp = signal.butter(2, 92.0 / (sr * 0.5), btype='high')
    b_lp, a_lp = signal.butter(2, 13800.0 / (sr * 0.5), btype='low')
    x = signal.lfilter(b_lp, a_lp, signal.lfilter(b_hp, a_hp, x))
    x = apply_peaking_eq(x, sr, 260.0, 1.15, -2.0)   # 与唱歌链完全对齐的低中频清理
    x = apply_peaking_eq(x, sr, 3950.0, 1.35, -1.4)  # 温和柔化高频尖刺，保持少女本音明亮度
    x = apply_peaking_eq(x, sr, 6400.0, 1.60, -1.2)  # 轻柔控制齿音
    x = apply_peaking_eq(x, sr, 10800.0, 0.90, 0.9)  # 与唱歌链一致的录音棚电容麦空气感
    x = apply_soft_vocal_compressor(
        x, sr,
        thresh_db=-18.0 if mood == 'gentle' else -16.5,
        ratio=2.2, knee_db=7.5, attack_ms=8.0, release_ms=105.0,
    )
    cur_rms = calc_active_percentile_rms(x, sr, pct=75, win_ms=150)
    if cur_rms > 1e-6:
        x = x * (target_rms / cur_rms)
    # 与 apply_studio_mv_vocal 同款 6 抽头立体声板式早反射（按 0.68~0.76 缩放，既保吐字清晰又在同一录音棚空间）
    wet_scale = 0.76 if mood == 'gentle' else 0.68
    wet_l = np.zeros_like(x)
    wet_r = np.zeros_like(x)
    taps_l = [(0.017, 0.11), (0.037, -0.085), (0.067, 0.062), (0.109, -0.044), (0.163, 0.030), (0.227, -0.019)]
    taps_r = [(0.023, -0.105), (0.043, 0.082), (0.079, -0.058), (0.127, 0.041), (0.181, -0.028), (0.251, 0.017)]
    for d_s, g in taps_l:
        d = int(d_s * sr)
        if d < len(x):
            wet_l[d:] += x[:-d] * (g * wet_scale)
    for d_s, g in taps_r:
        d = int(d_s * sr)
        if d < len(x):
            wet_r[d:] += x[:-d] * (g * wet_scale)
    b_whp, a_whp = signal.butter(2, 340.0 / (sr * 0.5), btype='high')
    b_wlp, a_wlp = signal.butter(2, 3900.0 / (sr * 0.5), btype='low')
    wet_l = signal.lfilter(b_wlp, a_wlp, signal.lfilter(b_whp, a_whp, wet_l))
    wet_r = signal.lfilter(b_wlp, a_wlp, signal.lfilter(b_whp, a_whp, wet_r))
    return np.stack([x + wet_l, x + wet_r], axis=1)


def split_vc_chunks(vocal_path, out_dir, target_sec=48.0, search_sec=8.0, overlap_sec=0.12, sr=44100):
    """
    把长曲 Pre-VC 干声在自然静音/换气谷底切分成 ~48s 分段（带 0.12s 重叠区供无痕余弦交叉淡入淡出），
    自动标记纯静音/纯器乐空段（silent=True）供 Seed-VC 跳过（既省 GPU 又杜绝器乐空段幻觉）。
    """
    y, _ = load_mono(vocal_path, sr)
    total_samples = len(y)
    os.makedirs(out_dir, exist_ok=True)
    ov = int(round(overlap_sec * sr))

    # 20ms 帧能量 + 120ms 滑动平均找最安静谷底
    hop = max(1, int(0.02 * sr))
    n_frames = max(1, total_samples // hop)
    f_rms = np.array([float(np.sqrt(np.mean(y[i * hop:(i + 1) * hop] ** 2) + 1e-12)) for i in range(n_frames)])
    win_f = 6
    if len(f_rms) >= win_f:
        kernel = np.ones(win_f, dtype=np.float64) / win_f
        smooth_rms = np.convolve(f_rms, kernel, mode='same')
    else:
        smooth_rms = f_rms

    cuts = [0]
    pos = 0
    max_single = int(round(58.0 * sr))
    min_chunk = int(round(24.0 * sr))
    min_tail = int(round(14.0 * sr))
    while total_samples - pos > max_single:
        ideal = pos + int(round(target_sec * sr))
        lo = max(pos + min_chunk, ideal - int(round(search_sec * sr)))
        hi = min(total_samples - min_tail, ideal + int(round(search_sec * sr)))
        if hi <= lo:
            cut = min(total_samples, ideal)
        else:
            f_lo = max(0, lo // hop)
            f_hi = min(len(smooth_rms) - 1, hi // hop)
            best_f = f_lo + int(np.argmin(smooth_rms[f_lo:f_hi + 1]))
            cut = min(total_samples, max(lo, best_f * hop))
        cuts.append(int(cut))
        pos = int(cut)
    cuts.append(int(total_samples))

    chunks = []
    for i in range(len(cuts) - 1):
        c0, c1 = cuts[i], cuts[i + 1]
        pad_l = ov if i > 0 else 0
        pad_r = ov if i < len(cuts) - 2 else 0
        s0 = max(0, c0 - pad_l)
        s1 = min(total_samples, c1 + pad_r)
        seg = y[s0:s1]
        active_rms = calc_active_percentile_rms(seg, sr, pct=90, win_ms=150)
        is_silent = bool(active_rms < 0.0022)
        fpath = ''
        if not is_silent:
            fpath = os.path.join(out_dir, f'vc_chunk_{i:02d}.flac')
            sf.write(fpath, seg, sr, format='FLAC')
        chunks.append({
            'idx': i,
            'start_sample': int(s0),
            'end_sample': int(s1),
            'core_start': int(c0),
            'core_end': int(c1),
            'pad_left': int(c0 - s0),
            'pad_right': int(s1 - c1),
            'dur_sec': round((s1 - s0) / float(sr), 3),
            'active_rms': round(active_rms, 5),
            'silent': is_silent,
            'file': fpath,
        })

    manifest = {
        'sr': sr,
        'total_samples': int(total_samples),
        'overlap_samples': int(ov),
        'chunks': chunks,
    }
    man_path = os.path.join(out_dir, 'vc_manifest.json')
    with open(man_path, 'w', encoding='utf-8') as f:
        json.dump(manifest, f, ensure_ascii=False, indent=2)
    return {'manifest_path': man_path, **manifest}


def stitch_vc_chunks(manifest_path, out_path, sr=44100):
    """把 Seed-VC 转换后的各分段按精确重叠余弦窗无痕拼回原始总采样数（与伴奏/LRC 保持 0.00ms 漂移）。"""
    with open(manifest_path, 'r', encoding='utf-8') as f:
        man = json.load(f)
    sr = int(man.get('sr') or sr)
    total_samples = int(man['total_samples'])
    out = np.zeros(total_samples, dtype=np.float64)
    weight = np.zeros(total_samples, dtype=np.float64)

    for ch in man.get('chunks', []):
        s0 = int(ch['start_sample'])
        s1 = int(ch['end_sample'])
        expected = s1 - s0
        if expected <= 0:
            continue
        pad_l = int(ch.get('pad_left') or 0)
        pad_r = int(ch.get('pad_right') or 0)
        conv_file = ch.get('converted_file') or ''
        if ch.get('silent') or not conv_file or not os.path.exists(conv_file):
            seg = np.zeros(expected, dtype=np.float64)
        else:
            raw, _ = load_mono(conv_file, sr)
            if len(raw) >= expected:
                seg = raw[:expected]
            else:
                seg = np.pad(raw, (0, expected - len(raw)), mode='constant')

        w = np.ones(expected, dtype=np.float64)
        fade_l = min(expected // 2, pad_l * 2)
        fade_r = min(expected // 2, pad_r * 2)
        if fade_l > 4:
            u = np.linspace(0.0, 1.0, fade_l)
            w[:fade_l] *= 0.5 - 0.5 * np.cos(math.pi * u)
        if fade_r > 4:
            u = np.linspace(0.0, 1.0, fade_r)
            w[-fade_r:] *= 0.5 + 0.5 * np.cos(math.pi * u)

        out[s0:s1] += seg * w
        weight[s0:s1] += w

    out = out / np.maximum(weight, 1e-6)
    peak = float(np.max(np.abs(out)) + 1e-9)
    if peak > 0.96:
        out = out * (0.96 / peak)
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    sf.write(out_path, out, sr, subtype='PCM_16')
    return {'out': out_path, 'sr': sr, 'total_samples': total_samples, 'dur_sec': round(total_samples / float(sr), 3)}


def _apply_cosine_duck(audio_st, sr, t0, t1, duck_db=-6.5, ramp_sec=0.45):
    """在指定口播区间 [t0, t1] 内用余弦包络柔和压低背景音乐，口播结束后自然回升。"""
    n = len(audio_st)
    i0 = max(0, int(round(t0 * sr)))
    i1 = min(n, int(round(t1 * sr)))
    if i1 <= i0:
        return audio_st
    ramp = max(16, int(round(ramp_sec * sr)))
    a0 = max(0, i0 - ramp)
    a1 = min(n, i1 + ramp)
    duck_lin = 10.0 ** (duck_db / 20.0)
    gain = np.ones(n, dtype=np.float64)
    gain[i0:i1] = duck_lin
    if i0 > a0:
        u = np.linspace(0.0, 1.0, i0 - a0)
        gain[a0:i0] = 1.0 - (1.0 - duck_lin) * (0.5 - 0.5 * np.cos(math.pi * u))
    if a1 > i1:
        u = np.linspace(0.0, 1.0, a1 - i1)
        gain[i1:a1] = duck_lin + (1.0 - duck_lin) * (0.5 - 0.5 * np.cos(math.pi * u))
    return audio_st * gain[:, None]


def mix_mv_spoken_framing(song_path, out_path, intro_path='', outro_path='', first_sing_sec=10.0, last_sing_sec=0.0, mood='warm', sr=44100):
    """
    将小鲸鲸同声纹开场口播与片尾三连/点歌口播以录音棚级质感融入完整版 MV 立体声母带：
      - 按歌曲情绪 mood（gentle=柔美低沉治愈 / warm=温暖抒情 / bright=元气明快）自适应口播响度、起口呼吸留白与音乐避让斜率，彻底避免情绪断层；
      - 前奏足够长：直接柔和叠在前奏上，零破坏原曲完整度、零偏移 LRC；
      - 片尾口播：唱完末句后按曲风留足自然余韵再开口，并在说完道别后柔和淡出多余死寂尾奏。
    """
    mood = str(mood or 'warm').strip().lower()
    if mood not in ('gentle', 'warm', 'bright'):
        mood = 'warm'
    mood_cfg = {
        'gentle': {'rms_mul': 0.84, 'intro_start': 0.85, 'outro_gap': 2.75, 'duck_db': -5.6, 'duck_ramp': 0.75, 'tail_keep': 3.4},
        'warm':   {'rms_mul': 0.91, 'intro_start': 0.65, 'outro_gap': 2.15, 'duck_db': -6.2, 'duck_ramp': 0.55, 'tail_keep': 3.1},
        'bright': {'rms_mul': 0.96, 'intro_start': 0.55, 'outro_gap': 1.85, 'duck_db': -6.5, 'duck_ramp': 0.45, 'tail_keep': 3.0},
    }[mood]

    song_st, _ = load_stereo(song_path, sr)
    song_dur = len(song_st) / float(sr)
    song_rms = calc_active_percentile_rms(np.mean(song_st, axis=1), sr, pct=75, win_ms=200)
    voice_rms = max(0.036, song_rms * mood_cfg['rms_mul'])

    intro_st = None
    if intro_path and os.path.exists(intro_path):
        im, _ = load_mono(intro_path, sr)
        intro_st = _process_mv_spoken_voice(im, sr, voice_rms, mood=mood)

    outro_st = None
    if outro_path and os.path.exists(outro_path):
        om, _ = load_mono(outro_path, sr)
        outro_st = _process_mv_spoken_voice(om, sr, voice_rms, mood=mood)

    lead_shift = 0.0
    intro_start, intro_end = 0.0, 0.0
    if intro_st is not None and len(intro_st) > int(0.3 * sr):
        intro_dur = len(intro_st) / float(sr)
        pref_start = mood_cfg['intro_start']
        if first_sing_sec >= intro_dur + pref_start + 0.95:
            # 前奏足够长：直接温柔叠在钢琴/器乐前奏上，离首句开唱至少留 0.95s 呼吸过渡
            intro_start = pref_start
            intro_end = intro_start + intro_dur
        else:
            # 前奏偏短：前置一段极短柔和留白让口播说完再进歌，不压住首句主唱
            intro_start = 0.45
            intro_end = intro_start + intro_dur
            lead_shift = max(0.0, round(intro_end + 0.75 - max(0.0, first_sing_sec), 3))

    if lead_shift > 0.01:
        pad_n = int(round(lead_shift * sr))
        work = np.concatenate([np.zeros((pad_n, 2), dtype=np.float64), song_st], axis=0)
    else:
        work = song_st.copy()

    cur_dur = len(work) / float(sr)
    eff_last_sing = (last_sing_sec + lead_shift) if last_sing_sec > 0.5 else max(0.0, cur_dur - 12.0)
    # 末句长尾音人声能量护栏：即便 parseLrc 估算末句仅 4s，若居中人声频段仍在延续拖音，自动顺延到真正唱完，绝不抢拍踩住末句！
    detected_tail_end = eff_last_sing
    try:
        mid_sig = 0.5 * (work[:, 0] + work[:, 1])
        side_sig = 0.5 * (work[:, 0] - work[:, 1])
        sos_vb = signal.butter(4, [250.0 / (sr * 0.5), 3200.0 / (sr * 0.5)], btype='band', output='sos')
        mid_vb = signal.sosfiltfilt(sos_vb, mid_sig)
        side_vb = signal.sosfiltfilt(sos_vb, side_sig)
        hop_t = int(0.10 * sr)
        n_fr = len(mid_vb) // hop_t
        if n_fr > 20:
            m_env = np.array([calc_rms(mid_vb[i * hop_t:(i + 1) * hop_t]) for i in range(n_fr)], dtype=np.float64)
            s_env = np.array([calc_rms(side_vb[i * hop_t:(i + 1) * hop_t]) for i in range(n_fr)], dtype=np.float64)
            ref_m = float(np.percentile(m_env, 80))
            m_th = max(0.015, ref_m * 0.28)
            scan_start_f = max(0, int(round((eff_last_sing - 1.5) / 0.10)))
            scan_end_f = min(n_fr, int(round(min(cur_dur - 1.2, eff_last_sing + 10.0) / 0.10)))
            base_f = max(0, min(n_fr - 1, int(round(eff_last_sing / 0.10))))
            # 先确认 eff_last_sing 附近是否处于人声尾音段，再沿连续人声帧向后延展（允许最多 0.4s 清辅音/换气微隙）
            in_tail = False
            for idx_f in range(scan_start_f, min(n_fr, base_f + 3)):
                is_vox = (m_env[idx_f] >= m_th) and (s_env[idx_f] < 1e-4 or m_env[idx_f] >= s_env[idx_f] * 1.12)
                if is_vox:
                    in_tail = True
            if in_tail:
                last_vox_f = base_f
                gap_cnt = 0
                for idx_f in range(base_f, scan_end_f):
                    is_vox = (m_env[idx_f] >= m_th) and (s_env[idx_f] < 1e-4 or m_env[idx_f] >= s_env[idx_f] * 1.12)
                    if is_vox:
                        last_vox_f = idx_f
                        gap_cnt = 0
                    else:
                        gap_cnt += 1
                        if gap_cnt >= 5:  # 连续 >= 0.5s 无人声主能量，说明尾音已唱完，进入纯器乐尾奏
                            break
                detected_tail_end = max(eff_last_sing, (last_vox_f + 1) * 0.10)
                eff_last_sing = detected_tail_end
            # 额外防截断护栏：若末句歌词之后还存在无字高音吟唱尾段（如《大鱼》3:34 唱完歌词后 4:06-4:35 还有30秒空灵吟唱），
            # 扫描全曲剩余居中强人声连续段（>= 2.0s 且中频主唱能量显著高于侧声道），把片尾口播自动顺延到吟唱彻底结束之后！
            late_start_f = min(n_fr, int(round((eff_last_sing + 2.0) / 0.10)))
            late_end_f = max(late_start_f, int(round((cur_dur - 1.5) / 0.10)))
            if late_end_f - late_start_f >= 25:
                late_m_th = max(0.028, ref_m * 0.48)
                run_len = 0
                last_late_vox_f = -1
                for idx_f in range(late_start_f, late_end_f):
                    is_strong_vox = (m_env[idx_f] >= late_m_th) and (s_env[idx_f] < 1e-4 or m_env[idx_f] >= s_env[idx_f] * 1.25)
                    if is_strong_vox:
                        run_len += 1
                        if run_len >= 18:  # 连续 >= 1.8s 真实居中强人声吟唱（排除孤立器乐脉冲）
                            last_late_vox_f = idx_f
                    else:
                        if run_len >= 18:
                            # 允许 <= 0.4s 气口后继续延展
                            pass
                        run_len = max(0, run_len - 4)
                if last_late_vox_f > 0:
                    late_tail_sec = (last_late_vox_f + 3) * 0.10
                    if late_tail_sec > eff_last_sing:
                        detected_tail_end = late_tail_sec
                        eff_last_sing = late_tail_sec
    except Exception:
        pass
    # 强硬防漂移护栏：即便 LRC 末句时间戳异常超出歌曲总长，也绝不允许把片尾口播推到歌曲结束后产生十几秒黑静音！
    eff_last_sing = min(eff_last_sing, max(0.0, cur_dur - 1.0))

    outro_start, outro_end = 0.0, 0.0
    if outro_st is not None and len(outro_st) > int(0.3 * sr):
        outro_dur = len(outro_st) / float(sr)
        # 唱完末句歌词后按歌曲情绪留足呼吸余韵即自然开口（绝不等 20~30s 长尾奏播完才说，也绝不在抒情曲里急着插嘴）
        outro_start = eff_last_sing + mood_cfg['outro_gap']
        outro_end = outro_start + outro_dur
        need_dur = outro_end + 1.65
        if need_dur > cur_dur:
            extra_n = int(round((need_dur - cur_dur) * sr))
            tail_fade = min(int(0.8 * sr), len(work) // 8)
            if tail_fade > 16:
                work[-tail_fade:] *= np.linspace(1.0, 0.0, tail_fade)[:, None]
            work = np.concatenate([work, np.zeros((extra_n, 2), dtype=np.float64)], axis=0)

    # 1) 叠加开场口播（音乐余弦柔避让）
    if intro_st is not None and intro_end > intro_start:
        work = _apply_cosine_duck(work, sr, intro_start, intro_end, duck_db=mood_cfg['duck_db'], ramp_sec=mood_cfg['duck_ramp'])
        i0 = int(round(intro_start * sr))
        i1 = min(len(work), i0 + len(intro_st))
        work[i0:i1] += intro_st[:i1 - i0]

    # 2) 叠加片尾三连/点歌/道别口播（尾奏 BGM 余弦柔避让）
    if outro_st is not None and outro_end > outro_start:
        work = _apply_cosine_duck(work, sr, outro_start, outro_end, duck_db=mood_cfg['duck_db'], ramp_sec=mood_cfg['duck_ramp'])
        o0 = int(round(outro_start * sr))
        o1 = min(len(work), o0 + len(outro_st))
        work[o0:o1] += outro_st[:o1 - o0]
        # 若道别说完后原曲仍拖着 >4s 超长纯 BGM 尾奏，顺势留尾韵并柔和淡出收尾，避免“说完拜拜又干播十几秒伴奏”
        max_end_sec = outro_end + mood_cfg['tail_keep']
        if len(work) / float(sr) > outro_end + 4.2:
            trim_n = int(round(max_end_sec * sr))
            work = work[:trim_n].copy()
            fade_n = min(int(2.8 * sr), max(16, int(round((max_end_sec - outro_end) * sr))))
            if fade_n > 16:
                u = np.linspace(0.0, 1.0, fade_n)
                work[-fade_n:] *= (0.5 + 0.5 * np.cos(math.pi * u))[:, None]

    # 保持原曲平均响度并锁死真峰值 <= -1.0 dBFS（0% 削波）
    work = soft_limit(work, sr=sr, target_rms=max(0.12, min(0.155, song_rms)), ceiling=0.89)
    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    sf.write(out_path, work, sr, subtype='PCM_16')
    return {
        'mood': mood,
        'intro_start': round(float(intro_start), 3),
        'intro_end': round(float(intro_end), 3),
        'outro_start': round(float(outro_start), 3),
        'outro_end': round(float(outro_end), 3),
        'lead_shift': round(float(lead_shift), 3),
        'detected_tail_end': round(float(detected_tail_end), 3),
        'total_dur': round(len(work) / float(sr), 3),
    }


def main():
    ap = argparse.ArgumentParser(description='Vocal Humanizer — 活人感唱歌后处理引擎')
    ap.add_argument('--vocal', required=True, help='干声 WAV 路径（RVC 转换前/后，或 mv_framing 模式下的成品立体声歌曲 WAV）')
    ap.add_argument('--full-mix', default='', help='uvr_karaoke 模式：完整原曲立体声混音 WAV（用于 UVR_MDXNET_KARA_2 原生域分离纯净主唱）')
    ap.add_argument('--backing-out', default='', help='uvr_karaoke 模式：输出剥离出的纯净立体声和声/合唱层 WAV')
    ap.add_argument('--backing', default='', help='post_rvc 模式：可选纯净立体声和声/合唱层 WAV（柔和叠回立体声伴奏，保留合唱与念白氛围）')
    ap.add_argument('--backing-gain', type=float, default=0.30, help='post_rvc 模式：立体声和声层叠回伴奏的线性增益（默认 0.30 ≈ -10.5dB）')
    ap.add_argument('--keep-orig-ranges', default='', help='post_rvc 模式：纯器乐/二胡/笛子独奏等严禁替换人声的区间（秒），如 "0:33.15,106.7:121.65"，与 --full-mix 配合无痕还原原曲伴奏')
    ap.add_argument('--vocal-duck-ranges', default='', help='post_rvc 模式：柔声/轻唱桥段人声自动推子压低区间（不压伴奏），如 "194.2:209.6:-2.8,230.8:241.5:-3.5"')
    ap.add_argument('--auto-mute-ranges', default='', help='post_rvc 模式：由 qa_check 自动检出的纯间奏/尾奏乐器漏音鬼叫区间（秒），如 "114.2:116.1"，自动余弦无痕静音人声轨')
    ap.add_argument('--ethereal-ranges', default='', help='post_rvc 模式：由 qa_check 自动检出的持续超高音多声部吟唱段（秒），如 "245.5:276.0"，自动收敛响度+柔化刺耳高频+空灵大厅混响融合')
    ap.add_argument('--uvr-model', default='/opt/qq-cover/models/UVR_MDXNET_KARA_2.onnx', help='UVR MDX-Net Karaoke ONNX 模型路径')
    ap.add_argument('--dereverb-model', default='/opt/qq-cover/models/Reverb_HQ_By_FoxJoy.onnx', help='UVR MDX-Net FoxJoy De-Reverb ONNX 模型路径')
    ap.add_argument('--pitch-shift', type=float, default=0.0, help='qa_check 模式：RVC 移调半音数（用于精确对比 F0 轨迹）')
    ap.add_argument('--stage1-rms', default='', help='qa_check 模式：可选 Stage 1 完整原人声 50Hz RMS 包络 JSON 路径（防止 Karaoke 删副歌却误报 PASS）')
    ap.add_argument('--high-vocal', default='', help='可选高音甜区换声 WAV（自动与主轨在 >465Hz 处无痕融合，根治飙高音破音）')
    ap.add_argument('--orig-vocal', default='', help='可选 Demucs 原唱立体声人声 WAV（或 qa_check 模式下的 Pre-RVC 参考干声）')
    ap.add_argument('--dry-source', default='', help='post_rvc 模式：可选去混响原曲干声 WAV（仅用于提取纯无基频 4.2-12kHz 清辅音瞬态，0 串入原唱音色）')
    ap.add_argument('--inst', default='', help='可选伴奏 WAV 路径')
    ap.add_argument('--out', default='', help='输出 WAV 路径（measure_f0 / find_window / qa_check 模式可省略）')
    ap.add_argument('--mode', choices=['acappella', 'bedroom_bgm', 'ktv', 'studio_mv'], default='acappella')
    ap.add_argument('--level', choices=list(LEVEL_PRESETS.keys()), default='natural')
    ap.add_argument('--bgm-db', type=float, default=None, help='伴奏相对人声的 dB 偏移（默认 bedroom=-12.8, ktv=-9.2, studio_mv=-5.8）')
    ap.add_argument('--intro', default='', help='可选开场碎碎念 WAV（同音色 TTS）')
    ap.add_argument('--outro', default='', help='可选收尾碎碎念 WAV（同音色 TTS）')
    ap.add_argument('--first-sing', type=float, default=10.0, help='mv_framing 模式：首句歌词开唱时间(秒)')
    ap.add_argument('--last-sing', type=float, default=0.0, help='mv_framing 模式：末句歌词结束时间(秒)')
    ap.add_argument('--mood', choices=['gentle', 'warm', 'bright'], default='warm', help='mv_framing 模式：歌曲情绪档位（gentle=柔美低沉治愈 / warm=温暖抒情 / bright=元气明快）')
    ap.add_argument('--breath-dir', default='', help='可选真声换气样本目录')
    ap.add_argument('--min-dur', type=float, default=27.0, help='find_window 最短时长(秒)')
    ap.add_argument('--target-dur', type=float, default=41.0, help='find_window 目标时长(秒)')
    ap.add_argument('--max-dur', type=float, default=44.5, help='find_window 最长时长(秒)')
    ap.add_argument('--max-gap', type=float, default=0.0, help='find_window / compact_interludes 允许的最大内部无人声间奏时长(秒)')
    ap.add_argument('--keep-gap', type=float, default=1.9, help='compact_interludes 剪短长间奏后保留的节拍过渡时长(秒)')
    ap.add_argument('--allow-compact-gaps', action='store_true', help='find_window 允许跨 <=2 段可无痕剪短的长间奏，按剪后有效时长打分')
    ap.add_argument('--inst-out', default='', help='compact_interludes 模式：输出剪后同步伴奏 WAV 路径')
    ap.add_argument('--seed', type=int, default=42)
    ap.add_argument('--out-sr', type=int, default=24000)
    ap.add_argument('--manifest', default='', help='stitch_vc_chunks 模式：分段清单 JSON 路径')
    ap.add_argument('--stage', choices=['full', 'pre_rvc', 'post_rvc', 'measure_f0', 'find_window', 'compact_interludes', 'mv_framing', 'uvr_karaoke', 'uvr_dereverb', 'qa_check', 'split_vc_chunks', 'stitch_vc_chunks'], default='full',
                    help='uvr_karaoke=UVR主唱和声分离(JSON); uvr_dereverb=UVR FoxJoy去混响(JSON); qa_check=F0八度跳变自检(JSON); split_vc_chunks=静音谷底切分长曲干声(JSON); stitch_vc_chunks=重叠余弦无痕拼回(JSON); find_window=纯净人声锁句(JSON); measure_f0=测算原唱基频(JSON); pre_rvc=居中主唱提取; post_rvc=空间与伴奏混音; mv_framing=将同声纹开场/片尾口播融入完整MV立体声母带(JSON)')
    args = ap.parse_args()

    rng = np.random.default_rng(args.seed)
    preset = LEVEL_PRESETS[args.level]
    sr = 44100

    if args.stage == 'split_vc_chunks':
        if not args.out:
            ap.error('--out (output directory) is required for --stage split_vc_chunks')
        info = split_vc_chunks(args.vocal, args.out, sr=sr)
        print(json.dumps(info, ensure_ascii=False))
        return

    if args.stage == 'stitch_vc_chunks':
        if not args.out or not args.manifest:
            ap.error('--manifest and --out are required for --stage stitch_vc_chunks')
        info = stitch_vc_chunks(args.manifest, args.out, sr=sr)
        print(json.dumps(info, ensure_ascii=False))
        return

    if args.stage == 'uvr_karaoke':
        if not args.out:
            ap.error('--out is required for --stage uvr_karaoke')
        src_mix = args.full_mix if (args.full_mix and os.path.exists(args.full_mix)) else args.vocal
        info = separate_uvr_karaoke(
            src_mix, args.out,
            demucs_vocal_path=args.vocal if args.full_mix else '',
            out_backing_path=args.backing_out,
            model_path=args.uvr_model,
            sr=sr,
        )
        print(json.dumps(info, ensure_ascii=False))
        return

    if args.stage == 'uvr_dereverb':
        if not args.out:
            ap.error('--out is required for --stage uvr_dereverb')
        info = separate_uvr_dereverb(
            args.vocal, args.out,
            model_path=args.dereverb_model,
            sr=sr,
        )
        print(json.dumps(info, ensure_ascii=False))
        return

    if args.stage == 'qa_check':
        ref_v = args.orig_vocal or args.vocal
        info = run_f0_qa_gate(args.vocal, ref_v, pitch_shift=args.pitch_shift, sr=sr, stage1_rms_path=args.stage1_rms, inst_path=args.inst)
        print(json.dumps(info, ensure_ascii=False))
        return

    if args.stage == 'mv_framing':
        if not args.out:
            ap.error('--out is required for --stage mv_framing')
        info = mix_mv_spoken_framing(
            args.vocal, args.out,
            intro_path=args.intro, outro_path=args.outro,
            first_sing_sec=args.first_sing, last_sing_sec=args.last_sing,
            mood=args.mood,
            sr=sr,
        )
        print(json.dumps(info, ensure_ascii=False))
        return

    if args.stage == 'find_window':
        mid_raw, side_raw, _ = load_stereo_mid_side(args.vocal, sr)
        clean_lead, _ = extract_clean_lead_vocal(args.vocal, sr, gate_bleed=False)
        win = find_phrase_locked_window(
            clean_lead, sr, min_dur=args.min_dur, target_dur=args.target_dur, max_dur=args.max_dur,
            mid_raw=mid_raw, side_raw=side_raw, max_internal_gap=args.max_gap,
            allow_compact_gaps=bool(args.allow_compact_gaps),
        )
        print(json.dumps(win, ensure_ascii=False))
        return

    if args.stage == 'compact_interludes':
        if not args.out:
            ap.error('--out is required for --stage compact_interludes')
        info = compact_long_interludes(
            args.vocal,
            args.out,
            inst_path=args.inst,
            out_inst_path=args.inst_out,
            backing_path=args.backing,
            out_backing_path=args.backing_out,
            max_gap=args.max_gap if args.max_gap > 0.5 else 4.2,
            keep_gap=args.keep_gap,
            sr=sr,
        )
        print(json.dumps(info, ensure_ascii=False))
        return

    if args.stage == 'measure_f0':
        vocal, _ = extract_clean_lead_vocal(args.vocal, sr, gate_bleed=False)
        snd = parselmouth.Sound(vocal, sampling_frequency=sr)
        pitch = snd.to_pitch(pitch_floor=75, pitch_ceiling=950)
        vals = pitch.selected_array['frequency']
        vals = vals[vals > 0]
        if len(vals) < 10:
            res = {
                'median_hz': 0.0,
                'p25_hz': 0.0,
                'p75_hz': 0.0,
                'p90_hz': 0.0,
                'suggested_pitch_shift': 0,
                'bgm_pitch_shift': 0,
                'target_med_hz': 272.0,
            }
        else:
            med = float(np.median(vals))
            p25 = float(np.percentile(vals, 25))
            p75 = float(np.percentile(vals, 75))
            p90 = float(np.percentile(vals, 90))
            p98 = float(np.percentile(vals, 98))
            # 实测说话基频 med=268Hz，唱女声流行曲的黄金听感区在 med≈290~325Hz（如《红色高跟鞋》295Hz、《胡广生》299Hz、《海底》316Hz）；
            # 男声流行歌（如周杰伦《晴天》med=241/p25=190/p90=335Hz）虽然副歌拉高了中位数，但主歌低音区 p25<212Hz 依然偏沉偏男！
            target_sing_med = 298.0
            is_female_range = (med >= 256.0 and med <= 435.0) or (med >= 232.0 and p25 >= 212.0 and med <= 435.0)
            # 1) 自然女声区（明亮女声或低音稳定在女声区的女中音）：原调直出，零变调！
            if is_female_range:
                v_shift, b_shift = 0, 0
            # 2) 极高尖女声/童声 (>435Hz)：降八度
            elif med > 435.0:
                v_shift, b_shift = -12, 0
            # 3) 低沉男中低音 (<168Hz 且翻倍后高音 <=575Hz)：精准升八度 +12，伴奏原调 0 零失真！
            elif med < 168.0 and p90 * 2.0 <= 575.0:
                v_shift, b_shift = 12, 0
            # 4) 流行男声/男高音（含周杰伦/许嵩/校园民谣等 med<256Hz 且低音落入男声胸声区 p25<212Hz）：
            #    连续半音 KTV 女声升调（+3~+6 半音，清唱最高 +8），把人声抬回 298Hz 明亮少女演唱黄金区，
            #    同时用 rubberband 把伴奏同步移调保持和声 100% 精准锁死！
            else:
                raw_s = int(round(12.0 * math.log2(target_sing_med / max(75.0, med))))
                if raw_s >= 9 and p90 * 2.0 <= 585.0:
                    v_shift, b_shift = 12, 0
                else:
                    max_s = 8 if args.mode == 'acappella' else 6
                    s = max(3, min(max_s, raw_s))
                    while s > 3 and p90 * (2.0 ** (s / 12.0)) > 520.0:
                        s -= 1
                    v_shift = s
                    b_shift = 0 if args.mode == 'acappella' else s
            res = {
                'median_hz': round(med, 1),
                'p25_hz': round(p25, 1),
                'p75_hz': round(p75, 1),
                'p90_hz': round(p90, 1),
                'p98_hz': round(p98, 1),
                'suggested_pitch_shift': int(v_shift),
                'bgm_pitch_shift': int(b_shift),
                'target_med_hz': target_sing_med,
            }
        print(json.dumps(res, ensure_ascii=False))
        return

    if not args.out:
        ap.error('--out is required unless --stage measure_f0 or find_window')

    if args.stage == 'pre_rvc':
        # studio 档走零相位失真的纯净居中主唱（跳过 STFT 维纳掩码，防高音长音/假声翻折出现水波电音）
        is_studio_pre = (args.level == 'studio' or args.mode == 'studio_mv')
        vocal, _ = extract_clean_lead_vocal(args.vocal, sr, gate_bleed=True, skip_wiener=is_studio_pre)
        # 若传入伴奏轨（例如 CPU Demucs 兜底分离），自动套用与 Modal 端完全一致的 VBR + 孤立间奏漏音门禁！
        bleed_muted_sec = 0.0
        if args.inst and os.path.exists(args.inst):
            vocal, bleed_muted_sec = apply_vbr_bleed_gate(vocal, args.inst, sr=sr)
        phrases, _, _ = detect_phrases(vocal, sr)
        hum_vocal, _ = humanize_pitch_and_timing(vocal, sr, phrases, preset, args.mode, rng)
        # 头尾 50ms 极柔淡入淡出，消除切片喀哒声
        edge_n = min(int(0.05 * sr), len(hum_vocal) // 8)
        if edge_n > 10:
            hum_vocal[:edge_n] *= np.linspace(0.0, 1.0, edge_n)
            hum_vocal[-edge_n:] *= np.linspace(1.0, 0.0, edge_n)
        # Pre-RVC 峰值安全余量保护（<= -2.2 dBFS = 0.78）：彻底杜绝送进 RVC 前 PCM_16 硬削波导致高音电音破音！
        pre_peak = float(np.max(np.abs(hum_vocal)) + 1e-9)
        if pre_peak > 0.78:
            hum_vocal = hum_vocal * (0.78 / pre_peak)
        os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
        sf.write(args.out, hum_vocal, sr, subtype='PCM_16')
        print(f'[vocal-humanizer:pre_rvc] OK mode={args.mode} level={args.level} phrases={len(phrases)} dur={len(hum_vocal)/sr:.1f}s bleed_cut={bleed_muted_sec}s -> {args.out}')
        return

    vocal, _ = load_mono(args.vocal, sr)
    phrases, _, _ = detect_phrases(vocal, sr)

    if args.stage == 'post_rvc':
        hum_vocal = vocal
        if args.high_vocal and os.path.exists(args.high_vocal):
            hi_v, _ = load_mono(args.high_vocal, sr)
            hum_vocal = apply_dual_zone_highnote_blend(hum_vocal, hi_v, sr, thresh_hz=435.0)
            del hi_v
        high_mask = None if (args.mode == 'studio_mv' or args.level == 'studio') else np.zeros_like(hum_vocal)
    else:
        # 1. Praat TD-PSOLA 音准微瑕疵 + 微节拍松弛
        hum_vocal, high_mask = humanize_pitch_and_timing(vocal, sr, phrases, preset, args.mode, rng)

    # 2. 注入真人换气（studio_mv / studio 档彻底关闭合成白噪呼吸，100% 保留原曲干声中的真实干净换气！）
    if args.mode != 'studio_mv' and args.level != 'studio':
        hum_phrases, _, _ = detect_phrases(hum_vocal, sr)
        real_breaths = load_real_breaths(args.breath_dir, sr)
        hum_vocal = inject_breaths_and_air(hum_vocal, sr, hum_phrases, high_mask, preset, real_breaths, rng)
    del high_mask

    # 3 & 4. 空间润色与伴奏混音：studio_mv 走 44.1kHz 真立体声高保真录音棚链路；QQ 语音走手机近麦/房间外放链路
    if args.mode == 'studio_mv':
        orig_vox_st = None
        orig_dry_mono = None
        if args.dry_source and os.path.exists(args.dry_source):
            orig_dry_mono, _ = load_mono(args.dry_source, sr)
        if args.orig_vocal and os.path.exists(args.orig_vocal):
            orig_vox_st, _ = load_stereo(args.orig_vocal, sr)
            if orig_dry_mono is None:
                orig_dry_mono = np.mean(orig_vox_st, axis=1)
        vox_st = apply_studio_mv_vocal(hum_vocal, sr, orig_dry_vocal=orig_dry_mono)
        del orig_dry_mono, hum_vocal, vocal
        if orig_vox_st is not None:
            vox_st = apply_polyphonic_choir_rescue(vox_st, orig_vox_st, sr)
            del orig_vox_st
        # 柔声桥段/轻声尾段人声自动化推子融合（仅温柔压低并柔化人声轨，不动伴奏，消除轻伴奏段人声偏重感）
        if args.vocal_duck_ranges:
            n_vox = len(vox_st)
            ramp_n = int(0.85 * sr)
            soft_st = np.empty_like(vox_st)
            b_soft, a_soft = signal.butter(1, 4600.0 / (sr * 0.5), btype='low')
            for ch in range(2):
                soft_st[:, ch] = signal.lfilter(b_soft, a_soft, vox_st[:, ch])
            gain_env = np.ones(n_vox, dtype=np.float64)
            soft_env = np.zeros(n_vox, dtype=np.float64)
            for spec in str(args.vocal_duck_ranges).split(','):
                parts = [p.strip() for p in spec.strip().split(':') if p.strip()]
                if len(parts) < 3:
                    continue
                t0, t1, db = float(parts[0]), float(parts[1]), float(parts[2])
                i0 = max(0, min(n_vox, int(round(t0 * sr))))
                i1 = max(i0, min(n_vox, int(round(t1 * sr))))
                if i1 - i0 < 64:
                    continue
                lin = 10.0 ** (np.clip(db, -12.0, 3.0) / 20.0)
                w = np.ones(i1 - i0, dtype=np.float64)
                rn = min(ramp_n, (i1 - i0) // 3)
                if rn > 8:
                    u = np.linspace(0.0, 1.0, rn)
                    c = 0.5 - 0.5 * np.cos(math.pi * u)
                    w[:rn] = c
                    w[-rn:] = c[::-1]
                gain_env[i0:i1] *= (1.0 - w) + w * lin
                soft_env[i0:i1] = np.maximum(soft_env[i0:i1], w * 0.35)
            vox_st = (vox_st * (1.0 - soft_env[:, None]) + soft_st * soft_env[:, None]) * gain_env[:, None]
        # 自动静音由 qa_check 揪出的纯间奏/尾奏鬼叫区间（零人工干预，120ms 平滑余弦淡出）
        if args.auto_mute_ranges:
            n_vox = len(vox_st)
            ramp_m = int(0.12 * sr)
            mute_env = np.ones(n_vox, dtype=np.float64)
            for spec in str(args.auto_mute_ranges).split(','):
                parts = [p.strip() for p in spec.strip().split(':') if p.strip()]
                if len(parts) < 2:
                    continue
                t0, t1 = float(parts[0]), float(parts[1])
                i0 = max(0, min(n_vox, int(round(t0 * sr))))
                i1 = max(i0, min(n_vox, int(round(t1 * sr))))
                if i1 - i0 < 64:
                    continue
                w = np.ones(i1 - i0, dtype=np.float64)
                rn = min(ramp_m, (i1 - i0) // 3)
                if rn > 8:
                    u = np.linspace(0.0, 1.0, rn)
                    c = 0.5 - 0.5 * np.cos(math.pi * u)
                    w[:rn] = c
                    w[-rn:] = c[::-1]
                mute_env[i0:i1] *= (1.0 - w)
            vox_st = vox_st * mute_env[:, None]
        # 默认关闭高音 KTV 闷沉包房切换效果（保持全曲音色完全一致）；仅显式开启 ENABLE_ETHEREAL_HIGH=1 且传参时才生效
        if args.ethereal_ranges and os.environ.get('ENABLE_ETHEREAL_HIGH') == '1':
            n_vox = len(vox_st)
            ramp_e = int(0.80 * sr)
            eth_env = np.zeros(n_vox, dtype=np.float64)
            for spec in str(args.ethereal_ranges).split(','):
                parts = [p.strip() for p in spec.strip().split(':') if p.strip()]
                if len(parts) < 2:
                    continue
                t0, t1 = float(parts[0]), float(parts[1])
                i0 = max(0, min(n_vox, int(round(t0 * sr))))
                i1 = max(i0, min(n_vox, int(round(t1 * sr))))
                if i1 - i0 < 128:
                    continue
                w = np.ones(i1 - i0, dtype=np.float64)
                rn = min(ramp_e, (i1 - i0) // 3)
                if rn > 8:
                    u = np.linspace(0.0, 1.0, rn)
                    c = 0.5 - 0.5 * np.cos(math.pi * u)
                    w[:rn] = c
                    w[-rn:] = c[::-1]
                eth_env[i0:i1] = np.maximum(eth_env[i0:i1], w)
            if np.any(eth_env > 0.01):
                # 柔化高频毛刺 (4.4kHz 温柔滚降) + 立体声宽厅延迟反射，让超高音华彩自然飘浮于管弦乐之上
                b_eth, a_eth = signal.butter(2, 4400.0 / (sr * 0.5), btype='low')
                eth_soft = np.empty_like(vox_st)
                for ch in range(2):
                    eth_soft[:, ch] = signal.lfilter(b_eth, a_eth, vox_st[:, ch])
                # 轻柔立体声宽厅尾韵 (52ms/83ms/127ms/179ms 错开反射，无金属感)
                wet = np.zeros_like(eth_soft)
                for d_ms, g_l, g_r in [(52, 0.24, 0.14), (83, 0.13, 0.22), (127, 0.16, 0.11), (179, 0.09, 0.12)]:
                    d_n = int(round(d_ms * sr / 1000.0))
                    if d_n < n_vox:
                        wet[d_n:, 0] += eth_soft[:-d_n, 0] * g_l + eth_soft[:-d_n, 1] * (g_r * 0.35)
                        wet[d_n:, 1] += eth_soft[:-d_n, 1] * g_r + eth_soft[:-d_n, 0] * (g_l * 0.35)
                eth_st = (eth_soft * 0.68 + wet * 0.60) * (10.0 ** (-3.4 / 20.0))
                del eth_soft, wet
                vox_st *= (1.0 - eth_env[:, None])
                eth_st *= eth_env[:, None]
                vox_st += eth_st
                del eth_st
            del eth_env
        vox_mono = np.mean(vox_st, axis=1)
        vox_rms = calc_active_percentile_rms(vox_mono, sr, pct=75, win_ms=200)
        body = vox_st
        del vox_st
        gc.collect()
        if args.inst and os.path.exists(args.inst):
            inst_raw_st, _ = load_stereo(args.inst, sr)
            if len(inst_raw_st) > len(body):
                inst_raw_st = inst_raw_st[:len(body)]
            elif len(inst_raw_st) < len(body):
                inst_raw_st = np.pad(inst_raw_st, ((0, len(body) - len(inst_raw_st)), (0, 0)))
            # 若存在 UVR Karaoke 剥离出的纯净立体声合唱/和声层，轻柔叠回立体声伴奏（默认 0.30 ≈ -10.5dB），
            # 既让主唱 RVC 100% 保持纯净单音轨不卡顿，又保留原曲合唱与念白氛围感！
            if args.backing and os.path.exists(args.backing) and args.backing_gain > 0.01:
                back_st, _ = load_stereo(args.backing, sr)
                if len(back_st) > len(inst_raw_st):
                    back_st = back_st[:len(inst_raw_st)]
                elif len(back_st) < len(inst_raw_st):
                    back_st = np.pad(back_st, ((0, len(inst_raw_st) - len(back_st)), (0, 0)))
                inst_raw_st += back_st * float(np.clip(args.backing_gain, 0.0, 0.55))
                del back_st
            inst_proc_st = apply_studio_mv_bgm(inst_raw_st, sr)
            del inst_raw_st
            inst_ref_rms = calc_active_percentile_rms(np.mean(inst_proc_st, axis=1), sr, pct=75, win_ms=200)
            rel_db = args.bgm_db if args.bgm_db is not None else -6.4
            inst_gain = (vox_rms * (10.0 ** (rel_db / 20.0))) / (inst_ref_rms + 1e-9)
            inst_proc_st *= inst_gain
            inst_scaled = apply_vocal_sidechain_ducking(inst_proc_st, vox_mono, sr, duck_db=-2.5)
            del inst_proc_st, vox_mono
            fade_in = min(int(0.45 * sr), len(inst_scaled) // 4)
            fade_out = min(int(0.95 * sr), len(inst_scaled) // 4)
            if fade_in > 10:
                inst_scaled[:fade_in] *= np.linspace(0.0, 1.0, fade_in)[:, None]
            if fade_out > 10:
                inst_scaled[-fade_out:] *= np.linspace(1.0, 0.0, fade_out)[:, None]
            body += inst_scaled
            del inst_scaled
            gc.collect()

        # 纯器乐独奏保护（如二胡/笛子/小提琴间奏被 Demucs/UVR 误判成人声送进 RVC 时，无痕还原无损原曲伴奏！）
        if args.keep_orig_ranges and args.full_mix and os.path.exists(args.full_mix):
            orig_mix_st, _ = load_stereo(args.full_mix, sr)
            n_b = len(body)
            if len(orig_mix_st) > n_b:
                orig_mix_st = orig_mix_st[:n_b]
            elif len(orig_mix_st) < n_b:
                orig_mix_st = np.pad(orig_mix_st, ((0, n_b - len(orig_mix_st)), (0, 0)))
            body_ref = calc_active_percentile_rms(np.mean(body, axis=1), sr, pct=75, win_ms=200)
            orig_ref = calc_active_percentile_rms(np.mean(orig_mix_st, axis=1), sr, pct=75, win_ms=200)
            orig_matched = orig_mix_st * (body_ref / (orig_ref + 1e-9))
            xfade_n = int(0.32 * sr)
            keep_mask = np.zeros(n_b, dtype=np.float64)
            for spec in str(args.keep_orig_ranges).split(','):
                parts = [p.strip() for p in spec.strip().split(':') if p.strip()]
                if len(parts) < 2:
                    continue
                t0, t1 = float(parts[0]), float(parts[1])
                i0 = max(0, min(n_b, int(round(t0 * sr))))
                i1 = max(i0, min(n_b, int(round(t1 * sr))))
                if i1 - i0 < 64:
                    continue
                w = np.ones(i1 - i0, dtype=np.float64)
                rn = min(xfade_n, (i1 - i0) // 3)
                if rn > 8:
                    u = np.linspace(0.0, 1.0, rn)
                    c = 0.5 - 0.5 * np.cos(math.pi * u)
                    if i0 > 0:
                        w[:rn] = c
                    if i1 < n_b:
                        w[-rn:] = c[::-1]
                keep_mask[i0:i1] = np.maximum(keep_mask[i0:i1], w)
            body = body * (1.0 - keep_mask[:, None]) + orig_matched * keep_mask[:, None]

        tail_fade = min(int(0.20 * sr), len(body) // 8)
        if tail_fade > 10:
            body[-tail_fade:] *= np.linspace(1.0, 0.0, tail_fade)[:, None]
        pad_head = np.zeros((int(0.10 * sr), 2), dtype=np.float64)
        pad_tail = np.zeros((int(0.16 * sr), 2), dtype=np.float64)
        final = np.concatenate([pad_head, body, pad_tail], axis=0)
        del body, pad_head, pad_tail
        gc.collect()
        final = soft_limit(final, sr=sr, target_rms=0.145, ceiling=0.89)
        if args.out_sr != sr:
            g = math.gcd(sr, args.out_sr)
            l_rs = signal.resample_poly(final[:, 0], args.out_sr // g, sr // g)
            r_rs = signal.resample_poly(final[:, 1], args.out_sr // g, sr // g)
            final = np.stack([l_rs, r_rs], axis=1)
        os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
        sf.write(args.out, final, args.out_sr, subtype='PCM_16')
        print(f'[vocal-humanizer] OK mode=studio_mv(stereo) level={args.level} phrases={len(phrases)} dur={len(final)/args.out_sr:.1f}s -> {args.out}')
        return

    # 3. 手机近麦 + 无嗡鸣近场房间声学空间
    room_style = 'ktv' if args.mode == 'ktv' else 'bedroom'
    orig_dry_mono = None
    if args.dry_source and os.path.exists(args.dry_source):
        orig_dry_mono, _ = load_mono(args.dry_source, sr)
    vox_proc = apply_phone_mic_and_room(hum_vocal, sr, room_style=room_style, orig_dry_vocal=orig_dry_mono)
    del orig_dry_mono
    vox_rms = calc_rms(vox_proc[np.abs(vox_proc) > 0.01]) if np.any(np.abs(vox_proc) > 0.01) else calc_rms(vox_proc)

    # 4. 伴奏混合（仅 bedroom_bgm / ktv）：P75 响度精准定级 + 人声避让凹槽 + -2.5dB 侧链避让 + 柔和淡入淡出
    body = vox_proc.copy()
    if args.mode in ('bedroom_bgm', 'ktv') and args.inst and os.path.exists(args.inst):
        inst_raw, _ = load_mono(args.inst, sr)
        if len(inst_raw) > len(body):
            inst_raw = inst_raw[:len(body)]
        elif len(inst_raw) < len(body):
            inst_raw = np.pad(inst_raw, (0, len(body) - len(inst_raw)))
        inst_proc = apply_room_speaker_bgm(inst_raw, sr, mode=args.mode)
        inst_ref_rms = calc_active_percentile_rms(inst_proc, sr, pct=75, win_ms=200)
        rel_db = args.bgm_db if args.bgm_db is not None else (-12.8 if args.mode == 'bedroom_bgm' else -9.2)
        inst_gain = (vox_rms * (10.0 ** (rel_db / 20.0))) / (inst_ref_rms + 1e-9)
        inst_scaled = apply_vocal_sidechain_ducking(inst_proc * inst_gain, vox_proc, sr, duck_db=-2.5)
        # 伴奏头 0.55s 柔和淡入、尾 0.90s 自然淡出，衔接丝滑不生硬
        fade_in = min(int(0.55 * sr), len(inst_scaled) // 4)
        fade_out = min(int(0.90 * sr), len(inst_scaled) // 4)
        if fade_in > 10:
            inst_scaled[:fade_in] *= np.linspace(0.0, 1.0, fade_in)
        if fade_out > 10:
            inst_scaled[-fade_out:] *= np.linspace(1.0, 0.0, fade_out)
        body = body + inst_scaled

    # 5. 同声纹开场白与收尾碎碎念无缝自然衔接（默认无口白直入开唱；若显式传入则留足真人呼吸气口）
    has_intro = bool(args.intro and os.path.exists(args.intro))
    has_outro = bool(args.outro and os.path.exists(args.outro))
    # 无口白直唱时给结尾留 0.18s 柔淡出，杜绝清唱/伴奏最后瞬间硬切喀哒声
    tail_fade = min(int(0.18 * sr), len(body) // 8)
    if tail_fade > 10:
        body[-tail_fade:] *= np.linspace(1.0, 0.0, tail_fade)

    segments = []
    if has_intro:
        intro_raw, _ = load_mono(args.intro, sr)
        intro_proc = apply_phone_mic_and_room(intro_raw, sr, room_style=room_style)
        intro_rms = calc_rms(intro_proc[np.abs(intro_proc) > 0.01]) if np.any(np.abs(intro_proc) > 0.01) else calc_rms(intro_proc)
        intro_proc = intro_proc * ((vox_rms * 0.88) / (intro_rms + 1e-9))
        segments.append(intro_proc)
        gap_intro = 0.48 if args.mode == 'acappella' else 0.36
        segments.append(np.zeros(int(gap_intro * sr), dtype=np.float64))
    else:
        segments.append(np.zeros(int(0.10 * sr), dtype=np.float64))

    segments.append(body)

    if has_outro:
        outro_raw, _ = load_mono(args.outro, sr)
        outro_proc = apply_phone_mic_and_room(outro_raw, sr, room_style=room_style)
        outro_rms = calc_rms(outro_proc[np.abs(outro_proc) > 0.01]) if np.any(np.abs(outro_proc) > 0.01) else calc_rms(outro_proc)
        outro_proc = outro_proc * ((vox_rms * 0.86) / (outro_rms + 1e-9))
        gap_outro = 0.45 if args.mode == 'acappella' else 0.38
        segments.append(np.zeros(int(gap_outro * sr), dtype=np.float64))
        segments.append(outro_proc)
    else:
        segments.append(np.zeros(int(0.16 * sr), dtype=np.float64))

    final = np.concatenate(segments)

    # 极微弱真实房间底噪（-60dBFS 粉红噪，避免停顿处死寂像电子剪辑）
    room_noise = rng.standard_normal(len(final))
    b_rn, a_rn = signal.butter(1, 1200 / (sr * 0.5), btype='low')
    room_noise = signal.lfilter(b_rn, a_rn, room_noise)
    room_noise = room_noise / (calc_rms(room_noise) + 1e-9) * (vox_rms * 0.0020)
    final = soft_limit(final + room_noise, sr=sr, target_rms=0.140, ceiling=0.89)

    # 重采样到目标采样率写出 16-bit PCM WAV
    if args.out_sr != sr:
        g = math.gcd(sr, args.out_sr)
        final = signal.resample_poly(final, args.out_sr // g, sr // g)
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    sf.write(args.out, final, args.out_sr, subtype='PCM_16')
    print(f'[vocal-humanizer] OK mode={args.mode} level={args.level} phrases={len(phrases)} dur={len(final)/args.out_sr:.1f}s -> {args.out}')


if __name__ == '__main__':
    main()
