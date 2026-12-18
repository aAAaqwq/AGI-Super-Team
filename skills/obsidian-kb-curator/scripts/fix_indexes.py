#!/usr/bin/env python3
"""Generate deterministic full indexes for an Obsidian vault."""

from __future__ import annotations

import argparse
import os
from datetime import date
from pathlib import Path

TARGETS = (
    "01-生活",
    "02-工作",
    "02-工作/新媒体运营/skills",
    "03-学习",
    "04-知识库",
    "05-项目",
    "06-归档",
    "06-归档/openclaw-记忆",
    "07-素材库",
    "90-Hermes工作区",
)
SKIP_DIRS = {".git", ".obsidian", "99-附件", "node_modules", "__pycache__"}


def find_vault(start: Path) -> Path:
    for parent in [start, *start.parents]:
        if (parent / ".obsidian").is_dir():
            return parent
    raise RuntimeError("vault root not found (missing .obsidian)")


def collect(root: Path, folder: str) -> dict[str, list[str]]:
    grouped: dict[str, list[str]] = {}
    base = root / folder
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = [
            d for d in dirnames if d not in SKIP_DIRS and not d.startswith(".")
        ]
        rel_dir = os.path.relpath(dirpath, base)
        if rel_dir == ".":
            rel_dir = "（根）"
        for name in sorted(filenames):
            if not name.endswith(".md") or name == "_全量索引.md":
                continue
            path = Path(dirpath, name).relative_to(root).as_posix()
            grouped.setdefault(rel_dir, []).append(path)
    return grouped


def render(folder: str, grouped: dict[str, list[str]]) -> str:
    lines = [
        "---",
        "tags:",
        "  - 索引",
        "  - 全量索引",
        f"created: {date.today().isoformat()}",
        "generated: true",
        "---",
        "",
        f"# {folder} · 全量索引",
        "",
        "> 自动生成，按目录分组。新增或移动文件后重新运行 `fix_indexes.py`。",
        "",
    ]
    total = sum(len(v) for v in grouped.values())
    lines.append(f"共 **{total}** 篇。")
    lines.append("")
    for rel_dir in sorted(grouped, key=lambda x: (x == "（根）", x)):
        lines += [f"## {rel_dir}", ""]
        for path in sorted(grouped[rel_dir]):
            stem = Path(path).stem
            lines.append(f"- [[{path}|{stem}]]")
        lines.append("")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=None)
    args = parser.parse_args()
    root = args.root or find_vault(Path(__file__).resolve().parent)

    for folder in TARGETS:
        base = root / folder
        if not base.is_dir():
            continue
        grouped = collect(root, folder)
        if not grouped:
            continue
        target = base / "_全量索引.md"
        target.write_text(render(folder, grouped), encoding="utf-8")
        print(f"{target.relative_to(root)}: {sum(len(v) for v in grouped.values())} notes")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
