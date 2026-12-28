---
name: astock-mainline-forecast
description: Use when 每交易日 08:20 给任意 Hermes agent 跑「A股主力板块·昨日证实/纠正 + 今日预测 + 入库回溯」cron。
---

# 主线盘 · A股每日主力板块（证实/纠正 + 预测 + 入库）

每交易日 08:20 跑一次：**先核验昨天说的对不对 → 再排今天的主力板块 → 把判断写进 SQLite 以便明天核验**。
核心不是「预测得多准」，而是**每天留下可核验的记录**，让命中率能回溯、错在哪能查。
纯标准库 Python + SQLite；数据源全部免 Key（新浪 / 腾讯 / 同花顺 / 深交所 / 韭研公社）。

## 何时用

- 给某个 Hermes agent 装这套「每日热门/主力板块」cron
- 用户问「昨天的主线判断对不对 / 今天做什么板块 / 这周主线」
- 要复盘某一天（`review --date` 重跑）、要看命中率（`stats`）

## 包内文件

```
scripts/daily_mainline.py    主工具（guard/collect/review/report/save-predict/stats/show）
scripts/jiuyan_collect.py    韭研公社盘前采集（盘前10大题材 / 热点 / 涨停事件）→ records/jiuyan_<date>.md
scripts/weekly_mainline.py   旧周度版（已取代，仅留作 import-weekly 迁移）
templates/cron.json          该 cron job 配置（schedule=20 8 * * 1-5，agent 模式，挂 skill daily-mainline-forecast）
templates/cron_prompt.md     发给 agent 的完整任务 prompt（判据、铁律、输出结构都在里面）
templates/pred_template.json  predictions JSON 模板
references/daily-mainline-forecast.md  完整方法论（判定口径/数据源坑/排名规则，与线上 skill 同文）
```

## 安装（4 步）

```bash
mkdir -p /opt/data/data/sector_forecast/{scripts,records}
cp scripts/*.py /opt/data/data/sector_forecast/scripts/
cd /opt/data/data/sector_forecast/scripts
python3 daily_mainline.py init            # 建 mainline.db 与表
python3 daily_mainline.py cal             # 同步交易日历（深交所；跨年自动补月）
```
cron：`schedule="20 8 * * 1-5"`，`no_agent=false`，`skills=["astock-mainline-forecast"]`
（若该实例里已有的方法论 skill 名是 `daily-mainline-forecast`，就直接挂它），prompt 见 `templates/cron_prompt.md`。
数据库路径可用 `MAINLINE_DB` 覆盖；默认 `sector_forecast/mainline.db`。

## 一次完整运行（严格按序）

```bash
S=/opt/data/data/sector_forecast/scripts/daily_mainline.py
python3 $S guard                                   # ① 非交易日 → SKIP_NOT_TRADING_DAY，直接结束（零成本，不发消息）
python3 $S collect                                 # ② 采上一交易日收盘结构 + 关注池 + 隔夜外盘 + 新闻，入库
python3 scripts/jiuyan_collect.py --date <今天>     # ②b 韭研盘前题材排序 → records/jiuyan_<date>.md（写排序前必读）
python3 $S review                                  # ③ 用实际数据核对之前的预测，输出命中/证伪/漏判
python3 $S report > /tmp/mainline_report.json      # ④ 当日决策素材（见下）
# ⑤ agent 做判断 → 写 predictions JSON
python3 $S save-predict --date <今天> --file /opt/data/data/sector_forecast/records/pred_<今天>.json
python3 $S stats --n 30                            # ⑥ 累计命中率（附消息末行）
```

`report` 的四块决策素材（别只读一块）：
- `news_major`：**今日重大消息**（宏观/海外/政策硬事件，不做板块过滤）→ 排序前**先读它**
- `news_tagged`：近 10h 标题命中板块关键词的新闻（去重、滤掉例行公告）
- `news_heat`：板块新闻热度（只作线索，**不是排序依据**）
- `news`：近 20h 原始新闻（要逐条核对时用）

**新闻窗口 = 上一交易日 15:00 → 今晨 08:20**（周一/节后自动拉长覆盖周末）。窗口外的旧闻不算今日催化。
`collect` 里 `overnight`/`news` 记在**今天**，`market/limit_up/blocks` 记在**上一交易日**——别搞混。

## 排序规则（血泪换的，硬要求）

**今日排序 = 今日新催化（定方向）× 昨日结构（定资格）× 位置（定参与方式）**

