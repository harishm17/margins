"""Each prompt's request, for one frozen input, pinned by hash.

This is not a test of wording. The replay recordings of the workflow suite are keyed by the request text, so a prompt
that changes by one character misses every recording of its call, and a re-record costs real money. A prompt change
is welcome when it is meant; this test makes it a visible, deliberate step: it fails, and the failure says which
prompt moved. Then update the hash here, and re-seed or re-record the recordings of that call (the module docstring of
app/services/llm/replay_provider.py says how). No model is called.

Every call site that states a slot (`llm_slot("task", ...)`) must be covered here: `COVERS` names, for each task, the
requests below that it sends, and a test fails when a task has none, so a new prompt cannot be added without a
contract. The request is built by the same function the generator calls (never a copy of its text).
"""
from __future__ import annotations

import ast
import hashlib
import json
from pathlib import Path
from typing import Any, Callable, Dict, List

import pytest

from app.api.routes.voice import VoiceTurnRequest, drill_request, turn_request
from app.services import chat
from app.services.chat import ReviewedItem, RouteResult, TutorParams
from app.services.concepts.extractor import extraction_messages
from app.services.concepts.linker import link_messages
from app.services.concepts.requote import requote_messages
from app.services.content_generator.context import content_messages
from app.services.content_generator.examples import ExamplesGenerator
from app.services.content_generator.gap_explainer import _messages as gap_messages
from app.services.content_generator.notes import NotesGenerator
from app.services.content_generator.quiz import QuestionType, QuizGenerator
from app.services.content_generator.review_items import review_messages
from app.services.content_generator.support_check import _messages as support_messages
from app.services.content_generator.warmup import warmup_messages
from app.services.course_planner import Section, ValidTopic, ValidUnit, order_units_messages, plan_messages
from app.services.document_processor.validator import material_check_request
from app.services.exam_generator import ExamGenerator
from app.services.exam_grader import ExamGrader
from app.services.exam_relevance import _messages as relevance_messages
from app.services.exam_style import _messages as style_messages
from app.services.llm.base import ImagePart, LLMMessage
from app.services.llm.replay_provider import normalise
from app.services.page_reader.reader import build_messages as page_messages
from app.services.recall_grader import build_messages as recall_messages
from app.services.tutor.leak import judge_messages
from app.services.tutor.practice import Rejection, build_messages as practice_messages
from app.services.tutor.reader import build_messages as reader_messages
from tests.test_prompts_v2_tutor import check_request, practice_request, reader_request, recall_request

CHUNKS: List[Dict[str, Any]] = [
    {
        "id": f"00000000-0000-4000-8000-00000000000{n}",
        "material_id": "00000000-0000-4000-8000-0000000000aa",
        "filename": "lecture-2.pdf",
        "chunk_text": f"Merge sort splits the list in half (part {n}).",
        "section_hierarchy": "Chapter 2 > Sorting",
        "page_start": n,
        "page_end": n,
    }
    for n in (1, 2, 3)
]
TOPIC = {"name": "Sorting", "description": "How lists are put in order."}
CONCEPTS = {
    "c1": {"topic_id": "t1", "name": "Merge sort", "summary": "Split, sort, merge."},
    "c2": {"topic_id": "t2", "name": "Hash table", "summary": "Keys map to buckets."},
}
CONCEPT_ROWS = [
    {"id": "k1", "name": "Merge sort", "summary": "Split, sort, merge."},
    {"id": "k2", "name": "Hash table", "summary": "Keys map to buckets."},
]
NEIGHBOURS = [{"id": "k9", "name": "Quick sort", "summary": "Partition, then sort the parts."}]


def _digest(messages: List[LLMMessage]) -> str:
    """The request as replay keys it: roles, text and cache flag, with ids numbered by first appearance."""
    body = [[m.role, m.content if isinstance(m.content, str) else str(m.content), bool(getattr(m, "cache", False))] for m in messages]
    text, _ = normalise(json.dumps(body, ensure_ascii=False))
    return hashlib.sha256(text.encode()).hexdigest()[:16]


def _digest_kwargs(request: Dict[str, Any]) -> str:
    """A request that is not a message list (a cited answer, a coach turn): its fields as replay keys them."""
    body = {key: (value if isinstance(value, (str, int, bool, type(None))) else repr(value)) for key, value in request.items()}
    text, _ = normalise(json.dumps(body, ensure_ascii=False, sort_keys=True))
    return hashlib.sha256(text.encode()).hexdigest()[:16]


