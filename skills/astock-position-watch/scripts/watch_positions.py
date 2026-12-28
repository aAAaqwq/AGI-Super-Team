#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
持仓盯盘监控 — 持仓/观察名单全部从 positions.json 读取（见 templates/positions.json）
阈值全部按当日真实行情动态计算（昨高/昨低/MA/成本/涨跌停），不会过期。
同一档位每天只提醒一次（state 文件去重），无新信号则静默，适合 no_agent cron。

规则写法: (op, level_spec, msg)  op = ">=" 或 "<="
level_spec 可用: cost / prev_high / prev_low / today_high / today_low /
                ma5 / ma10 / ma20 / ma60 / limit_up / limit_down / 具体数字
msg 里 {v} 会被替换成实际价位。
"""
import json
import urllib.request, json, sys, os
from datetime import datetime, timezone, timedelta

BJ = timezone(timedelta(hours=8))
STATE = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".watch_positions_state.json")

# 资金动向 + 趋势 判断（短线 1 周口径）
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import flow_trend  # noqa: E402

# 用户指定的 6 个推送时点（(时, 分)）
TARGET_TIMES = [(9, 45), (11, 0), (12, 0), (13, 35), (14, 20), (15, 0)]
# 这两种时点即使没触发价位也照推一张「资金·趋势卡」（尾盘决策用）
CARD_SLOTS = [(14, 20), (15, 0)]
# 触发窗口：目标时点后 5 分钟内都算（cron 每 5 分钟跑一次）
WINDOW_MIN = 5

# ===== 持仓数据源（单一来源：/opt/data/data/positions.json）=====
POS_FILE = os.environ.get("POSITIONS_FILE", "/opt/data/data/positions.json")


def _load_positions():
    """从 positions.json 生成 WATCH 字典；规则按 止损/MA5/昨高 自动生成"""
    try:
        with open(POS_FILE, encoding="utf-8") as f:
            d = json.load(f)
    except Exception as e:
        print(f"⚠️ 读持仓文件失败 {POS_FILE}: {e}")
        return {}

    out = {}
    for p in (d.get("positions") or []) + (d.get("watchlist") or []):
        code = str(p.get("code", ""))
        if not code:
            continue
        sym = p.get("sym") or (("sh" if code.startswith("6") else "sz") + code)
        cost = p.get("cost")
        rules = []
        stop = p.get("stop")

        # 观察标的（无成本）
        if cost is None:
            custom = p.get("rules") or []
            if custom:
                # 优先用 JSON 里的自定义规则
                for r in custom:
                    msg = r.get("msg", "")
                    for op, lv in r.items():
                        if op in (">=", "<="):
                            rules.append((op, lv, msg, "custom"))  # 4元组=自定义，不做盘中触及兜底
                            break
            else:
                # 默认规则
                if stop:
                    rules.append(("<=", stop, f"🔴 跌破 {stop}（{p.get('stop_note','')}）→ 放弃"))
                rules.append(("<=", "ma30", "🔴 跌破 MA30（{v}）→ 放弃"))
                rules.append(("near_ma5", "ma5", "🎯 回踩 MA5（{v}）→ 买点观察"))
                rules.append((">=", "limit_up", "🔥 涨停（{v}）→ 强势，看能否连板"))
        else:
            # 持仓：JSON 里写了 rules 就用自定义价（连板股/深套股需要单独口径），否则走默认三层
            custom = p.get("rules") or []
            if custom:
                for r in custom:
                    msg = r.get("msg", "")
                    for op, lv in r.items():
                        if op in (">=", "<="):
                            rules.append((op, lv, msg, "custom"))
                            break
                # 自定义规则里已写过同一个止损价就不再重复追加
                if stop and not any(r[0] == "<=" and r[1] == stop for r in rules):
                    rules.append(("<=", stop, f"🔴🔴 跌破 {stop}（{p.get('stop_note','')}）→ 全清"))
            else:
                rules.append((">=", "prev_high", "🟢 冲昨日高（{v}）→ 减半锁利"))
                if stop:
                    rules.append(("<=", stop, f"🔴🔴 跌破 {stop}（{p.get('stop_note','')}）→ 全清"))
                rules.append(("<=", "ma5", "🟠 跌破 MA5（{v}）→ 减半"))
                rules.append(("<=", "ma30", "🔴 跌破 MA30（{v}）→ 清仓"))

        out[sym] = {
            "name": p.get("name", code),
            "entry_date": p.get("entry_date"),
            "cost": cost,
            "shares": p.get("shares"),
            "stop": stop,
            "rules": rules,
        }
    return out


WATCH = _load_positions()


def http(url, t=15, enc="gbk"):
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    return urllib.request.urlopen(req, timeout=t).read().decode(enc, "ignore")


def kline(code):
    """90 日前复权日线。东财主源 → 新浪备源 → 腾讯兜底。
    统一返回腾讯格式 [[date,open,close,high,low,vol(手)], ...]；全失败返回 []（调用方必须容错）。"""
    c6 = code[2:] if code[:2] in ("sh", "sz", "bj") else code
    secid = ("1." if c6.startswith("6") else "0.") + c6

    # 1) 东财 push2his：日期,开,收,高,低,量(手),额 —— 顺序与腾讯一致
    try:
        u = ("https://push2his.eastmoney.com/api/qt/stock/kline/get"
             f"?secid={secid}&fields1=f1,f2,f3,f4,f5&fields2=f51,f52,f53,f54,f55,f56"
             "&klt=101&fqt=1&end=20500101&lmt=90")
        kl = (json.loads(http(u, enc="utf-8")).get("data") or {}).get("klines") or []
        k = [s.split(",")[:6] for s in kl if s]
        if len(k) >= 2:
            return k
    except Exception:
        pass

    # 2) 新浪备源：day,open,high,low,close,volume(股) → 需重排 + ÷100 转手
    try:
        sym = ("sh" if c6.startswith("6") else "sz") + c6
        u = ("https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/"
             f"CN_MarketData.getKLineData?symbol={sym}&scale=240&ma=no&datalen=90")
        d = json.loads(http(u, enc="utf-8"))
        k = [[x["day"], x["open"], x["close"], x["high"], x["low"], str(float(x["volume"]) / 100)] for x in d]
        if len(k) >= 2:
            return k
    except Exception:
        pass

    # 3) 腾讯兜底
    try:
        d = json.loads(http(f"http://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param={code},day,,,90,qfq", enc="utf-8"))
        data = (d.get("data") or {}).get(code) or {}
        k = data.get("qfqday") or data.get("day")
        if k and len(k) >= 2:
            return k
    except Exception:
        pass
    return []


def ma(k, n):
    closes = [float(x[2]) for x in k]
    return sum(closes[-n:]) / n if len(closes) >= n else None


def levels(code, f, k, cost):
    """计算动态阈值。k 为空（数据源故障）时不崩，降级为只用行情字段（MA 类规则自动跳过）。"""
    def fnum(i, d=0.0):
        try:
            return float(f[i]) if str(f[i]).strip() not in ("", "-") else d
        except Exception:
            return d

    price = fnum(3)
    prev = fnum(4) or price
    today = datetime.now(BJ).strftime("%Y%m%d")
    qdate = str(f[30])[:8] if len(f) > 30 else ""
    th, tl = fnum(33), fnum(34)
    quoted_today = qdate == today and price > 0 and th != tl

    k = k or []
    # 盘前（行情日期 < 今天）时 k[-1] 是"昨天"；盘中 k[-1] 是今天、k[-2] 才是昨天
    if quoted_today and len(k) >= 2:
        ref = k[-2]
    elif k:
        ref = k[-1]
    else:
        ref = None  # 无 K 线：用昨收降级，不至于崩

    try:
        prev_high = float(ref[3]) if ref else prev
        prev_low = float(ref[4]) if ref else prev
    except Exception:
        prev_high, prev_low = prev, prev

    L = {
        "cost": cost,
        "cost_p3": round(cost * 1.03, 2) if cost else None,
        "cost_p5": round(cost * 1.05, 2) if cost else None,
        "prev_high": prev_high,
        "prev_low": prev_low,
        "today_high": th or prev_high,
        "today_low": tl or prev_low,
        "limit_up": round(prev * 1.1, 2) if prev > 0 else None,
        "near_ma5": None,  # 由下面按现价距 MA5 ±2% 填充
        "limit_down": round(prev * 0.9, 2) if prev > 0 else None,
    }
    for n in (5, 10, 20, 60):
        L[f"ma{n}"] = ma(k, n) if k else None
    # near_ma5：现价距 MA5 在 ±2% 内 → 视为回踩买区
    try:
        _ma5 = L.get("ma5")
        if _ma5 and price and abs(price / _ma5 - 1) <= 0.02:
            L["near_ma5"] = _ma5
    except Exception:
        pass
    return {k2: v for k2, v in L.items() if v is not None}


def load_state():
    today = datetime.now(BJ).strftime("%Y-%m-%d")
    s = None
    try:
        with open(STATE) as fp:
            s = json.load(fp)
    except Exception:
        s = None
    if not isinstance(s, dict) or s.get("date") != today:
        s = {"date": today}
    s.setdefault("fired", [])
    s.setdefault("notified_touched", [])
    return s


def save_state(s):
    try:
        with open(STATE, "w") as fp:
            json.dump(s, fp)
    except Exception:
        pass


def main():
    now = datetime.now(BJ)
    hm = now.hour * 100 + now.minute
    # 只在用户指定的 6 个时点推送；WATCH_FORCE=1 可强制跑（测试用）
    cur_min = now.hour * 60 + now.minute
    _fake = os.environ.get("WATCH_FAKE_HM")  # 测试用：模拟时刻（如 1420）
    if _fake and _fake.isdigit() and len(_fake) == 4:
        hm = int(_fake)
        cur_min = int(_fake[:2]) * 60 + int(_fake[2:])
    hit_slot = None
    for th, tm in TARGET_TIMES:
        tgt = th * 60 + tm
        if 0 <= cur_min - tgt < WINDOW_MIN:
            hit_slot = (th, tm)
            break

    if not os.environ.get("WATCH_FORCE") and hit_slot is None:
        return 0  # 不在目标时点，静默退出（cron no_agent 无输出=不推送）

    # 交易时段判断（12:00 午休时点单独放行，此时快照为 11:30 收盘价）
    if not os.environ.get("WATCH_FORCE") and hit_slot != (12, 0):
        if not ((925 <= hm <= 1135) or (1255 <= hm <= 1505)):
            return

    # 行情快照：重试 2 次，仍失败则本轮静默跳过（不发 error，避免每 30 分钟刷故障通知）
    raw = ""
    for attempt in range(2):
        try:
            raw = http("http://qt.gtimg.cn/q=" + ",".join(WATCH.keys()))
            if '"' in raw:
                break
        except Exception:
            raw = ""
    if '"' not in raw:
        return

    state = load_state()
    alerts, summary, cards = [], [], []

    for line in raw.strip().split("\n"):
        if '"' not in line:
            continue
        try:
            f = line.split('"')[1].split("~")
            if len(f) < 35:
                continue
            code, name, price = f[2], f[1], float(f[3])
            if price <= 0:
                continue
            chg = float(f[32]) if f[32] else 0.0
            key_code = ("sh" if code.startswith("6") else "sz") + code
            w = WATCH.get(key_code)
            if not w:
                continue
            cost = w.get("cost")
            pnl = (price / cost - 1) * 100 if cost else None
            summary.append(f"{name} {price:.2f}({chg:+.2f}%)" + (f" 盈亏{pnl:+.2f}%" if pnl is not None else " 【观察】"))

            k = kline(key_code)
            if not k:
                print(f"⚠️ {name} K线数据源异常，本轮降级（MA 类规则跳过）", file=sys.stderr)
            L = levels(code, f, k, cost)
            ft = None
            try:
                amt = float(f[37]) if len(f) > 37 and str(f[37]).strip() else 0.0
                qd = str(f[30])[:8] if len(f) > 30 else ""
                qdate = f"{qd[:4]}-{qd[4:6]}-{qd[6:8]}" if len(qd) == 8 else None
                ft = flow_trend.analyze(key_code, price, cost, k, amt, qdate, stop=w.get("stop"))
            except Exception as e:
                print(f"⚠️ {name} 资金趋势模块异常({type(e).__name__}: {e})", file=sys.stderr)
        except Exception as e:
            tag = locals().get("name") or (f[2] if len(f) > 2 else "?")
            print(f"⚠️ {tag} 处理异常({type(e).__name__}: {e})，跳过", file=sys.stderr)
            continue

        stock_alerts = []   # 本轮该股所有候选，最后只取优先级最高的 1 条
        touch_pending = {}  # op -> (lvl, msg, key)，每轮每只每方向只报最极端一档，避免刷屏
        touch_keys = {}     # op -> [所有盘中触及的 key]，报告后一起标记，避免逐轮滴漏
        for rule in w["rules"]:
            is_custom = len(rule) == 4
            op, spec, msg = rule[0], rule[1], rule[2]
            if spec == "near_ma5":
                lvl = L.get("near_ma5")
                if not lvl:
                    continue
            else:
                lvl = L.get(spec) if isinstance(spec, str) and not spec.replace(".", "", 1).isdigit() else float(spec)
            if lvl is None:
                continue
            if isinstance(lvl, float):
                lvl = round(lvl, 3) if lvl < 5 else round(lvl, 2)
            hit = price >= lvl if op == ">=" else price <= lvl
            key = f"{code}|{op}|{spec}"
            if key in state["fired"]:
                continue
            if not hit:
                if is_custom:
                    continue  # 自定义规则只看实时价（触及≠封住）
                # 兜底：现价已回，但当日盘中曾触及该档位（30 分钟轮询会漏掉的瞬间穿越）
                hi, lo = L.get("today_high"), L.get("today_low")
                if op == ">=" and hi is not None and hi >= lvl:
                    touch_keys.setdefault(op, []).append(key)
                    cur = touch_pending.get(op)
                    if cur is None or lvl > cur[0]:
                        touch_pending[op] = (lvl, msg, key)
                elif op == "<=" and lo is not None and lo <= lvl:
                    touch_keys.setdefault(op, []).append(key)
                    cur = touch_pending.get(op)
                    if cur is None or lvl < cur[0]:
                        touch_pending[op] = (lvl, msg, key)
                continue
            state["fired"].append(key)
            pnl_s = f" 盈亏{pnl:+.2f}%" if pnl is not None else ""
            # 优先级：全清(3) > 减半(2) > 止盈/观察(1)
            if "全清" in msg or "🔴🔴" in msg:
                pri = 3
            elif "减半" in msg or "清仓" in msg:
                pri = 2
            else:
                pri = 1
            stock_alerts.append((pri, f"【{name}】现价 {price:.2f}({chg:+.2f}%){pnl_s}\n  {msg.format(v=lvl)}"))

        ed = w.get("entry_date")
        if ed and cost and k:
            try:
                held = len([x for x in k if str(x[0]) > str(ed)])
                if held >= 5 and price < cost:
                    hkey = f"{code}|ft|超期"
                    if hkey not in state["fired"]:
                        state["fired"].append(hkey)
                        stock_alerts.append((1, f"【{name}】现价 {price:.2f}({chg:+.2f}%) 盈亏{pnl:+.2f}%\n"
                            f"  ⏰ 短线已持 {held} 个交易日（{ed} 起），短线口径 1 周到期 → 反抽即减，别拖成中线"))
            except Exception:
                pass
        if ft and ft.get("card"):
            cards.append((name, price, chg, pnl, ft["card"]))
        if ft:
            for fpri, fkind, ftxt in ft.get("alerts") or []:
                fkey = f"{code}|ft|{fkind}"
                if fkey in state["fired"]:
                    continue
                state["fired"].append(fkey)
                fp = f" 盈亏{pnl:+.2f}%" if pnl is not None else ""
                stock_alerts.append((fpri, f"【{name}】现价 {price:.2f}({chg:+.2f}%){fp}\n  {ftxt}"))

        # 每只票只推优先级最高的一条（避免同票多条矛盾信号刷屏）
        if stock_alerts:
            stock_alerts.sort(key=lambda x: -x[0])
            alerts.append(stock_alerts[0][1])

        for op, (lvl, msg, key) in touch_pending.items():
            keys = touch_keys.get(op) or [key]
            if all(kk in state["notified_touched"] for kk in keys):
                continue
            # 只记 notified_touched，不写 fired → 后面真的跌破/突破时仍会正常报警
            for kk in keys:
                if kk not in state["notified_touched"]:
                    state["notified_touched"].append(kk)
            pnl_s = f" 盈亏{pnl:+.2f}%" if pnl is not None else ""
            hilo = L["today_low" if op == "<=" else "today_high"]
            alerts.append(f"""【{name}】现价 {price:.2f}({chg:+.2f}%){pnl_s}（盘中触及 {hilo:.2f}，现价已回）
  {msg.format(v=lvl)}""")

    save_state(state)

    # 按股票名去重：每只票只保留优先级最高的一条（避免止盈/减半矛盾信号同推）
    if alerts:
        import re as _re
        def _pri(a):
            if "全清" in a or "🔴🔴" in a:
                return 3
            if "减半" in a or "清仓" in a:
                return 2
            return 1
        _dedup = {}
        for a in alerts:
            m = _re.match(r"【([^】]+)】", a)
            nm = m.group(1) if m else a[:12]
            if nm not in _dedup or _pri(a) > _pri(_dedup[nm]):
                _dedup[nm] = a
        alerts = list(_dedup.values())

    show_card = bool(cards) and (bool(alerts) or hit_slot in CARD_SLOTS)
    if alerts or show_card:
        print(f"⏰ {now.strftime('%H:%M')} 持仓盯盘" + ("提醒" if alerts else "·资金趋势卡"))
        print("─" * 32)
        for a in alerts:
            print(a)
            print()
        if show_card:
            print("📊 资金·趋势（短线1周口径，超大单=主力，5日=近5个交易日累计）")
            for nm, px, cg, pl, c in cards:
                pls = f" 亏{pl:+.2f}%" if pl is not None else " 【观察】"
                print(f"· {nm} {px:.2f}({cg:+.2f}%){pls}")
                print(f"    资金 {c['flow']}")
                print(f"    趋势 {c['trend']}")
                print(f"    一周 {c['plan']}")
            print()
        print("持仓概览：" + " | ".join(summary))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(f"⚠️ 盯盘脚本异常: {e}", file=sys.stderr)
        sys.exit(1)
