---
name: astock-position-watch
description: Use when 给任意 Hermes agent 装/改「A股持仓盯盘·资金趋势卡」cron（no_agent，6 时点推送）。
---

# 盯盘卡 · A股持仓盯盘 + 资金趋势卡（可复用包）

A 股短线持仓/观察标的的自动盯盘：**no_agent cron 每 5 分钟跑，只在你指定的 6 个时点推送**；
推送内容 = 触发价位提醒 + 「资金动向（超大单净占比/5日累计）× 趋势（MA5/10/20）→ 一周操作口径」状态卡。
纯标准库 Python，无第三方依赖，无 API Key，全部数据从 `positions.json` 一个文件读。

## 何时用

- 要给某个 Hermes agent 装这套盯盘（新实例 / 新 profile / 换人用）
- 要改持仓、改触发价、改推送时点、改判定阈值
- 盯盘推送没来 / 推得不对 / 想知道「该减该清」的口径

## 包内文件

```
scripts/watch_positions.py   主脚本（时点窗口 + 规则引擎 + 资金趋势卡）
scripts/flow_trend.py        资金动向 + 趋势模块（被主脚本 import，两个必须同目录）
templates/positions.json     持仓数据模板（copy 后改成自己的票）
templates/cron.json          该 cron job 的配置（schedule / script / no_agent）
templates/cron_prompt.md     job 描述文案（给以后接手的人看）
references/watchdog-full.md  原版完整战场笔记（1149 行，踩过的坑全在里面，排障必读）
references/exit-tactics.md   减仓/清仓/做T 的决策框架（怎么把规则落到价位）
```

## 安装（3 步）

```bash
# 1. 脚本放到 hermes 的 scripts 目录（cron 的 script 字段相对这个目录解析）
S=$HOME/.hermes/scripts        # 本机实际生效目录（另一份在 /opt/data/scripts，两处要一致！）
cp scripts/watch_positions.py scripts/flow_trend.py $S/

# 2. 建数据文件
cp templates/positions.json /opt/data/data/positions.json   # 改成你的持仓；也可用 POSITIONS_FILE 指定别的路径

# 3. 建 cron（no_agent；schedule 必须是每 5 分钟，脚本自己做时点窗口）
#   job: name=盯盘（6时点·资金动向+趋势·短线1周）, schedule="*/5 9-15 * * 1-5",
#        script="watch_positions.py", no_agent=true, deliver=origin
```

`templates/cron.json` 里就是该 job 的完整字段，照抄即可（`cronjob(action="create")` 时填同样参数）。

### 环境变量（排障用，生产不用设）

| 变量 | 作用 |
|---|---|
| `POSITIONS_FILE` | 指定 positions.json 路径（默认 `/opt/data/data/positions.json`） |
| `WATCH_FORCE=1` | 跳过时点/交易时段闸门，强制推一次（测内容） |
| `WATCH_FAKE_HM=1420` | 伪造时刻去命中某个时点窗口（测时点） |

**测完必须删 `.watch_positions_state.json`（脚本同目录 + cron 目录两份都删）**，否则测试写入的 fired 会压掉当天真实提醒。

## 运行机制

- cron `*/5 9-15 * * 1-5` → 脚本内 6 个时点：**09:45 / 11:00 / 12:00 / 13:35 / 14:20 / 15:00**，窗口 5 分钟，不在窗口静默退出（no_agent 空 stdout = 不打扰）。
- **12:00 是午休**，必须对 `hit_slot==(12,0)` 放行，否则被交易时段 guard 拦掉（那是「上午收盘快照」）。
- 每只票每个档位每天只推一次，靠同目录 `.watch_positions_state.json` 去重；无信号就静默。
- **14:20 与 15:00 两个时点即使零触发也照推一张「📊 资金·趋势（短线1周口径）」状态卡**（每只持仓三行：资金 / 趋势 / 一周操作）。
- 持仓（有 cost）：冲昨高 → 减半；破 MA5 → 减半；破止损 → 全清；**`rules` 里写了自定义价则优先走自定义**。
- 观察股（cost=null）：回踩 MA5 → 买点观察；破 MA30 → 放弃。观察股不过「一手买得起」的不进；禁用「站上 MA60」这类天天为真的条件。

## positions.json 结构

