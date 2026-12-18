#!/usr/bin/env python3
"""Recommend a MiniMax H3 generation mode from shot properties.

Examples:
  python3 choose_mode.py --first-frame K04.png --exact-composition
  python3 choose_mode.py --first-frame K12.png --exact-composition --end-state
  python3 choose_mode.py --first-frame K12.png --last-frame L12.png
  python3 choose_mode.py --reference-images 2 --new-composition
  python3 choose_mode.py --ui-text
  python3 choose_mode.py --json --first-frame K19.png --end-state
"""
from __future__ import annotations

import argparse
import json
import sys
from dataclasses import asdict, dataclass


@dataclass(frozen=True)
class Decision:
    mode: str
    reason: str
    next_step: str


def choose(args: argparse.Namespace) -> Decision:
    has_first = bool(args.first_frame)
    has_last = bool(args.last_frame)
    has_refs = args.reference_images > 0
    has_ref_video = args.reference_video > 0
    has_ref_audio = args.reference_audio > 0

    if args.ui_text:
        return Decision(
            "CODE",
            "画面含 UI / 文字 / Logo；生成模型写字必错。",
            "交给代码轨（huashu-motion），不要把屏幕内容写进视频 prompt。",
        )

    if has_first and has_last:
        return Decision(
            "FL2VA",
            "首帧 + 末帧都在；构图和末态都可控。",
            "直接跑 FL2VA；末帧必须与首帧同机位、同光位、同人物。",
        )

    if has_first and args.end_state:
        return Decision(
            "I2VA→FL2VA",
            "首帧在，且末态明确；但还没有末帧。",
            "先跑 I2VA；末态不成立就补末帧改 FL2VA。",
        )

    if has_first and args.exact_composition:
        return Decision(
            "I2VA",
            "首帧构图是硬约束；动作没有明确末态。",
            "直接跑 I2VA；把动作写成一个 4–5 秒的完整弧。",
        )

    if has_ref_video or has_ref_audio:
        return Decision(
            "R2VA",
            "有参考视频 / 音频；需要走全能参考。",
            "用 R2VA；参考素材与首尾帧互斥，不能同时用。",
        )

    if has_refs and (args.new_composition or not has_first):
        return Decision(
            "R2VA",
            "要新构图 / 没有首帧，但有身份或场景参考。",
            "用 R2VA；接受构图自由度，换身份/风格稳定。",
        )

    if has_first:
        return Decision(
            "I2VA",
            "只有首帧；构图可控。",
            "直接跑 I2VA；末态交给提示词。",
        )

    if has_refs:
        return Decision(
            "R2VA",
            "只有参考图，没有首帧。",
            "用 R2VA；如果构图也必须精确，先做一张合成首帧改 I2VA。",
        )

    return Decision(
        "T2VA",
        "无首帧、无参考；纯文生视频。",
        "直接跑 T2VA；比例必填；适合空镜、城市、剪影。",
    )


def main() -> int:
    ap = argparse.ArgumentParser(description="Recommend H3 mode from shot properties.")
    ap.add_argument("--first-frame", default="", help="首帧路径或标识；空=无")
    ap.add_argument("--last-frame", default="", help="末帧路径或标识；空=无")
    ap.add_argument("--reference-images", type=int, default=0)
    ap.add_argument("--reference-video", type=int, default=0)
    ap.add_argument("--reference-audio", type=int, default=0)
    ap.add_argument("--ui-text", action="store_true", help="画面含 UI/文字/Logo")
    ap.add_argument("--exact-composition", action="store_true", help="构图必须匹配分镜")
    ap.add_argument("--end-state", action="store_true", help="末态明确")
    ap.add_argument("--new-composition", action="store_true", help="需要模型生成新构图")
    ap.add_argument("--json", action="store_true")
    args = ap.parse_args()

    decision = choose(args)
    if args.json:
        print(json.dumps(asdict(decision), ensure_ascii=False, indent=2))
    else:
        print(f"MODE: {decision.mode}")
        print(f"WHY:  {decision.reason}")
        print(f"NEXT: {decision.next_step}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
