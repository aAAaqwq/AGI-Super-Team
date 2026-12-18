#!/usr/bin/env python3
"""Audit an Obsidian vault: links, orphans, tags, duplicates, reachability."""

from __future__ import annotations

import argparse
import collections
import hashlib
import json
import os
import re
from datetime import date
from pathlib import Path

HUBS = ("首页.md", "04-知识库/MOC.md", "04-知识库/README.md")
EXCLUDE_DIRS = {".git", ".obsidian", "99-附件", "node_modules", "__pycache__"}
FILE_EXCLUDE_DIRS = {".git", ".obsidian", "node_modules", "__pycache__"}
LINK_RE = re.compile(r"\[\[([^\]]+)\]\]")
CODE_FENCE_RE = re.compile(r"^[ \t]*(```|~~~).*?^[ \t]*\1[^\n]*$", re.S | re.M)
INLINE_CODE_RE = re.compile(r"(`+)(?:(?!\1).)+?\1")
IGNORE_LINKS = {"", "笔记名", "reply_to_current"}


def strip_code(text: str) -> str:
    """Remove fenced blocks and inline code: [[x]] there is syntax, not a link."""
    text = CODE_FENCE_RE.sub("", text)
    return INLINE_CODE_RE.sub("", text)


def all_file_paths(root: Path) -> list[str]:
    files = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [
            d
            for d in dirnames
            if d not in FILE_EXCLUDE_DIRS and not d.startswith(".")
        ]
        for name in filenames:
            files.append(str(Path(dirpath, name).relative_to(root)))
    return sorted(files)


def find_vault(start: Path) -> Path:
    for parent in [start, *start.parents]:
        if (parent / ".obsidian").is_dir():
            return parent
    raise RuntimeError("vault root not found (missing .obsidian)")


def note_paths(root: Path) -> list[str]:
    notes = []
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [
            d for d in dirnames if d not in EXCLUDE_DIRS and not d.startswith(".")
        ]
        for name in filenames:
            if name.endswith(".md"):
                notes.append(str(Path(dirpath, name).relative_to(root)))
    return sorted(notes)


