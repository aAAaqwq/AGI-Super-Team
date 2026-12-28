#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
daily_mainline.py — A股主力板块「每交易日」证实/纠正 + 预测 的采集与入库工具

设计目标（2026-12 重构，取代 weekly_mainline.py）：
  1) 每个交易日 08:20 先「证实/纠正」上一交易日的板块判断
  2) 再「预测」当前交易日的主力板块
  3) 所有中间数据落 SQLite，可任意回溯（哪一天看了什么数据、下了什么判断、结果如何）

子命令：
  init                     建库建表
  guard                    判断今天是否交易日，输出上一交易日（cron 第一道闸）
  cal [--month YYYY-MM]     同步交易日历（深交所官方接口，跨年自动补）
  collect [--date D]        采集 D 日收盘结构数据 + 关注池行情入库（默认上一交易日）
  review [--date D]         用 D 日实际数据核对 D 日之前下的 predictions，写 reviews
  report [--date D]         输出当日决策素材（隔夜外盘/昨日结构/昨日命中/板块榜/新闻/池）
  save-predict --date D --file F   把当天预测写入 predictions/avoid 表
  stats [--n 20]            命中率回溯（按周/按月）
  show --date D             打印某日入库全貌
  import-weekly --file F    导入历史周度 JSON 记录（一次性迁移用）

数据源（实测可用，勿改成东财 push2，本容器全线 connect fail）：
  交易日历   szse.cn onepersistenthour/monthList
  指数/日K   新浪 CN_MarketData.getKLineData
  个股行情   腾讯 qt.gtimg.cn（GBK）
  涨停池     同花顺 data.10jqka.com.cn/dataapi/limit_up/limit_up_pool
  板块榜     同花顺 .../limit_up/block_top
  连板梯队   同花顺 .../limit_up/continuous_limit_up
  外盘       新浪 hq.sinajs.cn（必须带 Referer）
  新闻       新浪7x24 zhibo + 东财搜索 jsonp
"""
import argparse
import difflib
import json
import os
import re
import sqlite3
import ssl
import sys
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # .../sector_forecast
DB_PATH = os.environ.get("MAINLINE_DB", os.path.join(BASE, "mainline.db"))
CST = timezone(timedelta(hours=8))
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36"
_CTX = ssl._create_unverified_context()


# ---------------------------------------------------------------- http
def http(url, gbk=False, referer=None, tries=3, timeout=25):
    last = None
    for i in range(tries):
        try:
            hdr = {"User-Agent": UA}
            if referer:
                hdr["Referer"] = referer
            req = urllib.request.Request(url, headers=hdr)
            raw = urllib.request.urlopen(req, timeout=timeout, context=_CTX).read()
            return raw.decode("gbk" if gbk else "utf-8", "ignore")
        except Exception as e:  # noqa
            last = e
            time.sleep(2 + i * 2)
    raise RuntimeError(f"http fail {url}: {last}")


def jload(txt, jsonp=False):
    if jsonp:
        m = re.search(r"\((.*)\)\s*$", txt.strip(), re.S)
        if m:
            txt = m.group(1)
    return json.loads(txt)


# ---------------------------------------------------------------- db
SCHEMA = """
CREATE TABLE IF NOT EXISTS trade_days(
  trade_date TEXT PRIMARY KEY, is_trading INTEGER, fetched_at TEXT);

CREATE TABLE IF NOT EXISTS market(
  trade_date TEXT PRIMARY KEY,
  sh_close REAL, sh_pct REAL, sz_pct REAL, cyb_close REAL, cyb_pct REAL, kc50_pct REAL,
  amount_yi REAL,
  limit_up INTEGER, first_board INTEGER, continued INTEGER, max_streak INTEGER,
  seal_once INTEGER, opened INTEGER, seal_rate REAL,
  captured_at TEXT);

CREATE TABLE IF NOT EXISTS limit_up(
  trade_date TEXT, code TEXT, name TEXT, high_days TEXT, streak INTEGER,
  reason TEXT, seal_amt REAL, turnover REAL, open_num INTEGER, latest REAL,
  PRIMARY KEY(trade_date, code));

CREATE TABLE IF NOT EXISTS blocks(
  trade_date TEXT, block TEXT, limit_up_num INTEGER, change_pct REAL,
  PRIMARY KEY(trade_date, block));

CREATE TABLE IF NOT EXISTS streak_ladder(
  trade_date TEXT, height INTEGER, names TEXT,
  PRIMARY KEY(trade_date, height));

CREATE TABLE IF NOT EXISTS quotes(
  trade_date TEXT, code TEXT, name TEXT, close REAL, pct REAL,
  turnover REAL, amount_yi REAL, ts TEXT,
  PRIMARY KEY(trade_date, code));

CREATE TABLE IF NOT EXISTS predictions(
  pred_date TEXT, rank INTEGER, sector TEXT, strength INTEGER,
  logic TEXT, catalyst TEXT, time_window TEXT, tickers TEXT,
  entry TEXT, invalidate TEXT, made_at TEXT,
  PRIMARY KEY(pred_date, rank));

CREATE TABLE IF NOT EXISTS avoid(
  pred_date TEXT, sector TEXT, reason TEXT,
  PRIMARY KEY(pred_date, sector));

CREATE TABLE IF NOT EXISTS reviews(
  trade_date TEXT, sector TEXT, predicted_rank INTEGER, measured_pct REAL,
  red_ratio TEXT, limit_up_cnt INTEGER, verdict TEXT, note TEXT,
  created_at TEXT,
  PRIMARY KEY(trade_date, sector));

CREATE TABLE IF NOT EXISTS avoid_reviews(
  trade_date TEXT, sector TEXT, measured_pct REAL, verdict TEXT, note TEXT,
  created_at TEXT,
  PRIMARY KEY(trade_date, sector));

CREATE TABLE IF NOT EXISTS sector_proxy(
  kw TEXT, code TEXT, name TEXT, PRIMARY KEY(kw, code));

CREATE TABLE IF NOT EXISTS overnight(
  trade_date TEXT, key TEXT, value TEXT,
  PRIMARY KEY(trade_date, key));

CREATE TABLE IF NOT EXISTS news(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trade_date TEXT, src TEXT, kw TEXT, ts TEXT, title TEXT,
  UNIQUE(trade_date, title));