def _sections() -> List[Section]:
    return [Section(id="S1", material_id="m1", filename="lecture-2.pdf", chunk_start=0, chunk_end=2, page_start=1, page_end=3, tokens=900, heading="Sorting", snippet="Merge sort splits")]


def _units() -> List[ValidUnit]:
    topic = ValidTopic(key="t1", name="Sorting", description="d", objectives=["o"], keywords=["k"], section_ids=["S1"], prerequisite_keys=[], estimated_minutes=30)
    return [ValidUnit(title="Sorting", week_label="Week 1", summary="s", existing_unit_key=None, topics=[topic]),
            ValidUnit(title="Hashing", week_label=None, summary="s", existing_unit_key=None, topics=[topic])]


def _history() -> List[LLMMessage]:
    return [LLMMessage(role="user", content="What is a heap?"), LLMMessage(role="assistant", content="A tree where a parent beats its children.")]


def _answer_kwargs(**over: Any) -> Dict[str, Any]:
    route = RouteResult(intent="understand", concepts=["Merge sort"])
    asked = chat.asked_text("How does merge sort work?", route, TutorParams(), None)
    return chat.answer_request(asked + chat.leak_notice(over.get("leak")), _history(), CHUNKS[:2])


MESSAGES: Dict[str, Callable[[], List[LLMMessage]]] = {
    "link_concepts": lambda: link_messages(CONCEPTS, {"t1": "Sorting", "t2": "Hashing"}, {"c1": ["splits"], "c2": []}, [("c1", "c2")]),
    "content v2": lambda: content_messages("Sorting", "How lists are put in order.", CHUNKS, "Write the notes.", course_map="Sorting; Hashing"),
    "content v1": lambda: content_messages("Sorting", "How lists are put in order.", CHUNKS, "Write the notes.", v2=False),
    "section_notes": lambda: NotesGenerator.notes_messages("Sorting", "How lists are put in order.", CHUNKS, "comprehensive", True, None, False, "Sorting; Hashing", True),
    "topic_quiz": lambda: QuizGenerator.quiz_messages(5, "Sorting", "d", CHUNKS, [QuestionType.MULTIPLE_CHOICE, QuestionType.SHORT_ANSWER], "medium", None, False, "Sorting; Hashing"),
    "warmup": lambda: warmup_messages("Sorting", "d", CHUNKS, 3, "1 easy, 1 medium, 1 hard", "", "Sorting; Hashing"),
    "solved_examples": lambda: ExamplesGenerator.solved_examples_messages("Sorting", "d", CHUNKS, 2, "medium", None, False, "Sorting; Hashing", ""),
    "interactive_examples": lambda: ExamplesGenerator.interactive_examples_messages("Sorting", "d", CHUNKS, 2, "medium", None, False, "Sorting; Hashing", ""),
    "review_items": lambda: review_messages(
        "Sorting", "d", CHUNKS,
        [{"concept_id": "k1", "mode": "discrimination", "difficulty": "medium"}],
        {c["id"]: c for c in CONCEPT_ROWS}, {"k1": NEIGHBOURS}, CONCEPT_ROWS, NEIGHBOURS, "", False, "Sorting; Hashing",
    ),
    "exam_questions": lambda: ExamGenerator.exam_questions_messages(
        {"id": "t1", "name": "Sorting", "description": "d"}, CHUNKS, {"multiple_choice": 2, "short_answer": 1}, "medium", "", CONCEPT_ROWS, NEIGHBOURS, "", "", "Sorting; Hashing",
    ),
    "grade_short_answer": lambda: ExamGrader.short_answer_messages(
        {"question_text": "Why is merge sort O(n log n)?", "sample_answer": "It halves the list log n times and merges in n.", "key_points": ["halving", "linear merge"], "points": 3, "concept_ids": ["k1"]},
        "Because it splits the list in half and merges.", "I thought about the recursion tree.",
    ),
    "extract_concepts": lambda: extraction_messages(TOPIC, CHUNKS, "Sorting; Hashing", ["Explain merge sort"], {}),
    "requote_concepts": lambda: requote_messages(TOPIC, CHUNKS, "Sorting; Hashing", [{"id": "k1", "name": "Merge sort", "summary": "Split, sort, merge."}]),
    "plan": lambda: plan_messages("Algorithms", _sections(), syllabus_text="Week 1: sorting", exam_names=["midterm.pdf"]),
    "order_units": lambda: order_units_messages(_units(), "Week 1: sorting. Week 2: hashing."),
    "exam_relevance": lambda: relevance_messages(
        [{"key": "T1", "name": "Sorting", "objectives": ["Explain merge sort"]}], [{"filename": "midterm.pdf", "body": "1. Sort [3,1,2]."}]
    ),
    "exam_style": lambda: style_messages("1. Sort [3,1,2]. Show your steps.", "midterm.pdf"),
    "gap_explainer": lambda: gap_messages(
        "Sorting", [{"id": "g1", "text": "Merge sort halves the list.", "misconception": "", "concept_name": "Merge sort"}], CHUNKS[:1], {"g1": 1}
    ),
    "support_check": lambda: support_messages([{"question": "What does merge sort do?", "answer": "Splits"}], [[1]], CHUNKS, [1]),
    "read_page": lambda: page_messages(ImagePart(data=b"png", media_type="image/png"), "Page 3", "A typed text layer."),
    "read_scan": lambda: page_messages(ImagePart(data=b"png", media_type="image/png"), "Page 3", None),
    "recall_grading": lambda: recall_messages(recall_request()),
    "tutor_reader explain": lambda: reader_messages(reader_request()),
    "tutor_reader check": lambda: reader_messages(check_request()),
    "tutor_reader restate": lambda: reader_messages(reader_request(turn="restate")),
    "tutor_practice": lambda: practice_messages(practice_request()),
    "tutor_practice after a leak": lambda: practice_messages(practice_request(), Rejection(kind="string", reason="stated the answer", values=["3/28"], steps=[2])),
    "leak_judge": lambda: judge_messages("The answer is 3/28.", "3/28", "A bag holds marbles.", "What is P(both red)?", "", False, "", False),
    "ask_route": lambda: chat.router_messages(
        "How does merge sort work?", _history(), ["Merge sort", "Hash table"], ReviewedItem(question="Why O(n log n)?", correct_answer="Halving.")
    ),
    "drill_questions": lambda: drill_request("Sorting", "medium", 3, "Merge sort splits the list.", CONCEPT_ROWS)[0],
    "validate_material": lambda: material_check_request("lecture_notes", "lecture-2.pdf", ".pdf", 12, "Merge sort splits the list in half.")[0],
}

