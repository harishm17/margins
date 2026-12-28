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

from app.api.routes.voice import drill_request
from app.config import settings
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
from app.services.tutor.practice import Rejection, closing_messages as practice_closing, allowed_help, turn_request as practice_turn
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
    "plan of an addition": lambda: plan_messages("Algorithms", _sections(), existing_context="Existing units:\nU1 | Intro"),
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
    "tutor_practice_closing": lambda: practice_closing(practice_request(), ["Step 3 is where this first goes wrong."], "words", None),
    "tutor_practice_closing after a leak": lambda: practice_closing(
        practice_request(), ["Step 3 is where this first goes wrong."], "leak", Rejection(kind="judge", reason="names the second draw's value")
    ),
    "leak_judge": lambda: judge_messages("The answer is 3/28.", "3/28", "A bag holds marbles.", "What is P(both red)?", "", False, ""),
    "leak_judge worked example, after cleared text": lambda: judge_messages(
        "Then the red beads over all is 4 over 10.", "3/28", "A bag holds marbles.", "What is P(both red)?", "", False, "",
        allows=allowed_help(practice_request(move="worked_analogue", rung_allowed=5)),
        cleared="Take a jar of 10 beads with 4 red.",
    ),
    "ask_route": lambda: chat.router_messages(
        "How does merge sort work?", _history(), ["Merge sort", "Hash table"], ReviewedItem(question="Why O(n log n)?", correct_answer="Halving.")
    ),
    "drill_questions": lambda: drill_request("Sorting", "medium", 3, "Merge sort splits the list.", CONCEPT_ROWS)[0],
    "validate_material": lambda: material_check_request("lecture_notes", "lecture-2.pdf", ".pdf", 12, "Merge sort splits the list in half.")[0],
}

# Requests that are fields, not a message list: the cited answer of Ask, and the practice tutor's streamed turn (its
# prompt and the report tool it calls after the text).
FIELDS: Dict[str, Callable[[], Dict[str, Any]]] = {
    "ask_answer": lambda: _answer_kwargs(),
    "ask_answer after a leak": lambda: _answer_kwargs(leak="stated the final value"),
    "tutor_practice": lambda: practice_turn(practice_request()),
    "tutor_practice after a leak": lambda: practice_turn(practice_request(), Rejection(kind="string", reason="stated the answer", values=["3/28"], steps=[2])),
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
    "leak_judge worked example, after cleared text": "3a3822887d6c2100",
    "link_concepts": "d3ecd221c1bf66f2",
    "order_units": "ea1b4c68d52eee44",
    "plan": "824a530a4e1960c3",
    "plan of an addition": "fc6b4397dcf5bdbe",
    "read_page": "237c7244d73d515a",
    "read_scan": "fc1b7f92bdb2c5ab",
    "recall_grading": "b352b301fdb632d6",
    "requote_concepts": "576ba38b0d16560f",
    "review_items": "b329a03738b2a32f",
    "section_notes": "b6aa5cf4be0d724a",
    "solved_examples": "1b2c6629b9db5dc9",
    "support_check": "c6350008fff27c35",
    "topic_quiz": "7b4b6be93d046536",
    "tutor_practice": "ee863dcd86a16664",
    "tutor_practice after a leak": "4c86fad179978df2",
    "tutor_practice_closing": "1eb8179766443d15",
    "tutor_practice_closing after a leak": "d07ed21cd638cd28",
    "tutor_reader check": "0ab3dd58bea9b261",
    "tutor_reader explain": "f55eca9d29f3a37d",
    "tutor_reader restate": "b2cfd403860df2f8",
    "validate_material": "dd68dbb0f5dff76f",
    "warmup": "d9b9a51314bde238",
}

# Where PROMPTS_V2=all gives another request than the unset default, the request it gives.
EXPECTED_V2: Dict[str, str] = {
    "drill_questions": "fd6b38fb264d05cc",
    "extract_concepts": "df082172a7169d93",
    "link_concepts": "1e9912708a4115e8",
    "order_units": "e5003cd650b7537d",
    "plan": "7e74694afc586497",
    "plan of an addition": "3ebe9fdb07140a67",
    "validate_material": "69714e7b07424148",
}

