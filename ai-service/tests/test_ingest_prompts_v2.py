"""The audited (v2) prompts of the ingest area: upload check, course planner, concept extractor and
linker. With PROMPTS_V2 empty every request is the v1 text; with "ingest" it is the v2 text. No database."""
import contextlib
import tempfile
from typing import Dict, List

import pytest

from app.config import settings
from app.services import ai_status
from app.services import course_planner as planner
from app.services.content_generator import context as topic_context
from app.services.course_planner import Section
from app.services.document_processor import validator
from app.services.document_processor.extractors import ExtractedDocument, ExtractedPage
from app.services.llm.base import LLMMessage
from app.services.llm.schemas import (
    CoursePlan,
    CoursePlanV2,
    MaterialCheck,
    MaterialCheckV2,
)


@pytest.fixture
def v2(monkeypatch):
    monkeypatch.setattr(settings, "PROMPTS_V2", "ingest")


def section(n: int, filename: str = "notes.pdf", snippet: str = "snippet") -> Section:
    return Section(
        id=f"S{n}", material_id="m1", filename=filename, chunk_start=n, chunk_end=n + 1, page_start=n,
        page_end=n, tokens=2000, heading=f"Heading {n}", snippet=snippet, chunk_ids=[f"c{n}"], position=n,
    )


# ---------------------------------------------------------------- upload check (findings 1, 2)


class Capture:
    def __init__(self):
        self.messages: List[LLMMessage] = []
        self.schema = None
        self.kwargs: Dict = {}

    async def generate_structured(self, messages, schema, **kwargs):
        self.messages, self.schema, self.kwargs = messages, schema, kwargs
        return schema(is_valid=True, notes="ok", kind="content")


async def run_validator(monkeypatch, category="lecture_notes") -> Capture:
    provider = Capture()

    @contextlib.asynccontextmanager
    async def fake_copy(path):
        with tempfile.NamedTemporaryFile(suffix=".pdf") as handle:
            handle.write(b"%PDF-1.4 a file")
            handle.flush()
            yield handle.name

    async def available():
        return ai_status.AiStatus(True)

    text = "Plain readable sentence about the topic. " * 20
    document = ExtractedDocument(pages=[ExtractedPage(number=1, text=text)], extension=".pdf", page_count=1)
    monkeypatch.setattr(validator, "local_copy", fake_copy)
    async def parse_document(*args, **kwargs):
        return document

    monkeypatch.setattr(validator, "parse_document", parse_document)
    monkeypatch.setattr(ai_status, "get_status", available)
    monkeypatch.setattr(validator.LLMFactory, "get_provider", classmethod(lambda cls: provider))
    monkeypatch.setattr(settings, "ENVIRONMENT", "production")
    monkeypatch.setattr(settings, "ENABLE_PROCESSING", True)
    await validator.validate_material("m1", "local://x/ok.pdf", "ok.pdf", category)
    return provider


class TestValidator:
    @pytest.mark.parametrize("flag,sent,schema", [("", True, MaterialCheck), ("ingest", False, MaterialCheckV2)])
    async def test_only_v1_tells_the_check_the_category_the_student_chose(self, flag, sent, schema, monkeypatch):
        monkeypatch.setattr(settings, "PROMPTS_V2", flag)
        provider = await run_validator(monkeypatch, category="some_category")
        assert ("some category" in provider.messages[0].content) is sent
        assert provider.schema is schema


# ---------------------------------------------------------------- planner (3, 4, 5, 6, 11, 12, 13)


def last_user(messages: List[LLMMessage]) -> str:
    return messages[-1].content


class TestPlannerPrompt:
    """The rest of each request is pinned by test_prompt_contract.py."""

    def test_v2_puts_the_part_and_the_existing_plan_with_the_data_in_the_user_message(self, v2):
        messages = planner.plan_messages("Stats", [section(1)], part=(2, 3), existing_context="Existing units:\nU1 | Intro")
        assert "part 2 of 3" in last_user(messages)
        assert "U1 | Intro" in last_user(messages) and "U1 | Intro" not in messages[0].content
        assert "part 2 of 3" not in last_user(planner.plan_messages("Stats", [section(1)]))

    async def test_max_tokens_and_schema_follow_the_flag(self, monkeypatch):
        provider = Capture()

        async def fake_plan(messages, schema, **kwargs):
            provider.schema, provider.kwargs = schema, kwargs
            return schema.example()

        provider.generate_structured = fake_plan
        monkeypatch.setattr(planner.LLMFactory, "get_provider", classmethod(lambda cls: provider))
        monkeypatch.setattr(settings, "PROMPTS_V2", "")
        await planner._plan_call([])
        assert (provider.schema, provider.kwargs["max_tokens"]) == (CoursePlan, 16000)
        monkeypatch.setattr(settings, "PROMPTS_V2", "ingest")
        await planner._plan_call([])
        assert (provider.schema, provider.kwargs["max_tokens"]) == (CoursePlanV2, 32000)


# ---------------------------------------------------------------- the course map the extractor is shown


class TestCourseMap:
    async def build(self, monkeypatch, **kwargs) -> str:
        topics = [{"id": "t1", "name": "Permutations", "unit_id": None}, {"id": "t2", "name": "Conditional", "unit_id": None}]

        async def fake_query(sql, *args):
            return topics if "FROM topics" in sql else []

        monkeypatch.setattr(topic_context, "execute_query", fake_query)
        topic = {"id": "t2", "project_id": "p", "objectives": ["compute P(A|B)"], "prerequisite_ids": ["t1"]}
        return await topic_context.build_course_map(topic, **kwargs)

    async def test_generators_still_get_objectives_and_prerequisites(self, monkeypatch):
        course_map = await self.build(monkeypatch)
        assert "- compute P(A|B)" in course_map and course_map.rstrip().endswith("Permutations")

    async def test_order_only_keeps_the_course_order_and_marker(self, monkeypatch):
        course_map = await self.build(monkeypatch, order_only=True)
        assert "- Conditional  <- THIS TOPIC" in course_map and "- Permutations" in course_map
        assert "compute P(A|B)" not in course_map and "Prerequisites" not in course_map
