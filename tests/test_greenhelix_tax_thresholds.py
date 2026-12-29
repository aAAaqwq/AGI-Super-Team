"""Regression guard for the 1099-NEC threshold in the greenhelix skill.

Thresholds are year-dependent since P.L. 119-21 ($2,000 for payments made
in 2026, $2,100 for 2027, indexed for inflation afterwards). The skill embeds
TaxReportingEngine as a code block; load it from SKILL.md so the test covers
what readers actually copy.
"""

import re
import types
import unittest
from datetime import datetime, timezone
from enum import Enum
from pathlib import Path
from typing import Dict


ROOT = Path(__file__).resolve().parents[1]
SKILL = ROOT / "skills" / "greenhelix-agent-workforce-orchestration" / "SKILL.md"


def load_engine(fake_year: int):
    text = SKILL.read_text(encoding="utf-8")
    blocks = re.findall(r"```python\n(.*?)```", text, re.S)
    source = next(b for b in blocks if "class TaxReportingEngine" in b)

    recorded = []

    class WorkerType(Enum):
        GIG_WORKER = "gig_worker"
        AI_AGENT = "ai_agent"

    class WorkerProfile:
        def __init__(self, agent_id, worker_type, metadata=None):
            self.agent_id = agent_id
            self.worker_type = worker_type
            self.metadata = metadata or {}

    class AuditLogger:
        def log(self, **kwargs):
            recorded.append(kwargs)

    class FrozenDateTime:
        @classmethod
        def now(cls, tz=None):
            return datetime(fake_year, 6, 1, tzinfo=tz)

    namespace = {
        "Dict": Dict,
        "WorkerType": WorkerType,
        "WorkerProfile": WorkerProfile,
        "AuditLogger": AuditLogger,
        "datetime": FrozenDateTime,
        "timezone": timezone,
    }
    exec(compile(source, str(SKILL), "exec"), namespace)
    return namespace["TaxReportingEngine"], WorkerType, WorkerProfile, recorded


class GreenhelixTaxThresholdTests(unittest.TestCase):
    def test_threshold_by_payment_year(self):
        engine, *_ = load_engine(2026)
        self.assertEqual(engine.reporting_threshold_usd("2024"), 600.0)
        self.assertEqual(engine.reporting_threshold_usd("2025"), 600.0)
        self.assertEqual(engine.reporting_threshold_usd("2026"), 2000.0)
        self.assertEqual(engine.reporting_threshold_usd("2027"), 2100.0)
        # Unpublished future year falls back to the latest known threshold,
        # not the pre-2026 $600 figure.
        self.assertEqual(engine.reporting_threshold_usd("2030"), 2100.0)

    def test_record_payment_uses_2026_threshold(self):
        engine_cls, worker_type, worker_profile, recorded = load_engine(2026)
        engine = engine_cls("orch", types.SimpleNamespace(log=lambda **kw: recorded.append(kw)))
        worker = worker_profile("w1", worker_type.GIG_WORKER, {"name": "Gig One"})

        first = engine.record_payment(worker, 1500.0)
        self.assertEqual(first["threshold"], 2000.0)
        self.assertFalse(first["threshold_crossed"])
        self.assertFalse(first["above_threshold"])

        second = engine.record_payment(worker, 500.0)
        self.assertEqual(second["new_total"], 2000.0)
        self.assertTrue(second["threshold_crossed"])
        self.assertTrue(second["above_threshold"])

        crossings = [
            call for call in recorded
            if call.get("metadata", {}).get("compliance_type") == "1099_threshold_crossed"
        ]
        self.assertEqual(len(crossings), 1)
        self.assertEqual(crossings[0]["metadata"]["year"], "2026")

    def test_record_payment_uses_2025_threshold(self):
        engine_cls, worker_type, worker_profile, _ = load_engine(2025)
        engine = engine_cls("orch", types.SimpleNamespace(log=lambda **kw: None))
        worker = worker_profile("w1", worker_type.GIG_WORKER)

        result = engine.record_payment(worker, 700.0)
        self.assertEqual(result["threshold"], 600.0)
        self.assertTrue(result["threshold_crossed"])

    def test_generate_report_uses_threshold_for_requested_year(self):
        engine_cls, _, _, _ = load_engine(2026)
        engine = engine_cls("orch", types.SimpleNamespace(log=lambda **kw: None))
        engine._annual_payments = {
            "2025": {"w_old_over": 700.0, "w_old_under": 500.0},
            "2026": {"w_new_under": 1900.0, "w_new_at": 2000.0},
        }

        report_2025 = engine.generate_1099_report("2025")
        self.assertEqual([r["worker_agent_id"] for r in report_2025], ["w_old_over"])

        report_2026 = engine.generate_1099_report("2026")
        self.assertEqual([r["worker_agent_id"] for r in report_2026], ["w_new_at"])


if __name__ == "__main__":
    unittest.main()
