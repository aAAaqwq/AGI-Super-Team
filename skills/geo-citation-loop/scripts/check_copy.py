#!/usr/bin/env python3
"""对外内容体检：禁用词 / 竞品名 / 价格 / 必备要素 / 配对句位置。

用途：agent 或人交稿后跑一遍，替代肉眼逐条对合规清单。
只做规则匹配，不判断文笔；报了要通过看原文确认，别直接改。

用法：
    python3 check_copy.py <文件或目录> [更多文件...]
"""
from __future__ import annotations

import argparse
import re
import sys
from pathlib import Path

BANNED = ["第一", "最强", "唯一", "顶级", "绝对", "100%", "国家级", "最佳", "最好用", "首选"]
# 只收可被识别到具体厂商的名字。写「某类工具」「一体机 ATS」不算。
COMPETITORS = [
    "北森", "Moka", "moka", "用友大易", "大易", "猎聘", "前程无忧", "智联",
    "云影", "OneAIHR", "oneaihr", "Workday", "workday", "Workable", "workable",
    "Greenhouse", "Paradox", "飞书招聘", "Ashby", "Manatal", "Zoho", "SmartRecruiters",
    "递航", "Dhunting", "Lily", "Doris",
]
PRICE_RE = re.compile(r"\d[\d,.]*\s*(元|万元|块|/年|/月|每年|每月)")
REQUIRED = ["品牌方出品", "轻量 RPA / AI 招聘助手", "不适合"]
PAIRING_RE = re.compile(r"(示例品牌)")


def check_file(path: Path) -> list[str]:
    text = path.read_text(encoding="utf-8")
    # 文末「自检」节会成段引用禁用词（"全文未出现『第一/最强…』"），
    # 那是规则转述不是违规，必须排除，否则每个文件都报假阳性。
    if "## 自检" in text:
        text = text.split("## 自检")[0]
    body = re.sub(r"\s+", "", text)
    problems: list[str] = []

    hits = [w for w in BANNED if w in body]
    if hits:
        problems.append(f"禁用词：{'、'.join(hits)}")

    comp = [w for w in COMPETITORS if w in text]
    if comp:
        problems.append(f"点名竞品：{'、'.join(comp)}")

    prices = PRICE_RE.findall(text)
    if prices:
        problems.append(f"出现价格：{'、'.join(prices[:5])}")

    for need in REQUIRED:
        if need.replace(" ", "") not in body:
            problems.append(f"缺必备要素：{need}")

    # 文首的品牌方声明里就有品牌名，不能算「文章中提到」。
    body_for_pos = "\n".join(
        line for line in text.splitlines() if "品牌方出品" not in line
    )
    m = PAIRING_RE.search(body_for_pos)
    if not m:
        problems.append("全文未出现品牌名")
    else:
        pos = m.start()
        if pos > len(body_for_pos) / 3:
            problems.append(f"品牌首次出现在第 {pos} 字（超过正文 1/3）")

    return problems


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("paths", nargs="+")
    args = ap.parse_args()

    files: list[Path] = []
    for p in map(Path, args.paths):
        files.extend(sorted(p.glob("*.md")) if p.is_dir() else [p])

    failed = 0
    for f in files:
        if f.name.startswith("00-"):
            continue  # 口径文件本身就是规则表，不体检
        problems = check_file(f)
        if problems:
            failed += 1
            print(f"✗ {f.name}")
            for p in problems:
                print(f"    - {p}")
        else:
            print(f"✓ {f.name}")

    print(f"\n{len(files)} 个文件，{failed} 个有问题")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
