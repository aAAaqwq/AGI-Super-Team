#!/usr/bin/env python3
"""Add folder-based tags to notes that have none."""

from __future__ import annotations

import argparse
import os
import re
import tarfile
from datetime import date, datetime
from pathlib import Path

SKIP_DIRS = {".git", ".obsidian", "99-附件", "node_modules", "__pycache__"}

SECTION_TAGS = {
    "个人IP": ["个人IP"],
    "股票研究": ["股票研究"],
    "加密交易": ["加密交易"],
    "增长与商业化": ["增长与商业化", "增长"],
    "审美与设计": ["审美与设计", "审美"],
    "工程与方法论": ["工程与方法论", "工程"],
    "生活与健康": ["生活与健康", "健康"],
    "知识资源": ["知识资源"],
    "会话精华": ["会话精华"],
}


def find_vault(start: Path) -> Path:
    for parent in [start, *start.parents]:
        if (parent / ".obsidian").is_dir():
            return parent
    raise RuntimeError("vault root not found (missing .obsidian)")


def tags_for(path: str) -> list[str]:
    parts = Path(path).parts
    top = parts[0]
    if top == "04-知识库":
        section = parts[1] if len(parts) > 2 else ""
        return ["知识库"] + SECTION_TAGS.get(section, [])
    if top == "02-工作":
        tags = ["工作"]
        joined = "/".join(parts)
        if "新媒体运营/skills" in joined:
            tags.append("技能")
        if "/平台/" in joined:
            tags.append("平台")
        if "/运营系统/" in joined:
            tags.append("运营")
        if "/experts/" in joined:
            tags.append("专家")
        if "/内容工作包/" in joined:
            tags.append("内容工作包")
        if "/skills/_archive/" in joined:
            tags.append("技能归档")
        return tags
    if top == "06-归档":
        tags = ["归档"]
        joined = "/".join(parts)
        if "openclaw-记忆" in joined:
            tags += ["openclaw", "记忆"]
        if "openclaw-tools" in joined:
            tags += ["openclaw", "工具"]
        return tags
    if top == "07-素材库":
        tags = ["素材库"]
        joined = "/".join(parts)
        if "/爆款拆解/" in joined:
            tags.append("爆款素材")
        for platform in ("抖音", "公众号", "知乎", "视频号"):
            if f"/{platform}/" in joined:
                tags.append(platform)
        return tags
    mapping = {
        "00-收件箱": ["收件箱"],
        "01-生活": ["生活"],
        "03-学习": ["学习"],
        "05-项目": ["项目"],
        "07-素材库": ["素材库"],
        "90-Hermes工作区": ["Hermes"],
        "模板": ["模板"],
        "scripts": ["脚本"],
    }
    if top.endswith(".md") and re.match(r"^\d{4}-\d{2}-\d{2}\.md$", top):
        return ["日报"]
    return mapping.get(top, ["索引"] if top.endswith(".md") else [])


def has_tags(text: str) -> bool:
    if not text.startswith("---"):
        return False
    end = text.find("\n---", 3)
    if end < 0:
        return False
    return bool(re.search(r"(?m)^tags:\s*\S", text[3:end]))


def add_tags(text: str, tags: list[str]) -> str:
    block = "tags:\n" + "".join(f"  - {tag}\n" for tag in tags)
    if text.startswith("---"):
        end = text.find("\n---", 3)
        if end >= 0:
            head = text[3:end]
            empty = re.compile(r"(?m)^tags:\s*(\[\s*\])?\s*$")
            if empty.search(head):
                head = empty.sub(block.rstrip("\n"), head, count=1)
            else:
                head = block + head.lstrip("\n")
            return "---\n" + head.lstrip("\n") + "\n---" + text[end + 4 :]
    created = f"created: {date.today().isoformat()}\n"
    return f"---\n{block}{created}---\n\n" + text.lstrip("\n")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=None)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    root = args.root or find_vault(Path(__file__).resolve().parent)

    targets: list[tuple[str, list[str]]] = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [
            d for d in dirnames if d not in SKIP_DIRS and not d.startswith(".")
        ]
        for name in filenames:
            if not name.endswith(".md"):
                continue
            path = Path(dirpath, name)
            rel = path.relative_to(root).as_posix()
            text = path.read_text(encoding="utf-8", errors="replace")
            if has_tags(text):
                continue
            tags = tags_for(rel)
            if tags:
                targets.append((rel, tags))

    print(f"notes to tag: {len(targets)}")
    for rel, tags in targets[:10]:
        print(f"  {rel} -> {', '.join(tags)}")
    if args.dry_run:
        return 0

    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    backup = root / f"06-归档/旧版本-标签批量-{stamp}.tar.gz"
    backup.parent.mkdir(parents=True, exist_ok=True)
    with tarfile.open(backup, "w:gz") as archive:
        for rel, _ in targets:
            archive.add(root / rel, arcname=rel)

    for rel, tags in targets:
        path = root / rel
        text = path.read_text(encoding="utf-8", errors="replace")
        path.write_text(add_tags(text, tags), encoding="utf-8")
    print(f"tagged {len(targets)} notes; backup: {backup.relative_to(root)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
