"""Run the canonical multi-websearch executable tests from repository discovery."""

import importlib.util
from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parents[1]
TEST_FILE = ROOT / "skills" / "multi-websearch" / "test_search_sources.py"
SPEC = importlib.util.spec_from_file_location("multi_websearch_tests", TEST_FILE)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


def load_tests(loader, tests, pattern):
    return loader.loadTestsFromModule(MODULE)


if __name__ == "__main__":
    unittest.main()
