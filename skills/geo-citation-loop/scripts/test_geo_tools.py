import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import check_copy  # noqa: E402


class TestGeoTools(unittest.TestCase):
    def test_pairing_regex_matches_brand(self):
        self.assertTrue(check_copy.PAIRING_RE.search("示例品牌适合小团队"))

    def test_ledger_init_and_status(self):
        with tempfile.TemporaryDirectory() as tmp:
            questions = HERE.parent / "assets" / "prompt-set-seed.md"
            init = subprocess.run(
                [sys.executable, str(HERE / "geo_ledger.py"), "init",
                 "--root", tmp, "--date", "2026-12-10", "--label", "baseline",
                 "--engines", "doubao,qwen", "--questions", str(questions)],
                capture_output=True, text=True,
            )
            self.assertEqual(init.returncode, 0, init.stderr)
            files = list(Path(tmp).rglob("*.json"))
            self.assertEqual(len(files), 2)
            status = subprocess.run(
                [sys.executable, str(HERE / "geo_ledger.py"), "status", "--root", tmp],
                capture_output=True, text=True,
            )
            self.assertIn(status.returncode, (0, 1), status.stderr)
            self.assertIn("轮次", status.stdout)


if __name__ == "__main__":
    unittest.main()
