#!/usr/bin/env python3
"""人声 A/B 质检：F0、帧间抖动、频谱重心、4k+ 幅度占比、齿音比、能量标准差。

用法：
    python3 qc_audio.py a.wav b.wav [c.wav ...]

只读 16-bit PCM WAV。若手上是 mp3，先解码：
    ffmpeg -y -i before_after_人味.mp3 -ac 1 -ar 48000 qc_tmp.wav

口径（与《人味后期链.md》一致）：
- 40 ms 帧 / 10 ms hop
- F0：自相关，搜索 80–350 Hz，取浊音帧（谐波置信度 > 0.55、能量 > 50 分位）
- 抖动：相邻浊音帧 F0 差的绝对值均值
- 频谱重心：幅度谱加权平均（不是功率谱，功率谱会系统性偏低）
- 4k+ 占比：4 kHz 以上幅度和 / 全带幅度和
- 齿音比：5–9 kHz 功率 / 1–5 kHz 功率
- 能量标准差：浊音帧 RMS 的 dB 标准差

依赖：numpy（不需要 scipy/librosa）。
"""
import sys
import wave

import numpy as np


def load(path: str) -> tuple[np.ndarray, int]:
    with wave.open(path, "rb") as w:
        sr = w.getframerate()
        ch = w.getnchannels()
        n = w.getnframes()
        x = np.frombuffer(w.readframes(n), dtype="<i2").astype(np.float32) / 32768.0
    if ch > 1:
        x = x.reshape(-1, ch).mean(axis=1)
    return x, sr


def frame_view(x: np.ndarray, sr: int, win: float = 0.04, hop: float = 0.01) -> np.ndarray:
    n = int(win * sr)
    h = int(hop * sr)
    cnt = 1 + (len(x) - n) // h
    idx = np.arange(n)[None, :] + h * np.arange(cnt)[:, None]
    return x[idx]


def f0_frame(fr: np.ndarray, sr: int, fmin: int = 80, fmax: int = 350) -> tuple[np.ndarray, np.ndarray]:
    N, n = fr.shape
    fr = fr - fr.mean(axis=1, keepdims=True)
    w = np.hanning(n)
    S = np.fft.rfft(fr * w, 2 * n, axis=1)
    r = np.fft.irfft(np.abs(S) ** 2, axis=1)[:, :n]
    r0 = r[:, 0] + 1e-12
    lo = max(2, int(sr / fmax))
    hi = min(n - 2, int(sr / fmin))
    seg = r[:, lo : hi + 1]
    lag = seg.argmax(axis=1) + lo
    a = r[np.arange(N), lag - 1]
    b = r[np.arange(N), lag]
    c = r[np.arange(N), lag + 1]
    den = a - 2 * b + c
    with np.errstate(divide="ignore", invalid="ignore"):
        off = np.where(np.abs(den) > 1e-12, 0.5 * (a - c) / den, 0.0)
    return sr / (lag + off), seg.max(axis=1) / r0


def qc(path: str) -> dict:
    x, sr = load(path)
    fr = frame_view(x, sr)
    rms = np.sqrt((fr**2).mean(1) + 1e-12)
    db = 20 * np.log10(rms + 1e-12)
    f0, h = f0_frame(fr, sr)
    S = np.abs(np.fft.rfft(fr * np.hanning(fr.shape[1]), axis=1)) ** 2 + 1e-20
    A = np.sqrt(S)
    freqs = np.fft.rfftfreq(fr.shape[1], 1 / sr)
    cen = (A * freqs).sum(1) / (A.sum(1) + 1e-20)
    hf = A[:, freqs >= 4000].sum(1) / (A.sum(1) + 1e-20)
    sib = S[:, (freqs >= 5000) & (freqs <= 9000)].sum(1) / (
        S[:, (freqs >= 1000) & (freqs < 5000)].sum(1) + 1e-20
    )
    m = (h > 0.55) & (rms > np.percentile(rms, 50)) & (f0 >= 80) & (f0 <= 350)
    idx = np.where(m)[0]
    voiced = set(idx.tolist())
    jit = (
        np.mean([abs(f0[i] - f0[i - 1]) for i in idx if i - 1 in voiced])
        if len(idx) > 1
        else float("nan")
    )
    peak = 20 * np.log10(np.abs(x).max() + 1e-12)
    return {
        "file": path,
        "dur": len(x) / sr,
        "n": int(m.sum()),
        "f0": float(np.median(f0[m])),
        "jit": float(jit),
        "cen": float(np.mean(cen[m])),
        "hf": float(np.mean(hf[m])),
        "sib": float(np.median(sib[m])),
        "dbstd": float(np.std(db[m])),
        "peak": peak,
    }


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(__doc__)
        sys.exit(1)
    print(
        f"{'file':28s} {'dur':>6s} {'f0':>6s} {'jit':>5s} "
        f"{'cen':>6s} {'HF':>6s} {'sib':>6s} {'dBstd':>6s} {'peak':>6s}"
    )
    for p in sys.argv[1:]:
        o = qc(p)
        print(
            f"{o['file'][:28]:28s} {o['dur']:6.2f} {o['f0']:6.1f} {o['jit']:5.1f} "
            f"{o['cen']:6.0f} {o['hf']:6.3f} {o['sib']:6.3f} {o['dbstd']:6.1f} {o['peak']:6.1f}"
        )
