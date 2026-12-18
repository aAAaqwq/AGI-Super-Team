#!/usr/bin/env python3
"""BPM / bar grid / drop candidate analyzer using numpy + ffmpeg.

No librosa dependency. Best for music with a clear pulse; for rubato/ambient
tracks the BPM is a best-effort estimate. Always sanity-check the bar grid.
"""

from __future__ import annotations

import argparse
import json
import math
import subprocess
import tempfile
import wave
from pathlib import Path

import numpy as np

SR = 22050
FRAME = 1024
HOP = 256


def decode(path: Path) -> np.ndarray:
    with tempfile.TemporaryDirectory() as td:
        wav = Path(td) / "audio.wav"
        subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-i", str(path), "-ac", "1", "-ar", str(SR), str(wav)],
            check=True,
        )
        with wave.open(str(wav), "rb") as f:
            ch = f.getnchannels()
            sw = f.getsampwidth()
            raw = f.readframes(f.getnframes())
        if sw != 2:
            raise SystemExit("decoded wav is not 16-bit")
        data = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
        if ch > 1:
            data = data.reshape(-1, ch).mean(axis=1)
        return data


def stft_frames(y: np.ndarray) -> np.ndarray:
    if len(y) < FRAME:
        y = np.pad(y, (0, FRAME - len(y)))
    frames = np.lib.stride_tricks.sliding_window_view(y, FRAME)[::HOP]
    if len(frames) == 0:
        return np.zeros((1, FRAME), dtype=np.float32)
    return frames.astype(np.float32)


def moving_average(x: np.ndarray, k: int) -> np.ndarray:
    if k <= 1:
        return x
    kernel = np.ones(k, dtype=np.float32) / k
    return np.convolve(x, kernel, mode="same")


def estimate_bpm(flux: np.ndarray) -> tuple[float, float]:
    hop_sec = HOP / SR
    x = flux - np.mean(flux)
    ac = np.correlate(x, x, mode="full")[len(x) - 1 :]
    min_bpm, max_bpm = 60.0, 180.0
    min_lag = max(1, int(60.0 / max_bpm / hop_sec))
    max_lag = min(len(ac) - 1, int(60.0 / min_bpm / hop_sec))
    if max_lag <= min_lag:
        return 96.0, 0.0
    lags = np.arange(min_lag, max_lag + 1)
    bpms = 60.0 / (lags * hop_sec)
    prior = np.exp(-0.5 * ((bpms - 100.0) / 32.0) ** 2)
    scores = ac[lags] * prior
    best = int(np.argmax(scores))
    lag = lags[best]
    bpm = 60.0 / (lag * hop_sec)
    # refine with neighbors
    if 0 < best < len(scores) - 1:
        y0, y1, y2 = scores[best - 1], scores[best], scores[best + 1]
        denom = (y0 - 2 * y1 + y2)
        if abs(denom) > 1e-9:
            offset = 0.5 * (y0 - y2) / denom
            lag = lag + offset
            bpm = 60.0 / (lag * hop_sec)
    while bpm < 75:
        bpm *= 2
    while bpm > 160:
        bpm /= 2
    conf = float(scores[best] / (np.max(scores) + 1e-9))
    return float(bpm), conf


def pick_beats(flux: np.ndarray, bpm: float) -> list[int]:
    hop_sec = HOP / SR
    period = 60.0 / bpm / hop_sec
    # local maxima, minimum distance ~0.5 beat
    peaks = []
    min_dist = max(1, int(period * 0.5))
    for i in range(1, len(flux) - 1):
        if flux[i] >= flux[i - 1] and flux[i] > flux[i + 1]:
            if not peaks or i - peaks[-1] >= min_dist:
                peaks.append(i)
    if not peaks:
        return [0]
    # start from the first detected onset (>= 0.05s), not an arbitrary 0.4s
    start_idx = 0
    while start_idx < len(peaks) - 1 and peaks[start_idx] * hop_sec < 0.05:
        start_idx += 1
    first = peaks[start_idx]
    beats = []
    i = first
    while i < len(flux):
        # snap to nearest peak within +/- 0.12s
        lo = max(0, i - int(0.12 / hop_sec))
        hi = min(len(flux) - 1, i + int(0.12 / hop_sec))
        local = np.argmax(flux[lo : hi + 1]) + lo if hi >= lo else i
        beats.append(int(local))
        i = int(round(local + period))
        if len(beats) > 1000:
            break
    return beats


def downbeat_phase(flux: np.ndarray, beats: list[int]) -> int:
    best_phase, best_score = 0, -1.0
    for phase in range(4):
        idx = beats[phase::4]
        if not idx:
            continue
        score = float(np.mean([flux[min(len(flux) - 1, b)] for b in idx]))
        if score > best_score:
            best_phase, best_score = phase, score
    return best_phase


