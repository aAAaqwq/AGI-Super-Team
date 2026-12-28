#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""韭研公社(jiuyangongshe.com) 盘前题材/热点采集 → records/jiuyan_YYYYMMDD.md

用途：daily_mainline 的 "今日排序" 必须与公社盘前题材顺序对照（公社顺序 = 游资/题材资金共识的粗代理）。
SSR 直取 window.__NUXT__，无需登录。单次 4~6 请求，自带 UA 轮换 + 限速。

用法:
  python3 jiuyan_collect.py              # 采集今天(容器日期)窗口内文章
  python3 jiuyan_collect.py --date 20261216
  python3 jiuyan_collect.py --hours 26   # 时间窗(默认 26h，覆盖周末用 --hours 74)
"""
import argparse, html, json, os, re, subprocess, sys, time, random
from datetime import datetime, timedelta

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
REC = os.path.join(BASE, "records")
UAS = [
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:122.0) Gecko/20100101 Firefox/122.0",
]
WANT = ("盘前", "纪要", "开盘必读", "AI点评", "复盘", "三大报", "公社内容精选", "舆情热度")


def curl(url, out, tries=3):
    for i in range(tries):
        ua = UAS[random.randrange(len(UAS))]
        r = subprocess.run(["curl", "-sL", "--compressed", "--max-time", "55", "-A", ua, url, "-o", out],
                           capture_output=True, text=True)
        if os.path.exists(out) and os.path.getsize(out) > 20000:
            return True
        time.sleep(2 + i * 2)
    return False


def nuxt_obj(html_path, tmp="/tmp/_jy_seg.js"):
    """取页面内嵌 NUXT 对象。返回 dict(或 list)。"""
    h = open(html_path, encoding="utf-8", errors="ignore").read()
    i = h.find("window.__NUXT__")
    if i < 0:
        return None
    seg = h[i:h.find("</script>", i)].replace("window.__NUXT__=", "module.exports=", 1)
    open(tmp, "w", encoding="utf-8").write(seg)
    js = ("const d=require(%r);console.log(JSON.stringify(d));" % tmp)
    jsf = tmp + ".js"
    open(jsf, "w", encoding="utf-8").write(js)
    r = subprocess.run(["node", jsf], capture_output=True, text=True)
    if not r.stdout.strip():
        return None
    try:
        return json.loads(r.stdout)
    except Exception:
        return None


def walk(node, fn):
    if isinstance(node, list):
        for x in node:
            walk(x, fn)
    elif isinstance(node, dict):
        fn(node)
        for v in node.values():
            walk(v, fn)


def clean(c):
    t = re.sub(r"<[^>]+>", "\n", c or "")
    t = html.unescape(t).replace("\xa0", " ")
    t = re.sub(r"[ \t]+", " ", t)
    t = re.sub(r"\n\s*\n+", "\n", t)
    return t.strip()


def articles_from_home(html_path, since):
    """首页 SSR → [{title,time,id}]"""
    d = nuxt_obj(html_path)
    res = []
    if not d:
        return res

    def fn(o):
        if isinstance(o.get("title"), str) and (o.get("create_time") or o.get("time")):
            tm = str(o.get("create_time") or o.get("time"))
            if tm >= since.strftime("%Y-%m-%d %H:%M:%S"):
                aid = o.get("article_id") or o.get("id")
                if aid:
                    res.append({"title": o["title"], "time": tm, "id": str(aid)})

    walk(d, fn)
    seen, out = set(), []
    for r in res:
        if r["id"] in seen:
            continue
        seen.add(r["id"])
        out.append(r)
    out.sort(key=lambda x: x["time"], reverse=True)
    return out


def article_text(aid):
    out = "/tmp/_jy_art_%s.html" % aid
    if not curl("https://www.jiuyangongshe.com/a/%s" % aid, out):
        return None, None
    d = nuxt_obj(out, tmp="/tmp/_jy_seg_art.js")
    best = {"len": 0}
    if d:
        def fn(o):
            c = o.get("content")
            if isinstance(c, str) and len(c) > best["len"]:
                best.update(len=len(c), content=c, title=o.get("title"), time=o.get("create_time"))
        walk(d, fn)
    if not best.get("content"):
        return None, None
    return best, clean(best["content"])


def parse_top10(text):
    """'周三盘前10大题材催化逻辑' → [(序号, 题材)]"""
    return re.findall(r"(?:^|\n)(\d{1,2})、\s*\n?\s*([^\n（(]{1,16})", text)


def parse_redo(text):
    """'盘前解读' 的 热点：①机器人 ②大消费 ..."""
    m = re.search(r"热点[:：]([^\n]+)", text)
    if not m:
        return []
    parts = re.split(r"[①②③④⑤⑥⑦⑧⑨⑩]", m.group(1))
    return [p.strip() for p in parts if p.strip()]


def parse_yesterday_hot(text):
    m = re.search(r"昨日热点\s*\n((?:[^\n]+\n){1,8})", text)
    if not m:
        return []
    return [l.strip() for l in m.group(1).split("\n") if l.strip()]


def parse_limitup_events(text):
    """'三、涨停事件' 里 '1、机器人（14）' → [(题材, 家数)]"""
    return [(n, int(c)) for n, c in re.findall(r"\n\d+、([^\n（(]{2,14})（(\d+)）", text)]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--date", default=datetime.now().strftime("%Y%m%d"))
    ap.add_argument("--hours", type=int, default=26)
    a = ap.parse_args()
    date = a.date
    since = datetime.strptime(date, "%Y%m%d") - timedelta(hours=a.hours)

    home = "/tmp/_jy_home.html"
    if not curl("https://www.jiuyangongshe.com/", home):
        print("JIUYAN_FAIL home fetch")
        sys.exit(1)
    arts = articles_from_home(home, since)
    pick, got = [], set()
    for key, slot in (("10大题材", "top10"), ("盘前纪要", "jiyao"), ("盘前解读", "jiedu"), ("开盘必读", "bidu")):
        for ar in arts:
            if key in ar["title"]:
                pick.append((slot, ar))
                got.add(slot)
                break
    if not pick:  # 兜底：取最新 3 篇命中 WANT 的
        for ar in arts:
            if any(w in ar["title"] for w in WANT) and len(pick) < 3:
                pick.append(("other%d" % len(pick), ar))

    lines = ["# 韭研公社盘前(采集 %s)" % datetime.now().strftime("%Y-%m-%d %H:%M"), ""]
    summary = {}
    for slot, ar in pick:
        best, text = article_text(ar["id"])
        if not text:
            lines += ["## %s (抓取失败) %s" % (ar["title"], ar["id"]), ""]
            continue
        lines += ["## %s  — %s  https://www.jiuyangongshe.com/a/%s" % (ar["title"], ar["time"], ar["id"]), ""]
        if slot == "top10":
            tp = [(int(n), t.strip()) for n, t in parse_top10(text)]
            if tp:
                lines += ["**题材排序**: " + " / ".join("%d.%s" % (n, t) for n, t in tp), ""]
                summary["top10"] = tp
            lines += ["```", text[:6000], "```", ""]
        elif slot == "jiedu":
            hs = parse_redo(text)
            yh = parse_yesterday_hot(text)
            lu = parse_limitup_events(text)
            if hs:
                lines += ["**热点排序**: " + " / ".join("%d.%s" % (i + 1, x) for i, x in enumerate(hs)), ""]
                summary["hot"] = hs
            if yh:
                lines += ["**昨日热点**: " + " | ".join(yh), ""]
            if lu:
                lines += ["**涨停家数**: " + " / ".join("%s%d" % (n, c) for n, c in lu[:12]), ""]
                summary["limitup"] = lu
            lines += ["```", text[:5000], "```", ""]
        elif slot == "jiyao":
            yh = parse_yesterday_hot(text)
            lu = parse_limitup_events(text)
            if yh:
                lines += ["**昨日热点**: " + " | ".join(yh), ""]
            if lu:
                lines += ["**涨停事件家数**: " + " / ".join("%s%d" % (n, c) for n, c in lu[:12]), ""]
            lines += ["```", text[:4500], "```", ""]
        else:
            lines += ["```", text[:4000], "```", ""]
        time.sleep(1.5)

    os.makedirs(REC, exist_ok=True)
    path = os.path.join(REC, "jiuyan_%s.md" % date)
    open(path, "w", encoding="utf-8").write("\n".join(lines))
    print("JIUYAN_OK", path)
    print(json.dumps({"date": date, "articles": [t for _, t in pick], "summary": summary}, ensure_ascii=False)[:1500])


if __name__ == "__main__":
    main()
