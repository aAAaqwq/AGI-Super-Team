import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import validate_submission_fields as validate_fields  # noqa: E402


class TestValidateFields(unittest.TestCase):
    def _sample(self):
        return (
            "软件开发环境/工具：Python 3.11\n"
            "运行支撑环境/支持软件：Linux\n"
            "【开发目的】\n用于软著申报材料编写\n"
            "【软件主要功能】\n" + "功" * 600 + "\n"
            "【软件技术特点】\n自动化校验与交叉核对\n"
        )

    def test_extract_labeled_fields(self):
        sample = self._sample()
        self.assertEqual(
            validate_fields.extract_text(sample, "软件开发环境 / 开发工具", "x"),
            "Python 3.11",
        )
        self.assertEqual(
            validate_fields.extract_text(sample, "开发目的", "x"),
            "用于软著申报材料编写",
        )

    def test_validate_passes_for_complete_fields(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "filing.md"
            path.write_text(self._sample(), encoding="utf-8")
            report = validate_fields.validate(path)
            self.assertTrue(all(v["passed"] for v in report["fields"].values()))


if __name__ == "__main__":
    unittest.main()
