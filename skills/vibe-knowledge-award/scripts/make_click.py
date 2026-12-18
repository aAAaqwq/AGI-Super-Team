#!/usr/bin/env python3
"""Generate a click track for hook A/B tests. Accent on every bar (4/4)."""

from __future__ import annotations

import argparse
import math
import wave
from pathlib import Path

import numpy as np

SR = 44100


def click(accent: bool) -> np.ndarray:
    dur = 0.045 if accent else 0.030
    n = int(dur * SR)
    t = np.arange(n) / SR
    freq = 1760 if accent else 1320
    env = np.exp(-t / (0.008 if accent else 0.006))
    tone = np.sin(2 * math.pi * freq * t) * env
    noise = np.random.default_rng(1 if accent else 2).uniform(-1, 1, n) * env * 0.25
    sig = (tone * (0.8 if accent else 0.55)) + noise
    sig[: int(0.002 * SR)] *= np.linspace(0, 1, int(0.002 * SR))
    return sig


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--bpm", type=float, required=True)
    ap.add_argument("--duration", type=float, default=15.0)
    ap.add_argument("--out", type=Path, required=True)
    args = ap.parse_args()

    beat = 60.0 / args.bpm
    total_beats = int(args.duration / beat) + 1
    n = int(args.duration * SR)
    buf = np.zeros(n, dtype=np.float32)
    for i in range(total_beats):
        start = int(i * beat * SR)
        if start >= n:
            break
        c = click(i % 4 == 0)
        end = min(n, start + len(c))
        buf[start:end] += c[: end - start]

    peak = float(np.max(np.abs(buf)))
    if peak > 0:
        buf = buf / peak * 0.55
    data = np.int16(np.clip(buf, -1, 1) * 32767)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(args.out), "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(SR)
        f.writeframes(data.tobytes())
    print(args.out)


if __name__ == "__main__":
    main()
