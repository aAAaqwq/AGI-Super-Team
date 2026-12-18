#!/usr/bin/env python3
"""Ingest post-publish metrics and write a feedback report + lessons.

Human-in-the-loop: it does NOT edit skill rules directly. It writes
feedback/lessons.md so the operator can merge validated signals after 3+ samples.
"""

from __future__ import annotations

import argparse
import json
import re
from collections import Counter
from datetime import date
from pathlib import Path

SEGMENTS = [
    (0, 15, "钩子"),
    (15, 20, "过渡"),
    (20, 40, "Ch1 预期"),
    (40, 60, "Ch2 动态"),
    (60, 80, "Ch3 颗粒"),
    (80, 100, "Ch4 滑音/滤波"),
    (100, 120, "Ch5 留白"),
    (120, 140, "Ch6 爆发"),
    (140, 160, "Ch7 终止"),
    (160, 180, "收束"),
]

STOP = set("""
这个 那个 就是 真的 感觉 有点 可以 什么 怎么 没有 一个 不是 我们 你们 他们 自己
但是 因为 所以 还是 已经 如果 然后 现在 时候 东西 意思 视频 觉得 知道 看到 看完
太 了 的 是 我 你 他 她 它 这 那 有 也 都 就 很 好 啊 吗 呢 吧 呀 哦 嗯 跟 和 在
""".split())
STOP_WORDS = set("""
原来 这个 那个 就是 真的 感觉 有点 可以 什么 怎么 没有 一个 不是 我们 你们 他们
自己 但是 因为 所以 还是 已经 如果 然后 现在 时候 东西 意思 视频 觉得 知道 看到
看完 标题 分钟
""".split())
STOP_EDGE = set("的了是我你他她它这那有也都就很好啊吗呢吧呀哦嗯跟和在来个第把种次章秒分说做用想看听得过到给让被对从向于与或而但却还又再才只更最不没无些点")

POS = ("原来", "看懂", "牛", "强", "喜欢", "转", "收藏", "有用", "震撼", "高级", "鸡皮疙瘩", "用得好")
NEG = ("没看懂", "看不懂", "太长", "夸张", "标题党", "无聊", "AI味", "AI感", "像AI", "纯AI", "假", "尬", "说教", "拖")
REQ = ("求", "模板", "教程", "音乐", "哪里", "链接", "怎么做", "下一期")


def pct(x: float | None) -> str:
    return "—" if x is None else f"{x*100:.2f}%"


def rate(num, den):
    if not den:
        return None
    return num / den


def segment_of(sec: float) -> str:
    for a, b, name in SEGMENTS:
        if a <= sec < b:
            return f"{name}（{a}–{b}s）"
    return "片外"


def keywords(texts: list[str], limit: int = 12) -> list[tuple[str, int]]:
    counter = Counter()
    ns = (3, 4) if len(texts) < 30 else (2, 3, 4)
    for text in texts:
        clean = re.sub(r"[^一-鿿A-Za-z0-9]+", " ", text)
        for chunk in clean.split():
            if re.search(r"[一-鿿]", chunk):
                for n in ns:
                    for i in range(0, len(chunk) - n + 1):
                        gram = chunk[i : i + n]
                        if gram[0] in STOP_EDGE or gram[-1] in STOP_EDGE:
                            continue
                        if any(sw in gram for sw in STOP_WORDS):
                            continue
                        counter[gram] += 1
            elif len(chunk) >= 3:
                counter[chunk.lower()] += 1
    min_count = 2 if len(texts) >= 30 else 1
    items = sorted(
        [(w, c) for w, c in counter.items() if c >= min_count],
        key=lambda x: (-x[1], -len(x[0])),
    )
    selected: list[tuple[str, int]] = []
    for word, count in items:
        def overlaps(a: str, b: str) -> bool:
            return any(a[i : i + 2] in b for i in range(max(1, len(a) - 1)))
        if any(word in chosen or chosen in word or overlaps(word, chosen) for chosen, _ in selected):
            continue
        selected.append((word, count))
        if len(selected) >= limit:
            break
    return selected