# Which pinned requests each `llm_slot` task sends. A task with none fails the test below.
COVERS: Dict[str, List[str]] = {
    "plan": ["plan", "plan of an addition"],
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
    "tutor_practice_closing": ["tutor_practice_closing", "tutor_practice_closing after a leak"],
    "leak_judge": ["leak_judge", "leak_judge worked example, after cleared text"],
    "ask_route": ["ask_route"],
    "ask_answer": ["ask_answer", "ask_answer after a leak"],
    "voice_drill": ["drill_questions"],
}

# Requests that are pinned but are shared building blocks, not a task of their own.
BLOCKS = {"content v1", "content v2"}
# Tasks whose request the service passes on as the web app sent it (the coach prompt and tools are built in the web
# app, frontend/src/lib/voice/coach-prompt.ts, and pinned there): nothing here to pin.
PASS_THROUGH = {"voice_turn"}


def _request(name: str) -> str:
    return _digest(MESSAGES[name]()) if name in MESSAGES else _digest_kwargs(FIELDS[name]())


@pytest.mark.parametrize("v2", [False, True], ids=["PROMPTS_V2 unset", "PROMPTS_V2=all"])
@pytest.mark.parametrize("name", sorted({*MESSAGES, *FIELDS}))
def test_a_prompt_builder_gives_the_request_the_recordings_were_made_for(name, v2, monkeypatch):
    """Both settings of PROMPTS_V2: the ingest and voice builders differ between them, and production runs either."""
    monkeypatch.setattr(settings, "PROMPTS_V2", "all" if v2 else "")
    expected = {**EXPECTED, **(EXPECTED_V2 if v2 else {})}
    assert name in expected, f"{name}: {_request(name)}"
    assert _request(name) == expected[name], f"the {name} prompt changed: its recordings no longer match"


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
    assert tasks - set(COVERS) - PASS_THROUGH == set(), f"no contract for the task(s) {sorted(tasks - set(COVERS) - PASS_THROUGH)}: add its request to this file"
    assert (set(COVERS) | PASS_THROUGH) - tasks == set(), f"COVERS names a task that no call site states: {sorted((set(COVERS) | PASS_THROUGH) - tasks)}"
    pinned = {*MESSAGES, *FIELDS}
    named = {name for names in COVERS.values() for name in names}
    assert named <= pinned, f"COVERS names a request that is not built here: {sorted(named - pinned)}"
    assert pinned - named - BLOCKS == set(), f"a pinned request no task claims: {sorted(pinned - named - BLOCKS)}"


# What each call asks for besides the request: the model, the output cap and the answer's schema, read from the call
# sites. A different cap or schema changes the answer a recording holds just as a different prompt does.
APP = Path(__file__).resolve().parents[1] / "app"
CALL_METHODS = {"generate_structured", "generate_text", "stream_cited_answer", "stream_turn"}


def _cap_of(node: ast.AST) -> str:
    """The max_tokens a call site passes, as a number where it can be worked out (a literal, or `output_cap(..)`)."""
    from app.services.llm.caps import output_cap

    if isinstance(node, ast.Constant):
        return str(node.value)
    if isinstance(node, ast.Call) and getattr(node.func, "id", "") == "output_cap" and node.args and isinstance(node.args[0], ast.Constant):
        v1 = node.args[1].value if len(node.args) > 1 and isinstance(node.args[1], ast.Constant) else None
        return str(output_cap(node.args[0].value, v1) if v1 is not None else output_cap(node.args[0].value))
    return ast.unparse(node)


