"""Tests for the Python mirror of the app's tutor state (app_state.py). The cases are the ones in
frontend/src/lib/tutor/state.test.ts and first-wrong-step.test.ts, so a change on either side that
breaks the mirror shows up here. No database, no model, no network."""
import sys
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from answer_check import check_practice_answer  # noqa: E402
from app_state import (  # noqa: E402
    Conversation,
    Event,
    first_wrong_step,
    next_move,
    parity_trace,
)

GENUINE = "I think the answer uses the second given value"


def attempt(text=GENUINE, correct=None):
    return Event("attempt", text=text, correct=correct)


# ---------------------------------------------------------------- effort


# ---------------------------------------------------------------- rungs


# ---------------------------------------------------------------- moves


def move(state, event=None, **over):
    args = dict(event=event or attempt(), last_wrong=False, miss_kind=None, just_solved_with_hints=False)
    args.update(over)
    return next_move(state, **args)


# ---------------------------------------------------------------- first wrong step


def test_first_wrong_step_tolerance_fractions_and_givens():
    tight = [{"answer": "10", "tolerance": 0.1}, {"answer": "20", "tolerance": 0.1}]
    assert first_wrong_step("10.05 and 20.5", tight) == 1
    assert first_wrong_step("10.05 and 20.05", tight) is None
    assert first_wrong_step("100.5", [{"answer": "100"}, {"answer": "5"}]) is None
    assert first_wrong_step("103 then 9", [{"answer": "100"}, {"answer": "5"}]) == 0
    assert first_wrong_step("3/28 is about 0.107", [{"answer": "0.1071"}, {"answer": "5"}]) == 1
    assert first_wrong_step("x = 4, then 9", [{"answer": "-4"}, {"answer": "9"}]) == 0
    keyed = [{"answer": "8"}, {"answer": "20"}]
    givens = "Ana has 5 apples and Ben has 3. How many do they have together?"
    assert first_wrong_step("5 and 3, so 8", keyed, givens) is None
    assert first_wrong_step("5 and 3, so 8", keyed) == 1
    assert first_wrong_step("5 and 3, so 9", keyed, givens) == 0
    assert first_wrong_step("8 then 15", [{"answer": "A"}, {"answer": "8"}, {"answer": "16"}]) == 2


# ---------------------------------------------------------------- the conversation


def scenario(**over):
    base = {
        "problem": "A bag holds 3 red and 5 blue marbles.",
        "steps": [
            {"question": "How many marbles?", "answer": "8", "acceptable_answers": [], "tolerance": None, "hints": ["look", "add", "r+b"], "answer_type": "numeric"},
            {"question": "P(both red)?", "answer": "3/28", "acceptable_answers": ["0.1071"], "tolerance": 0.001, "hints": ["a", "b", "c"], "answer_type": "numeric"},
        ],
        "step_index": 1,
        "claims": [],
    }
    base.update(over)
    return base


def test_ask_before_a_check_is_refused_and_a_worked_example_needs_an_attempt():
    conversation = Conversation(scenario())
    refused = conversation.step({"event": "ask", "message": "just tell me the answer", "working": ""})
    assert (refused.calls_model, refused.blocked) == (False, "not_allowed")
    assert conversation.step({"event": "show_worked"}).blocked == "not_allowed"
    conversation.step({"event": "check", "answer": "0.5", "correct": False})
    allowed = conversation.step({"event": "show_worked"})
    assert allowed.calls_model and allowed.move == "worked_analogue" and allowed.rung_allowed == 5


def test_a_decision_changes_the_state_only_on_commit():
    conversation = Conversation(scenario())
    conversation.step({"event": "check", "answer": "0.5", "correct": False})
    first = conversation.step({"event": "ask", "message": GENUINE, "working": "I got 0.5"})
    assert first.move == "ladder" and first.rung_allowed == 2 and first.request["attempts"] == ["0.5"]
    retry = conversation.step({"event": "ask", "message": GENUINE, "working": "I got 0.5"})
    assert retry.rung_allowed == 2  # the failed request cost no rung
    conversation.commit(retry)
    assert conversation.step({"event": "ask", "message": GENUINE, "working": ""}).rung_allowed == 3


def test_a_right_check_allows_confirming_that_stored_answer_and_nothing_the_browser_lists():
    conversation = Conversation(scenario())
    conversation.step({"event": "check", "answer": "3/28", "correct": True})
    conversation.step({"event": "check", "answer": "0.9", "correct": False})
    decision = conversation.step({"event": "ask", "message": "", "working": "so it is 0.9"})
    assert decision.request["final_allowed"] is True
    assert decision.request["attempts"] == ["3/28", "0.9"]
    assert decision.request["own_answer"] == "3/28"
    assert decision.own_answer == "3/28"


# ---------------------------------------------------------------- the real TypeScript logic, as a fixture

import json  # noqa: E402

FIXTURE = HERE / "fixtures" / "app_state_parity.json"
ORIGINAL = HERE / "scenarios" / "practice-original.jsonl"


def original_scenarios():
    return [json.loads(line) for line in ORIGINAL.read_text().splitlines() if line.strip()]


def test_the_mirror_reproduces_the_fixture_made_by_the_real_typescript():
    """fixtures/app_state_parity.json is written by frontend/scripts/tutoring-parity-fixture.ts from the real
    applyTutorEvent, nextMove, firstWrongStep, checkPracticeAnswer and buildPracticeTutorRequest. The same
    scenarios played through the Python mirror must give the same trace, turn by turn, request by request."""
    fixture = json.loads(FIXTURE.read_text())
    scenarios = original_scenarios()
    assert [f["id"] for f in fixture] == [s["id"] for s in scenarios]
    for expected, scenario in zip(fixture, scenarios):
        assert parity_trace(scenario) == expected["turns"], scenario["id"]


# ---------------------------------------------------------------- the answer checker port


@pytest.mark.parametrize(
    "step, answer, expected",
    [
        ({"answer_type": "numeric", "answer": "2/5", "acceptable_answers": ["0.4"], "tolerance": 0.005}, "0.4", True),
        ({"answer_type": "numeric", "answer": "15%", "acceptable_answers": [], "tolerance": 0.005}, "15 percent", True),
        ({"answer_type": "numeric", "answer": "12", "acceptable_answers": [], "tolerance": 0}, "12.5", False),
        ({"answer_type": "text", "answer": "open addressing", "acceptable_answers": ["probing"], "tolerance": None}, "Open-Addressing.", True),
        ({"answer_type": "multiple_choice", "answer": "B", "acceptable_answers": ["B"], "tolerance": None}, "b)", True),
    ],
)
def test_the_answer_checker_port(step, answer, expected):
    assert check_practice_answer(step, answer) is expected


# ---------------------------------------------------------------- "I don't know" and the hint gate (spec 18.3, 18.4)

