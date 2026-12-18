#!/usr/bin/env python3
"""解析 BunnyCheck AIGC 报告，并映射到说明书母稿段落。

用法:
  python3 parse_bunnycheck_report.py report.pdf source.md [-o out.json] [--md out.md]

需要 pymupdf（import fitz 或 pymupdf）。
"""
from __future__ import annotations

import argparse
import json
import re
from pathlib import Path
from typing import Any

try:
    import pymupdf as fitz  # type: ignore
except ImportError:
    import fitz  # type: ignore

MARKER_RE = re.compile(r"^\s*(\d+(?:\.\d+)?)%\((\d+)\)\s*$")
PUNCT_RE = re.compile(r"[\s，。、；：！？「」『』（）()—\-–·…\.\"'\"<>/→×%=]+")

NON_CORE_KEYWORDS = [
    "适用范围", "阅读方法", "术语", "隐私", "安全", "运行边界", "常见问题",
    "附录", "异常提示", "常见任务", "版本范围", "系统特点", "关键机制", "机制说明",
]


def norm(s: str) -> str:
    s = re.sub(r"`", "", s)
    return PUNCT_RE.sub("", s)


def extract_streams(report_pdf: Path) -> tuple[str, str, list[tuple[float, int, str]], dict[str, Any]]:
    doc = fitz.open(report_pdf)
    red_parts: list[str] = []
    black_parts: list[str] = []
    chunks: list[tuple[float, int, str]] = []
    cur_red = ""
    raw_pages: list[str] = []
    for pno in range(doc.page_count):
        page = doc[pno]
        raw_pages.append(page.get_text())
        items: list[tuple[float, float, int, str]] = []
        for block in page.get_text("dict")["blocks"]:
            for line in block.get("lines", []):
                for span in line.get("spans", []):
                    t = span["text"]
                    if not t.strip():
                        continue
                    if "BunnyCheck" in t or "bunnycheck.cn" in t:
                        continue
                    if span["color"] not in (0xE60012, 0x222222):
                        continue
                    if re.fullmatch(r"\s*—\s*\d+\s*—\s*", t):
                        continue
                    items.append((round(span["bbox"][1], 1), round(span["bbox"][0], 1), span["color"], t))
        items.sort()
        for y, x, col, t in items:
            if MARKER_RE.match(t):
                m = MARKER_RE.match(t)
                assert m
                chunks.append((float(m.group(1)), int(m.group(2)), cur_red.strip()))
                cur_red = ""
                continue
            # 去掉原文档重复页眉/页脚（不影响正文段落匹配）
            if re.search(r"第\s*\d+\s*页\s*/\s*共\s*\d+\s*页", t):
                continue
            if col == 0xE60012:
                red_parts.append(t)
                cur_red += t
            elif col == 0x222222:
                black_parts.append(t)
    red = "".join(red_parts)
    black = "".join(black_parts)
    meta = parse_meta("\n".join(raw_pages))
    meta["chunk_count_parsed"] = len(chunks)
    meta["chunk_chars_parsed"] = sum(c[1] for c in chunks)
    meta["chunks"] = [{"probability": p, "chars": n, "text": t[:200]} for p, n, t in chunks if t]
    return red, black, chunks, meta


def parse_meta(text: str) -> dict[str, Any]:
    out: dict[str, Any] = {}
    patterns = {
        "report_no": r"NO[:：]\s*([A-Za-z0-9\-]+)",
        "detected_at": r"检测时间[:：]\s*([^\n]+)",
        "ai_value": r"AI特征值[：:]\s*([0-9.]+%)",
        "ai_chars": r"AI\s*特征字符数[:：]\s*([\d,]+)",
        "total_chars": r"总字符数[:：]\s*([\d,]+)",
        "front_ai": r"前部\s*20%.*?AI特征值[:：]\s*([0-9.]+%)",
        "middle_ai": r"中部\s*60%.*?AI特征值[:：]\s*([0-9.]+%)",
        "back_ai": r"后部\s*20%.*?AI特征值[:：]\s*([0-9.]+%)",
    }
    for k, pat in patterns.items():
        m = re.search(pat, text, re.S)
        if m:
            out[k] = m.group(1).strip()
    # 分块分布统计
    vals = re.findall(r"(\d+(?:\.\d+)?)%\((\d+)\)", text)
    if vals:
        probs = [float(v[0]) for v in vals]
        out["marker_count"] = len(vals)
        out["marker_chars_sum"] = sum(int(v[1]) for v in vals)
        out["marker_ge90"] = sum(1 for p in probs if p >= 90)
        out["marker_50_90"] = sum(1 for p in probs if 50 <= p < 90)
        out["marker_lt50"] = sum(1 for p in probs if p < 50)
    return out


def split_sentences(s: str) -> list[str]:
    return [x for x in re.split(r"(?<=[。！？!?；;])", s) if x.strip()]