def _call_params() -> Dict[str, List[str]]:
    from app.services.llm.models import resolve_model

    found: Dict[str, set] = {}
    for path in sorted(APP.rglob("*.py")):
        if "services/llm/" in path.as_posix():
            continue
        for node in ast.walk(ast.parse(path.read_text())):
            if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in CALL_METHODS):
                continue
            keywords = {k.arg: k.value for k in node.keywords}
            purpose = keywords.get("purpose")
            if not (isinstance(purpose, ast.Constant) and isinstance(purpose.value, str)):
                continue  # a purpose passed on from the caller: the caller's own call site is read
            schema = ast.unparse(node.args[1]) if node.func.attr == "generate_structured" and len(node.args) > 1 else "-"
            cap = _cap_of(keywords["max_tokens"]) if "max_tokens" in keywords else "-"
            found.setdefault(purpose.value, set()).add(f"{node.func.attr} {schema} max_tokens={cap}")
    return {purpose: [resolve_model(purpose).model, *sorted(sites)] for purpose, sites in sorted(found.items())}


@pytest.mark.parametrize("v2", [False, True], ids=["PROMPTS_V2 unset", "PROMPTS_V2=all"])
def test_each_call_pins_its_model_its_cap_and_its_schema(v2, monkeypatch):
    monkeypatch.setattr(settings, "PROMPTS_V2", "all" if v2 else "")
    assert _call_params() == EXPECTED_CALLS[v2]


# A call's schema and cap are pinned above by their source text, which does not change when the schema or cap behind it
# does: a field reordered in LeakVerdict changed the answer every Ask, reader and practice recording holds and moved no
# pin (Opus final review of the tutor stream, m4). So every schema a call names, and every generated one (`schema`,
# `relevance_schema()`), is also pinned by a digest of its JSON, and each generated cap by its value.
EXPECTED_GENERATED: Dict[str, str] = {
    "relevance_schema()": "7d09d395bb790e29",
    "style_schema()": "a45e6904231abf9c",
    "reply_schema()": "765f7158d0424dde",
    "MaterialCheck": "dfb22e4a13573eb1",
    "MaterialCheckV2": "b265b2ce6e41244b",
    "DrillQuestionSet": "d0b2409609ed42d7",
    "DrillQuestionSetV2": "cb350a2da861f245",
    "RecallGradeResultV2": "1229541605ad6432",
    "RecallGradeResultSpokenV2": "0e198300cf9149d5",
    "SolvedExampleSetV2": "b7c7ef7593c2e56c",
    "InteractiveExampleSetV2": "657ff27a1ff935cf",
    "ConceptExtractionV2": "663c7055700b5438",
    "ConceptLinksV2": "257813fceb7ba3ef",
    "ConceptRequote": "7c14106de370caea",
    "CoursePlan": "d14d15a137219c87",
    "CoursePlanV2": "a13e7845c2767dc9",
    "GapExplanationSetV2": "92501fd39a93b978",
    "LeakVerdict": "aba10e86d8b54fe6",
    "PageRead": "1f14530d05bd08a8",
    "PracticeTutorClosing": "4ae17d29767db579",
    "QuestionSetV2": "2b4109dc587fc9dd",
    "ReaderCheckReplyV2": "e2f56a9c6f3b677c",
    "ReaderTutorReplyV2": "dfaaaccfbf25792e",
    "ReviewItemSetV2": "4fca7334e98f6c52",
    "RouteDecision": "d1d6fa0bd5fe1fcc",
    "ShortAnswerGrade": "15497c39ae2daf18",
    "SupportReport": "64699fb1e1b69177",
    "UnitOrder": "5598093bc6d8d941",
    "WarmupSetV2": "c4d097593bd9415c",
    "cap solved_examples": "24000",
    "cap interactive_examples": "24000",
}


