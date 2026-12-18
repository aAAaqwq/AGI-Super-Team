import subprocess
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent


def run(*args):
    return subprocess.run(
        [sys.executable, *args], capture_output=True, text=True, cwd=HERE
    )


class TestVideoPromptScripts(unittest.TestCase):
    def test_choose_mode_first_frame_exact_composition(self):
        r = run(str(HERE / "choose_mode.py"), "--first-frame", "K01.png",
                "--exact-composition", "--json")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("I2VA", r.stdout)

    def test_choose_mode_ui_text_prefers_code(self):
        r = run(str(HERE / "choose_mode.py"), "--ui-text", "--json")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("CODE", r.stdout)

    def test_prompt_lint_help(self):
        r = run(str(HERE / "prompt_lint.py"), "--help")
        self.assertEqual(r.returncode, 0, r.stderr)


if __name__ == "__main__":
    unittest.main()
