#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""每周主线板块预测 — 数据采集器 (stdlib only)

用法:
  python3 weekly_mainline.py collect [--week 2026-W50]   # 采集本周预测所需全部数据
  python3 weekly_mainline.py review                      # 复盘上一周记录 vs 实际板块
  python3 weekly_mainline.py blocks --start 20261207 --end 20261211  # 聚合区间板块榜

数据源(实测可用):
  新浪 7x24 财经直播 / 新浪指数日线 / 新浪外盘 hq.sinajs.cn
  同花顺 dataapi(涨停池/板块榜/连板梯队)
 腾讯 qt.gtimg.cn 实时行情
已失效(勿用): 东财 push2*.eastmoney.com 在本容器全线 connect fail
"""
import json, ssl, sys, re, os, time
import urllib.request
from datetime import datetime, timedelta, timezone

CST = timezone(timedelta(hours=8))
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36")
DUMP_DIR = "/opt/data/data/sector_forecast/dumps"
REC_DIR = "/opt/data/data/sector_forecast/records"

SECTOR_KW = {
    "抗量子密码/数据安全": ["量子", "抗量子", "密码", "数据安全", "信创", "自主可控", "国产"],
    "油运/油气": ["原油", "油价", "油轮", "霍尔木兹", "阿曼湾", "OPEC", "天然气", "运价", "航运", "炼化"],
    "贵金属": ["黄金", "白银", "金价", "贵金属", "避险"],
    "存储/HBM": ["HBM", "存储", "DRAM", "NAND", "铠侠", "海力士", "三星", "内存"],
    "算力/AI硬件": ["算力", "英伟达", "AIDC", "数据中心", "光模块", "昇腾", "GPU", "芯片", "半导体", "服务器"],
    "资源涨价": ["钼", "稀土", "铜价", "锂", "钛", "磷", "涨价", "提价", "钨"],
    "新能源/储能": ["储能", "光伏", "锂电", "固态电池", "风电", "核电", "装机"],
    "军工/低空": ["航展", "军工", "低空", "大飞机", "卫星", "航天"],
    "非银/券商": ["券商", "两融", "投顾", "资本市场", "IPO", "并购重组"],
    "消费/内需": ["消费", "白酒", "零售", "旅游", "免税", "以旧换新"],
    "宏观政策": ["政治局", "国务院", "证监会", "中央经济工作会议", "降准", "降息",
                 "美联储", "加息", "十五五", "财政", "央行", "逆回购"],
}


def get(url, referer=None, gbk=False, timeout=25, retries=2):
    last = None
    for i in range(retries + 1):
        try:
            hdr = {"User-Agent": UA, "Accept": "*/*"}
            if referer:
                hdr["Referer"] = referer
            req = urllib.request.Request(url, headers=hdr)
            with urllib.request.urlopen(req, timeout=timeout,
                                        context=ssl._create_unverified_context()) as r:
                raw = r.read()
            return raw.decode("gbk", "ignore") if gbk else raw.decode("utf-8", "ignore")
        except Exception as e:
            last = e
            time.sleep(1.5)
    raise RuntimeError(f"GET fail {url[:90]} -> {last}")


def now_cst():
    return datetime.now(CST)


def iso_week(d=None):
    d = d or now_cst()
    y, w, _ = d.isocalendar()
    return f"{y}-W{w:02d}"


def trading_date_guess():
    """盘前(9:30前)则上一个交易日为参照"""
    d = now_cst()
    if d.weekday() >= 5:
        d = d - timedelta(days=d.weekday() - 4)
    elif d.hour < 9 or (d.hour == 9 and d.minute < 30):
        d = d - timedelta(days=1)
        while d.weekday() >= 5:
            d = d - timedelta(days=1)
    return d.strftime("%Y%m%d")


# ---------------- 指数 / 外盘 ----------------
IDX = [("sh000001", "上证指数"), ("sz399001", "深证成指"),
       ("sz399006", "创业板指"), ("sh000688", "科创50")]


def indices():
    out = []
    for sym, name in IDX:
        u = ("https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/"
             f"CN_MarketData.getKLineData?symbol={sym}&scale=240&ma=no&datalen=12")
        try:
            rows = json.loads(get(u))
        except Exception:
            rows = []
        if not rows:
            out.append({"name": name, "ok": False})
            continue
        last = float(rows[-1]["close"])
        d1 = (last / float(rows[-2]["close"]) - 1) * 100 if len(rows) > 1 else 0
        w1 = (last / float(rows[-6]["close"]) - 1) * 100 if len(rows) > 5 else 0
        out.append({"name": name, "date": rows[-1]["day"], "close": last,
                    "day_chg": round(d1, 2), "week_chg": round(w1, 2),
                    "week_base_date": rows[-6]["day"] if len(rows) > 5 else None,
                    "vol": rows[-1]["volume"]})
    return out


OVERSEAS = [("gb_ixic", "纳指"), ("gb_dji", "道指"), ("hf_CHA50CFD", "A50期货"),
            ("hf_GC", "COMEX黄金"), ("hf_SI", "COMEX白银"), ("hf_CL", "WTI原油"),
            ("hf_OIL", "布伦特原油")]


def overseas():
    u = "https://hq.sinajs.cn/list=" + ",".join(k for k, _ in OVERSEAS)
    txt = get(u, referer="https://finance.sina.com.cn")
    out = []
    for line in txt.strip().split("\n"):
        m = re.match(r'var hq_str_(\w+)="(.*)";', line.strip())
        if not m:
            continue
        key, body = m.group(1), m.group(2)
        name = dict(OVERSEAS).get(key, key)
        f = body.split(",")
        if len(f) < 4:
            continue
        try:
            cur = float(f[0])
            prev = float(f[7]) if key.startswith("hf_") and len(f) > 7 else float(f[3])
            chg = (cur / prev - 1) * 100 if prev else 0
            out.append({"name": name, "last": cur, "chg": round(chg, 2)})
        except Exception:
            out.append({"name": name, "raw": body[:60]})
    return out


# ---------------- 新闻 ----------------
def news(hours=72):
    seen, items = set(), []
    for page in range(1, 7):
        u = ("https://zhibo.sina.com.cn/api/zhibo/feed?page=%d&page_size=50"
             "&zhibo_id=152&tag_id=0&dire=f&dpc=1" % page)
        try:
            d = json.loads(get(u))
            lst = d["result"]["data"]["feed"]["list"]
        except Exception:
            break
        for it in lst:
            ct = it.get("create_time", "")
            txt = re.sub("<[^>]+>", "", it.get("rich_text", ""))
            key = txt[:40]
            if not txt or key in seen:
                continue
            seen.add(key)
            items.append({"time": ct, "text": txt})
    cutoff = now_cst() - timedelta(hours=hours)
    keep = []
    for it in items:
        try:
            t = datetime.strptime(it["time"], "%Y-%m-%d %H:%M:%S").replace(tzinfo=CST)
        except Exception:
            continue
        if t >= cutoff:
            keep.append(it)
    return keep


def tag_news(items):
    buckets = {k: [] for k in SECTOR_KW}
    for it in items:
        t = it["text"]
        for sec, kws in SECTOR_KW.items():
            if any(k in t for k in kws):
                buckets[sec].append(it)
    return {k: v for k, v in buckets.items() if v}


# ---------------- 同花顺 ----------------
THS_FIELD = ("199112,10,9001,330323,330324,330325,9002,330329,133971,133970,"
             "1968584,3475914,9003,9004")


def limit_pool(date):
    u = ("https://data.10jqka.com.cn/dataapi/limit_up/limit_up_pool?page=1&limit=200"
         f"&field={THS_FIELD}&filter=HS,GEM2STAR&order_field=330324&order_type=0&date={date}")
    try:
        d = json.loads(get(u))
    except Exception:
        return None
    return d.get("data") if isinstance(d, dict) else None


def block_top(date):
    u = ("https://data.10jqka.com.cn/dataapi/limit_up/block_top"
         f"?filter=HS,GEM2STAR&date={date}")
    try:
        d = json.loads(get(u))
    except Exception:
        return []
    data = d.get("data") if isinstance(d, dict) else None
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        return data.get("block_top") or data.get("info") or []
    return []


def continuous(date):
    u = ("https://data.10jqka.com.cn/dataapi/limit_up/continuous_limit_up"
         f"?filter=HS,GEM2STAR&date={date}")
    try:
        d = json.loads(get(u))
    except Exception:
        return []
    data = d.get("data") if isinstance(d, dict) else None
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        return data.get("limit_up") or data.get("info") or []
    return []


def latest_pool():
    """从参照交易日往前找，返回有数据的 (date, data)"""
    d = datetime.strptime(trading_date_guess(), "%Y%m%d")
    for _ in range(6):
        ds = d.strftime("%Y%m%d")
        p = limit_pool(ds)
        if p and p.get("info"):
            return ds, p
        d -= timedelta(days=1)
        while d.weekday() >= 5:
            d -= timedelta(days=1)
    return None, None


def pool_digest(p):
    info = p.get("info") or []
    hi = {}
    reasons = {}
    for x in info:
        hd = x.get("high_days") or ""
        m = re.search(r"(\d+)天(\d+)板", hd)
        if m:
            hi[int(m.group(2))] = hi.get(int(m.group(2)), 0) + 1
        for r in (x.get("reason_type") or "").replace("+", " ").split():
            reasons[r] = reasons.get(r, 0) + 1

    def num(v):
        if isinstance(v, dict):
            return (v.get("today") or {}).get("num")
        return v

    lu = p.get("limit_up_count")
    ld = p.get("limit_down_count")
    open_num = (lu.get("today") or {}).get("open_num") if isinstance(lu, dict) else p.get("open_num")
    rate = (lu.get("today") or {}).get("rate") if isinstance(lu, dict) else None
    return {
        "date": p.get("date"), "limit_up": num(lu),
        "limit_down": num(ld),
        "炸板": open_num,
        "封板率": round(rate, 3) if isinstance(rate, (int, float)) else rate,
        "连板分布": dict(sorted(hi.items())),
        "封单TOP12": [{"名称": x["name"], "代码": x["code"], "连板": x.get("high_days"),
                       "封单亿": round((x.get("order_amount") or 0) / 1e8, 2),
                       "换手%": x.get("turnover_rate"), "原因": x.get("reason_type")}
                      for x in sorted(info, key=lambda y: -(y.get("order_amount") or 0))[:12]],
        "原因词频TOP20": dict(sorted(reasons.items(), key=lambda kv: -kv[1])[:20]),
    }


def collect():
    res = {"generated_at": now_cst().strftime("%Y-%m-%d %H:%M:%S CST"),
           "iso_week": iso_week()}
    res["indices"] = indices()
    res["overseas"] = overseas()
    nd = latest_pool()
    if nd[0]:
        res["pool_date"], res["pool"] = nd[0], pool_digest(nd[1])
        res["block_top"] = sorted(block_top(nd[0]),
                                  key=lambda b: -(b.get("limit_up_num") or 0))[:12]
        res["continuous"] = continuous(nd[0])[:8]
    nw = news(72)
    res["news_n"] = len(nw)
    res["news_by_sector"] = {k: [f"{x['time'][5:16]} {x['text'][:110]}" for x in v[:6]]
                             for k, v in tag_news(nw).items()}
    os.makedirs(DUMP_DIR, exist_ok=True)
    fp = os.path.join(DUMP_DIR, now_cst().strftime("%Y-%m-%d") + ".json")
    json.dump(res, open(fp, "w"), ensure_ascii=False, indent=1)
    res["dump"] = fp
    return res


def blocks_range(start, end):
    d = datetime.strptime(start, "%Y%m%d")
    e = datetime.strptime(end, "%Y%m%d")
    agg = {}
    while d <= e:
        if d.weekday() < 5:
            for b in block_top(d.strftime("%Y%m%d")):
                n = b.get("name") or b.get("block_name")
                if not n:
                    continue
                a = agg.setdefault(n, {"板块": n, "涨停累计": 0, "天数": 0, "涨幅和": 0.0})
                a["涨停累计"] += b.get("limit_up_num") or 0
                a["天数"] += 1
                a["涨幅和"] += float(b.get("change") or 0)
        d += timedelta(days=1)
    rows = []
    for a in agg.values():
        a["平均涨幅%"] = round(a["涨幅和"] / max(a["天数"], 1), 2)
        a.pop("涨幅和")
        rows.append(a)
    rows.sort(key=lambda x: (-x["涨停累计"], -x["平均涨幅%"]))
    return rows


def review():
    files = sorted(os.listdir(REC_DIR)) if os.path.isdir(REC_DIR) else []
    files = [f for f in files if f.endswith(".json") and iso_week() not in f]
    if not files:
        return {"msg": "无历史记录可复盘"}
    fp = os.path.join(REC_DIR, files[-1])
    rec = json.load(open(fp))
    out = {"record": fp, "week": rec.get("week"),
           "predicted": [p.get("板块") for p in rec.get("predictions", [])],
           "start": rec.get("range", {}).get("start"), "end": rec.get("range", {}).get("end")}
    if out["start"] and out["end"]:
        out["actual_top15"] = blocks_range(out["start"], out["end"])[:15]
    return out


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "collect"
    if cmd == "collect":
        r = collect()
        print(json.dumps(r, ensure_ascii=False, indent=1))
    elif cmd == "review":
        print(json.dumps(review(), ensure_ascii=False, indent=1))
    elif cmd == "blocks":
        s = sys.argv[sys.argv.index("--start") + 1]
        e = sys.argv[sys.argv.index("--end") + 1]
        print(json.dumps(blocks_range(s, e), ensure_ascii=False, indent=1))
    else:
        print(__doc__)


if __name__ == "__main__":
    main()
