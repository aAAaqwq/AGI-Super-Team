#!/usr/bin/env python3
"""纯函数冒烟测试：解析/判定/清洗，不联网。"""

import importlib.util
import unittest
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module


dm = _load("daily_mainline", "daily_mainline.py")
jy = _load("jiuyan_collect", "jiuyan_collect.py")
wm = _load("weekly_mainline", "weekly_mainline.py")


class DailyMainlineTests(unittest.TestCase):
    def test_parse_tickers_dedupes_and_splits(self):
        self.assertEqual(
            dm.parse_tickers("600026中远海能,601872招商轮船；600026中远海能"),
            [("600026", "中远海能"), ("601872", "招商轮船")],
        )
        # 空格分隔时仍能抽出代码（resolve_codes 只用代码，名称可空）
        self.assertEqual([c for c, _ in dm.parse_tickers("600026 中远海能,601872 招商轮船")], ["600026", "601872"])
        self.assertEqual(dm.parse_tickers(""), [])

    def test_parse_streak_reads_board_count(self):
        self.assertEqual(dm.parse_streak("6天5板"), 5)
        self.assertEqual(dm.parse_streak("首板"), 1)
        self.assertEqual(dm.parse_streak("2连板"), 2)
        self.assertEqual(dm.parse_streak(""), 1)

    def test_verdict_for_buckets(self):
        self.assertEqual(dm.verdict_for({}, None)[0], "未验证")
        self.assertEqual(dm.verdict_for({}, {"mean": 1.5, "lu_cnt": 2})[0], "证实")
        self.assertEqual(dm.verdict_for({}, {"mean": 0.5, "lu_cnt": 0})[0], "部分证实·偏弱")
        self.assertEqual(dm.verdict_for({}, {"mean": -2.0, "lu_cnt": 1})[0], "部分证实·结构分化")
        self.assertEqual(dm.verdict_for({}, {"mean": -2.0, "lu_cnt": 0})[0], "证伪")

    def test_verdict_for_avoid(self):
        self.assertEqual(dm.verdict_for_avoid(None)[0], "未验证")
        self.assertEqual(dm.verdict_for_avoid({"mean": 2.0})[0], "证伪·回避错了")
        self.assertEqual(dm.verdict_for_avoid({"mean": 0.5})[0], "部分证伪")
        self.assertEqual(dm.verdict_for_avoid({"mean": -3.0})[0], "证实·避对")

    def test_noise_and_timestamp_and_classify(self):
        self.assertTrue(dm._is_noise("某公司发布减持公告"))
        self.assertFalse(dm._is_noise("央行发布重磅政策"))
        now = datetime(2026, 12, 28, 9, 0, tzinfo=dm.CST)
        self.assertEqual(dm._parse_ts("12-28 08:10", now), datetime(2026, 12, 28, 8, 10, tzinfo=dm.CST))
        self.assertEqual(dm._parse_ts("2026-12-28 08:10:30", now), datetime(2026, 12, 28, 8, 10, tzinfo=dm.CST))
        self.assertIsNone(dm._parse_ts("bad", now))
        sector, hits, in_title = dm._classify("HBM 存储芯片 晶圆 涨价", "")
        self.assertEqual(sector, "半导体/存储")
        self.assertGreaterEqual(hits, 3)
        self.assertTrue(in_title)


class JiuyanCollectTests(unittest.TestCase):
    def test_clean_strips_tags_and_blank_lines(self):
        self.assertEqual(jy.clean("<p>机器人&nbsp; 题材</p>\n\n<span>催化</span>"), "机器人 题材\n催化")

    def test_parsers(self):
        self.assertEqual(jy.parse_top10("1、机器人\n2、大消费（催化）\n"), [("1", "机器人"), ("2", "大消费")])
        self.assertEqual(jy.parse_redo("热点：①机器人 ②大消费"), ["机器人", "大消费"])
        self.assertEqual(
            jy.parse_limitup_events("\n1、机器人（14）\n2、大消费（8）"),
            [("机器人", 14), ("大消费", 8)],
        )


class WeeklyMainlineTests(unittest.TestCase):
    def test_iso_week_format(self):
        self.assertEqual(wm.iso_week(datetime(2026, 12, 28, tzinfo=wm.CST)), "2026-W53")


if __name__ == "__main__":
    unittest.main()
