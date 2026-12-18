#!/usr/bin/env python3
"""Lint multi-shot video prompts for fluff, conflicts, continuity and missing fields.

Also warns on over-detailed sentences and hand micro-detail overload, and on a
missing [NEGATIVE] guardrail.

Usage:
  python3 prompt_lint.py 06-H3逐镜提示词.md
  python3 prompt_lint.py 06-H3逐镜提示词.md --max-words 220

Exit code 1 when any ERROR is found, 0 otherwise.
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

REQUIRED = (
    "integrated_multimodal_description",
    "overall_soundscape",
    "non_diegetic_music",
)

# A continuity clause is a warning, not an error: existing projects stay valid.
CONTINUITY_TAG = "[continuity]"
NEGATIVE_TAG = "[negative]"

# Hand micro-detail terms: a few are fine in a hand close-up; many mean the
# prompt is over-specified and the model will drop constraints.
HAND_DETAIL = (
    "palm",
    "back of the hand",
    "index finger",
    "thumb",
    "wrist",
    "knuckle",
    "nail",
)

REALISM = (
    "cinematic",
    "photorealistic",
    "realistic",
    "hyperrealistic",
    "ultra-realistic",
)

FILLER = (
    "premium",
    "high-end",
    "luxurious",
    "stunning",
    "beautiful",
    "masterpiece",
    "best quality",
    "ultra-detailed",
    "award-winning",
)

CAMERA_PATTERNS = {
    "push-in": r"\bpush[- ]in\b",
    "pan": r"\bcamera pans?\b|\bpans? (left|right)\b",
    "tilt": r"\bcamera tilts?\b|\btilts? (up|down)\b",
    "dolly": r"\bdolly\b",
    "zoom": r"\bzoom\b",
    "orbit": r"\borbit\b",
    "tracking": r"\btracking shot\b",
    "handheld": r"\bhandheld\b",
    "drift": r"\bcamera drift\b|\bdrifts? (left|right)\b",
}

BAD_RES = ("4k", "8k", "1080p")

SCREEN_FAIL = (
    "screen shows",
    "dashboard",
    "unread messages",
    "candidate cards",
    "interface with",
)

NEG_RE = re.compile(r"\b(no|without|never|none)\b", re.I)
NEGATED_MOVE_RE = re.compile(
    r"\b(no|without|never|none)\s+"
    r"(zoom|pan|push[- ]in|tilt|dolly|orbit|handheld|drift)\b",
    re.I,
)
FENCE_RE = re.compile(r"```text\s*(.*?)```", re.S)
HEADER_RE = re.compile(r"^##\s+(.+)$", re.M)


def blocks(md: str):
    """Yield (label, block_text) for each fenced text block, using the nearest header above."""
    for m in FENCE_RE.finditer(md):
        head = md[: m.start()]
        headers = HEADER_RE.findall(head)
        label = headers[-1].strip() if headers else f"block@{m.start()}"
        yield label, m.group(1).strip()


def sentences(text: str):
    parts = re.split(r"(?<=[.!?])\s+", text.replace("\n", " "))
    return [p.strip() for p in parts if p.strip()]


def lint_block(label: str, block: str, args) -> list[tuple[str, str]]:
    issues: list[tuple[str, str]] = []
    low = block.lower()
    words = re.findall(r"[A-Za-z0-9']+", block)

    for field in REQUIRED:
        if field not in block:
            issues.append(("ERROR", f"missing field: {field}"))

    if CONTINUITY_TAG not in low:
        issues.append(("WARN", "missing [CONTINUITY]: write previous shot end → this shot start"))

    if NEGATIVE_TAG not in low:
        issues.append(("WARN", "missing [NEGATIVE]: add 1–3 exclusions (fingers/text/logo/UI)"))

    if len(words) > args.max_words:
        issues.append(("WARN", f"{len(words)} words > {args.max_words}; cut before generating"))

    realism = [w for w in REALISM if re.search(rf"\b{re.escape(w)}\b", low)]
    if len(realism) > args.max_realism:
        issues.append(("WARN", f"realism words stacked: {', '.join(realism)}"))

    filler = [w for w in FILLER if re.search(rf"\b{re.escape(w)}\b", low)]
    if filler:
        issues.append(("WARN", f"filler adjectives: {', '.join(filler)}"))

    negatives = len(NEG_RE.findall(block))
    if negatives > args.max_negatives:
        issues.append(("WARN", f"{negatives} negative words; prefer positive description"))

    hand_hits = [w for w in HAND_DETAIL if re.search(rf"\b{re.escape(w)}\b", low)]
    if len(hand_hits) > 3:
        issues.append(("WARN", f"hand micro-detail overload ({len(hand_hits)}): {', '.join(hand_hits)}"))

    moves = [
        name
        for name, pattern in CAMERA_PATTERNS.items()
        if re.search(pattern, NEGATED_MOVE_RE.sub("", low))
    ]
    if "static" in low and moves:
        issues.append(("ERROR", f"static camera conflicts with: {', '.join(moves)}"))
    if len(moves) > 1:
        issues.append(("WARN", f"multiple camera moves: {', '.join(moves)}"))

    for bad in BAD_RES:
        if re.search(rf"\b{bad}\b", low):
            issues.append(("ERROR", f"unsupported resolution: {bad}"))

    for phrase in SCREEN_FAIL:
        if phrase in low:
            issues.append(("ERROR", f"asks model to render screen content: '{phrase}'"))

    if "non_diegetic_music:" in block:
        music = block.split("non_diegetic_music:", 1)[1].strip().splitlines()[0].strip()
        if music and music.upper() != "N/A":
            issues.append(("WARN", f"music should be post-produced; found: {music}"))

    seen = set()
    for s in sentences(block):
        norm = re.sub(r"\s+", " ", s.lower()).strip()
        if norm in seen and len(norm.split()) > 4:
            issues.append(("WARN", "duplicate sentence"))
        seen.add(norm)
        if len(s.split()) > args.max_sentence:
            issues.append(("WARN", f"sentence too long ({len(s.split())} words): {s[:60]}…"))
        commas = s.count(",") + s.count(";")
        if commas >= 8 and len(s.split()) >= 25:
            issues.append(("WARN", f"over-detailed sentence ({commas} commas): {s[:60]}…"))

    return issues


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("path", type=Path)
    ap.add_argument("--max-words", type=int, default=220)
    ap.add_argument("--max-sentence", type=int, default=40)
    ap.add_argument("--max-negatives", type=int, default=3)
    ap.add_argument("--max-realism", type=int, default=1)
    args = ap.parse_args()

    md = args.path.read_text(encoding="utf-8")
    total = 0
    errors = 0
    for label, block in blocks(md):
        if "锚点" in label or "anchor" in label.lower():
            continue
        issues = lint_block(label, block, args)
        if not issues:
            print(f"PASS  {label}")
            continue
        total += len(issues)
        errors += sum(1 for level, _ in issues if level == "ERROR")
        print(f"\n{label}")
        for level, msg in issues:
            print(f"  {level:<5} {msg}")

    print(f"\n{total} issue(s), {errors} error(s)")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