1. `rank1` 必须写明今日催化的**具体事件 + 时间 + 来源**；没有时间戳的「消息面利好」不算。
2. **无今日新催化的板块强度封顶 3★**，只能写「跟随昨日结构 / 低吸」，不许放 rank1。
3. 昨日最强但今日无新催化 + 已连涨 3 日 / 换手 >15% → 降级或进回避，理由写「已 price in」。
4. 今日催化与昨日结构冲突 → 以今日为准（新闻定方向，结构只定买法）。
5. 新闻热但昨日板块涨幅为负且无涨停 → 最多「观察」（新闻热度 ≠ 资金认同）。
6. 昨日强板块今天出利空 → 直接进回避，写清时点。
7. **每条输出必须有「今晨重大消息」段（3-6 条，带时间）**——只写板块小作文、漏掉美联储/立案/出口管制 = 不合格；重推/修正版也不许删段。

三条铁律：
- **板块强度 = 涨幅 × 涨停家数 × 封成比**，三者同向；涨幅为负 → 永远不是主线（AI 15 家涨停但 −1.65% 的教训）。
- 「高位」要拆成 **连板数 × 换手率 × 市值**：回避「高位 + 换手>15% + 大市值/科创」，不回避「高位 + 缩量封板 + 小市值」。
- **周期资源拆细分驱动**（油运 ≠ 油气 ≠ 油价），别用一个词打包。
- 选股尺子：`tickers` 从**当日该题材涨停池封单前 2 + 1 只中军**里挑，**禁用白马代理**（游资题材靠涨停家数定价，白马拉不动）。

## predictions JSON

```json
{"pred_date":"20261208","predictions":[
  {"rank":1,"sector":"黄金白银","strength":4,
   "logic":"依据（必须带昨日实测数字）","catalyst":"当日新增催化+时间+来源",
   "time_window":"做到什么时候","tickers":"600988 赤峰黄金,600489 中金黄金",
   "entry":"gap 0~3%试1成 / >5%等回踩","invalidate":"可观测的价格/数据条件"}
],"avoid":[{"sector":"算力/AI硬件","reason":"昨日均跌6.8%、0/4红"}]}
```
硬要求：`tickers` 必带 6 位代码（否则复盘只能走代理股）；`invalidate` 必须是可观测价格/数据；`logic` 必须含昨日实测数字；`catalyst` 必须是 08:20 前 20h 内的具体事件；`sector` 一天内不重复。
`save-predict` 会先 DELETE 当日旧记录再写，重跑安全。

## review 自动判定口径（人工别改）

证实 = 代理股均涨 ≥1% 或 ≥1 只涨停且均涨 ≥1%；部分证实·结构分化 = 有涨停但均涨 <0；部分证实·偏弱 = 均涨 0~1% 无涨停；证伪 = 均跌。
回避项：均涨 → 证伪·回避错了；均跌 → 证实·避对。漏判候选 = 当日涨停 reason ≥3 家的关键词且不在预测/回避名单。
verdict=证伪 但该题材当日涨停 ≥3 家 → 写「方向对·选股错（尺子错）」，不算方向错。

## 数据源（实测可用；东财 push2 常 connect fail，别试）

交易日历 深交所 `onepersistenthour/monthList`（jybz=1）｜指数日K 新浪 `CN_MarketData.getKLineData`（volume ÷100）｜个股行情 腾讯 `qt.gtimg.cn`（GBK，f[32] 涨跌% f[37] 成交额万 f[38] 换手）｜涨停池/板块榜/连板梯队 同花顺 `data.10jqka.com.cn/dataapi/limit_up/*`（**limit ≤200**，带 Referer，`high_days` 要取「板」前面的数）｜外盘 新浪 `hq.sinajs.cn`（**必须带 Referer**）｜新闻 新浪 7x24 + 东财快讯（东财是 UTF-8，返回 `var ajaxResult=` 要剥壳）。

## 验证 / 回溯

```bash
python3 daily_mainline.py guard     # 交易日应输出上一交易日，非交易日出 SKIP_NOT_TRADING_DAY
python3 daily_mainline.py collect && python3 daily_mainline.py review && python3 daily_mainline.py report | head -c 500
python3 daily_mainline.py stats --n 30     # 命中率 + 分板块胜率
python3 daily_mainline.py show --date 20261207
```

`scripts/test_mainline_logic.py` — 纯函数冒烟测试（解析 / 判定 / 清洗），不联网：

```bash
python3 scripts/test_mainline_logic.py
```

## 坑

- 容器时钟会漂：判断今天用 `date -u` + 行情时间戳互校。
- 只读 `news_tagged` 会漏宏观/海外大事（标题不含板块词）→ 每天先读 `news_major`。
- 新闻关键词表 `SECTOR_KW` 在脚本里，新热点先加词，否则永远进不了 `news_heat`。
- 昨日封单/连板只是「候选资格」，不是今天的买入理由；买法一律按 gap 分级。
- 周一额外加一段「本周定调」（本周主线排序 + 事件日历 + 上周命中率），其余交易不重复。
- 数据拉不到就如实说、降低置信度，不许编数字；新闻缺失要标注。

完整方法论（含判定口径细节、输出结构、格式要求）见 `references/daily-mainline-forecast.md`。