# Requests that are fields, not a message list: the cited answer of Ask and the coach turn of the voice session.
FIELDS: Dict[str, Callable[[], Dict[str, Any]]] = {
    "ask_answer": lambda: _answer_kwargs(),
    "ask_answer after a leak": lambda: _answer_kwargs(leak="stated the final value"),
    "voice_turn": lambda: turn_request(
        VoiceTurnRequest(
            user_id="u1", project_id="p1", session_id="s1", system="You are the coach.",
            messages=[{"role": "user", "content": "Quiz me on sorting."}], tools=[{"name": "grade"}],
        )
    ),
}

# The pinned requests. Update one on purpose when its prompt is changed on purpose (see the docstring).
EXPECTED: Dict[str, str] = {
    "ask_answer": "eb7265af3f0181e3",
    "ask_answer after a leak": "a0c74c7d394da62e",
    "ask_route": "78429cd980ec6685",
    "content v1": "1f6f37729e3c14fd",
    "content v2": "2635002ca2348906",
    "drill_questions": "556c06c0677d449f",
    "exam_questions": "6a61464128045ccb",
    "exam_relevance": "b4f08b5b68badff3",
    "exam_style": "0ab961171578a8bd",
    "extract_concepts": "e5b785a4d1c5a466",
    "gap_explainer": "2d0f2dd6fba76038",
    "grade_short_answer": "4bb71fb3c18d070e",
    "interactive_examples": "bbe53e24f818f3f1",
    "leak_judge": "8993bf5dedf828c3",
    "link_concepts": "d3ecd221c1bf66f2",
    "order_units": "ea1b4c68d52eee44",
    "plan": "824a530a4e1960c3",
    "read_page": "237c7244d73d515a",
    "read_scan": "fc1b7f92bdb2c5ab",
    "recall_grading": "b352b301fdb632d6",
    "requote_concepts": "576ba38b0d16560f",
    "review_items": "b329a03738b2a32f",
    "section_notes": "b6aa5cf4be0d724a",
    "solved_examples": "1b2c6629b9db5dc9",
    "support_check": "c6350008fff27c35",
    "topic_quiz": "7b4b6be93d046536",
    "tutor_practice": "d9c3891a54f3bc80",
    "tutor_practice after a leak": "4893e1acf0e6a596",
    "tutor_reader check": "0ab3dd58bea9b261",
    "tutor_reader explain": "f55eca9d29f3a37d",
    "tutor_reader restate": "b2cfd403860df2f8",
    "validate_material": "dd68dbb0f5dff76f",
    "voice_turn": "f41a464c27d5e2ff",
    "warmup": "d9b9a51314bde238",
}