"""


def db():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    con = sqlite3.connect(DB_PATH)
    con.row_factory = sqlite3.Row
    return con


def now_str():
    return datetime.now(CST).strftime("%Y-%m-%d %H:%M:%S")


# ---------------------------------------------------------------- calendar
def fetch_cal(month):
    url = ("https://www.szse.cn/api/report/exchange/onepersistenthour/monthList"
           f"?month={month}&random=0.123")
    d = jload(http(url, referer="https://www.szse.cn/"))
    out = []
    for x in d.get("data") or []:
        out.append((x["jyrq"].replace("-", ""), int(x["jybz"])))
    return out


def sync_cal(con, months):
    ts = now_str()
    n = 0
    for m in months:
        for d, f in fetch_cal(m):
            con.execute("INSERT OR REPLACE INTO trade_days VALUES(?,?,?)", (d, f, ts))
            n += 1
    con.commit()
    return n


def ensure_cal(con, around):
    """确保 around 前后两个月已入库"""
    dt = datetime.strptime(around, "%Y%m%d")
    months = []
    for delta in (-1, 0, 1):
        y, m = dt.year, dt.month + delta
        while m <= 0:
            m += 12
            y -= 1
        while m > 12:
            m -= 12
            y += 1
        months.append(f"{y:04d}-{m:02d}")
    have = set()
    for mo in months:
        tag = mo.replace("-", "")
        row = con.execute("SELECT COUNT(*) c FROM trade_days WHERE trade_date LIKE ?",
                          (tag + "%",)).fetchone()
        if row["c"] < 20:
            sync_cal(con, [mo])
        have.add(mo)


def prev_trade_date(con, date):
    ensure_cal(con, date)
    r = con.execute("SELECT MAX(trade_date) d FROM trade_days WHERE is_trading=1 AND trade_date<?",
                    (date,)).fetchone()
    return r["d"] if r else None


def is_trading_day(con, date):
    ensure_cal(con, date)
    r = con.execute("SELECT is_trading f FROM trade_days WHERE trade_date=?", (date,)).fetchone()
    if r is None:
        return date == datetime.strptime(date, "%Y%m%d").strftime("%Y%m%d") and \
            datetime.strptime(date, "%Y%m%d").weekday() < 5
    return bool(r["f"])


def cmd_guard(a):
    con = db()
    today = a.date or datetime.now(CST).strftime("%Y%m%d")
    tr = is_trading_day(con, today)
    prev = prev_trade_date(con, today)
    print(json.dumps({"today": today, "is_trading_day": tr, "prev_trade_date": prev,
                      "db": DB_PATH, "now": now_str()}, ensure_ascii=False, indent=1))
    if not tr:
        print("SKIP_NOT_TRADING_DAY")


def cmd_cal(a):
    con = db()
    m = a.month or datetime.now(CST).strftime("%Y-%m")
    print("synced", sync_cal(con, [m]), "days for", m)


# ---------------------------------------------------------------- quotes
def tencent(codes):
    """codes: ['600026','002261'] -> list dict"""
    if not codes:
        return []
    pref = []
    for c in codes:
        c = str(c).strip()
        if len(c) != 6:
            continue
        if c[0] == "6":
            pref.append("sh" + c)
        elif c[0] in "03":
            pref.append("sz" + c)
        elif c[0] in "48":
            pref.append("bj" + c)
    out = []
    for i in range(0, len(pref), 40):
        chunk = pref[i:i + 40]
        txt = http("http://qt.gtimg.cn/q=" + ",".join(chunk), gbk=True)
        for line in txt.strip().split("\n"):
            if "~" not in line:
                continue
            f = line.split("~")
            if len(f) < 40:
                continue
            try:
                out.append({
                    "code": f[2], "name": f[1], "close": float(f[3]),
                    "pct": float(f[32]), "turnover": float(f[38] or 0),
                    "amount_yi": float(f[37] or 0) / 10000.0, "ts": f[30],
                })
            except Exception:
                continue
        time.sleep(0.3)
    return out


def parse_tickers(s):
    """'600026 中远海能,601872 招商轮船' -> [('600026','中远海能')]"""
    out = []
    for part in re.split(r"[,，;；、\s]+", str(s or "")):
        m = re.search(r"(\d{6})", part)
        if m:
            nm = re.sub(r"\d{6}", "", part).strip()
            out.append((m.group(1), nm))
    # 去重保序
    seen, res = set(), []
    for c, n in out:
        if c not in seen:
            seen.add(c)
            res.append((c, n))
    return res


PROXY_SEED = {
    "算力": [("300502", "新易盛"), ("601138", "工业富联"), ("300308", "中际旭创"), ("002281", "光迅科技")],
    "光模块": [("300502", "新易盛"), ("300308", "中际旭创"), ("002281", "光迅科技")],
    "覆铜板": [("600183", "生益科技"), ("603186", "华正新材"), ("002938", "鹏鼎控股")],
    "PCB": [("600183", "生益科技"), ("002938", "鹏鼎控股"), ("002463", "沪电股份")],
    "光伏": [("601012", "隆基绿能"), ("002129", "TCL中环"), ("300274", "阳光电源")],
    "比特币": [("002177", "御银股份"), ("300663", "科蓝软件"), ("002537", "海联金汇")],
    "黄金": [("600988", "赤峰黄金"), ("600489", "中金黄金"), ("000975", "山金国际"), ("601899", "紫金矿业")],
    "白银": [("000603", "盛达资源"), ("600547", "山东黄金"), ("000975", "山金国际")],
    "贵金属": [("600988", "赤峰黄金"), ("600489", "中金黄金"), ("601899", "紫金矿业")],
    "稀土": [("600392", "盛和资源"), ("600111", "北方稀土"), ("000831", "中国稀土")],
    "油运": [("600026", "中远海能"), ("601872", "招商轮船"), ("601975", "招商南油")],
    "油气": [("601857", "中国石油"), ("600938", "中国海油"), ("601808", "中海油服")],
    "航运": [("600026", "中远海能"), ("601872", "招商轮船"), ("601919", "中远海控")],
    "量子": [("603232", "格尔软件"), ("000555", "神州信息"), ("002268", "电科网安"),
           ("688027", "国盾量子"), ("300520", "科大国创")],
    "密码": [("603232", "格尔软件"), ("000555", "神州信息"), ("002268", "电科网安")],
    "信创": [("000555", "神州信息"), ("002268", "电科网安"), ("600570", "恒生电子")],
    "白酒": [("600809", "山西汾酒"), ("000858", "五粮液"), ("600519", "贵州茅台"), ("603369", "今世缘")],
    "啤酒": [("600600", "青岛啤酒"), ("000729", "燕京啤酒"), ("600132", "重庆啤酒")],
    "大消费": [("600887", "伊利股份"), ("601579", "会稽山"), ("603919", "金徽酒"), ("603983", "丸美生物")],
    "消费": [("600887", "伊利股份"), ("601579", "会稽山"), ("603919", "金徽酒")],
    "食品": [("600887", "伊利股份"), ("603345", "安井食品"), ("002557", "洽洽食品")],
    "烟草": [("300741", "华宝股份"), ("600356", "恒丰纸业"), ("600235", "民丰特纸")],
    "机器人": [("300946", "恒而达"), ("003005", "竞业达"), ("603040", "新坐标"), ("001306", "夏厦精密")],
    "丝杠": [("300946", "恒而达"), ("603040", "新坐标"), ("001306", "夏厦精密")],
    "脑机": [("002195", "岩山科技"), ("002173", "创新医疗"), ("002172", "澳洋健康")],
    "存储": [("300475", "香农芯创"), ("301308", "江波龙"), ("688525", "佰维存储"), ("001309", "德明利")],
    "HBM": [("300475", "香农芯创"), ("688525", "佰维存储")],
    "券商": [("600030", "中信证券"), ("601688", "华泰证券"), ("300059", "东方财富"), ("601211", "国泰海通")],
    "非银": [("600030", "中信证券"), ("601318", "中国平安"), ("601336", "新华保险")],
    "军工": [("600760", "中航沈飞"), ("600893", "航发动力"), ("002651", "利君股份")],
    "低空": [("002526", "山东矿机"), ("300034", "钢研高纳"), ("600038", "中直股份")],
    "创新药": [("600276", "恒瑞医药"), ("688180", "君实生物"), ("300759", "康龙化成")],
    "医药": [("600276", "恒瑞医药"), ("300760", "迈瑞医疗"), ("600196", "复星医药")],
    "化工": [("002226", "江南化工"), ("000545", "金浦钛业"), ("600409", "三友化工")],
    "煤炭": [("600792", "云煤能源"), ("000983", "山西焦煤"), ("601898", "中煤能源")],
    "储能": [("300274", "阳光电源"), ("300014", "亿纬锂能"), ("300750", "宁德时代")],
    "核电": [("601985", "中国核电"), ("603169", "兰石重装"), ("601611", "中国核建")],
    "固态电池": [("300750", "宁德时代"), ("002074", "国轩高科"), ("300073", "当升科技")],
}


def seed_proxy(con):
    for kw, lst in PROXY_SEED.items():
        for c, n in lst:
            con.execute("INSERT OR REPLACE INTO sector_proxy VALUES(?,?,?)", (kw, c, n))
    con.commit()


def resolve_codes(con, sector, tickers, date=None):
    """优先预测自带 tickers；其次 sector_proxy 代理股；'高位连板'特例走当日涨停池"""
    tk = parse_tickers(tickers)
    if tk:
        return [c for c, _ in tk], "tickers"
    s = str(sector or "")
    if date and ("高位" in s or ("连板" in s and "首板" not in s)):
        rows = con.execute("SELECT code FROM limit_up WHERE trade_date=? AND streak>=3 "
                           "ORDER BY seal_amt DESC LIMIT 8", (date,)).fetchall()
        if rows:
            return [r["code"] for r in rows], "ladder"
    hit = []
    for r in con.execute("SELECT kw,code FROM sector_proxy"):
        if r["kw"] and (r["kw"] in s or s in r["kw"]):
            if r["code"] not in hit:
                hit.append(r["code"])
    if not hit:
        # 逐个关键词 token 尝试
        for tok in re.split(r"[/、,，\s（）()]+", s):
            if len(tok) < 2:
                continue
            for r in con.execute("SELECT code FROM sector_proxy WHERE kw=?", (tok,)):
                if r["code"] not in hit:
                    hit.append(r["code"])
    return hit[:6], "proxy"


# ---------------------------------------------------------------- collectors
def collect_market(con, date):
    txt = http("https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/"
               f"CN_MarketData.getKLineData?symbol=sh000001&scale=240&ma=no&datalen=30",
               referer="https://finance.sina.com.cn")
    rows = jload(txt)
    idx = {r["day"].replace("-", ""): r for r in rows}
    def pct(sym):
        t = http("https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/"
                 f"CN_MarketData.getKLineData?symbol={sym}&scale=240&ma=no&datalen=30",
                 referer="https://finance.sina.com.cn")
        rs = jload(t)
        m = {r["day"].replace("-", ""): r for r in rs}
        if date not in m:
            return None, None
        i = [k for k in sorted(m)].index(date)
        if i == 0:
            return float(m[date]["close"]), None
        prev = float(sorted(m)[i - 1])
        p0 = float(m[sorted(m)[i - 1]]["close"]) if False else None
        keys = sorted(m)
        p_prev = float(m[keys[i - 1]]["close"])
        return float(m[date]["close"]), round((float(m[date]["close"]) / p_prev - 1) * 100, 2)

    sh_c, sh_p = pct("sh000001")
    cyb_c, cyb_p = pct("sz399006")
    _, sz_p = pct("sz399001")
    _, kc_p = pct("sh000688")
    q = tencent(["000001", "399001"])
    amt = sum(x["amount_yi"] for x in q) if q else None
    return {"sh_close": sh_c, "sh_pct": sh_p, "sz_pct": sz_p, "cyb_close": cyb_c,
            "cyb_pct": cyb_p, "kc50_pct": kc_p, "amount_yi": round(amt, 1) if amt else None}


def parse_streak(hd):
    """'6天5板'->5, '首板'->1. 坑: 不能取第一个数字(那是'天')"""
    s = str(hd or "")
    m = re.search(r"(\d+)\s*板", s)
    if m:
        return int(m.group(1))
    if "首板" in s:
        return 1
    m = re.search(r"(\d+)", s)
    return int(m.group(1)) if m else 1


def collect_limit_up(con, date):
    # 坑1: limit 必须 <=200，否则 status_code=-1 "limitmust be less than or equal to 200"
    # 坑2: 不带 Referer 也可能被拒，统一带上
    lst, page = [], 1
    while page <= 5:
        url = ("https://data.10jqka.com.cn/dataapi/limit_up/limit_up_pool"
               "?page=%d&limit=200&filter=HS,GEM2STAR"
               "&field=199112,10,9001,330323,330324,330325,9002,330329,133971,133970,"
               "1968584,3475914,9003,9004&order_field=330324&order_type=0&date=%s"
               % (page, date))
        d = jload(http(url, referer="https://data.10jqka.com.cn/"))
        data = d.get("data")
        chunk = data.get("info") if isinstance(data, dict) else data
        chunk = chunk or []
        lst.extend(chunk)
        if len(chunk) < 200:
            break
        page += 1
    con.execute("DELETE FROM limit_up WHERE trade_date=?", (date,))
    for x in lst:
        hd = str(x.get("high_days") or "")
        streak = parse_streak(hd)
        con.execute("INSERT OR REPLACE INTO limit_up VALUES(?,?,?,?,?,?,?,?,?,?)", (
            date, x.get("code"), x.get("name"), hd, streak,
            str(x.get("reason_type") or ""), float(x.get("order_amount") or 0),
            float(x.get("turnover_rate") or 0), int(x.get("open_num") or 0),
            float(x.get("latest") or 0)))
    return lst


def collect_blocks(con, date):
    url = f"https://data.10jqka.com.cn/dataapi/limit_up/block_top?filter=HS,GEM2STAR&date={date}"
    d = jload(http(url))
    data = d.get("data")
    lst = data if isinstance(data, list) else (data or {}).get("block_top") or []
    con.execute("DELETE FROM blocks WHERE trade_date=?", (date,))
    n = 0
    for b in lst:
        nm = b.get("name") or b.get("block_name")
        if not nm:
            continue
        try:
            ch = float(b.get("change") if b.get("change") is not None else 0)
        except Exception:
            ch = 0.0
        con.execute("INSERT OR REPLACE INTO blocks VALUES(?,?,?,?)",
                    (date, nm, int(b.get("limit_up_num") or 0), ch))
        n += 1
    return n


def collect_ladder(con, date):
    url = (f"https://data.10jqka.com.cn/dataapi/limit_up/continuous_limit_up"
           f"?filter=HS,GEM2STAR&date={date}")
    try:
        d = jload(http(url))
    except Exception as e:
        return f"ladder fail {e}"
    con.execute("DELETE FROM streak_ladder WHERE trade_date=?", (date,))
    lst = d.get("data") or []
    for g in lst:
        names = "/".join(f"{c['name']}{c.get('continue_num')}板" for c in (g.get("code_list") or [])[:12])
        con.execute("INSERT OR REPLACE INTO streak_ladder VALUES(?,?,?)",
                    (date, int(g.get("height") or 0), names))
    return len(lst)


def collect_quotes(con, date, codes):
    qs = tencent(sorted(set(codes)))
    for q in qs:
        con.execute("INSERT OR REPLACE INTO quotes VALUES(?,?,?,?,?,?,?,?)", (
            date, q["code"], q["name"], q["close"], q["pct"], q["turnover"],
            q["amount_yi"], q["ts"]))
    return qs


def pool_codes(con, date):
    """收集需要拉行情的代码：该日 predictions 的所有 tickers + 持仓池文件"""
    codes = []
    for r in con.execute("SELECT sector,tickers FROM predictions WHERE pred_date=?", (date,)):
        cs, _src = resolve_codes(con, r["sector"], r["tickers"], date)
        codes.extend(cs)
    for r in con.execute("SELECT sector FROM avoid WHERE pred_date=?", (date,)):
        cs, _src = resolve_codes(con, r["sector"], "", date)
        codes.extend(cs)
    for r in con.execute("SELECT code FROM limit_up WHERE trade_date=?", (date,)):
        if r["code"]:
            codes.append(r["code"])
    for p in ("/opt/data/data/positions.json",):
        if os.path.exists(p):
            try:
                d = json.load(open(p))
                for it in (d.get("positions") or d.get("holdings") or []):
                    c = str(it.get("code") or "")
                    if re.fullmatch(r"\d{6}", c):
                        codes.append(c)
            except Exception:
                pass
    return codes


def cmd_collect(a):
    con = db()
    today = a.date or datetime.now(CST).strftime("%Y%m%d")
    date = a.date or prev_trade_date(con, today)
    print(f"[collect] target={date}")
    mk = collect_market(con, date)
    lu = collect_limit_up(con, date)
    nb = collect_blocks(con, date)
    nl = collect_ladder(con, date)
    fb = sum(1 for x in lu if str(x.get("high_days") or "") in ("首板", ""))
    cont = len(lu) - fb
    mx = max([parse_streak(x.get("high_days")) for x in lu] or [0])
    once = sum(1 for x in lu if int(x.get("open_num") or 0) == 0)
    opened = len(lu) - once
    rate = round(once / len(lu), 4) if lu else None
    con.execute("INSERT OR REPLACE INTO market VALUES(" + ",".join("?"*16) + ")", (
        date, mk["sh_close"], mk["sh_pct"], mk["sz_pct"], mk["cyb_close"], mk["cyb_pct"],
        mk["kc50_pct"], mk["amount_yi"], len(lu), fb, cont, mx, once, opened, rate,
        now_str()))
    codes = pool_codes(con, date)
    qs = collect_quotes(con, date, codes) if codes else []
    con.commit()
    # 隔夜外盘 + 新闻 记在「今天」（今天开盘要用的素材），不是上一交易日
    ov, nn = {}, 0
    try:
        ov = collect_overnight(con, today)
    except Exception as e:
        ov = {"_error": str(e)[:80]}
    try:
        nn = collect_news(con, today, pages=3)
    except Exception as e:
        nn = -1
    con.commit()
    print(json.dumps({"市场": mk, "涨停": len(lu), "首板": fb, "连板": cont,
                      "最高连板": mx, "一手封住": once, "曾开板": opened,
                      "板块数": nb, "梯队高度数": nl, "行情条数": len(qs),
                      "隔夜外盘": ov, "新增新闻": nn},
                     ensure_ascii=False, indent=1))


# ---------------------------------------------------------------- review
def keyword_hits(con, date, kws):
    rows = con.execute("SELECT reason FROM limit_up WHERE trade_date=?", (date,)).fetchall()
    n = 0
    for r in rows:
        if any(k and k in (r["reason"] or "") for k in kws):
            n += 1
    return n


def sector_actual(con, date, sector, tickers):
    """按 tickers 计算板块实测：均涨、红盘比、涨停命中数"""
    codes, src = resolve_codes(con, sector, tickers, date)
    if not codes:
        return None
    ph = ",".join("?" * len(codes))
    rows = con.execute(f"SELECT code,name,pct FROM quotes WHERE trade_date=? AND code IN ({ph})",
                       [date] + codes).fetchall()
    if not rows:
        return None
    pcts = [r["pct"] for r in rows]
    mean = round(sum(pcts) / len(pcts), 2)
    red = sum(1 for p in pcts if p > 0)
    lu = con.execute(f"SELECT code,name FROM limit_up WHERE trade_date=? AND code IN ({ph})",
                     [date] + codes).fetchall()
    return {"mean": mean, "red": f"{red}/{len(pcts)}", "lu_cnt": len(lu),
            "lu_names": [r["name"] for r in lu], "codes_n": len(codes),
            "got": len(rows), "code_src": src,
            "detail": [f"{r['name']}{r['pct']:+.2f}%" for r in rows]}


def verdict_for(pred, act):
    if act is None:
        return "未验证", "无行情数据"
    mp, lu = act["mean"], act["lu_cnt"]
    if lu >= 1 and mp >= 1:
        return "证实", f"均涨{mp}%、{lu}只涨停"
    if mp >= 1:
        return "证实", f"均涨{mp}%、无涨停"
    if mp >= 0 and lu >= 1:
        return "部分证实·结构分化", f"有{lu}只涨停但均涨仅{mp}%"
    if 0 <= mp < 1:
        return "部分证实·偏弱", f"均涨{mp}%、无涨停"
    if mp < 0 and lu >= 1:
        return "部分证实·结构分化", f"有{lu}只涨停但板块均跌{mp}%"
    return "证伪", f"均跌{abs(mp)}%"


def verdict_for_avoid(act):
    if act is None:
        return "未验证", "无行情数据"
    mp = act["mean"]
    if mp >= 1:
        return "证伪·回避错了", f"该方向涨{mp}%"
    if mp > 0:
        return "部分证伪", f"小幅上涨{mp}%"
    return "证实·避对", f"跌{abs(mp)}%"


def cmd_review(a):
    con = db()
    today = a.date or datetime.now(CST).strftime("%Y%m%d")
    date = a.date or prev_trade_date(con, today)
    preds = con.execute("SELECT * FROM predictions WHERE pred_date=? ORDER BY rank", (date,)).fetchall()
    if not preds:
        print(f"[review] {date} 无预测记录，跳过")
        return
    out = {"trade_date": date, "predicted_at": preds[0]["made_at"], "items": []}
    for p in preds:
        act = sector_actual(con, date, p["sector"], p["tickers"])
        v, note = verdict_for(p, act)
        con.execute("INSERT OR REPLACE INTO reviews VALUES(?,?,?,?,?,?,?,?,?)", (
            date, p["sector"], p["rank"], act["mean"] if act else None,
            act["red"] if act else None, act["lu_cnt"] if act else None,
            v, note, now_str()))
        out["items"].append({"rank": p["rank"], "sector": p["sector"],
                             "measured": act, "verdict": v, "note": note})
    # avoid
    out["avoid"] = []
    for r in con.execute("SELECT * FROM avoid WHERE pred_date=?", (date,)):
        act = sector_actual(con, date, r["sector"], "")
        v, note = verdict_for_avoid(act)
        con.execute("INSERT OR REPLACE INTO avoid_reviews VALUES(?,?,?,?,?,?)", (
            date, r["sector"], act["mean"] if act else None, v, note, now_str()))
        out["avoid"].append({"sector": r["sector"], "measured": act, "verdict": v, "note": note})
    # 漏判：当日涨停 reason 里高频关键词，且不在已预测/已回避名单
    listed = " ".join([p["sector"] for p in preds] + [r["sector"] for r in con.execute(
        "SELECT sector FROM avoid WHERE pred_date=?", (date,))])
    kws = ["机器人", "丝杠", "大消费", "白酒", "啤酒", "食品", "零售", "烟草", "卷烟",
           "脑机", "量子", "密码", "信创", "算力", "存储", "液冷", "稀土", "黄金",
           "煤炭", "油气", "航运", "军工", "创新药", "医药", "光伏", "固态电池",
           "核电", "商业航天", "AI应用", "并购", "国企改革", "华为"]
    missed = []
    for k in kws:
        n = keyword_hits(con, date, [k])
        if n >= 3 and k not in listed:
            missed.append((k, n))
    missed.sort(key=lambda x: -x[1])
    out["missed_candidates"] = [{"kw": k, "limit_up_cnt": n} for k, n in missed[:8]]
    con.commit()
    print(json.dumps(out, ensure_ascii=False, indent=1))


# ---------------------------------------------------------------- overnight + news
def collect_overnight(con, date):
    items = [("纳指", "gb_ixic"), ("道指", "gb_dji"), ("标普", "gb_spx"),
             ("NY黄金", "hf_GC"), ("NY白银", "hf_SI"), ("WTI", "hf_CL"),
             ("布油", "hf_OIL"), ("A50期货", "hf_CHA50CFD")]
    id2label = {v: k for k, v in items}
    sym = ",".join(k for _, k in items)
    txt = http("https://hq.sinajs.cn/list=" + sym, gbk=True,
               referer="https://finance.sina.com.cn")
    got = {}
    for line in txt.strip().split("\n"):
        m = re.match(r'var hq_str_(\w+)="(.*)";?', line.strip())
        if not m:
            continue
        k, body = m.group(1), m.group(2)
        fld = body.split(",")
        label = id2label.get(k)
        if not label or len(fld) < 3:
            continue
        try:
            if k.startswith("gb_"):
                # 美股: 0名称 1现价 2涨跌幅% 4涨跌额 26昨收
                got[label] = {"last": round(float(fld[1]), 2),
                              "pct": round(float(fld[2]), 2),
                              "prev": float(fld[26]) if len(fld) > 26 and fld[26] else None,
                              "ts": fld[3] if len(fld) > 3 else ""}
            else:
                # 外盘期货/CFD: 0现价 4最高 5最低 6时间 7昨收
                last = float(fld[0])
                prev = float(fld[7]) if fld[7] else 0.0
                got[label] = {"last": round(last, 3),
                              "pct": round((last / prev - 1) * 100, 2) if prev else None,
                              "prev": prev, "ts": fld[6] if len(fld) > 6 else ""}
        except Exception:
            pass
    for k, v in got.items():
        con.execute("INSERT OR REPLACE INTO overnight VALUES(?,?,?)",
                    (date, k, json.dumps(v, ensure_ascii=False)))
    return got


# ---------------------------------------------------------------- 新闻：多源 + 板块热度
# 新闻 ↔ 板块 的映射全靠这张表。要跟踪新热点先加词，别指望模型自己联想。
SECTOR_KW = {
    "半导体/存储": ["存储芯片", "存储涨价", "DRAM", "NAND", "闪存", "晶圆", "半导", "芯片", "光刻",
                "封测", "HBM", "制程", "刻蚀", "光刻胶", "碳化硅", "先进封装"],
    "算力/液冷/IDC": ["算力", "液冷", "数据中心", "IDC", "智算", "服务器", "英伟达", "GPU",
                  "国产算力", "超算", "散热", "算力租赁"],
    "光模块/CPO": ["光模块", "CPO", "硅光", "光通信", "800G", "1.6T", "光纤"],
    "量子科技": ["量子", "抗量子", "量子计算", "量子通信", "量子密钥"],
    "机器人/人形": ["机器人", "人形", "灵巧手", "减速器", "丝杠", "具身智能", "宇树", "Optimus"],
    "商业航天/卫星": ["商业航天", "卫星", "火箭", "星链", "低轨", "发射", "航天"],
    "低空经济": ["低空", "eVTOL", "无人机", "通航", "飞行汽车"],
    "固态电池/锂电": ["固态电池", "锂电", "电解液", "正极", "负极", "隔膜", "钠离子", "储能电池", "宁德"],
    "稀土/小金属": ["稀土", "永磁", "镨钕", "钨", "锑", "锗", "镓", "小金属", "出口管制"],
    "黄金白银/贵金属": ["黄金", "白银", "金价", "银价", "贵金属", "现货金", "COMEX", "降息预期"],
    "铜铝/工业金属": ["铜价", "电解铜", "铝价", "电解铝", "氧化铝", "有色", "铜矿", "冶炼"],
    "油气/油运": ["原油", "油价", "布油", "WTI", "油运", "VLCC", "天然气", "LNG", "OPEC", "页岩油"],
    "军工": ["军工", "国防", "导弹", "军贸", "航母", "战机", "军费", "地缘"],
    "创新药/医药": ["创新药", "医药", "CXO", "临床", "医保", "生物医药", "减肥药", "GLP-1", "疫苗", "BD交易"],
    "白酒/消费": ["白酒", "消费", "免税", "餐饮", "零售", "以旧换新", "社零", "内需"],
    "电力/核电/核聚变": ["核电", "核聚变", "可控核聚变", "电力", "电网", "特高压", "虚拟电厂", "电价", "绿电"],
    "光伏/风电": ["光伏", "硅料", "组件", "风电", "海上风电", "逆变器", "反内卷", "多晶硅"],
    "汽车/智驾": ["汽车", "智能驾驶", "智驾", "整车", "车企", "小米汽车", "华为车", "自动驾驶", "Robotaxi"],
    "数据要素/网络安全": ["数据要素", "数据确权", "网络安全", "信创", "国产软件", "操作系统", "鸿蒙", "密码"],
    "国企改革/并购重组": ["国企改革", "央企", "并购重组", "资产注入", "借壳", "重组", "市值管理"],
    "券商/金融": ["券商", "证券", "银行", "保险", "降准", "降息", "MLF", "LPR", "流动性"],
    "房地产/基建": ["房地产", "楼市", "地产", "基建", "专项债", "城中村", "收储"],
    "消费电子/AI硬件": ["消费电子", "AI眼镜", "折叠屏", "苹果", "华为新品", "MR", "AR", "PCB", "可穿戴"],
    "化工/周期": ["化工", "纯碱", "磷矿", "氟化工", "钛白粉", "涨价函", "染料", "MDI"],
    "煤炭/钢铁": ["煤炭", "动力煤", "焦煤", "钢铁", "螺纹钢", "铁矿石"],
    "农业/种业": ["农业", "种业", "转基因", "猪价", "生猪", "粮食"],
    "传媒/游戏/AI应用": ["游戏", "传媒", "影视", "短剧", "AI应用", "版权", "IP授权"],
    "脑机接口": ["脑机"],
}

# 例行公告/事务性新闻：不是板块催化，会把热度榜污染成"公告榜"
NOISE_KW = ["解除限售", "限售股", "回购", "减持", "增持计划", "质押", "股权激励",
            "董事会", "股东大会", "理财", "辞职", "聘任", "更名", "诉讼", "仲裁",
            "担保", "延期", "停牌", "复牌", "分红", "业绩说明会", "投资者关系",
            "调研活动", "进展公告", "澄清"]


def _is_noise(title):
    return any(k in (title or "") for k in NOISE_KW)


def _parse_ts(ts, now):
    """'MM-DD HH:MM' 或 'YYYY-MM-DD HH:MM:SS' → datetime(CST)。"""
    try:
        s = (ts or "").strip()
        if re.match(r"^\d{4}-", s):
            return datetime.strptime(s[:16], "%Y-%m-%d %H:%M").replace(tzinfo=CST)
        mo, dy = int(s[0:2]), int(s[3:5])
        hh, mi = int(s[6:8]), int(s[9:11])
        dt = datetime(now.year, mo, dy, hh, mi, tzinfo=CST)
        if dt > now + timedelta(days=1):
            dt = datetime(now.year - 1, mo, dy, hh, mi, tzinfo=CST)
        return dt
    except Exception:
        return None


def _ins_news(con, date, src, ts, title, extra=""):
    if not title:
        return 0
    try:
        con.execute("INSERT OR IGNORE INTO news(trade_date,src,kw,ts,title) VALUES(?,?,?,?,?)",
                    (date, src, extra[:180], ts, title[:200]))
        return 1
    except Exception:
        return 0


def news_window_hours(con, date):
    """新闻窗口 = 上一交易日 15:00 → 现在。周一/节后自动拉长（周末新闻不能漏）。"""
    now = datetime.now(CST)
    try:
        row = con.execute("SELECT MAX(trade_date) d FROM trade_days WHERE trade_date<?",
                          (date,)).fetchone()
        prev = row["d"] if row else None
    except Exception:
        prev = None
    if prev:
        try:
            base = datetime.strptime(prev, "%Y%m%d").replace(hour=15, tzinfo=CST)
            h = (now - base).total_seconds() / 3600 + 0.5
            return max(12.0, min(h, 96.0))
        except Exception:
            pass
    return 20.0


def collect_news(con, date, pages=3, hours=None):
    """新浪7x24 + 东财快讯，只抓「近 hours 小时」（= 上一交易日收盘后至今晨），供今日排序用。"""
    now = datetime.now(CST)
    if not hours:
        hours = news_window_hours(con, date)
    cutoff = now - timedelta(hours=hours)
    n = 0
    # 1) 新浪 7x24：宏观/政策/外盘快
    if hours > 30:
        pages = max(pages, 10)
    for p in range(1, pages + 1):
        url = ("https://zhibo.sina.com.cn/api/zhibo/feed?page=%d&page_size=50"
               "&zhibo_id=152&tag_id=0&dire=f&dpc=1" % p)
        try:
            d = jload(http(url, referer="https://finance.sina.com.cn"))
            lst = (d.get("result", {}).get("data", {}) or {}).get("feed", {}).get("list") or []
        except Exception:
            break
        for x in lst:
            t = re.sub("<[^>]+>", "", x.get("rich_text") or x.get("content") or "").strip()
            ct = x.get("create_time") or ""
            ts = ct[5:16] if re.match(r"^\d{4}-", ct) else ct
            n += _ins_news(con, date, "sina7x24", ts, t)
        time.sleep(0.4)
    # 2) 东财快讯：A股公告/研报/盘前解读更全，翻页到 cutoff 为止
    em_pages = 8 if hours <= 24 else 20
    for p in range(1, em_pages + 1):
        url = ("https://newsapi.eastmoney.com/kuaixun/v1/getlist_102_ajaxResult_100_%d_.html" % p)
        try:
            txt = http(url, referer="https://finance.eastmoney.com/")  # 东财是 UTF-8，别用 gbk
            m = re.search(r"var ajaxResult=(\{.*\})", txt, re.S)
            d = jload(m.group(1)) if m else {}
            lst = d.get("LivesList") or []
        except Exception:
            break
        if not lst:
            break
        too_old = 0
        for x in lst:
            show = (x.get("showtime") or "").replace("T", " ")
            title = re.sub("<[^>]+>", "", x.get("title") or "").strip()
            digest = re.sub("<[^>]+>", "", x.get("digest") or "").strip()
            dt = _parse_ts(show, now)
            if dt and dt < cutoff:
                too_old += 1
                continue
            ts = show[5:16] if re.match(r"^\d{4}-", show) else show
            n += _ins_news(con, date, "em_kuaixun", ts, title, digest)
        if too_old == len(lst):
            break
        time.sleep(0.3)
    con.commit()
    return n


def _classify(title, extra=""):
    """→ (sector, hits, in_title)；无命中返回 (None,0,False)。"""
    text = (title or "") + " " + (extra or "")
    best, hits, in_title = None, 0, False
    for sec, kws in SECTOR_KW.items():
        k = sum(1 for wd in kws if wd in text)
        if k > hits:
            best, hits = sec, k
            in_title = any(wd in title for wd in kws)
    return best, hits, in_title


def _recent_news(con, date, hours):
    """近 hours 小时、非例行公告的新闻，按时间倒序 → [(dt, row)]。"""
    now = datetime.now(CST)
    rows = []
    for r in con.execute("SELECT ts,title,kw,src FROM news WHERE trade_date=?", (date,)):
        title = r["title"] or ""
        if _is_noise(title):
            continue
        dt = _parse_ts(r["ts"], now)
        if not dt or (now - dt).total_seconds() / 3600 > hours:
            continue
        rows.append((dt, dict(r)))
    rows.sort(key=lambda x: x[0], reverse=True)
    return rows


def _dedupe(items, key_title):
    """同一板块里反复播报同一条消息（如现货黄金连发5条）只留一条。"""
    kept = []
    for it in items:
        t = re.sub(r"[\d\s%.,，。、：:！!？?\-—()（）]", "", key_title(it))
        dup = False
        for k in kept:
            kt = re.sub(r"[\d\s%.,，。、：:！!？?\-—()（）]", "", key_title(k))
            if t and kt and (t[:12] == kt[:12] or difflib.SequenceMatcher(None, t, kt).ratio() > 0.7):
                dup = True
                break
        if not dup:
            kept.append(it)
    return kept


def news_heat(con, date, top=12, hours=None):
    """当日新闻按板块聚类打分：近4h×1.0 / 4~10h×0.7 / 更早×0.45；标题命中权重翻倍。
    这是「今天有什么新故事」的线索，不是排序依据——必须回查涨停/板块数据再用。"""
    now = datetime.now(CST)
    rows = _recent_news(con, date, hours or news_window_hours(con, date))
    by_sec = {}
    for dt, r in rows:
        sec, hits, in_title = _classify(r["title"], r["kw"])
        if not sec:
            continue
        by_sec.setdefault(sec, []).append((dt, r, hits, in_title))
    out = []
    for sec, items in by_sec.items():
        items = _dedupe(items, lambda x: x[1]["title"])
        score, tn = 0.0, 0
        for dt, r, hits, in_title in items:
            age = (now - dt).total_seconds() / 3600
            w = 1.0 if age <= 4 else (0.7 if age <= 10 else 0.45)
            score += w * ((2.0 if in_title else 1.0) + 0.5 * (hits - 1))
            tn += 1 if in_title else 0
        out.append({"sector": sec, "score": round(score, 1), "n": len(items),
                    "title_n": tn,
                    "samples": [{"ts": r["ts"], "title": r["title"][:90]}
                                for dt, r, _, _ in items[:4]]})
    out.sort(key=lambda x: -x["score"])
    return out[:top]


def news_tagged(con, date, hours=None, limit=60):
    """近 hours 小时「标题命中板块关键词」的新闻，按时间倒序（同板块同消息去重）。
    排今日顺序时先读这个：它回答「今早到底有什么新故事」。"""
    hours = hours or min(news_window_hours(con, date), 14)
    out, seen = [], {}
    for dt, r in _recent_news(con, date, hours):
        sec, hits, in_title = _classify(r["title"])
        if not sec:
            continue
        seen.setdefault(sec, [])
        cand = {"ts": r["ts"], "sector": sec, "title": r["title"][:110]}
        if _dedupe(seen[sec] + [cand], lambda x: x["title"])[-1] is not cand:
            continue
        seen[sec].append(cand)
        out.append(cand)
        if len(out) >= limit:
            break
    return out


# ---------------------------------------------------------------- 重大新闻（不按板块过滤）
# 2026-12-16 用户质问：推送里"缺少最新重大新闻"。
# news_tagged 只保留"标题命中 SECTOR_KW 板块词"的新闻 → 美联储暗示加息、纳指年内转跌、
# 英伟达腰斩这类宏观/海外硬新闻全被过滤。news_major 不做板块过滤，按
# 重要性(宏观>海外>产业) × 硬信号 × 新鲜度 打分，单独出一份"今日重大消息"清单。
MAJOR_KW = [
    (3.0, "宏观/政策", ["美联储", "议息", "加息", "降息", "缩表", "非农", "CPI", "PCE", "GDP", "PMI",
                     "政治局", "国常会", "中央经济工作会议", "证监会", "发改委", "工信部",
                     "关税", "制裁", "出口管制", "暂停出口", "立案", "稳市", "降准", "LPR", "MLF",
                     "十五五", "反内卷", "国务院常务"]),
    (2.4, "海外/外盘", ["美股收盘", "美股", "纳指", "道指", "标普", "欧股", "日经", "港股",
                     "英伟达", "台积电", "特斯拉", "苹果", "微软", "OpenAI", "Anthropic",
                     "谷歌", "美光", "ASML", "博通", "甲骨文", "三星"]),
    (1.9, "产业/事件", ["集采", "中标", "大单", "订单", "涨价", "提价", "发布会", "量产", "投产",
                     "突破", "首发", "获批", "禁令", "停产", "重组", "收购", "并购",
                     "战略合作", "签约"]),
]
MAJOR_HITS = ["涨超", "跌超", "大涨", "大跌", "腰斩", "创年内新高", "创年内新低", "历史新高",
              "历史新低", "涨停", "跌停", "暴雷", "首次", "加息", "降息", "暂停", "立案", "禁令",
              "中标", "签署", "达成", "通过", "否决", "停火", "发布", "涨价", "提价", "集采",
              "投产", "量产"]
REPORT_KW = ["年度展望", "年度策略", "投资策略", "维持看好", "维持对", "首次覆盖", "评级", "目标价",
             "点评", "周报", "月报", "晨会", "年度投资", "展望："]
DAMPEN_KW = ["泽连斯基", "普京", "选举", "G20", "会见", "会谈", "峰会", "访华", "通话", "祝贺"]


def news_major(con, date, hours=None, limit=12):
    """窗口内「重大消息」清单（宏观/政策 > 海外/外盘 > 产业事件），不过滤板块。
    研报体和外交寒暄降权；有硬数字/涨跌/加息/立案/中标等硬信号的加权。
    回答：今天早上真正的大事是什么。"""
    now = datetime.now(CST)
    rows = _recent_news(con, date, hours or news_window_hours(con, date))
    scored, out, kept = [], [], []
    for dt, r in rows:
        t = r["title"] or ""
        best, tag, words = 0.0, None, []
        for w, tg, kws in MAJOR_KW:
            hit = [k for k in kws if k in t]
            if hit and w > best:
                best, tag, words = w, tg, hit
        hard = sum(1 for k in MAJOR_HITS if k in t)
        if re.search(r"\d+(\.\d+)?%|\d+亿|\d+万", t):
            hard += 1
        if not tag and hard == 0:
            continue
        w = best or 1.3
        w += 0.55 * min(hard, 3)
        if any(k in t for k in REPORT_KW):
            w *= 0.5
        if any(k in t for k in DAMPEN_KW):
            w *= 0.6
        if hard == 0:
            w *= 0.55
        age = (now - dt).total_seconds() / 3600
        fresh = 1.0 if age <= 4 else (0.8 if age <= 10 else 0.55)
        scored.append((round(w * fresh, 2), t, r, tag or "异动", words))
    scored.sort(key=lambda x: -x[0])
    for w, t, r, tag, words in scored:
        cand = {"ts": r["ts"], "title": t[:120], "tag": tag,
                "kw": ",".join(words[:3]), "score": w}
        if _dedupe(kept + [cand], lambda x: x["title"])[-1] is not cand:
            continue
        kept.append(cand)
        out.append(cand)
        if len(out) >= limit:
            break
    return out


def cmd_report(a):
    con = db()
    today = a.date or datetime.now(CST).strftime("%Y%m%d")
    D = prev_trade_date(con, today) if not a.date else a.date
    mk = con.execute("SELECT * FROM market WHERE trade_date=?", (D,)).fetchone()
    if not mk:
        print(json.dumps({"error": f"{D} 无市场数据，先跑 collect"}, ensure_ascii=False))
        return
    ov = {r["key"]: json.loads(r["value"]) for r in con.execute(
        "SELECT * FROM overnight WHERE trade_date=?", (today,))}
    if not ov:
        ov = {r["key"]: json.loads(r["value"]) for r in con.execute(
            "SELECT * FROM overnight WHERE trade_date=?", (D,))}
    blocks = [dict(r) for r in con.execute(
        "SELECT block,limit_up_num,change_pct FROM blocks WHERE trade_date=? "
        "ORDER BY limit_up_num DESC LIMIT 15", (D,))]
    ladder = [dict(r) for r in con.execute(
        "SELECT height,names FROM streak_ladder WHERE trade_date=? ORDER BY height DESC", (D,))]
    top = [dict(r) for r in con.execute(
        "SELECT name,high_days,reason,seal_amt,turnover FROM limit_up WHERE trade_date=? "
        "ORDER BY seal_amt DESC LIMIT 12", (D,))]
    news = [dict(r) for r in con.execute(
        "SELECT ts,src,title FROM news WHERE trade_date=? ORDER BY id DESC LIMIT 150", (today,))]
    if not news:
        news = [dict(r) for r in con.execute(
            "SELECT ts,src,title FROM news WHERE trade_date=? ORDER BY id DESC LIMIT 150", (D,))]
    heat = news_heat(con, today) if news else []
    tagged = news_tagged(con, today) if news else []
    major = news_major(con, today) if news else []
    prev_preds = [dict(r) for r in con.execute(
        "SELECT * FROM predictions WHERE pred_date=? ORDER BY rank", (D,))]
    rev = [dict(r) for r in con.execute("SELECT * FROM reviews WHERE trade_date=?", (D,))]
    print(json.dumps({"target_day": today, "data_day": D, "market": dict(mk),
                      "overnight": ov, "blocks_top": blocks, "ladder": ladder,
                      "seal_top": top, "news_heat": heat, "news_tagged": tagged, "news_major": major, "news": news,
                      "prev_predictions": prev_preds, "prev_reviews": rev},
                     ensure_ascii=False, indent=1))


def cmd_save_predict(a):
    con = db()
    f = json.load(open(a.file))
    date = a.date or f.get("pred_date")
    made = now_str()
    con.execute("DELETE FROM predictions WHERE pred_date=?", (date,))
    con.execute("DELETE FROM avoid WHERE pred_date=?", (date,))
    for i, p in enumerate(f.get("predictions") or [], 1):
        tk = p.get("tickers")
        if isinstance(tk, list):
            tk = ",".join(str(x) for x in tk)
        con.execute("INSERT INTO predictions VALUES(?,?,?,?,?,?,?,?,?,?,?)", (
            date, int(p.get("rank") or i), p.get("sector"), int(p.get("strength") or 3),
            p.get("logic", ""), p.get("catalyst", ""), p.get("time_window", ""),
            tk or "", p.get("entry", ""), p.get("invalidate", ""), made))
    for x in (f.get("avoid") or []):
        if isinstance(x, dict):
            con.execute("INSERT OR REPLACE INTO avoid VALUES(?,?,?)",
                        (date, x.get("sector"), x.get("reason", "")))
        else:
            con.execute("INSERT OR REPLACE INTO avoid VALUES(?,?,?)", (date, str(x), ""))
    con.commit()
    print(f"[save-predict] {date} 写入 {len(f.get('predictions') or [])} 条预测 / "
          f"{len(f.get('avoid') or [])} 条回避")


def cmd_stats(a):
    con = db()
    rows = con.execute("SELECT * FROM reviews ORDER BY trade_date DESC LIMIT ?", (a.n,)).fetchall()
    if not rows:
        print("暂无复盘记录")
        return
    tot = len(rows)
    hit = sum(1 for r in rows if r["verdict"] == "证实")
    part = sum(1 for r in rows if (r["verdict"] or "").startswith("部分证实"))
    bad = sum(1 for r in rows if r["verdict"] == "证伪")
    unk = tot - hit - part - bad
    ar = con.execute("SELECT * FROM avoid_reviews ORDER BY trade_date DESC LIMIT ?", (a.n,)).fetchall()
    ahit = sum(1 for r in ar if (r["verdict"] or "").startswith("证实"))
    abad = sum(1 for r in ar if "证伪" in (r["verdict"] or ""))
    print(f"预测复盘 {tot} 条：证实 {hit}、部分证实 {part}、证伪 {bad}、未验证 {unk} "
          f"→ 命中率 {(hit + 0.5 * part) / tot * 100:.1f}%")
    print(f"回避复盘 {len(ar)} 条：避对 {ahit}、避错 {abad}")
    by = {}
    for r in rows:
        k = r["sector"]
        by.setdefault(k, [0, 0])
        by[k][0] += 1
        if r["verdict"] == "证实":
            by[k][1] += 1
        elif (r["verdict"] or "").startswith("部分证实"):
            by[k][1] += 0.5
    for k, (n, h) in sorted(by.items(), key=lambda x: -x[1][0])[:15]:
        print(f"  {k:18s} {int(n)}次 命中{h:>4.1f} ({h / n * 100:.0f}%)")
    print("\n最近 8 条明细：")
    for r in rows[:8]:
        print(f"  {r['trade_date']} {r['sector']:14s} 实测{r['measured_pct']}% "
              f"红{r['red_ratio']} 涨停{r['limit_up_cnt']} → {r['verdict']}")


def cmd_show(a):
    con = db()
    D = a.date
    for t in ("market", "blocks", "streak_ladder", "predictions", "avoid", "reviews", "avoid_reviews"):
        rows = con.execute(f"SELECT * FROM {t} WHERE trade_date=?", (D,)).fetchall() \
            if t not in ("predictions", "avoid") else \
            con.execute(f"SELECT * FROM {t} WHERE pred_date=?", (D,)).fetchall()
        print(f"\n== {t} ({len(rows)})")
        for r in rows[:20]:
            print("  " + json.dumps(dict(r), ensure_ascii=False)[:220])


def cmd_import_weekly(a):
    con = db()
    for path in a.file.split(","):
        d = json.load(open(path))
        rng = d.get("range") or {}
        date = rng.get("start")
        made = d.get("generated_at", "")
        n = 0
        for p in d.get("predictions") or []:
            tk = p.get("名单") or p.get("tickers") or []
            if isinstance(tk, list):
                tk = ",".join(str(x) for x in tk)
            con.execute("INSERT OR REPLACE INTO predictions VALUES(?,?,?,?,?,?,?,?,?,?,?)", (
                date, int(p.get("rank") or n + 1), p.get("板块") or p.get("sector"),
                int(p.get("强度") or 3), p.get("逻辑", ""), p.get("催化", ""),
                p.get("时间窗口", ""), tk, p.get("参与方式", ""), p.get("证伪条件", ""), made))
            n += 1
        for x in d.get("avoid") or []:
            if isinstance(x, dict):
                con.execute("INSERT OR REPLACE INTO avoid VALUES(?,?,?)",
                            (date, x.get("板块"), x.get("理由", "")))
            else:
                con.execute("INSERT OR REPLACE INTO avoid VALUES(?,?,?)", (date, str(x), ""))
        con.commit()
        print(f"[import] {path} -> {date} {n} 条预测")


def cmd_init(a):
    con = db()
    con.executescript(SCHEMA)
    con.commit()
    seed_proxy(con)
    print("db ready:", DB_PATH)


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name in ("init", "guard", "cal", "collect", "review", "report", "stats", "show"):
        p = sub.add_parser(name)
        p.add_argument("--date")
        p.add_argument("--month")
        p.add_argument("--n", type=int, default=20)
    p = sub.add_parser("save-predict")
    p.add_argument("--date", required=True)
    p.add_argument("--file", required=True)
    p = sub.add_parser("import-weekly")
    p.add_argument("--file", required=True)
    a = ap.parse_args()
    {"init": cmd_init, "guard": cmd_guard, "cal": cmd_cal, "collect": cmd_collect,
     "review": cmd_review, "report": cmd_report, "save-predict": cmd_save_predict,
     "stats": cmd_stats, "show": cmd_show, "import-weekly": cmd_import_weekly}[a.cmd](a)


if __name__ == "__main__":
    main()
