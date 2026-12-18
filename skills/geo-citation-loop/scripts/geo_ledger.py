#!/usr/bin/env python3
"""GEO 引用闭环台账（纯标准库）。

目录结构：
    <root>/rounds/<YYYY-MM-DD>-<label>/<engine>.json

每条 probe 下挂 3 个 run（3 次同题采集）。run 的 brand 只有三档：
    absent    没提到
    mentioned 提到了但没被定位
    paired    以「场景—品牌」配对形态出现   ← 唯一真正的目标状态

用法：
    geo_ledger.py init   --root DIR --date 2026-12-10 --label baseline \\
                         --engines doubao,qwen,deepseek --questions questions.md
    geo_ledger.py status --root DIR
    geo_ledger.py report --root DIR [--compare auto|<round-dir>|none]
"""
from __future__ import annotations

import argparse
import json
import sys
from collections import Counter
from pathlib import Path

BRAND_STATES = ("absent", "mentioned", "paired")
EXPECTED_RUNS = 3
MISSING = "·"


# ---------------------------------------------------------------- 题目与轮次

def read_questions(path: Path) -> list[dict]:
    """一行一题：`qid | 题目`。`#` 开头与空行跳过。"""
    items: list[dict] = []
    for lineno, raw in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if "|" not in line:
            raise SystemExit(f"{path}:{lineno} 缺少分隔符 '|'：{line}")
        qid, question = (s.strip() for s in line.split("|", 1))
        if not qid or not question:
            raise SystemExit(f"{path}:{lineno} qid 或题目为空")
        items.append({"qid": qid, "question": question})

    dup = [k for k, v in Counter(i["qid"] for i in items).items() if v > 1]
    if dup:
        raise SystemExit(f"qid 重复：{', '.join(dup)}")
    if not items:
        raise SystemExit(f"{path} 里没有有效题目")
    return items


def all_rounds(root: Path) -> list[Path]:
    base = root / "rounds"
    if not base.is_dir():
        return []
    return sorted(p for p in base.iterdir() if p.is_dir())


