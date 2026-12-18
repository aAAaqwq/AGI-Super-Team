import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import validate_facts  # noqa: E402


class TestValidateFacts(unittest.TestCase):
    def test_extract_anchors(self):
        anchors = validate_facts.extract_anchors("「原文」 见 `path/run.py` 提升 12.5% [图 1]")
        self.assertIn("「原文」", anchors["quotes"])
        self.assertIn("`path/run.py`", anchors["code"])
        self.assertIn("12.5%", anchors["numbers"])
        self.assertIn("[图 1]", anchors["brackets"])


if __name__ == "__main__":
    unittest.main()