```jsonc
{
  "updated_at": "2026-12-25T09:05:00+08:00",
  "source": "数据来源说明（截图口径/时间）",
  "account_note": "仓位/现金等备注",
  "date_check": "截图手机时间 ≠ 数据基准日 的说明",
  "positions": [{
    "code": "000005", "sym": "sz000005", "name": "示例股E",
    "cost": 41.339, "shares": 100, "avail": 100,   // cost 按券商摊薄口径逐字抄，禁推算
    "sector": "燃气", "stop": 35.54, "stop_note": "12/24 低",
    "notes": "盘面备注",
    "rules": [ {"<=": 37.6, "msg": "🔴 跌破37.60 → 清100股"},
               {">=": 42.46, "msg": "🔥 涨停 → 封住持有"} ]
  }],
  "watchlist": [{ "code": "...", "cost": null, "stop": ..., "rules": [...] }],
  "closed":  [{ "code":"...", "closed_date":"...", "note":"成交价待用户补" }]
}
```
- `rules` 里的操作符只认 `">="` 和 `"<="`；写成 `"<>="` 之类会**静默失效**（踩过）。
- 清仓的票移到 `closed`，`note` 写「成交价待用户补」——不知道价格就留空，别编，也别删（那是用户的总账）。

## 资金 / 趋势判定（flow_trend.py）

| 维度 | 取数 | 判定 |
|---|---|---|
| 今日资金 | 东财 push2 分钟级资金流（最后一行 超大单累计）→ 新浪 `MoneyFlow.ssi_ssfx_flzjtj` 兜底 | 净占比 = 超大单 ÷ 成交额：**≤ −1.2% 🔴派发 / ≥ +1.5% 🟢回流 / 其余 ⚪中性** |
| 5 日资金 | 新浪日线资金流，按交易日缓存 `data/flow_daily_cache.json` | 5 日超大单累计，看资金有没有连续性 |
| 趋势 | 日 K 的 MA5/10/20 + 距 MA5 + 5 日涨幅 | 📈多头排列 / ↗️反弹中 / ➡️震荡 / 📉破位 |

**矩阵 → 一周操作口径**：破位+派发 = 只减不加（反抽 MA5 减半、破当日低全清）；破位+回流 = 先不补，站上 MA10 才谈；
多头+回流 = 持有（破 MA5 减半、破 MA10 清）；多头+派发 = 拉高减半；反弹+派发 = MA5 上方减半。
MA10 与 MA5 距离 < 1.5% 时**降级成「破 MA5 就全清」**（否则两句只差 1 分钱）。纪律线（stop）比 MA5 更紧时以 stop 为准并显式标注。
主动提醒：派发+破位（最高优先）/ 拉高派发 / 破 MA20 / 资金回流，每票每日每方向一次。

## 验证（改完必跑）

```bash
python3 -m py_compile scripts/watch_positions.py scripts/flow_trend.py
WATCH_FORCE=1 python3 $S/watch_positions.py     # 期望：⏰ 持仓盯盘提醒 + 每票资金/趋势/一周操作三行
WATCH_FAKE_HM=1420 python3 $S/watch_positions.py  # 期望：命中 14:20 状态卡；换成 1410 应静默
rm -f $S/.watch_positions_state.json .watch_positions_state.json   # 清掉测试 fired
```

`scripts/test_watch_logic.py` — 纯函数冒烟测试（规则加载 / 动态阈值 / 趋势判断），不联网：

```bash
python3 scripts/test_watch_logic.py
```

## 铁律（复用必看）

1. **先核 JSON 新鲜度，再谈阈值**。`updated_at` 落后 / 名单和券商截图对不上 → 全量重写，别只调价位。cron 绿灯只证明脚本没崩，不证明盯的是你的票。
2. **脚本改完必须同步所有 cron 副本**（`/opt/data/scripts` 与 `$HOME/.hermes/scripts` 两处），否则 cron 跑的是旧版。`flow_trend.py` 漏拷 = ImportError，一次都不会推。
3. **`patch` 工具会把这两个脚本判成 binary**（中文+emoji）→ 用 `execute_code` 读字符串替换写回。
4. 空 K 线全程容错（kline() 永远返回 list，不返回 None），否则一次网络抖动 = 一次 cron 失败告警。
5. **盘前/竞价时段不用当日结论**：9:25 前行情是上一交易日收盘，标注「昨收」；截图手机时间 ≠ 数据基准日。
6. 成本按券商摊薄口径逐字抄（**含已实现亏损**），回本价 ≠ 加权买入价，禁推算；成本变动只改 `cost`，纪律线不动。
7. 用户要「做T/减仓」时先把账算给他（费用+价差+摊薄效果），再给分批+死线，不要一刀切。

原始战场笔记（所有坑的现场记录、改配置流程、日K 三源 fallback、外围传导映射等）见 `references/watchdog-full.md`。
