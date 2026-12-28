import importlib.util
from pathlib import Path


SCRIPT_TEST = (
    Path(__file__).resolve().parents[1]
    / "skills/astock-mainline-forecast/scripts/test_mainline_logic.py"
)
SPEC = importlib.util.spec_from_file_location("test_astock_mainline_forecast", SCRIPT_TEST)
_skill_tests = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(_skill_tests)

DailyMainlineTests = _skill_tests.DailyMainlineTests
JiuyanCollectTests = _skill_tests.JiuyanCollectTests
WeeklyMainlineTests = _skill_tests.WeeklyMainlineTests