def hits(texts: list[str], markers: tuple[str, ...]) -> list[str]:
    return [t for t in texts if any(m in t for m in markers)]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", type=Path, required=True)
    ap.add_argument("--out-dir", type=Path, default=None)
    args = ap.parse_args()

    root = Path(__file__).resolve().parent.parent
    out_dir = args.out_dir or (root / "feedback")
    out_dir.mkdir(parents=True, exist_ok=True)

    d = json.loads(args.input.read_text(encoding="utf-8"))
    work = str(d.get("work", "未命名作品"))
    platform = str(d.get("platform", "unknown"))
    published = str(d.get("published_at") or date.today().isoformat())
    views = int(d.get("views") or 0)
    likes = int(d.get("likes") or 0)
    comments = int(d.get("comments") or 0)
    shares = int(d.get("shares") or 0)
    favorites = int(d.get("favorites") or 0)
    completion = d.get("completion_rate")
    completion = float(completion) if completion is not None else None
    avg_watch = d.get("avg_watch_seconds")
    drops = d.get("drop_off_points") or []
    texts = [str(x) for x in (d.get("comments_text") or [])]

    like_rate = rate(likes, views)
    comment_rate = rate(comments, views)
    share_rate = rate(shares, views)
    favorite_rate = rate(favorites, views)

    pos = [t for t in hits(texts, POS) if not any(n in t for n in ("没看懂", "看不懂"))]
    neg = hits(texts, NEG)
    req = hits(texts, REQ)
    top = keywords(texts)

    drop_lines = []
    for item in drops:
        sec = float(item.get("second", 0))
        drop_lines.append(f"- {sec:.0f}s · {segment_of(sec)}" + (f" · {item.get('note')}" if item.get("note") else ""))

    # diagnosis
    diag = []
    if completion is None:
        diag.append("没有完播率：优先补后台的完播/平均观看时长，否则无法判断钩子和中段。")
    elif completion < 0.15:
        diag.append("完播 <15%：前 15 秒或整体节奏有硬伤，先做 3 个钩子 A/B。")
    elif completion < 0.25:
        diag.append("完播 15–25%：中段有流失，检查 20–80s 的章节密度和每次转场。")
    elif completion < 0.4:
        diag.append("完播 25–40%：正常区间，优先优化爆点位置和字幕节奏。")
    else:
        diag.append("完播 ≥40%：结构强，保持；把预算放在封面/标题/分发。")

    if share_rate is None:
        diag.append("没有转发数据：补 shares，否则无法判断“看完想转”。")
    elif share_rate < 0.005:
        diag.append("转发率 <0.5%：缺转发理由。补身份/实用/奇观/争议中的至少一个。")
    elif share_rate < 0.015:
        diag.append("转发率 0.5–1.5%：正常，检查结尾有没有一句可被引用的话。")
    else:
        diag.append("转发率 ≥1.5%：转发强，保留结尾/金句/身份表达。")

    if favorite_rate is not None and favorite_rate > 0.02:
        diag.append("收藏率 >2%：收藏价值高，适合做系列/教程/模板。")

    if neg:
        diag.append(f"负向评论命中 {len(neg)} 条：检查标题承诺是否过大、第 4/5 章是否难懂。")
    if req:
        diag.append(f"请求型评论命中 {len(req)} 条：下一条可做模板/教程/音乐/工作流。")
    if pos:
        diag.append(f"正向评论命中 {len(pos)} 条：保留被点名的视觉/表达。")

    if drop_lines:
        diag.append("流失点映射见下表；优先修最早的那个流失点。")
    else:
        diag.append("没有流失点数据：至少补一个后台截图或时间点，不然只能猜。")

    # experiments
    experiments = []
    if completion is not None and completion < 0.25:
        experiments.append("用 `scripts/hook_ab` 出 3 个 15 秒钩子，静音测试后选一个。")
    if drop_lines:
        experiments.append("在最早流失点前 2 秒加一次视觉变化/信息反转，重发同题短片验证。")
    if share_rate is not None and share_rate < 0.01:
        experiments.append("结尾加一个“可转发的理由”：身份句/清单/争议问题，三选一。")
    if req:
        experiments.append("把请求最多的点做成下一条：模板/教程/音乐/工作流。")
    if not experiments:
        experiments.append("保持结构，换封面/标题做一次 A/B，不要同时改内容。")

    # report
    lines = [
        "---",
        "tags:",
        "  - 工作",
        "  - 反馈",
        f"  - {platform}",
        "created: " + date.today().isoformat(),
        "---",
        "",
        f"# 反馈 · {work}",
        "",
        f"> 平台：{platform} ｜ 发布：{published} ｜ 样本：{len(texts)} 条评论",
        "",
        "## 指标",
        "",
        "| 指标 | 数值 | 比率 |",
        "|---|---:|---:|",
        f"| 播放 | {views:,} | — |",
        f"| 点赞 | {likes:,} | {pct(like_rate)} |",
        f"| 评论 | {comments:,} | {pct(comment_rate)} |",
        f"| 转发 | {shares:,} | {pct(share_rate)} |",
        f"| 收藏 | {favorites:,} | {pct(favorite_rate)} |",
        f"| 完播率 | {'—' if completion is None else pct(completion)} | — |",
        f"| 平均观看 | {'—' if avg_watch is None else str(avg_watch)+'s'} | — |",
        "",
        "## 流失点",
        "",
        *(drop_lines or ["- 未提供"]),
        "",
        "## 评论关键词",
        "",
        *( ["样本 <30 条，关键词仅作候选，不做规律。", ""] if len(texts) < 30 else [] ),
        "| 关键词 | 次数 |",
        "|---|---:|",
        *([f"| {w} | {c} |" for w, c in top] or ["| （样本不足） | — |"]),
        "",
        "### 情绪/意图（粗略）",
        "",
        f"- 正向：{len(pos)} 条" + ("；例：" + " / ".join(pos[:3]) if pos else ""),
        f"- 负向：{len(neg)} 条" + ("；例：" + " / ".join(neg[:3]) if neg else ""),
        f"- 请求：{len(req)} 条" + ("；例：" + " / ".join(req[:3]) if req else ""),
        "",
        "## 诊断",
        "",
        *[f"- {x}" for x in diag],
        "",
        "## 下一条实验",
        "",
        *[f"- {x}" for x in experiments],
        "",
        "## 写回 skill 的候选结论",
        "",
        "> 先写进 `lessons.md`；同类 3 条后再合并进钩子/视觉文档。",
        "",
        f"- 钩子：{'完播偏低，优先改前 15 秒。' if completion is not None and completion < 0.25 else '钩子暂不判死刑，先看流失点。'}",
        f"- 视觉：{'有明确流失段，优先修该段的空间变化。' if drop_lines else '缺流失点，暂不判断视觉。'}",
        f"- 转发：{'转发偏弱，补身份/实用/奇观/争议。' if share_rate is not None and share_rate < 0.01 else '转发暂可，保留结尾。'}",
        "",
    ]
    slug = re.sub(r"[^\w一-鿿-]+", "_", work)[:40]
    report = out_dir / f"{published}_{platform}_{slug}.md"
    report.write_text("\n".join(lines), encoding="utf-8")

    # index
    index = out_dir / "_index.md"
    if not index.exists():
        index.write_text(
            "---\ntags:\n  - 工作\n  - 反馈\n  - 索引\ncreated: " + date.today().isoformat() + "\n---\n\n"
            "# 发布反馈索引\n\n| 日期 | 作品 | 平台 | 播放 | 完播 | 转发率 | 报告 |\n|---|---|---|---:|---:|---:|---|\n",
            encoding="utf-8",
        )
    row = f"| {published} | {work} | {platform} | {views:,} | {'—' if completion is None else pct(completion)} | {pct(share_rate)} | [[{report.stem}]] |\n"
    if row not in index.read_text(encoding="utf-8"):
        with index.open("a", encoding="utf-8") as f:
            f.write(row)

    # lessons
    lessons = out_dir / "lessons.md"
    if not lessons.exists():
        lessons.write_text(
            "---\ntags:\n  - 工作\n  - 反馈\n  - lessons\ncreated: " + date.today().isoformat() + "\n---\n\n"
            "# 反馈写回 · lessons\n\n> 单条样本只写这里；同类 3 条后再改 skill 规则。\n\n",
            encoding="utf-8",
        )
    with lessons.open("a", encoding="utf-8") as f:
        f.write(f"## {published} · {work} · {platform}\n\n")
        f.write(f"- 完播：{'—' if completion is None else pct(completion)}；转发：{pct(share_rate)}；收藏：{pct(favorite_rate)}\n")
        f.write(f"- 关键词：{', '.join(w for w, _ in top[:8]) or '样本不足'}\n")
        for x in diag[:3]:
            f.write(f"- {x}\n")
        f.write("\n")

    print(json.dumps({"report": str(report), "index": str(index), "lessons": str(lessons)}, ensure_ascii=False))


if __name__ == "__main__":
    main()
