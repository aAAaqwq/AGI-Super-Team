#!/usr/bin/env python3
"""纯函数冒烟测试：规则加载 / 动态阈值 / 趋势判断，不联网。"""

import importlib.util
import os
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
os.environ.setdefault("POSITIONS_FILE", str(HERE.parent / "templates" / "positions.json"))


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, HERE / filename)
    module = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(module)
    return module


flow_trend = _load("flow_trend", "flow_trend.py")
watch_positions = _load("watch_positions", "watch_positions.py")


class PositionWatchTests(unittest.TestCase):
    def test_loads_positions_and_watchlist_from_template(self):
        self.assertIn("sh600000", watch_positions.WATCH)
        self.assertIn("sz000001", watch_positions.WATCH)
        self.assertEqual(watch_positions.WATCH["sh600000"]["cost"], 10.5)
        self.assertIsNone(watch_positions.WATCH["sz000001"]["cost"])
        self.assertGreaterEqual(len(watch_positions.WATCH["sh600000"]["rules"]), 2)

    def test_ma_reads_close_column_and_handles_short_k(self):
        k = [["d1", 1, 10.0, 1, 1, 1], ["d2", 1, 12.0, 1, 1, 1], ["d3", 1, 14.0, 1, 1, 1]]
        self.assertEqual(watch_positions.ma(k, 2), 13.0)
        self.assertIsNone(watch_positions.ma(k, 5))
        self.assertIsNone(watch_positions.ma([], 5))

    def test_levels_degrades_without_kline(self):
        f = ["", ""] * 18
        f[3] = "10.00"  # price
        f[4] = "9.00"   # prev close
        f[30] = "20000101093000"
        lv = watch_positions.levels("sh600000", f, [], 9.00)
        self.assertEqual(lv["prev_high"], 9.0)
        self.assertEqual(lv["prev_low"], 9.0)
        self.assertEqual(lv["limit_up"], 9.9)
        self.assertEqual(lv["limit_down"], 8.1)
        self.assertEqual(lv["cost_p3"], 9.27)
        self.assertEqual(lv["cost_p5"], 9.45)
        self.assertNotIn("ma5", lv)


class FlowTrendTests(unittest.TestCase):
    def test_ma_and_fmt(self):
        self.assertEqual(flow_trend._ma([1, 2, 3], 2), 2.5)
        self.assertIsNone(flow_trend._ma([1], 2))
        self.assertEqual(flow_trend._fmt(1.234), "1.23")
        self.assertEqual(flow_trend._fmt(None), "-")

    def test_trend_of_up_down_and_short(self):
        up = [[f"d{i}", 1, 10.0 + i, 10.5 + i, 9.5 + i, 1] for i in range(21)]
        tr = flow_trend.trend_of(up, 30.0)
        self.assertEqual(tr["tag"], "up")
        self.assertEqual(tr["label"], "📈多头排列")

        down = [[f"d{i}", 1, 50.0 - i, 50.5 - i, 49.5 - i, 1] for i in range(21)]
        tr2 = flow_trend.trend_of(down, 30.0)
        self.assertEqual(tr2["tag"], "down")

        self.assertIsNone(flow_trend.trend_of([], 10.0))
        self.assertIsNone(flow_trend.trend_of(up[:10], 30.0))


if __name__ == "__main__":
    unittest.main()