def drop_candidates(y: np.ndarray) -> list[dict]:
    frames = stft_frames(y)
    rms = np.sqrt(np.mean(frames ** 2, axis=1) + 1e-12)
    db = 20 * np.log10(rms + 1e-8)
    db = moving_average(db, 7)
    hop_sec = HOP / SR
    cands = []
    for i in range(int(2.5 / hop_sec), len(db) - int(0.5 / hop_sec)):
        prev = db[max(0, i - int(2.0 / hop_sec)) : i - int(0.15 / hop_sec)]
        curr = db[i : i + int(0.5 / hop_sec)]
        if len(prev) < 4 or len(curr) < 3:
            continue
        rise = float(np.mean(curr) - np.mean(prev))
        if rise >= 6.0 and float(np.mean(curr)) > -32.0:
            cands.append({"time": round(i * hop_sec, 3), "rise_db": round(rise, 2)})
    # merge within 1s, keep the biggest rise
    merged = []
    for c in sorted(cands, key=lambda x: x["time"]):
        if merged and c["time"] - merged[-1]["time"] < 1.0:
            if c["rise_db"] > merged[-1]["rise_db"]:
                merged[-1] = c
        else:
            merged.append(c)
    merged.sort(key=lambda x: x["rise_db"], reverse=True)
    for c in merged:
        c["score"] = round(min(1.0, c["rise_db"] / 20.0), 2)
    return merged[:8]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("audio", type=Path)
    ap.add_argument("--out", type=Path, default=Path("bpm_report"))
    ap.add_argument("--bpm", type=float, help="override BPM; skip detection")
    args = ap.parse_args()

    y = decode(args.audio)
    duration = len(y) / SR
    frames = stft_frames(y)
    window = np.hanning(FRAME).astype(np.float32)
    spec = np.abs(np.fft.rfft(frames * window, axis=1))
    flux = np.maximum(0, np.diff(spec, axis=0)).sum(axis=1)
    flux = np.concatenate([[0.0], flux])
    flux = moving_average(flux, 5)
    if np.max(flux) > 0:
        flux = flux / np.max(flux)

    if args.bpm:
        bpm = float(args.bpm)
        conf = 1.0
    else:
        bpm, conf = estimate_bpm(flux)

    beats = pick_beats(flux, bpm)
    if beats:
        phase = downbeat_phase(flux, beats)
        beats = beats[phase:]
    beat_sec = 60.0 / bpm
    bars = []
    for i in range(0, len(beats), 4):
        if i + 3 >= len(beats):
            break
        start = beats[i] * HOP / SR
        end = beats[i + 3] * HOP / SR + beat_sec
        bars.append({"index": len(bars) + 1, "start": round(start, 3), "end": round(end, 3)})

    drops = drop_candidates(y)
    result = {
        "file": str(args.audio),
        "duration": round(duration, 3),
        "bpm": round(bpm, 2),
        "beat_seconds": round(beat_sec, 4),
        "confidence": round(conf, 3),
        "grid_offset_seconds": bars[0]["start"] if bars else 0.0,
        "beats": [round(b * HOP / SR, 3) for b in beats[:256]],
        "bars": bars[:128],
        "drops": drops,
        "notes": [
            "BPM is a best-effort estimate; verify against the waveform.",
            "Drop candidates are RMS rises after a quieter window, not semantic drops.",
        ],
    }

    args.out.parent.mkdir(parents=True, exist_ok=True)
    (args.out.with_suffix(".json")).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

    md = []
    md.append(f"# BPM / 小节 / Drop 分析\n")
    md.append(f"- 文件：`{args.audio}`")
    md.append(f"- 时长：{duration:.2f}s")
    md.append(f"- BPM：**{bpm:.2f}**（confidence {conf:.2f}）")
    md.append(f"- 1 拍：{beat_sec:.3f}s；1 小节（4/4）：{beat_sec*4:.3f}s")
    md.append(f"- 网格起点：{(bars[0]['start'] if bars else 0.0):.2f}s（首个检测到的 downbeat；如果歌曲第一拍在 0s，请把首小节前移）\n")
    md.append("## 小节网格（前 32 小节）\n")
    md.append("| 小节 | 开始 | 结束 |\n|---:|---:|---:|")
    for b in bars[:32]:
        md.append(f"| {b['index']} | {b['start']:.2f}s | {b['end']:.2f}s |")
    md.append("\n## Drop 候选\n")
    if drops:
        md.append("| 时间 | RMS 上升 | 分数 |\n|---:|---:|---:|")
        for d in drops:
            md.append(f"| {d['time']:.2f}s | +{d['rise_db']:.1f}dB | {d['score']:.2f} |")
    else:
        md.append("未检测到明显 drop；可能是 ambient/rubato，或需要手动指定。")
    md.append("\n> 自动分析只给候选；最终以你听到的 drop 为准。")
    (args.out.with_suffix(".md")).write_text("\n".join(md), encoding="utf-8")

    csv = ["bar,start,end"]
    for b in bars:
        csv.append(f"{b['index']},{b['start']},{b['end']}")
    (args.out.with_suffix(".csv")).write_text("\n".join(csv), encoding="utf-8")
    print(json.dumps({"bpm": result["bpm"], "confidence": result["confidence"], "bars": len(bars), "drops": len(drops)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
