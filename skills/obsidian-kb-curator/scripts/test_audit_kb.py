import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import audit_kb  # noqa: E402


class TestObsidianAudit(unittest.TestCase):
    def test_strip_code_keeps_wikilinks_outside_code(self):
        text = "[[真实链接]]\n```\n[[代码内链接]]\n```\n`[[行内代码]]`"
        stripped = audit_kb.strip_code(text)
        self.assertIn("[[真实链接]]", stripped)
        self.assertNotIn("[[代码内链接]]", stripped)
        self.assertNotIn("[[行内代码]]", stripped)


if __name__ == "__main__":
    unittest.main()
