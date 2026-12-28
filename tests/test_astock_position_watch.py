import importlib.util
from pathlib import Path


SCRIPT_TEST = (
    Path(__file__).resolve().parents[1]
    / "skills/astock-position-watch/scripts/test_watch_logic.py"
)
SPEC = importlib.util.spec_from_file_location("test_astock_position_watch", SCRIPT_TEST)
_skill_tests = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(_skill_tests)

PositionWatchTests = _skill_tests.PositionWatchTests
FlowTrendTests = _skill_tests.FlowTrendTests
