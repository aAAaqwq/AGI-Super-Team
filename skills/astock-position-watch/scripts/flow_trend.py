#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""资金动向 + 趋势 判断模块（给 watch_positions.py 用）

提供：
  - 今日超大单净额/净占比（东财分钟级实时 → 新浪实时兜底；盘前自动退回"昨收全天"）
  - 近5日超大单累计（新浪日线资金流，按天缓存，避免每 5 分钟打一次）
  - 趋势：MA5/10/20 排列、距MA5、5日涨幅、20日高/低
  - 结论：资金档（派发/中性/回流）× 趋势档（多头/反弹/震荡/空头）→ 短线 1 周操作口径
  - alerts：需要主动提醒的（派发/回流/破MA10·MA20/短线超期）
"""
import json
import os
import urllib.request
from datetime import datetime, timezone, timedelta

BJ = timezone(timedelta(hours=8))
CACHE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data", "flow_daily_cache.json")

UA = {"User-Agent": "Mozilla/5.0", "Referer": "https://quote.eastmoney.com/"}


def _get(url, enc="utf-8", timeout=12):
    req = urllib.request.Request(url, headers=UA)
    return urllib.request.urlopen(req, timeout=timeout).read().decode(enc, "ignore")


# ---------------- 日线资金流（缓存） ----------------

def _load_cache():
    try:
        with open(CACHE, encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def _save_cache(c):
    try:
        os.makedirs(os.path.dirname(CACHE), exist_ok=True)
        with open(CACHE, "w", encoding="utf-8") as f:
            json.dump(c, f, ensure_ascii=False)
    except Exception:
        pass


def daily_flow(sym):
    """返回 [{d, super, net, close}]（升序，不含今天），按交易日缓存。"""
    today = datetime.now(BJ).strftime("%Y-%m-%d")
    c = _load_cache()
    hit = c.get(sym)
    if hit and hit.get("fetched") == today and hit.get("rows"):
        return hit["rows"]
    url = ("https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
           f"MoneyFlow.ssl_qsfx_zjlrqs?page=1&num=30&sort=opendate&asc=0&daima={sym}")
    rows = []
    try:
        for j in json.loads(_get(url, enc="gbk")):
            d = j.get("opendate", "")
            if d >= today:
                continue          # 今日数据用分钟级实时口径，避免半截
            rows.append({"d": d, "super": float(j.get("r0_net") or 0) / 1e8,
                         "net": float(j.get("netamount") or 0) / 1e8,
                         "close": float(j.get("trade") or 0)})
    except Exception:
        return (hit or {}).get("rows") or []
    rows.sort(key=lambda x: x["d"])
    c[sym] = {"fetched": today, "rows": rows}
    _save_cache(c)
    return rows


# ---------------- 今日实时资金 ----------------

def rt_flow(secid, quote_date=None):
    """返回 {date, super(亿), main(亿)}；东财分钟级失败则新浪兜底（新浪无日期，用行情日期）。"""
    try:
        u = ("https://push2.eastmoney.com/api/qt/stock/fflow/kline/get?"
             f"secid={secid}&fields1=f1,f2,f3,f7&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61"
             "&klt=1&lmt=0")
        kl = ((json.loads(_get(u)).get("data") or {}).get("klines") or [])
        if kl:
            p = kl[-1].split(",")
            return {"date": p[0][:10], "super": float(p[5]) / 1e8, "main": float(p[1]) / 1e8}
    except Exception:
        pass
    try:
        sym = ("sh" if secid.startswith("1.") else "sz") + secid.split(".")[1]
        d = json.loads(_get("https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
                            f"MoneyFlow.ssi_ssfx_flzjtj?daima={sym}", enc="gbk"))
        net = (float(d.get("r0_in") or 0) - float(d.get("r0_out") or 0)) / 1e8
        return {"date": quote_date or datetime.now(BJ).strftime("%Y-%m-%d"),
                "super": net, "main": None}
    except Exception:
        return None


# ---------------- 趋势 ----------------

def _ma(closes, n):
    return sum(closes[-n:]) / n if len(closes) >= n else None


def trend_of(k, price):
    """k: [[date,open,close,high,low,vol], ...]（最后一根可含今日）"""
    if not k or len(k) < 21:
        return None
    closes = [float(x[2]) for x in k]
    # 盘中最后一根＝今天：用现价替换，避免用半截收盘
    closes = closes[:-1] + [price] if abs(closes[-1] - price) > 1e-6 else closes
    ma5, ma10, ma20 = _ma(closes, 5), _ma(closes, 10), _ma(closes, 20)
    if not (ma5 and ma10 and ma20):
        return None
    highs = [float(x[3]) for x in k[-20:]]
    lows = [float(x[4]) for x in k[-20:]]
    chg5 = (price / closes[-6] - 1) * 100 if len(closes) >= 6 else 0
    if price > ma5 > ma10:
        tag, label = "up", ("📈多头排列" if ma10 > ma20 else "📈多头/均线粘合")
    elif price < ma5 and price < ma10:
        tag, label = "down", "📉破位（MA5/MA10 之下）"
    elif price > ma5 and ma5 < ma10:
        tag, label = "reb", "↗️反弹中"
    else:
        tag, label = "range", "➡️震荡/纠缠"
    return {"tag": tag, "label": label, "ma5": ma5, "ma10": ma10, "ma20": ma20,
            "dist5": (price / ma5 - 1) * 100, "chg5": chg5,
            "hi20": max(highs), "lo20": min(lows)}


def flow_of(sym, secid, amount_wan, today, quote_date=None):
    """返回 {tag,label,today_super,ratio,cum5,note,prefix}；开盘头几分钟脏数据不出信号。"""
    rt = rt_flow(secid, quote_date)
    rows = daily_flow(sym)
    cum5_hist = sum(r["super"] for r in rows[-5:]) if rows else 0.0
    if rt is None:
        tag, ratio, today_super, note, cum5, prefix = "na", None, None, "资金数据缺失", cum5_hist, "今日"
    else:
        is_today = rt["date"] == today
        today_super = rt["super"]
        if is_today:
            cum5 = cum5_hist + today_super
            note, prefix = "", "今日"
        else:
            # 盘前/非交易日：rt 是上一交易日全天值，已包含在日线里
            cum5 = cum5_hist
            note, prefix = f"（{rt['date'][5:]} 全天）", "昨收"
        amt = (amount_wan or 0) * 1e4
        ratio = today_super * 1e8 / amt * 100 if amt > 0 else None
        # 开盘头几分钟：接口可能还挂着昨日净额（净额远超今日成交额）→ 判脏，本轮不出信号
        if is_today and ratio is not None and abs(ratio) > 50:
            ratio, note, prefix, tag = None, "（开盘数据未刷新，等下一档）", "昨收", "na"
        elif ratio is None:
            tag = "na"
        elif ratio <= -1.2:
            tag = "dist"      # 派发
        elif ratio >= 1.5:
            tag = "back"      # 回流
        else:
            tag = "mid"
    label = {"dist": "🔴派发", "back": "🟢回流", "mid": "⚪中性", "na": "❔无数据"}[tag]
    return {"tag": tag, "label": label, "today_super": today_super, "ratio": ratio,
            "cum5": cum5, "note": note, "prefix": prefix,
            "is_today": bool(rt) and rt.get("date") == today}


# ---------------- 结论 ----------------

def _fmt(v, nd=2):
    return f"{v:.{nd}f}" if v is not None else "-"


def analyze(sym, price, cost, k, amount_wan, quote_date=None, stop=None):
    """返回状态卡 + 提醒列表。sym 形如 sh600410。"""
    code6 = sym[2:]
    secid = ("1." if code6.startswith("6") else "0.") + code6
    today = datetime.now(BJ).strftime("%Y-%m-%d")
    tr = trend_of(k, price)
    fl = flow_of(sym, secid, amount_wan, today, quote_date)

    if not tr:
        return {"card": None, "alerts": []}

    ts, ratio, cum5 = fl["today_super"], fl["ratio"], fl["cum5"]
    flow_line = (f"{fl.get('prefix','今日')}超大单 {('+' if (ts or 0) >= 0 else '')}{_fmt(ts)}亿"
                 + (f"({ratio:+.1f}%)" if ratio is not None else "")
                 + fl["note"]
                 + f" ｜ 5日累计 {cum5:+.2f}亿 ｜ {fl['label']}")
    trend_line = (f"{tr['label']} MA5 {tr['ma5']:.2f} / MA10 {tr['ma10']:.2f} / MA20 {tr['ma20']:.2f}"
                  f"，距MA5 {tr['dist5']:+.1f}%，5日 {tr['chg5']:+.1f}%")

    lo_today = None
    try:
        lo_today = float(k[-1][4])
    except Exception:
        pass
    low_ref = max(lo_today or 0, tr["lo20"] * 0.97) if lo_today else tr["lo20"]
    if stop:
        low_ref = max(low_ref, stop)          # 纪律线比技术位更紧时以纪律线为准

    # ---- 一周操作口径 ----
    if cost:
        if tr["tag"] == "down":
            if fl["tag"] == "back":
                plan = f"空头但资金回流：先不补，站上 MA10 {tr['ma10']:.2f} 才谈持有，破 {low_ref:.2f} 清"
            else:
                plan = f"空头+派发：本周只减不加 —— 反抽 MA5 {tr['ma5']:.2f} 减半，破 {low_ref:.2f} 全清"
        elif tr["tag"] == "reb":
            if fl["tag"] == "dist":
                plan = f"反抽派发：MA5 {tr['ma5']:.2f} 上方减半，破 {low_ref:.2f} 清，不补"
            else:
                plan = f"反弹待确认：站上 MA10 {tr['ma10']:.2f} 才可留，破 {low_ref:.2f} 走"
        elif tr["tag"] == "up":
            _tight = tr["ma10"] >= tr["ma5"] * 0.985      # MA10 离 MA5 太近，减半没空间
            if fl["tag"] == "dist":
                plan = (f"拉高派发：MA5 {tr['ma5']:.2f} 上方主动减半，破 MA10 {tr['ma10']:.2f} 清" if not _tight
                        else f"拉高派发：MA5 {tr['ma5']:.2f} 上方直接全清（均线粘合，MA10 {tr['ma10']:.2f} 太近）")
            else:
                plan = (f"多头持有：跌破 MA5 {tr['ma5']:.2f} 减半，破 MA10 {tr['ma10']:.2f} 清" if not _tight
                        else f"多头但均线粘合：破 MA5 {tr['ma5']:.2f} 就全清（MA10 {tr['ma10']:.2f} 太近）")
        else:
            plan = f"震荡：站上 MA10 {tr['ma10']:.2f} 才谈持有，破 {low_ref:.2f} 清"
    else:
        if tr["tag"] == "down":
            plan = "空头：不接，等站上 MA10 再说" if fl["tag"] != "back" else f"资金回流但趋势未转：等站上 MA10 {tr['ma10']:.2f}"
        else:
            plan = (f"回踩 MA5 {tr['ma5']:.2f} 不破可小仓试，站上 {tr['hi20']:.2f} 确认，"
                    f"破 MA20 {tr['ma20']:.2f} 放弃")

    if cost and stop and tr["tag"] == "up" and stop > tr["ma5"]:
        plan += f"；⚠️ 纪律线 {stop:.2f} 比 MA5({tr['ma5']:.2f}) 更紧，以 {stop:.2f} 为准"
    card = {"flow": flow_line, "trend": trend_line, "plan": plan,
            "tag": f"{fl['tag']}/{tr['tag']}"}

    # ---- 主动提醒 ----
    alerts = []
    if fl["tag"] == "dist" and ratio is not None and ratio <= -1.2:
        if tr["tag"] in ("down", "reb"):
            alerts.append((3, "flow|派发",
                           f"🔴🔴 资金派发（超大单 {ratio:+.1f}%，{cum5:+.1f}亿/5日）＋{tr['label']}\n"
                           f"  → 本周口径：{plan}"))
        else:
            alerts.append((2, "flow|派发",
                           f"🟠 拉高派发（超大单 {ratio:+.1f}%，价格还在 MA5 上方）\n  → 本周口径：{plan}"))
    if fl["tag"] == "back" and tr["tag"] in ("up", "reb", "range"):
        alerts.append((1, "flow|回流",
                       f"🟢 资金回流（超大单 {ratio:+.1f}%，5日 {cum5:+.2f}亿）＋{tr['label']}\n"
                       f"  → {plan}"))
    if tr["tag"] == "down" and price <= tr["ma20"] and fl["tag"] != "back":
        alerts.append((2, "trend|破MA20",
                       f"🔴 跌破 MA20 {tr['ma20']:.2f} 且空头排列（5日 {tr['chg5']:+.1f}%）\n"
                       f"  → {plan}"))
    return {"card": card, "alerts": alerts, "trend": tr, "flow": fl}