def test_generated_schemas_and_caps_are_pinned_by_what_they_generate():
    import hashlib
    import json

    from app.services.exam_relevance import relevance_schema
    from app.services.exam_style import style_schema
    from app.services.llm import schemas
    from app.services.llm.caps import output_cap
    from app.services.tutor.practice import reply_schema

    classes = {"relevance_schema()": relevance_schema(), "style_schema()": style_schema(), "reply_schema()": reply_schema()}
    from app.services.page_reader import schema as page_schema

    named = {
        site.split()[1]
        for calls in EXPECTED_CALLS.values()
        for sites in calls.values()
        for site in sites[1:]
        if site.startswith("generate_structured ") and site.split()[1][0].isupper()
    } | {name for name in EXPECTED_GENERATED if name[0].isupper()}
    modules = (schemas, page_schema)
    unfound = sorted(name for name in named if not any(hasattr(m, name) for m in modules))
    assert not unfound, f"a call names a schema this test cannot find, so it is not pinned: {unfound}; add its module"
    classes.update({name: getattr(next(m for m in modules if hasattr(m, name)), name) for name in named})
    found = {
        name: hashlib.sha256(json.dumps(cls.model_json_schema(), sort_keys=True).encode()).hexdigest()[:16] for name, cls in classes.items()
    }
    found.update({f"cap {call}": str(output_cap(call)) for call in ("solved_examples", "interactive_examples")})
    assert found == EXPECTED_GENERATED


# Every field of a response schema that looks like a reference to something in the request must be one replay knows how
# to move (llm/anchors.py REFERENCE_FIELDS) or one that is not a reference (OWN_FIELDS): a new kind cannot be added
# silently, since a recording of it would be mapped by position.
def test_every_reference_field_of_a_response_schema_has_an_anchor():
    import inspect
    import re

    from pydantic import BaseModel

    from app.services.llm import schemas
    from app.services.llm.anchors import OWN_FIELDS, REFERENCE_FIELDS

    looks_like_one = re.compile(r"(^id$|_id$|_ids$|^index$|_index$|_indexes$|_key$|_keys$|^key$|^order$|^exam$|excerpt)")
    unknown = sorted(
        {
            f"{name}.{field}"
            for name, cls in vars(schemas).items()
            if inspect.isclass(cls) and issubclass(cls, BaseModel) and cls.__module__ == schemas.__name__
            for field in cls.model_fields
            if looks_like_one.search(field) and field not in REFERENCE_FIELDS and field not in OWN_FIELDS
        }
    )
    assert unknown == [], f"a response field may point into the request and replay has no anchor for it: {unknown}"


