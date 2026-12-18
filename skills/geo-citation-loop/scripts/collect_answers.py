#!/usr/bin/env python3
"""S1 执行器：按轮次台账批量问 AI，拿回答原文。

只负责「问到 + 存原文」。品牌三档与引用源由事后评审填
（`report` 前必须补齐，否则数字是假的）。

用法：
    python3 collect_answers.py --engine qwen \
        --round ~/.../geo/rounds/2026-12-10-baseline \
        --profile ~/.geo-probe/profile --runs 3

设计要点：
- 每问一次都从首页重新开始（等价于「新开会话」），不复用上下文
- 每拿到一条就立刻落盘：中途被验证码打断也不丢已采数据
- 遇到验证码 / 登录墙**立即停**，不重试、不绕过；这正是要观测的事实
"""
from __future__ import annotations

import argparse
import json
import re
import sys
import time
from pathlib import Path

ENGINES = {
    "deepseek": {"name": "DeepSeek", "url": "https://chat.deepseek.com/"},
    "qwen": {"name": "千问", "url": "https://www.qianwen.com/"},
    "doubao": {"name": "豆包", "url": "https://www.doubao.com/chat/"},
    "yuanbao": {"name": "元宝", "url": "https://yuanbao.tencent.com/chat"},
}

# 出现即判为被挡。宁可误停，也不要在风控里打转。
BLOCK_MARKS = [
    "拖动下方滑块", "滑块完成验证", "请完成验证", "请选择所有符合",
    "请完成真人验证", "点击图中最小", "点击图中",
    "积分使用上限", "累计用量已达到",
    # 只收「登录墙弹窗」的原句。不能写「微信登录」——它也是页面上的登录方式标签，
    # 登录成功后依然存在，会把正常页面误判成登录墙。
    "扫描二维码登录",
]

CLOSE_SELS = [
    '[role="dialog"][data-state="open"] button[aria-label="关闭"]',
    '[role="dialog"][data-state="open"] button[aria-label*="关闭"]',
    '[role="dialog"][data-state="open"] [class*="close"]',
]

ANSWER_END_MARKS = ["内容由AI生成", "内容由 AI 生成", "AI 生成可能有误"]


def load_netscape(path: Path) -> list[dict]:
    """读 Netscape cookie 文件（必须是 TAB 分隔；空格版会解析成 0 条）。"""
    cookies = []
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        if line.startswith("#") or not line.strip():
            continue
        f = line.split("\t")
        if len(f) < 7:
            continue
        domain, _, cpath, secure, expiry, name, value = f[:7]
        cookies.append({
            "name": name,
            "value": value,
            "domain": domain,
            "path": cpath or "/",
            "expires": int(expiry) if expiry.isdigit() and int(expiry) > 0 else -1,
            "secure": secure.upper() == "TRUE",
            "httpOnly": False,
        })
    return cookies


def body_text(page) -> str:
    for _ in range(5):
        try:
            return page.evaluate("() => document.body.innerText")
        except Exception:
            page.wait_for_timeout(700)
    return ""


def dismiss(page) -> None:
    for _ in range(4):
        closed = False
        for sel in CLOSE_SELS:
            loc = page.locator(sel)
            if loc.count():
                try:
                    loc.first.click(timeout=1500)
                    closed = True
                    page.wait_for_timeout(400)
                    break
                except Exception:
                    pass
        if not closed:
            page.keyboard.press("Escape")
            page.wait_for_timeout(300)
        if page.locator('[role="dialog"][data-state="open"]').count() == 0:
            return


def focus_editor(page) -> str:
    """contenteditable（豆包/千问）与 textarea（DeepSeek）都要认。"""
    return page.evaluate("""() => {
        const ce = [...document.querySelectorAll('[contenteditable="true"]')]
            .find(e => e.offsetParent !== null);
        if (ce) { ce.focus(); return 'ok'; }
        const ta = [...document.querySelectorAll('textarea')]
            .find(e => e.offsetParent !== null);
        if (ta) { ta.focus(); return 'ok'; }
        return 'no-editor';
    }""")


