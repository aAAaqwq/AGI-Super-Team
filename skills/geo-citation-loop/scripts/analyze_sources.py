#!/usr/bin/env python3
"""S2 辅助：从回答原文里抽引用源，生成「引用源表」。

不同平台的来源形态不一样，所以两条路都走：
- 行内域名：`paigongyun.com`、`ithome.com` 这类直接出现在句子里的
- 媒体名：`IT之家`、`知乎`、`Workday` 这类只给名字不给域的

用法：
    python3 analyze_sources.py --round <轮次目录>
    python3 analyze_sources.py --round <轮次目录> --watch 北森,Moka,云影,OneAIHR
"""
from __future__ import annotations

import argparse
import json
import re
from collections import Counter
from pathlib import Path

DOMAIN_RE = re.compile(
    r"\b([a-z0-9][a-z0-9-]{0,62}\.(?:com|cn|net|org|io|ai|co|me|info|jp|de))\b", re.I
)

# 媒体名 → 归一到域名。只收常用于中文 AI 引用的来源，按需增补。
MEDIA = {
    "IT之家": "ithome.com", "知乎": "zhihu.com", "搜狐": "sohu.com",
    "百家号": "baijiahao.baidu.com", "公众号": "mp.weixin.qq.com",
    "微信公众号": "mp.weixin.qq.com", "CSDN": "csdn.net", "博客园": "cnblogs.com",
    "36氪": "36kr.com", "今日头条": "toutiao.com", "抖音": "douyin.com",
    "虎嗅": "huxiu.com", "人人都是产品经理": "woshipm.com",
    "艾瑞": "iresearch.cn", "IDC": "idc.com", "Gartner": "gartner.com",
    "Workable": "workable.com", "Workday": "workday.com",
    "G2": "g2.com", "Capterra": "capterra.com",
}


def analyze(round_dir: Path, watch: list[str], write: bool, only: str) -> None:
    for path in sorted(round_dir.glob("*.json")):
        data = json.loads(path.read_text(encoding="utf-8"))
        if only and data.get("engine") != only:
            continue
        runs = [r for p in data.get("probes", []) for r in p.get("runs", [])]
        if not runs:
            continue

        domains: Counter = Counter()
        media: Counter = Counter()
        terms: Counter = Counter()

        for run in runs:
            text = run.get("answer") or ""
            for m in DOMAIN_RE.findall(text):
                domains[m.lower()] += 1
            for name, domain in MEDIA.items():
                if name in text:
                    media[f"{name} ({domain})"] += 1
            for w in watch:
                if w and w in text:
                    terms[w] += 1

            if write:
                cited, seen = [], set()
                for m in DOMAIN_RE.findall(text):
                    d = m.lower()
                    if d not in seen:
                        seen.add(d)
                        cited.append({"domain": d, "url": "", "page_type": ""})
                for name, domain in MEDIA.items():
                    if name in text and domain not in seen:
                        seen.add(domain)
                        cited.append({"domain": domain, "url": "", "page_type": ""})
                run["cited"] = cited

        print(f"\n=== {data.get('engine')} · {len(runs)} 次回答 ===")

        print("  行内域名 Top 15")
        if domains:
            for name, n in domains.most_common(15):
                print(f"    {name:<32}{n:>4}")
        else:
            print("    （无）")

        print("  提到的媒体 Top 15")
        if media:
            for name, n in media.most_common(15):
                print(f"    {name:<32}{n:>4}")
        else:
            print("    （无）")

        if watch:
            print(f"  关注词命中（共 {len(runs)} 次）")
            for name, n in terms.most_common():
                print(f"    {name:<32}{n:>4}")

        if write:
            path.write_text(
                json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
            )
            print("  已写回 cited[]")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--round", required=True)
    ap.add_argument("--watch", default="", help="逗号分隔的关注词，如竞品名")
    ap.add_argument("--engine", default="", help="只处理某个引擎（避免和正在采集的任务抢写）")
    ap.add_argument("--write", action="store_true", help="把抽到的来源写回 cited[]")
    args = ap.parse_args()
    watch = [s.strip() for s in args.watch.split(",") if s.strip()]
    analyze(Path(args.round).expanduser(), watch, args.write, args.engine.strip())
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
