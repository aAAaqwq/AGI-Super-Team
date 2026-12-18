#!/usr/bin/env python3
"""Write path/tag based color groups into .obsidian/graph.json."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

# Specific tags first, then paths. First matching group wins in Obsidian.
GROUPS: list[tuple[str, str]] = [
    # 内容分区优先，避免被通用的“索引”黄色覆盖
    ("tag:#个人IP", "#D32F2F"),
    ("tag:#股票研究", "#3F51B5"),
    ("tag:#加密交易", "#009688"),
    ("tag:#增长", "#7B1FA2"),
    ("tag:#审美", "#FF5722"),
    ("tag:#工程", "#1976D2"),
    ("tag:#健康", "#388E3C"),
    ("tag:#会话精华", "#F06292"),
    ("tag:#素材库", "#00897B"),
    ("tag:#爆款素材", "#26A69A"),
    ("tag:#原始导出", "#5D4037"),
    ("tag:#技能归档", "#6D4C41"),
    ("tag:#技能", "#26A69A"),
    ("tag:#平台", "#42A5F5"),
    ("tag:#运营", "#5C6BC0"),
    ("tag:#专家", "#AB47BC"),
    ("tag:#内容工作包", "#FFA726"),
    ("tag:#模板", "#607D8B"),
    ("tag:#moc", "#FFC107"),
    ("tag:#索引", "#FFEB3B"),
    ("tag:#知识卡片", "#8BC34A"),
    ("tag:#公众号", "#FF7043"),
    ("tag:#小红书", "#FF1744"),
    ("tag:#抖音", "#212121"),
    ("tag:#视频号", "#00C853"),
    ("tag:#知乎", "#1565C0"),
    ("tag:#X", "#616161"),
    ("tag:#日报", "#607D8B"),
    ("path:\"00-收件箱\"", "#9E9E9E"),
    ("path:\"01-生活\"", "#4CAF50"),
    ("path:\"02-工作\"", "#2196F3"),
    ("path:\"03-学习\"", "#00BCD4"),
    ("path:\"04-知识库\"", "#9C27B0"),
    ("path:\"05-项目\"", "#FF9800"),
    ("path:\"06-归档\"", "#795548"),
    ("path:\"07-素材库\"", "#00897B"),
    ("path:\"90-Hermes工作区\"", "#E91E63"),
    ("path:\"模板\"", "#78909C"),
    ("path:\"scripts\"", "#455A64"),
]


def find_vault(start: Path) -> Path:
    for parent in [start, *start.parents]:
        if (parent / ".obsidian").is_dir():
            return parent
    raise RuntimeError("vault root not found (missing .obsidian)")


def rgb(hex_color: str) -> int:
    return int(hex_color.lstrip("#"), 16)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", type=Path, default=None)
    args = parser.parse_args()
    root = args.root or find_vault(Path(__file__).resolve().parent)
    graph_path = root / ".obsidian/graph.json"
    graph = json.loads(graph_path.read_text(encoding="utf-8")) if graph_path.exists() else {}
    graph["colorGroups"] = [
        {"query": query, "color": {"a": 1, "rgb": rgb(color)}}
        for query, color in GROUPS
    ]
    graph_path.write_text(json.dumps(graph, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"wrote {graph_path} ({len(GROUPS)} groups)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
