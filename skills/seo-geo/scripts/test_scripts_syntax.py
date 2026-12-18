import py_compile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent


class TestSeoScriptsSyntax(unittest.TestCase):
    def test_all_scripts_compile(self):
        scripts = sorted(HERE.glob("*.py"))
        self.assertTrue(scripts)
        for script in scripts:
            py_compile.compile(str(script), doraise=True)


if __name__ == "__main__":
    unittest.main()