def parse_tags(text: str) -> list[str]:
    if not text.startswith("---"):
        return []
    end = text.find("\n---", 3)
    if end < 0:
        return []
    frontmatter = text[3:end]
    tags: list[str] = []
    for line in frontmatter.splitlines():
        match = re.match(r"^tags:\s*(.+)$", line)
        if match:
            value = match.group(1).strip()
            if value.startswith("["):
                tags += [x.strip().strip("\"'") for x in value.strip("[]").split(",")]
            else:
                tags.append(value.strip("\"'"))
        elif re.match(r"^\s*-\s*(.+)$", line):
            item = re.match(r"^\s*-\s*(.+)$", line)
            if item:
                tags.append(item.group(1).strip().strip("\"'"))
    return [tag.lstrip("#") for tag in tags if tag]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=None)
    parser.add_argument("--max-list", type=int, default=80)
    args = parser.parse_args()

    root = args.root or find_vault(Path(__file__).resolve().parent)
    notes = note_paths(root)
    note_set = set(notes)
    file_set = set(all_file_paths(root))
    by_base: dict[str, list[str]] = collections.defaultdict(list)
    for path in notes:
        by_base[Path(path).stem].append(path)

    def resolve(target: str, source: str) -> str | None:
        target = target.replace("\\", "").strip()
        if not target or target.startswith(("http://", "https://", "mailto:")):
            return None
        target = target.lstrip("/")
        for candidate in (target, target + ".md"):
            if candidate in file_set:
                return candidate
        relative = os.path.normpath(os.path.join(os.path.dirname(source), target))
        for candidate in (relative, relative + ".md"):
            if candidate in file_set:
                return candidate
        # Obsidian resolves partial paths as long as the path suffix is unique.
        suffix = "/" + target.rstrip("/")
        suffix_md = suffix + ".md"
        matches = [
            f
            for f in file_set
            if f.endswith(suffix) or f.endswith(suffix_md)
        ]
        if len(matches) == 1:
            return matches[0]
        base = Path(target).stem
        matches = by_base.get(base, [])
        return matches[0] if len(matches) == 1 else None

    out: dict[str, set[str]] = collections.defaultdict(set)
    incoming: dict[str, set[str]] = collections.defaultdict(set)
    unresolved: list[tuple[str, str]] = []
    tag_map: dict[str, list[str]] = {}

    for path in notes:
        text = (root / path).read_text(encoding="utf-8", errors="replace")
        tag_map[path] = parse_tags(text)
        for match in LINK_RE.finditer(strip_code(text)):
            raw = match.group(1).replace("\\|", "|")
            target = raw.split("|")[0].split("#")[0].strip()
            if target in IGNORE_LINKS:
                continue
            resolved = resolve(target, path)
            if resolved and resolved != path:
                if resolved in note_set:
                    out[path].add(resolved)
                    incoming[resolved].add(path)
            elif resolved is None:
                unresolved.append((path, target.strip()))

    no_tags = [p for p in notes if not tag_map[p]]

    parent = {p: p for p in notes}

    def find(x: str) -> str:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(a: str, b: str) -> None:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[ra] = rb

    for source, targets in out.items():
        for target in targets:
            union(source, target)

    components: dict[str, list[str]] = collections.defaultdict(list)
    for path in notes:
        components[find(path)].append(path)
    sizes = sorted((len(v) for v in components.values()), reverse=True)

    isolated = [p for p in notes if not out[p] and not incoming[p]]
    unreferenced = [p for p in notes if not incoming[p] and p not in HUBS]

    hashes: dict[str, list[str]] = collections.defaultdict(list)
    for path in notes:
        hashes[hashlib.md5((root / path).read_bytes()).hexdigest()].append(path)
    duplicates = [v for v in hashes.values() if len(v) > 1]

    adjacency: dict[str, set[str]] = collections.defaultdict(set)
    for source, targets in out.items():
        adjacency[source] |= targets
        for target in targets:
            adjacency[target].add(source)
    reachable: set[str] = set()
    queue = collections.deque((hub, 0) for hub in HUBS if hub in note_set)
    while queue:
        node, depth = queue.popleft()
        if node in reachable or depth > 3:
            continue
        reachable.add(node)
        for neighbor in adjacency[node]:
            if neighbor not in reachable:
                queue.append((neighbor, depth + 1))

    def group_by_top(paths: list[str]) -> dict[str, list[str]]:
        grouped: dict[str, list[str]] = collections.defaultdict(list)
        for path in paths:
            grouped[path.split(os.sep)[0]].append(path)
        return dict(sorted(grouped.items(), key=lambda item: -len(item[1])))

    non_archive = [p for p in isolated if not p.startswith(("06-归档", "模板", "90-Hermes工作区"))]
    report = [
        "---",
        "tags:",
        "  - 索引",
        "  - 图谱审计",
        f"updated: {date.today().isoformat()}",
        "---",
        "",
        "# Obsidian 知识库图谱审计",
        "",
        f"> 由 `.claude/skills/obsidian-kb-curator/scripts/audit_kb.py` 生成。",
        "",
        "## 总览",
        "",
        "| 指标 | 数值 |",
        "|---|---:|",
        f"| 笔记总数 | {len(notes)} |",
        f"| 已解析双链 | {sum(len(v) for v in out.values())} |",
        f"| 未解析双链 | {len(unresolved)} |",
        f"| 孤立节点（无入无出） | {len(isolated)} |",
        f"| 非归档孤立节点 | {len(non_archive)} |",
        f"| 无入链笔记 | {len(unreferenced)} |",
        f"| 无标签笔记 | {len(no_tags)} |",
        f"| 连通分量 | {len(components)} |",
        f"| 最大连通分量 | {sizes[0] if sizes else 0} |",
        f"| 首页/MOC 三跳可达 | {len(reachable)}（{len(reachable) / max(len(notes), 1):.1%}） |",
        f"| 重复内容组 | {len(duplicates)} |",
        "",
        "## 孤立节点（按顶层目录）",
        "",
    ]
    for folder, items in group_by_top(isolated).items():
        report += [f"### {folder}（{len(items)}）", ""]
        report += [f"- `{p}`" for p in items[: args.max_list]]
        if len(items) > args.max_list:
            report.append(f"- … 另有 {len(items) - args.max_list} 个")
        report.append("")

    report += ["## 无标签笔记（按顶层目录）", ""]
    for folder, items in group_by_top(no_tags).items():
        report += [f"### {folder}（{len(items)}）", ""]
        report += [f"- `{p}`" for p in items[: args.max_list]]
        if len(items) > args.max_list:
            report.append(f"- … 另有 {len(items) - args.max_list} 个")
        report.append("")

    report += ["## 无入链笔记（按顶层目录）", ""]
    for folder, items in group_by_top(unreferenced).items():
        report += [f"### {folder}（{len(items)}）", ""]
        report += [f"- `{p}`" for p in items[: args.max_list]]
        if len(items) > args.max_list:
            report.append(f"- … 另有 {len(items) - args.max_list} 个")
        report.append("")

    report += ["## 重复内容", ""]
    if duplicates:
        for group in duplicates:
            report.append("- " + " · ".join(f"`{p}`" for p in group))
    else:
        report.append("- 无")
    report += ["", "## 未解析双链", ""]
    if unresolved:
        for source, target in unresolved[: args.max_list]:
            report.append(f"- `{source}` → `{target}`")
        if len(unresolved) > args.max_list:
            report.append(f"- … 另有 {len(unresolved) - args.max_list} 条")
    else:
        report.append("- 无")

    report += ["", "## 枢纽节点（入链 Top 15）", ""]
    for path, count in sorted(((p, len(incoming[p])) for p in notes), key=lambda x: -x[1])[:15]:
        report.append(f"- {count} ← `{path}`")

    report += [
        "",
        "## 处理建议",
        "",
        "1. 归档类孤立节点：从归档 README 生成全量索引，挂上所有日期文件。",
        "2. 技能类孤立节点：从技能库 README 生成全量索引，按目录分组。",
        "3. 顶层散落笔记：从 `首页.md` 或对应分区 README 挂入口。",
        "4. 重复目录/备份：确认哈希后删除嵌套副本，备份打包进 `06-归档`。",
        "5. 颜色分组：用 `apply_graph_colors.py`，优先按 `path:` 分类。",
        "",
    ]

    report_path = root / "04-知识库/_图谱审计.md"
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text("\n".join(report), encoding="utf-8")

    data = {
        "notes": len(notes),
        "resolved_links": sum(len(v) for v in out.values()),
        "unresolved_links": len(unresolved),
        "isolated": len(isolated),
        "non_archive_isolated": len(non_archive),
        "unreferenced": len(unreferenced),
        "no_tags": len(no_tags),
        "components": len(components),
        "largest_component": sizes[0] if sizes else 0,
        "reachable_3_hops": len(reachable),
        "duplicate_groups": len(duplicates),
        "isolated_by_folder": {k: len(v) for k, v in group_by_top(isolated).items()},
        "no_tags_by_folder": {k: len(v) for k, v in group_by_top(no_tags).items()},
    }
    (root / "04-知识库/_graph-audit.json").write_text(
        json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    print(json.dumps(data, ensure_ascii=False, indent=2))
    print(f"\nreport: {report_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
