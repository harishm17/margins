"""Every model call states what it is about (app/services/llm/slot.py).

Replay finds a recording by this statement, so a call site without one would fall back to byte matching, the thing
that cost a $4 to $5 re-record whenever a harmless change touched the data of a request.
"""
import ast
from pathlib import Path

import pytest

from app.services.llm import slot
from app.services.llm.slot import MissingSlotError, digest, llm_slot, require_slot, set_digest

APP = Path(__file__).resolve().parents[1] / "app"
CALLS = {"generate_text", "generate_structured", "stream_cited_answer", "stream_turn"}
# The provider layers themselves pass calls through; the slot is the caller's.
SKIP = {APP / "services" / "billing.py"}


def _unslotted(path: Path):
    tree = ast.parse(path.read_text())
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    for node in ast.walk(tree):
        if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in CALLS):
            continue
        up, slotted = node, False
        while up in parents:
            up = parents[up]
            if isinstance(up, (ast.With, ast.AsyncWith)) and any(
                isinstance(item.context_expr, ast.Call) and getattr(item.context_expr.func, "id", "") == "llm_slot" for item in up.items
            ):
                slotted = True
                break
        if not slotted:
            yield f"{path.relative_to(APP.parent)}:{node.lineno}"


def test_every_model_call_site_sets_a_slot():
    missing = [
        site
        for path in sorted(APP.rglob("*.py"))
        if "services/llm/" not in path.as_posix() and path not in SKIP
        for site in _unslotted(path)
    ]
    assert missing == [], "model calls outside `with llm_slot(...)`: " + ", ".join(missing)



def _unclosed_reads(path: Path):
    """`async for` loops (and async comprehensions) whose stream is not a name bound by an enclosing `async with`."""
    tree = ast.parse(path.read_text())
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    loops = [(node, node.iter) for node in ast.walk(tree) if isinstance(node, ast.AsyncFor)]
    loops += [(node, node.iter) for node in ast.walk(tree) if isinstance(node, ast.comprehension) and node.is_async]
    for node, stream in loops:
        bound, up = False, node
        while isinstance(stream, ast.Name) and up in parents and not bound:
            up = parents[up]
            if isinstance(up, ast.AsyncWith):
                bound = any(isinstance(item.optional_vars, ast.Name) and item.optional_vars.id == stream.id for item in up.items)
            if isinstance(up, (ast.FunctionDef, ast.AsyncFunctionDef)):
                break
        if not bound:
            yield f"{path.relative_to(APP.parent)}:{getattr(node, 'lineno', getattr(stream, 'lineno', 0))}"


def test_every_stream_is_read_inside_a_block_that_closes_it():
    """Tutor stream, 2026-12-05: a generator that re-yielded another stream left it to the garbage collector when the
    reader stopped early. The collector closed it from another task, where `llm_slot` could not reset its context
    variable (ValueError), and the recorder and the bill heard of the end late. A stream is read through
    `async with aclosing(...) as name` (or a client's own stream manager), so it is closed in the reader's task."""
    unclosed = [site for path in sorted(APP.rglob("*.py")) for site in _unclosed_reads(path)]
    assert unclosed == [], "streams read outside `async with aclosing(...) as ...`: " + ", ".join(unclosed)

class TestSlot:
    def test_a_slot_is_stated_whole_not_inherited(self):
        with llm_slot("outer", topic="Limits", said="x"):
            with llm_slot("inner", n=1):
                assert slot.current_slot() == {"task": "inner", "n": 1}
            assert slot.current_slot() == {"task": "outer", "topic": "Limits", "said": "x"}
        assert slot.current_slot() is None

    def test_a_field_that_is_not_a_plain_value_is_logged_in_production_and_raises_in_strict_mode(self, monkeypatch):
        monkeypatch.setattr(slot, "STRICT", False)
        with llm_slot("t", topic=["not", "plain"]):  # production never raises from a slot
            assert slot.current_slot()["task"] == "t"
        monkeypatch.setattr(slot, "STRICT", True)
        with pytest.raises(TypeError):
            with llm_slot("t", topic=["not", "plain"]):
                pass

    def test_a_slot_built_twice_with_fresh_ids_dates_and_emails_is_equal(self):
        def build(uid, day, mail):
            return digest(f"concept {uid}: due {day}\n{uid} wrote to {mail}", set_digest([uid + " x"]))

        a = build("0f8fad5b-d9cb-469f-a165-70867728950e", "2026-12-05", "a@b.co")
        b = build("7c9e6679-7425-40de-944b-e07fc1f90ae7", "2027-01-09", "c@d.org")
        assert a == b

    def test_digests_ignore_case_spacing_and_order(self):
        assert digest("The  answer\n") == digest("the answer")
        assert set_digest(["b", "a"]) == set_digest(["a", "b"]) != set_digest(["a"])

    def test_a_call_with_no_slot_raises_when_strict_and_is_otherwise_logged(self, monkeypatch):
        monkeypatch.setattr(slot, "STRICT", False)
        assert require_slot("text purpose=x") is None
        monkeypatch.setattr(slot, "STRICT", True)
        with pytest.raises(MissingSlotError):
            require_slot("text purpose=x")
        with llm_slot("t"):
            assert require_slot("text purpose=x") == {"task": "t"}