def load_round(rdir: Path) -> dict[str, dict]:
    engines: dict[str, dict] = {}
    for path in sorted(rdir.glob("*.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            raise SystemExit(f"{path} 不是合法 JSON：{exc}")
        engines[data.get("engine") or path.stem] = data
    return engines


def question_order(engines: dict[str, dict]) -> tuple[list[str], dict[str, str]]:
    """以第一个引擎文件的顺序为准，再补上后面文件里多出来的题。"""
    order: list[str] = []
    text: dict[str, str] = {}
    for data in engines.values():
        for probe in data.get("probes", []):
            qid = probe.get("qid", "?")
            if qid not in text:
                order.append(qid)
                text[qid] = probe.get("question", "")
    return order, text


# ---------------------------------------------------------------- init

def cmd_init(args: argparse.Namespace) -> int:
    questions = read_questions(Path(args.questions))
    engines = [e.strip() for e in args.engines.split(",") if e.strip()]
    if not engines:
        raise SystemExit("--engines 至少要给一个引擎")

    rdir = Path(args.root) / "rounds" / f"{args.date}-{args.label}"
    rdir.mkdir(parents=True, exist_ok=True)

    for engine in engines:
        target = rdir / f"{engine}.json"
        if target.exists():
            print(f"已存在，跳过：{target}")
            continue
        payload = {
            "engine": engine,
            "engine_label": engine,
            "mode": "unknown",  # 跑完第一轮后改成 retrieval / generative
            "date": args.date,
            "label": args.label,
            "probes": [
                {"qid": q["qid"], "question": q["question"], "runs": []}
                for q in questions
            ],
        }
        target.write_text(
            json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        print(f"写入 {target}")

    print(f"\n轮次目录：{rdir}")
    print("下一步：把每题的 3 次回答填进各引擎 JSON 的 probes[].runs（字段见 references/measurement.md）")
    return 0


# ---------------------------------------------------------------- status

def cmd_status(args: argparse.Namespace) -> int:
    rounds = all_rounds(Path(args.root))
    if not rounds:
        raise SystemExit(f"{args.root}/rounds 下没有轮次目录，先跑 init")

    rdir = rounds[-1]
    engines = load_round(rdir)
    if not engines:
        raise SystemExit(f"{rdir} 里没有引擎 JSON")

    order, text = question_order(engines)
    names = list(engines)
    width = max(8, max(len(n) for n in names) + 2)

    print(f"轮次 {rdir.name}   引擎 {len(names)}   题 {len(order)}   目标 {EXPECTED_RUNS} 次/格")
    print("     " + "".join(n.ljust(width) for n in names))

    short: list[tuple[str, str, int]] = []
    for qid in order:
        cells = []
        for name in names:
            probe = next(
                (p for p in engines[name].get("probes", []) if p.get("qid") == qid), None
            )
            n = len(probe.get("runs", [])) if probe else 0
            cells.append((str(n) if n else MISSING).ljust(width))
            if n < EXPECTED_RUNS:
                short.append((name, qid, n))
        title = text.get(qid, "")[:12]
        print(f"{qid:<5}{''.join(cells)}{title}")

    if short:
        print(f"\n未满 {EXPECTED_RUNS} 次的格子 {len(short)} 个：")
        for name, qid, n in short:
            print(f"  - {name} / {qid}：{n} 次")
        return 1

    print(f"\n全部格子已满 {EXPECTED_RUNS} 次。")
    return 0


# ---------------------------------------------------------------- report

def engine_stats(engines: dict[str, dict]) -> dict[str, Counter]:
    stats: dict[str, Counter] = {}
    for name, data in engines.items():
        c: Counter = Counter()
        for probe in data.get("probes", []):
            for run in probe.get("runs", []):
                state = run.get("brand", "absent")
                c[state if state in BRAND_STATES else "absent"] += 1
        stats[name] = c
    return stats


def pct(part: int, total: int) -> str:
    return "  0%" if total == 0 else f"{part * 100 // total:3d}%"


def cmd_report(args: argparse.Namespace) -> int:
    root = Path(args.root)
    rounds = all_rounds(root)
    if not rounds:
        raise SystemExit(f"{root}/rounds 下没有轮次目录，先跑 init")

    rdir = rounds[-1]
    engines = load_round(rdir)
    if not engines:
        raise SystemExit(f"{rdir} 里没有引擎 JSON")

    order, text = question_order(engines)
    stats = engine_stats(engines)

    per_question: dict[str, Counter] = {qid: Counter() for qid in order}
    domains: Counter = Counter()
    domain_pages: dict[str, Counter] = {}
    total_runs = 0

    for name, data in engines.items():
        for probe in data.get("probes", []):
            qid = probe.get("qid", "?")
            bucket = per_question.setdefault(qid, Counter())
            for run in probe.get("runs", []):
                state = run.get("brand", "absent")
                bucket[state if state in BRAND_STATES else "absent"] += 1
                total_runs += 1
                for cite in run.get("cited") or []:
                    domain = (cite.get("domain") or "").strip().lower()
                    if not domain:
                        continue
                    domains[domain] += 1
                    page = (cite.get("page_type") or "").strip()
                    if page:
                        domain_pages.setdefault(domain, Counter())[page] += 1

    print(f"轮次 {rdir.name} ｜ 引擎 {len(engines)} ｜ 题 {len(order)} ｜ 采集 {total_runs} 次\n")

    print("品牌出现")
    print(f"{'引擎':<14}{'次数':>5}{'出现率':>8}{'配对率':>8}  模式")
    for name, data in engines.items():
        c = stats[name]
        n = sum(c.values())
        hit = c["mentioned"] + c["paired"]
        print(f"{name:<14}{n:>5}{pct(hit, n):>8}{pct(c['paired'], n):>8}  {data.get('mode', 'unknown')}")

    absent_all = [qid for qid in order if per_question[qid]["paired"] == 0]
    if absent_all:
        print("\n配对率为 0 的题目（下一轮重点）")
        for qid in absent_all:
            c = per_question[qid]
            n = sum(c.values())
            print(f"  {qid:<5} 出现 {c['mentioned'] + c['paired']}/{n}   {text.get(qid, '')[:24]}")

    if domains:
        print("\n引用源 Top 12")
        for domain, n in domains.most_common(12):
            pages = " / ".join(f"{k} {v}" for k, v in domain_pages.get(domain, Counter()).most_common(3))
            print(f"  {domain:<28}{n:>4}  {pages}")
    else:
        print("\n本轮没有任何引用源记录。如果所有引擎都是这种，先确认它们是不是生成型回答（见 references/engines.md）")

    return report_compare(args, rounds, rdir, stats)


def report_compare(args, rounds, rdir, stats) -> int:
    if args.compare == "none":
        return 0

    if args.compare == "auto":
        idx = rounds.index(rdir)
        if idx == 0:
            print("\n没有上一轮可对比（这是第一轮，本身就是基线）")
            return 0
        prev_dir = rounds[idx - 1]
    else:
        prev_dir = Path(args.compare)

    if not prev_dir.is_dir():
        print(f"\n跳过对比：{prev_dir} 不是目录")
        return 0

    prev_stats = engine_stats(load_round(prev_dir))
    print(f"\n与上一轮对比（{prev_dir.name}）")
    print(f"{'引擎':<14}{'上轮出现率':>12}{'本轮出现率':>12}{'变化':>8}")
    for name in stats:
        cur = stats[name]
        cur_n = sum(cur.values())
        cur_hit = cur["mentioned"] + cur["paired"]
        prev = prev_stats.get(name)
        if not prev or sum(prev.values()) == 0:
            print(f"{name:<14}{'—':>12}{pct(cur_hit, cur_n):>12}{'新引擎':>8}")
            continue
        prev_n = sum(prev.values())
        prev_hit = prev["mentioned"] + prev["paired"]
        delta = (cur_hit * 100 // cur_n) - (prev_hit * 100 // prev_n) if cur_n and prev_n else 0
        print(f"{name:<14}{pct(prev_hit, prev_n):>12}{pct(cur_hit, cur_n):>12}{delta:+7d}%")
    print("\n单轮波动不算结论：看连续三轮趋势（见 SKILL.md S5 归因纪律）")
    return 0


# ---------------------------------------------------------------- main

def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="GEO 引用闭环台账")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_init = sub.add_parser("init", help="生成一轮空台账")
    p_init.add_argument("--root", required=True)
    p_init.add_argument("--date", required=True, help="YYYY-MM-DD")
    p_init.add_argument("--label", required=True, help="baseline / round2 / ...")
    p_init.add_argument("--engines", required=True, help="逗号分隔，如 doubao,qwen,deepseek")
    p_init.add_argument("--questions", required=True, help="题目文件，一行一题：qid | 题目")
    p_init.set_defaults(func=cmd_init)

    p_status = sub.add_parser("status", help="看最新一轮还差哪些格子")
    p_status.add_argument("--root", required=True)
    p_status.set_defaults(func=cmd_status)

    p_report = sub.add_parser("report", help="最新一轮的汇总与环比")
    p_report.add_argument("--root", required=True)
    p_report.add_argument(
        "--compare", default="auto", help="auto（上一轮）/ none / 指定轮次目录"
    )
    p_report.set_defaults(func=cmd_report)

    args = parser.parse_args(argv)
    return args.func(args)


if __name__ == "__main__":
    sys.exit(main())