def editor_text_len(page) -> int:
    """输入框里还剩多少字。回车发送后应当归零——不归零就是没发出去。"""
    return page.evaluate("""() => {
        const ce = [...document.querySelectorAll('[contenteditable="true"]')]
            .find(e => e.offsetParent !== null);
        if (ce) return (ce.innerText || '').length;
        const ta = [...document.querySelectorAll('textarea')]
            .find(e => e.offsetParent !== null);
        return ta ? (ta.value || '').length : 0;
    }""")


def wait_human(page, mark: str, timeout: float) -> bool:
    """人工在环：等真人在浏览器窗口里过验证码 / 登录。不代为破解。"""
    print(f"  ⏸ 需要人工：{mark}", flush=True)
    print(f"     请在浏览器窗口里完成，脚本会自动继续（最长 {int(timeout)} 秒）", flush=True)
    t0 = time.time()
    while time.time() - t0 < timeout:
        page.wait_for_timeout(3000)
        if mark not in body_text(page):
            print("  ▶ 已解除，继续", flush=True)
            return True
    print("  ✖ 等待超时", flush=True)
    return False


def find_block(text: str) -> str:
    for mark in BLOCK_MARKS:
        if mark in text:
            return mark
    return ""


JUNK_MARKS = ["你好，我是千问", "千问Go!", "向千问提问", "有什么我能帮你的吗"]
DEEP_LABELS = ["深度思考", "思考研究", "深入思考", "深度研究"]


def enable_deep_mode(page) -> str:
    """尽量打开深度思考。不开的话答案偏浅，测出来的东西不代表真实用户看到的。"""
    for label in DEEP_LABELS:
        loc = page.get_by_text(label, exact=False)
        if not loc.count():
            continue
        el = loc.first
        try:
            state = ((el.get_attribute("class") or "") + " "
                     + (el.get_attribute("aria-pressed") or "")).lower()
            if any(k in state for k in ("active", "selected", "checked", "true")):
                return f"{label} 已开启"
            el.click(timeout=2500)
            page.wait_for_timeout(500)
            return f"{label} 已点击"
        except Exception:
            continue
    return ""


def extract_answer(text: str, question: str) -> str:
    """从页面文字里切出回答。平台会把题目重新排版，原样和去空白两种写法都试。"""
    variants = [question]
    squeezed = re.sub(r"\s+", "", question)
    if squeezed != question:
        variants.append(squeezed)

    positions: list[tuple[int, int]] = []
    for v in variants:
        i = text.rfind(v)
        while i >= 0:
            positions.append((i, len(v)))
            i = text.rfind(v, 0, i)
    positions.sort(reverse=True)

    for idx, ln in positions:
        cand = text[idx + ln:]
        # 页面底部 UI（输入区占位符、欢迎语）会跟在答案后面。
        # 在它们出现处**截断**，而不是把整条答案丢掉——
        # 拒答（"我无法回答这个问题"）也是有效观测，不能被过滤掉。
        for mark in ANSWER_END_MARKS + JUNK_MARKS:
            if mark in cand:
                cand = cand.split(mark)[0]
        cand = cand.strip()
        if len(cand) < 10:
            continue
        return cand
    return ""


def ask(page, url: str, question: str, settle_pause: float,
        human: bool = False, human_timeout: float = 300.0,
        fresh: bool = True, deep: bool = False) -> tuple[str, str]:
    """返回 (回答文本, 被挡原因)。被挡时回答为空。

    human=True 时不破解任何验证：停下来等真人处理，处理后自动继续。
    fresh=True 才回首页开新会话；同一轮里 13 个问题共用一个会话，避免侧边栏堆满。
    """
    if fresh:
        page.goto(url, wait_until="domcontentloaded", timeout=45000)
        page.wait_for_timeout(int(settle_pause * 1000))
        dismiss(page)

    if focus_editor(page) != "ok":
        if not human:
            return "", "no-editor"
        print("  ⏸ 没找到输入框（多半要登录）", flush=True)
        t0 = time.time()
        while time.time() - t0 < human_timeout:
            page.wait_for_timeout(3000)
            if focus_editor(page) == "ok":
                print("  ▶ 输入框已就绪，继续", flush=True)
                break
        else:
            return "", "no-editor"

    deep_on = False
    if fresh and deep:
        label = enable_deep_mode(page)
        if label:
            deep_on = True
            print(f"  ⚙ {label}", flush=True)

    page.keyboard.type(question, delay=25)
    page.wait_for_timeout(500)
    page.keyboard.press("Enter")

    # 不判断「发没发」。首页跳会话页时页面反而变短（豆包/千问都这样），
    # 用长度增减判发送必然误判。直接等「能切出一条合格答案且连续 6 秒不变」。
    last = ""
    stable = 0
    t0 = time.time()
    while time.time() - t0 < 240:
        page.wait_for_timeout(2000)
        txt = body_text(page)
        mark = find_block(txt)
        if mark:
            if not human:
                return "", mark
            if not wait_human(page, mark, human_timeout):
                return "", mark
            continue
        cand = extract_answer(txt, question)
        if not cand:
            continue
        if cand == last:
            stable += 1
            if stable >= 3:
                return cand, ""
        else:
            last = cand
            stable = 0

    if last:
        return last, ""
    return "", "no-answer"