class TestSlotsNameTheirInputs:
    """Conflicts found when seeding a logical folder: one topic title prepared from other files, or asked for another
    count, difficulty or focus, took the same slot. A slot carries what the answer depends on."""

    @staticmethod
    async def _quiz_slot(chunks, **kwargs):
        from unittest.mock import AsyncMock, MagicMock, patch

        from app.services.content_generator.quiz import QuizGenerator
        from app.services.llm.schemas import QuestionSet
        from app.services.llm.slot import current_slot
        from tests.context_stub import stub_topic_context

        seen = []
        llm = MagicMock()

        async def structured(*args, **kw):
            seen.append(dict(current_slot() or {}))
            return QuestionSet(questions=[])

        llm.generate_structured = AsyncMock(side_effect=structured)
        with stub_topic_context(chunks), patch("app.services.llm.factory.LLMFactory.get_provider", return_value=llm):
            try:
                await QuizGenerator().generate_quiz("t1", "Problems", "desc", **kwargs)
            except Exception:  # no usable question: the slot is all this reads
                pass
        return seen[0]

    @staticmethod
    def _chunk(file_id, filename, text="Merge sort halves the list."):
        return {"id": f"c-{file_id}", "chunk_text": text, "section_hierarchy": "1", "page_start": 1, "page_end": 1,
                "filename": filename, "file_id": file_id, "category": "lecture_notes", "relevance_score": 0.9}

    @pytest.mark.asyncio
    async def test_the_same_topic_from_two_file_sets_has_two_slots(self):
        course_a = [self._chunk("sha-a", "lecture-1.pdf")]
        course_b = [self._chunk("sha-b", "lecture-2.pdf"), self._chunk("sha-a", "lecture-1.pdf")]
        assert (await self._quiz_slot(course_a))["files"] != (await self._quiz_slot(course_b))["files"]
        # a replaced file (same name, other bytes) is another file
        assert (await self._quiz_slot([self._chunk("sha-a2", "lecture-1.pdf")]))["files"] != (await self._quiz_slot(course_a))["files"]

    @pytest.mark.asyncio
    async def test_files_in_another_order_and_a_changed_extraction_keep_the_slot(self):
        one, two = self._chunk("sha-a", "a.pdf"), self._chunk("sha-b", "b.pdf")
        fixed = [self._chunk("sha-b", "b.pdf", "Merge sort halves the list (text fixed)."), self._chunk("sha-a", "a.pdf", "Fixed too.")]
        assert await self._quiz_slot([one, two]) == await self._quiz_slot([two, one]) == await self._quiz_slot(fixed)

    @pytest.mark.asyncio
    async def test_the_ask_leak_judge_keeps_its_slot_when_the_files_come_in_another_order(self):
        """Bug (2026-12-05 perturbation run): the judge's slot hashed the passage text in retrieval order, so two lectures
        in the other order missed the recording of a follow-up's verdict."""
        from unittest.mock import AsyncMock, MagicMock, patch

        from app.services import chat
        from app.services.llm.slot import current_slot
        from app.services.tutor.leak import LeakVerdict

        seen = []

        async def structured(*args, **kw):
            seen.append(dict(current_slot() or {}))
            return LeakVerdict(answer_revealed=False, reason="")

        llm = MagicMock()
        llm.generate_structured = AsyncMock(side_effect=structured)
        one, two = self._chunk("sha-a", "a.pdf"), self._chunk("sha-b", "b.pdf", "Quick sort picks a pivot.")
        fixed = [self._chunk("sha-b", "b.pdf", "Quick sort picks a pivot (text fixed)."), self._chunk("sha-a", "a.pdf", "Fixed too.")]
        with patch("app.services.llm.factory.LLMFactory.get_provider", return_value=llm):
            for chunks in ([one, two], [two, one], fixed, [one]):
                await chat.ask_leak_reason("Try halving it.", chat.RouteResult(intent="check_answer"), chat.TutorParams(),
                                           "Is it 4?", [], chunks)
        assert seen[0] == seen[1] == seen[2] != seen[3]

    @pytest.mark.asyncio
    async def test_another_count_difficulty_or_focus_is_another_slot(self):
        chunks = [self._chunk("sha-a", "a.pdf")]
        base = await self._quiz_slot(chunks, question_count=12, difficulty_level="medium")
        for other in ({"question_count": 8}, {"difficulty_level": "hard"}, {"focus": "Concepts you missed: relations"}):
            assert await self._quiz_slot(chunks, **{"question_count": 12, "difficulty_level": "medium", **other}) != base


class TestSlotsAreOffInProduction:
    """Review minor (2026-12-05): every call hashed its slot, and grade_short_answer read the database for one, in
    production, where nothing reads a slot. One switch (`slot.enabled`) turns it all off."""

    @pytest.mark.asyncio
    async def test_with_replay_and_strict_off_a_call_builds_no_slot_and_asks_the_database_nothing(self, monkeypatch):
        from app.config import settings
        from app.services import course_planner, exam_grader
        from app.services.llm.slot import bytes_digest, current_slot, source_digest

        monkeypatch.setattr(slot, "_forced", None)
        monkeypatch.setattr(slot, "STRICT", False)
        monkeypatch.setattr(settings, "LLM_PROVIDER", "anthropic")

        async def no_query(*args, **kwargs):
            raise AssertionError("a slot read the database in production")

        monkeypatch.setattr(course_planner, "execute_query", no_query)
        monkeypatch.setattr(exam_grader, "execute_query", no_query)
        assert not slot.enabled()
        with llm_slot("t", topic="x") as stated:
            assert stated == {} and current_slot() is None
        assert digest("a") == set_digest(["a"]) == source_digest([{"filename": "a.pdf", "file_id": "h"}]) == bytes_digest(b"page") == ""
        assert await course_planner._syllabus_id("p1") == "" and await exam_grader._concept_names(["c1"]) == ""
        assert require_slot("text purpose=x") is None

        monkeypatch.setattr(settings, "LLM_PROVIDER", "replay")
        assert slot.enabled() and digest("a") != ""
