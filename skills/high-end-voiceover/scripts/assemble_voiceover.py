#!/usr/bin/env python3
"""Assemble the 10-line voiceover for 《面试》 with natural pauses."""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
BASE = ROOT / "04-配音" / "爆款风格"
OUT = ROOT / "06-成片"
WORK = ROOT / "04-配音" / "调优" / "_work"
FF = "/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg"
FP = "/opt/homebrew/opt/ffmpeg-full/bin/ffprobe"

# id, file, gap_after_s, pitch_factor, compression_ratio, text
SEGMENTS = [
    ("B01", "pilot_B01.flac", 0.8, 1.0, 2.0, "大家好，我叫老橘。今天，我来面个试。"),
    ("B02", "final_B02.flac", 0.6, 1.0, 2.0, "第一个问题，掉毛。我说，会。他说，录取。"),
    ("B03", "final_B03.flac", 0.6, 1.0, 2.0, "第二个问题，半夜跑酷。我说，会，凌晨三点，踩你脸。他说，夜间安保，录取。"),
    ("B04", "final_B04.flac", 0.6, 1.0, 2.0, "第三个问题，拆家。我把上周那只拖鞋，吐在桌上。他看了两秒，说，有相关经验，优先。"),
    ("B05", "final_B05.flac", 1.4, 1.0, 2.0, "最后一个问题。他问我，你会爱他吗。"),
    ("B06", "pilot_B06.flac", 0.8, 1.0, 1.8, "我不知道。我连自己都养不活。"),
    ("B07a", "final_B07a.flac", 0.4, 1.0, 2.0, "他把工牌推过来。上面写的不是员工，是家人。"),
    ("B07b", "pilot_B07b.flac", 0.3, 0.8909, 2.0, "你被录取了。试用期一辈子。"),
    ("B08", "final_B08.flac", 0.3, 1.0, 2.0, "……有猫条吗？"),
    ("B09", "final_B09.flac", 2.5, 0.8909, 2.0, "有。但你要学会自己开。"),
]


def run(args: list[str]) -> None:
    p = subprocess.run(args, capture_output=True, text=True)
    if p.returncode != 0:
        raise SystemExit(f"ffmpeg failed:\n{' '.join(args)}\n{p.stderr[-1500:]}")


def dur(path: Path) -> float:
    p = subprocess.run(
        [FP, "-v", "error", "-show_entries", "format=duration",
         "-of", "default=nw=1:nk=1", str(path)],
        capture_output=True, text=True, check=True,
    )
    return float(p.stdout.strip())


def post(src: Path, dst: Path, pitch: float, ratio: float) -> None:
    pre = f"rubberband=pitch={pitch}," if pitch != 1.0 else ""
    chain = (
        pre
        + "aresample=48000,volume=-6dB,highpass=f=75:p=2,"
        "bass=g=1.0:f=300:width_type=q:width=0.8,"
        "equalizer=f=2800:width_type=q:width=1.1:g=-1.5,"
        "treble=g=-6.0:f=5000:width_type=q:width=0.6,"
        "equalizer=f=6500:width_type=q:width=1.0:g=-1.0,"
        f"acompressor=threshold=-18dB:ratio={ratio}:attack=8:release=120:makeup=1.2:knee=5:detection=rms,"
        "aecho=0.8:0.6:7|13|19|29:0.15|0.12|0.09|0.06,"
        "loudnorm=I=-17:TP=-2:LRA=7"
    )
    run([FF, "-y", "-v", "error", "-i", str(src), "-af", chain, str(dst)])


def gap_wav(seconds: float) -> Path:
    path = WORK / f"gap_{seconds:.2f}.wav"
    if not path.exists():
        run([FF, "-y", "-v", "error", "-f", "lavfi",
             "-i", "anullsrc=r=48000:cl=mono", "-t", f"{seconds:.3f}",
             "-c:a", "pcm_s16le", str(path)])
    return path


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    WORK.mkdir(parents=True, exist_ok=True)

    parts: list[Path] = []
    timing: list[dict] = []
    t = 0.5
    for sid, name, gap_after, pitch, ratio, text in SEGMENTS:
        src = BASE / name
        if not src.exists():
            raise SystemExit(f"missing {src}")
        dst = WORK / f"vo_{sid}.wav"
        post(src, dst, pitch, ratio)
        d = dur(dst)
        timing.append({"id": sid, "start": round(t, 3), "end": round(t + d, 3),
                       "duration": round(d, 3), "text": text})
        parts.append(dst)
        if gap_after:
            parts.append(gap_wav(gap_after))
        t += d + gap_after

    # Concat all parts with the concat filter (more reliable than the wav demuxer).
    inputs: list[str] = []
    labels: list[str] = []
    for p in parts:
        inputs += ["-i", str(p)]
        labels.append(f"[{len(labels)}:a]")
    filt = "".join(labels) + f"concat=n={len(labels)}:v=0:a=1,loudnorm=I=-17:TP=-2[a]"
    master = OUT / "面试-旁白-自然版.wav"
    run([FF, "-y", "-v", "error", *inputs, "-filter_complex", filt,
         "-map", "[a]", "-c:a", "pcm_s16le", str(master)])

    mp3 = OUT / "面试-旁白-自然版.mp3"
    run([FF, "-y", "-v", "error", "-i", str(master), "-c:a", "libmp3lame", "-q:a", "2", str(mp3)])

    (OUT / "面试-旁白-时间轴.json").write_text(
        json.dumps(timing, ensure_ascii=False, indent=2), encoding="utf-8")

    srt_lines = []
    for i, item in enumerate(timing, start=1):
        def ts(sec: float) -> str:
            ms = int(round(sec * 1000))
            h, ms = divmod(ms, 3600_000)
            m, ms = divmod(ms, 60_000)
            s, ms = divmod(ms, 1000)
            return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"
        srt_lines.append(f"{i}\n{ts(item['start'])} --> {ts(item['end'] + 0.2)}\n{item['text']}\n")
    (OUT / "面试-旁白.srt").write_text("\n".join(srt_lines), encoding="utf-8")

    print(f"master: {master} ({dur(master):.2f}s)")
    print(f"mp3: {mp3}")
    print(f"lines: {len(timing)}")


if __name__ == "__main__":
    main()