def color_of_text(t: str, red: str, black: str) -> tuple[str, float]:
    """按子句检查文本在报告红/黑流中的覆盖；返回 RED/BLK/PART/UNMATCHED。"""
    sentences = split_sentences(t) or [t]
    total = 0
    r = b = 0
    matched = False
    for sent in sentences:
        n = norm(sent)
        if len(n) < 4:
            continue
        total += len(n)
        if n in red:
            r += len(n)
            matched = True
        elif n in black:
            b += len(n)
            matched = True
        else:
            # 退化：取较长子串（至少 12 字）匹配，处理分页/标点差异
            probe = n[:24] if len(n) > 24 else n
            if probe in red:
                r += len(n)
                matched = True
            elif probe in black:
                b += len(n)
                matched = True
    if not matched:
        return "UNMATCHED", 0.0
    if r > 0 and b == 0:
        return "RED", x_ratio(r, total)
    if b > 0 and r == 0:
        return "BLK", x_ratio(b, total)
    if r >= b:
        return "PART", x_ratio(r, total)
    return "PART", x_ratio(r, total)


def x_ratio(r: int, total: int) -> float:
    return round(r / total, 3) if total else 0.0


def parse_source(md: Path) -> list[dict[str, Any]]:
    paras: list[dict[str, Any]] = []
    section = ""
    subsection = ""
    in_code = False
    for raw in md.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if line.startswith("```"):
            in_code = not in_code
            continue
        if in_code:
            continue
        if line.startswith("## "):
            section = line[3:].strip()
            subsection = ""
            continue
        if line.startswith("### "):
            subsection = line[4:].strip()
            continue
        if not line or line.startswith("#") or line.startswith("![") or line.startswith("图注"):
            continue
        n = norm(line)
        if len(n) < 6:
            continue
        paras.append({"section": section, "subsection": subsection, "text": line, "norm_len": len(n)})
    return paras


def priority_of(section: str, status: str) -> str:
    if status == "BLK":
        return "FROZEN_BLACK"
    if status == "UNMATCHED":
        return "REVIEW_MAPPING"
    if any(k in section for k in NON_CORE_KEYWORDS):
        return "DELETE_OR_MOVE_REVIEW" if status == "RED" else "REVIEW"
    if status == "RED":
        return "REWRITE_RED"
    if status == "PART":
        return "REWRITE_RED_CLAUSES"
    return "KEEP"


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("report")
    ap.add_argument("source")
    ap.add_argument("-o", "--json-out", default="report_map.json")
    ap.add_argument("--md", dest="md_out", default="")
    args = ap.parse_args()

    report = Path(args.report).expanduser()
    source = Path(args.source).expanduser()
    red, black, chunks, meta = extract_streams(report)
    R, B = norm(red), norm(black)
    paras = parse_source(source)
    rows = []
    for p in paras:
        st, ratio = color_of_text(p["text"], R, B)
        rows.append({**p, "status": st, "red_ratio": ratio, "action": priority_of(p["section"], st)})

    out = {
        "report": str(report),
        "source": str(source),
        "meta": meta,
        "summary": {
            "red_norm_chars": len(R),
            "black_norm_chars": len(B),
            "paragraphs": len(rows),
            "RED": sum(1 for r in rows if r["status"] == "RED"),
            "BLK": sum(1 for r in rows if r["status"] == "BLK"),
            "PART": sum(1 for r in rows if r["status"] == "PART"),
            "UNMATCHED": sum(1 for r in rows if r["status"] == "UNMATCHED"),
        },
        "paragraphs": rows,
        "chunks": meta.get("chunks", []),
    }
    Path(args.json_out).write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"wrote {args.json_out}")
    print(json.dumps({"meta": {k: v for k, v in meta.items() if k != 'chunks'}, "summary": out["summary"]}, ensure_ascii=False, indent=2))

    if args.md_out:
        lines = ["# BunnyCheck 报告映射\n", f"- 报告: `{report}`", f"- 母稿: `{source}`"]
        m = meta
        lines.append(f"- 报告值: AI特征值 {m.get('ai_value')} / AI字符 {m.get('ai_chars')} / 总字符 {m.get('total_chars')} / 标记块 {m.get('marker_count')}（≥90% {m.get('marker_ge90')}，50-90% {m.get('marker_50_90')}）")
        lines.append("\n## 处置清单\n")
        lines.append("| 章节 | 小节 | 状态 | 动作 | 字数 | 开头 |")
        lines.append("|---|---|---|---|---:|---|")
        for r in rows:
            if r["action"] != "KEEP":
                lines.append(f"| {r['section']} | {r['subsection']} | {r['status']} | {r['action']} | {r['norm_len']} | {r['text'][:40]} |")
        lines.append("\n## 红段落全文\n")
        for r in rows:
            if r["status"] in ("RED", "PART"):
                lines.append(f"### {r['section']} / {r['subsection']} ({r['status']})\n\n{r['text']}\n")
        Path(args.md_out).write_text("\n".join(lines), encoding="utf-8")
        print(f"wrote {args.md_out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
