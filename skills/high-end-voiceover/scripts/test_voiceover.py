import py_compile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent


class TestVoiceoverScripts(unittest.TestCase):
    def test_python_scripts_compile(self):
        for name in ("qc_audio.py", "assemble_voiceover.py"):
            py_compile.compile(str(HERE / name), doraise=True)

    def test_build_demo_uses_argument_or_placeholder(self):
        text = (HERE / "build_demo.sh").read_text(encoding="utf-8")
        self.assertIn("${1:-", text)
        self.assertNotIn("/" + "Users/", text)


if __name__ == "__main__":
    unittest.main()