CITATION_RE = re.compile(r"参考\s*(\d+)\s*篇资料")


def classify(answer: str, brand: str) -> tuple[str, str]:
    """三档判定。paired 必须同句出现品牌与场景词，否则只能算 mentioned。"""
    if brand not in answer:
        return "absent", ""
    scene_words = ["BOSS", "boss", "招聘", "打招呼", "筛简历", "约面", "自动化", "桌面", "工具"]
    for sent in re.split(r"[。！？\n]", answer):
        if brand in sent and any(w in sent for w in scene_words):
            return "paired", sent.strip()[:120]
    return "mentioned", ""


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--engine", required=True, choices=sorted(ENGINES))
    ap.add_argument("--round", required=True, help="轮次目录（含 <engine>.json）")
    ap.add_argument("--profile", default="~/.geo-probe/profile")
    ap.add_argument("--brand", default="", help="品牌名（必填）")
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--stay", type=float, default=4.5, help="首页等待秒数")
    ap.add_argument("--only", default="", help="只跑这些 qid，逗号分隔（冒烟测试用）")
    ap.add_argument("--cookie", default="", help="Netscape cookie 文件（TAB 分隔），有它就注入登录态")
    ap.add_argument("--human", action="store_true",
                    help="人工在环：遇验证码/登录停下来等真人处理，不代为破解")
    ap.add_argument("--human-timeout", type=float, default=300.0, help="等待真人的秒数")
    ap.add_argument("--gap", type=float, default=15.0, help="两次提问之间的间隔秒数")
    ap.add_argument("--deep", action="store_true", help="开深度思考/思考研究（默认关，开了会慢很多）")
    ap.add_argument("--skip", default="", help="直接跳过的 qid，逗号分隔")
    ap.add_argument("--fresh-each", action="store_true",
                    help="每题都新开会话。会话被限流（第 5 条起不响应）时用这个")
    args = ap.parse_args()
    if not args.brand:
        ap.error("--brand 必填")

    meta = ENGINES[args.engine]
    path = Path(args.round).expanduser() / f"{args.engine}.json"
    data = json.loads(path.read_text(encoding="utf-8"))

    only = {s.strip() for s in args.only.split(",") if s.strip()}
    todo = [
        p for p in data["probes"]
        if len(p.get("runs", [])) < args.runs and (not only or p["qid"] in only)
    ]
    if not todo:
        print("本引擎已采满")
        return 0

    from playwright.sync_api import sync_playwright

    profile = Path(args.profile).expanduser()
    profile.mkdir(parents=True, exist_ok=True)
    collected = 0

    with sync_playwright() as p:
        ctx = p.chromium.launch_persistent_context(
            user_data_dir=str(profile),
            channel="chrome",
            headless=False,
            locale="zh-CN",
            viewport={"width": 1440, "height": 920},
            args=["--disable-blink-features=AutomationControlled"],
        )
        ctx.add_init_script(
            "Object.defineProperty(navigator,'webdriver',{get:()=>undefined})"
        )
        if args.cookie:
            ck = load_netscape(Path(args.cookie).expanduser())
            if ck:
                ctx.add_cookies(ck)
                print(f"注入 cookie {len(ck)} 条 ← {args.cookie}", flush=True)
            else:
                print("警告：cookie 文件解析出 0 条（多半是空格分隔，需转 TAB）", flush=True)
        page = ctx.pages[0] if ctx.pages else ctx.new_page()

        current_pass = -1
        fails = 0
        skip: set[str] = {x.strip() for x in args.skip.split(",") if x.strip()}
        fail_by_qid: dict[str, int] = {}
        try:
            while True:
                # 轮转：每次挑「还差得最多」的那题，避免同一个问题连问三次。
                # 连问三次会拿到高度相关的回答，等于没采三次。
                pending = [
                    p for p in todo
                    if len(p.setdefault("runs", [])) < args.runs and p["qid"] not in skip
                ]
                if not pending:
                    break
                probe = min(pending, key=lambda p: len(p["runs"]))
                pass_idx = len(probe["runs"])
                fresh = args.fresh_each or pass_idx != current_pass
                if fresh:
                    current_pass = pass_idx
                    print(f"—— 第 {pass_idx + 1} 轮（新会话）——", flush=True)
                q = probe["question"]
                n = pass_idx + 1
                print(f"[{probe['qid']} #{n}] {q}", flush=True)
                answer, blocked = ask(
                    page, meta["url"], q, args.stay,
                    human=args.human, human_timeout=args.human_timeout,
                    fresh=fresh, deep=args.deep,
                )
                if blocked == "not-sent" and args.human:
                    # 消息发不出去 = 匿名额度用完 / 被要求登录 / 验证码吃掉消息。
                    # 给真人留时间处理，再重发，不直接放弃这一轮。
                    for attempt in range(3):
                        wait_s = int(args.human_timeout / 4)
                        print(
                            f"  消息没发出去（第 {attempt + 1}/3 次重试）。"
                            f"如果窗口里出现登录或验证码，请现在处理，脚本等 {wait_s} 秒。",
                            flush=True,
                        )
                        page.wait_for_timeout(wait_s * 1000)
                        answer, blocked = ask(
                            page, meta["url"], q, args.stay,
                            human=args.human, human_timeout=args.human_timeout,
                            fresh=True, deep=args.deep,
                        )
                        if blocked != "not-sent":
                            break
                if blocked:
                    fails += 1
                    n = fail_by_qid.get(probe["qid"], 0) + 1
                    fail_by_qid[probe["qid"]] = n
                    print(f"  失败：{blocked}（本题 {n}/2，连续 {fails}/3）", flush=True)
                    # 单题卡住（渲染不出来 / 该题特别慢）不该拖垮整批：两次就跳过。
                    if n >= 2 and blocked in ("no-answer", "not-sent"):
                        skip.add(probe["qid"])
                        print(f"  跳过 {probe['qid']}，继续下一题", flush=True)
                        fails = 0
                        continue
                    # 偶发失败不该毁掉整批；但连续三次、或明确被验证码/登录墙拦住，就停。
                    if fails >= 3 or blocked not in ("no-answer", "not-sent"):
                        data["mode"] = "blocked"
                        path.write_text(
                            json.dumps(data, ensure_ascii=False, indent=2) + "\n",
                            encoding="utf-8",
                        )
                        return 2
                    continue
                fails = 0
                brand, pairing = classify(answer, args.brand)
                m = CITATION_RE.search(answer)
                # 拒答是有效观测，不是采集失败——单独标出来，别和「没采到」混为一谈。
                refused = any(k in answer for k in ("无法回答", "换一个话题", "不能回答"))
                probe["runs"].append({
                    "deep": args.deep,
                    "answer": answer,
                    "cited": [],
                    "brand": brand,
                    "pairing": pairing,
                    "refused": refused,
                    "note": ("拒答" if refused else "") + (f" 参考 {m.group(1)} 篇" if m else ""),
                })
                collected += 1
                print(f"  → {brand} / {len(answer)} 字", flush=True)
                data["mode"] = "retrieval"
                path.write_text(
                    json.dumps(data, ensure_ascii=False, indent=2) + "\n",
                    encoding="utf-8",
                )
                time.sleep(args.gap)
        finally:
            ctx.close()

    print(f"完成，新增 {collected} 条")
    return 0


if __name__ == "__main__":
    sys.exit(main())
