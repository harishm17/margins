"""The Python mirror of Ask's server side against the real TypeScript (fixtures/ask_state_parity.json)."""
import json
from pathlib import Path


from ask_state import (
    parity_trace,
)

HERE = Path(__file__).resolve().parent
SCENARIOS = HERE / "scenarios" / "ask-original.jsonl"
FIXTURE = HERE / "fixtures" / "ask_state_parity.json"


def scenarios():
    return [json.loads(line) for line in SCENARIOS.read_text().splitlines() if line.strip()]


def test_the_mirror_reproduces_the_fixture_made_by_the_real_typescript():
    """The fixture is written by frontend/scripts/ask-parity-fixture.ts from the real examGuard, planAskTurn,
    tutorEventFor, rungUsed, replyTaught and applyTutorEvent. The same scenarios played through the Python
    mirror, with each turn's scripted route standing in for the router, give the same trace turn by turn."""
    fixture = json.loads(FIXTURE.read_text())
    items = scenarios()
    assert [f["id"] for f in fixture] == [s["id"] for s in items]
    for expected, scenario in zip(fixture, items):
        assert parity_trace(scenario) == expected["turns"], scenario["id"]

