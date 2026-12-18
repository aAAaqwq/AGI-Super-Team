import py_compile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent


class TestVibeTools(unittest.TestCase):
    def test_python_scripts_compile(self):
        for name in ("analyze_bpm.py", "feedback_ingest.py", "make_click.py"):
            py_compile.compile(str(HERE / name), doraise=True)

    def test_hook_ab_files_present(self):
        hook = HERE / "hook_ab"
        for name in ("index.html", "render_ab.cjs", "config.example.json", "package.json"):
            self.assertTrue((hook / name).is_file(), name)


if __name__ == "__main__":
    unittest.main()
