#!/usr/bin/env python3
"""核对改写前后事实锚点（「」原文、反引号路径/命令、数字/范围/提示）。

用法: python3 validate_facts.py old.md new.md [--json out.json]
"""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path


def extract_anchors(text: str) -> dict[str, set[str]]:
    return {
        "quotes": set(re.findall(r"「[^」]+」", text)),
        "code": set(re.findall(r"`[^`\n]+`", text)),
        "numbers": set(re.findall(r"\d+(?:[.,]\d+)?(?:[–\-~]\d+(?:[.,]\d+)?)?%?", text)),
        "brackets": set(re.findall(r"\[[^\]]+\]", text)),
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("old")
    ap.add_argument("new")
    ap.add_argument("--json", dest="json_out", default="")
    args = ap.parse_args()
    a = extract_anchors(Path(args.old).read_text(encoding="utf-8"))
    b = extract_anchors(Path(args.new).read_text(encoding="utf-8"))
    result = {}
    for k in a:
        missing = sorted(a[k] - b[k])
        added = sorted(b[k] - a[k])
        result[k] = {"missing_from_new": missing, "added_in_new": added}
        print(f"== {k}: missing={len(missing)} added={len(added)}")
        if missing:
            print("  missing:", missing[:30])
        if added:
            print("  added:", added[:30])
    if args.json_out:
        Path(args.json_out).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