# Which pinned requests each `llm_slot` task sends. A task with none fails the test below.
COVERS: Dict[str, List[str]] = {
    "plan": ["plan"],
    "order_units": ["order_units"],
    "read_page": ["read_page"],
    "read_scan": ["read_scan"],
    "validate_material": ["validate_material"],
    "extract_concepts": ["extract_concepts"],
    "requote_concepts": ["requote_concepts"],
    "link_concepts": ["link_concepts"],
    "section_notes": ["section_notes"],
    "topic_quiz": ["topic_quiz"],
    "warmup": ["warmup"],
    "solved_examples": ["solved_examples"],
    "interactive_examples": ["interactive_examples"],
    "review_items": ["review_items"],
    "gap_explainer": ["gap_explainer"],
    "support_check": ["support_check"],
    "exam_questions": ["exam_questions"],
    "exam_relevance": ["exam_relevance"],
    "exam_style": ["exam_style"],
    "grade_short_answer": ["grade_short_answer"],
    "recall_grading": ["recall_grading"],
    "tutor_reader": ["tutor_reader explain", "tutor_reader check", "tutor_reader restate"],
    "tutor_practice": ["tutor_practice", "tutor_practice after a leak"],
    "leak_judge": ["leak_judge"],
    "ask_route": ["ask_route"],
    "ask_answer": ["ask_answer", "ask_answer after a leak"],
    "voice_turn": ["voice_turn"],
    "voice_drill": ["drill_questions"],
}

# Requests that are pinned but are shared building blocks, not a task of their own.
BLOCKS = {"content v1", "content v2"}


def _request(name: str) -> str:
    return _digest(MESSAGES[name]()) if name in MESSAGES else _digest_kwargs(FIELDS[name]())


@pytest.mark.parametrize("name", sorted({*MESSAGES, *FIELDS}))
def test_a_prompt_builder_gives_the_request_the_recordings_were_made_for(name):
    assert name in EXPECTED, f"{name}: {_request(name)}"
    assert _request(name) == EXPECTED[name], f"the {name} prompt changed: its recordings no longer match"


def _slot_tasks() -> set:
    """Every task named at an `llm_slot("task", ...)` call site of the service, read from the source."""
    tasks = set()
    for path in Path(__file__).resolve().parents[1].joinpath("app").rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text())):
            if isinstance(node, ast.Call) and getattr(node.func, "id", getattr(node.func, "attr", "")) == "llm_slot" and node.args:
                tasks |= {c.value for c in ast.walk(node.args[0]) if isinstance(c, ast.Constant) and isinstance(c.value, str)}
    return tasks


def test_every_slot_task_has_a_pinned_request_so_a_new_prompt_cannot_be_added_without_one():
    tasks = _slot_tasks()
    assert tasks - set(COVERS) == set(), f"no contract for the task(s) {sorted(tasks - set(COVERS))}: add its request to this file"
    assert set(COVERS) - tasks == set(), f"COVERS names a task that no call site states: {sorted(set(COVERS) - tasks)}"
    pinned = {*MESSAGES, *FIELDS}
    named = {name for names in COVERS.values() for name in names}
    assert named <= pinned, f"COVERS names a request that is not built here: {sorted(named - pinned)}"
    assert pinned - named - BLOCKS == set(), f"a pinned request no task claims: {sorted(pinned - named - BLOCKS)}"