EXPECTED_CALLS: Dict[bool, Dict[str, List[str]]] = {
    False: {  # PROMPTS_V2 unset
        'exam_questions': ['claude-opus-5-5', 'generate_structured QuestionSetV2 max_tokens=24000'],
        'exam_style': ['claude-opus-5-5', 'generate_structured relevance_schema() max_tokens=12000', 'generate_structured style_schema() max_tokens=8000'],
        'extract_concepts': ['claude-opus-5-5', 'generate_structured ConceptExtractionV2 if v2 else ConceptExtraction max_tokens=16000'],
        'extract_topics': ['claude-opus-5-5', 'generate_structured CoursePlan max_tokens=16000', 'generate_structured CoursePlanV2 max_tokens=16000'],
        'gap_explainer': ['claude-opus-5-5', 'generate_structured GapExplanationSetV2 max_tokens=12000'],
        'grade_short_answer': ['claude-haiku-5-5', 'generate_structured ShortAnswerGrade max_tokens=2000'],
        'interactive_examples': ['claude-opus-5-5', 'generate_structured schema max_tokens=cap'],
        'link_concepts': ['claude-opus-5-5', "generate_structured ConceptLinksV2 if prompts_v2('ingest') else ConceptLinks max_tokens=8000"],
        'order_units': ['claude-haiku-5-5', 'generate_structured UnitOrder max_tokens=2000'],
        'read_page': ['claude-haiku-5-5', 'generate_structured PageRead max_tokens=8000'],
        'read_scan': ['claude-opus-5-5', 'generate_structured PageRead max_tokens=8000'],
        'recall_grading': ['claude-sonnet-5-5', 'generate_structured schema max_tokens=8000'],
        'requote_concepts': ['claude-opus-5-5', 'generate_structured ConceptRequote max_tokens=16000'],
        'review_items': ['claude-opus-5-5', 'generate_structured ReviewItemSetV2 max_tokens=24000'],
        'router': ['claude-haiku-5-5', 'generate_structured LeakVerdict max_tokens=3000', 'generate_structured RouteDecision max_tokens=2000', 'generate_structured SupportReport max_tokens=16000'],
        'section_notes': ['claude-opus-5-5', 'generate_text - max_tokens=12000'],
        'solved_examples': ['claude-opus-5-5', 'generate_structured schema max_tokens=cap'],
        'topic_quiz': ['claude-opus-5-5', 'generate_structured QuestionSetV2 max_tokens=24000'],
        'tutor': ['claude-sonnet-5-5', 'generate_structured PracticeTutorClosing max_tokens=2000', 'generate_structured ReaderCheckReplyV2 max_tokens=4000', 'generate_structured ReaderTutorReplyV2 max_tokens=4000', 'stream_turn - max_tokens=4000'],
        'validate_material': ['claude-haiku-5-5', 'generate_structured schema max_tokens=2000'],
        'voice_drill': ['claude-haiku-5-5', 'generate_structured schema max_tokens=8000'],
        'warmup': ['claude-opus-5-5', 'generate_structured WarmupSetV2 max_tokens=12000'],
    },
    True: {  # PROMPTS_V2=all
        'exam_questions': ['claude-opus-5-5', 'generate_structured QuestionSetV2 max_tokens=24000'],
        'exam_style': ['claude-opus-5-5', 'generate_structured relevance_schema() max_tokens=12000', 'generate_structured style_schema() max_tokens=8000'],
        'extract_concepts': ['claude-opus-5-5', 'generate_structured ConceptExtractionV2 if v2 else ConceptExtraction max_tokens=24000'],
        'extract_topics': ['claude-opus-5-5', 'generate_structured CoursePlan max_tokens=16000', 'generate_structured CoursePlanV2 max_tokens=32000'],
        'gap_explainer': ['claude-opus-5-5', 'generate_structured GapExplanationSetV2 max_tokens=12000'],
        'grade_short_answer': ['claude-haiku-5-5', 'generate_structured ShortAnswerGrade max_tokens=2000'],
        'interactive_examples': ['claude-opus-5-5', 'generate_structured schema max_tokens=cap'],
        'link_concepts': ['claude-opus-5-5', "generate_structured ConceptLinksV2 if prompts_v2('ingest') else ConceptLinks max_tokens=16000"],
        'order_units': ['claude-haiku-5-5', 'generate_structured UnitOrder max_tokens=4000'],
        'read_page': ['claude-haiku-5-5', 'generate_structured PageRead max_tokens=12000'],
        'read_scan': ['claude-opus-5-5', 'generate_structured PageRead max_tokens=12000'],
        'recall_grading': ['claude-sonnet-5-5', 'generate_structured schema max_tokens=8000'],
        'requote_concepts': ['claude-opus-5-5', 'generate_structured ConceptRequote max_tokens=16000'],
        'review_items': ['claude-opus-5-5', 'generate_structured ReviewItemSetV2 max_tokens=24000'],
        'router': ['claude-haiku-5-5', 'generate_structured LeakVerdict max_tokens=3000', 'generate_structured RouteDecision max_tokens=2000', 'generate_structured SupportReport max_tokens=16000'],
        'section_notes': ['claude-opus-5-5', 'generate_text - max_tokens=12000'],
        'solved_examples': ['claude-opus-5-5', 'generate_structured schema max_tokens=cap'],
        'topic_quiz': ['claude-opus-5-5', 'generate_structured QuestionSetV2 max_tokens=24000'],
        'tutor': ['claude-sonnet-5-5', 'generate_structured PracticeTutorClosing max_tokens=2000', 'generate_structured ReaderCheckReplyV2 max_tokens=4000', 'generate_structured ReaderTutorReplyV2 max_tokens=4000', 'stream_turn - max_tokens=4000'],
        'validate_material': ['claude-haiku-5-5', 'generate_structured schema max_tokens=4000'],
        'voice_drill': ['claude-haiku-5-5', 'generate_structured schema max_tokens=12000'],
        'warmup': ['claude-opus-5-5', 'generate_structured WarmupSetV2 max_tokens=12000'],
    },
}
