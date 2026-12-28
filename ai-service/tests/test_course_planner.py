"""The course planner: outline, plan validation, the large-outline path, and a run against the
database with the mock provider."""
import asyncio
import json
from types import SimpleNamespace
from typing import Dict, List, Optional

import asyncpg
import pytest
from fastapi import HTTPException

from app.errors import public_message
from app.api.routes import jobs
from app.config import settings
from app.models.jobs import JobPayload
from app.services import course_planner as planner
from app.services.course_planner import Section, build_outline, validate_plan
from app.services.llm.factory import LLMFactory
from app.services.llm.schemas import CoursePlan, PlannedTopic, PlannedUnit, SectionAddition
from tests.db_helpers import new_id, seed_job, seed_material, seed_project, seed_topic, seed_user


# ---------------------------------------------------------------- synthetic outlines


def chunk(material: str, index: int, heading: Optional[str], tokens: int = 400, page: Optional[int] = None,
          text: Optional[str] = None, filename: Optional[str] = None) -> Dict:
    return {
        "id": f"{material}-c{index}",
        "material_id": material,
        "filename": filename or f"{material}.pdf",
        "chunk_index": index,
        "section_hierarchy": heading,
        "page_start": page if page is not None else index + 1,
        "page_end": page if page is not None else index + 1,
        "token_count": tokens,
        "chunk_text": text or f"Body text of chunk {index} in {material}. It explains an idea.",
    }


def section(sid: str, material: str, position: int, chunk_start: int, tokens: int = 2000, heading: str = "H") -> Section:
    return Section(
        id=sid, material_id=material, filename=f"{material}.pdf", chunk_start=chunk_start,
        chunk_end=chunk_start + 2, page_start=chunk_start + 1, page_end=chunk_start + 3, tokens=tokens,
        heading=heading, snippet="snippet", chunk_ids=[f"{material}-c{chunk_start + i}" for i in range(3)],
        position=position,
    )


def outline(spec: Dict[str, int]) -> List[Section]:
    """`{file: sections}` as sections S1..Sn, three chunks each, in file order."""
    sections: List[Section] = []
    for material, count in spec.items():
        for n in range(count):
            sections.append(section(f"S{len(sections) + 1}", material, len(sections), n * 3))
    return sections


def topic(key: str, ids: List[str], name: Optional[str] = None, prerequisites: Optional[List[str]] = None, **kw) -> PlannedTopic:
    return PlannedTopic(
        key=key, name=name or f"Topic {key}", description=f"About {key}.",
        objectives=kw.get("objectives", ["do one thing", "do another", "do a third"]),
        keywords=kw.get("keywords", ["k1", "k2", "k3"]), section_ids=ids,
        prerequisite_keys=prerequisites or [], estimated_minutes=kw.get("minutes", 30),
    )


def plan_of(*units: List[PlannedTopic], titles: Optional[List[str]] = None) -> CoursePlan:
    return CoursePlan(units=[
        PlannedUnit(title=(titles or [])[i] if titles and i < len(titles) else f"Unit {i + 1}", summary="s", topics=list(topics))
        for i, topics in enumerate(units)
    ])


def placed(valid) -> Dict[str, str]:
    return {sid: t.key for t in valid.topics() for sid in t.section_ids}


# ---------------------------------------------------------------- outline


class TestOutline:
    def test_chunks_with_the_same_top_two_levels_form_one_section(self):
        chunks = [
            chunk("m1", 0, "Lecture 1 > Probability > Axioms"),
            chunk("m1", 1, "Lecture 1 > Probability > Events"),
            chunk("m1", 2, "Lecture 1 > Counting"),
            chunk("m1", 3, "Lecture 1 > Counting > Permutations"),
            chunk("m1", 4, "Lecture 2"),
        ]
        sections = build_outline(chunks)
        assert [(s.id, s.heading, s.chunk_start, s.chunk_end) for s in sections] == [
            ("S1", "Lecture 1 > Probability", 0, 1),
            ("S2", "Lecture 1 > Counting", 2, 3),
            ("S3", "Lecture 2", 4, 4),
        ]
        assert sections[0].page_start == 1 and sections[0].page_end == 2
        assert sections[0].tokens == 800
        assert sections[0].chunk_ids == ["m1-c0", "m1-c1"]

    def test_a_file_without_headings_is_cut_every_1500_tokens_and_labelled_by_its_first_line(self):
        chunks = [chunk("m1", i, None, tokens=400, text=f"# Slide {i}\nBody {i}") for i in range(10)]
        sections = build_outline(chunks)
        assert [s.tokens for s in sections] == [1200, 1200, 1200, 400]  # 400 x3 fits, a 4th would pass 1500
        assert sections[0].heading == "Slide 0"
        assert sections[1].heading == "Slide 3"
        [section] = build_outline([chunk("m1", 0, None, tokens=400, text="\\# of buckets is fixed.\nBody")])
        assert (section.heading, section.snippet) == ("# of buckets is fixed.", "# of buckets is fixed. Body")
        assert [s.chunk_start for s in sections] == [0, 3, 6, 9]


# ---------------------------------------------------------------- validation


class TestValidation:
    def test_every_section_is_assigned_exactly_once(self):
        sections = outline({"a": 4, "b": 2})
        plan = plan_of(
            [topic("t1", ["S1", "S2"]), topic("t2", ["S3", "S4"])],
            [topic("t3", ["S5", "S6"])],
        )
        valid = validate_plan(plan, sections)
        assert placed(valid) == {"S1": "t1", "S2": "t1", "S3": "t2", "S4": "t2", "S5": "t3", "S6": "t3"}
        assert valid.stats["unassigned"] == 0 and valid.stats["unknown_ids"] == 0

    def test_unknown_section_ids_are_dropped(self):
        sections = outline({"a": 2})
        valid = validate_plan(plan_of([topic("t1", ["S1", "S99", "nope"]), topic("t2", ["S2"])]), sections)
        assert placed(valid) == {"S1": "t1", "S2": "t2"}
        assert valid.stats["unknown_ids"] == 2

    def test_a_section_named_twice_stays_with_the_first_topic(self):
        sections = outline({"a": 3})
        valid = validate_plan(plan_of([topic("t1", ["S1", "S2"]), topic("t2", ["S2", "S3"])]), sections)
        assert placed(valid) == {"S1": "t1", "S2": "t1", "S3": "t2"}
        assert valid.stats["duplicate_ids"] == 1

        # The same section twice in one topic counts once.
        valid = validate_plan(plan_of([topic("t1", ["S1", "S1", "S2"])]), outline({"a": 2}))
        assert valid.topics()[0].section_ids == ["S1", "S2"]

    def test_an_unassigned_section_goes_to_the_topic_of_the_previous_section(self):
        sections = outline({"a": 4})
        valid = validate_plan(plan_of([topic("t1", ["S1"]), topic("t2", ["S2", "S4"])]), sections)  # S3 missing
        assert placed(valid)["S3"] == "t2"  # S2 is previous
        assert valid.topics()[1].section_ids == ["S2", "S3", "S4"]
        assert valid.stats["adjacency"] == 1


    def test_a_file_the_plan_forgot_becomes_a_topic_of_its_own_in_a_last_unit(self):
        sections = outline({"a": 2, "c": 2})  # nothing in file c is named
        sections[2].heading = "Lecture 9 > Graphs"
        valid = validate_plan(plan_of([topic("t1", ["S1", "S2"]), topic("t2", ["S1"])]), sections)
        last = valid.units[-1]
        assert last.title == "Other material"
        assert last.topics[0].fallback and last.topics[0].section_ids == ["S3", "S4"]
        assert last.topics[0].name == "Lecture 9 > Graphs"
        assert valid.stats["fallback_topics"] == 1
        assert set(placed(valid)) == {"S1", "S2", "S3", "S4"}


    def test_prerequisites_must_point_backwards_and_exist(self):
        sections = outline({"a": 4})
        plan = plan_of(
            [topic("t1", ["S1"], prerequisites=["t2", "t1", "zzz"]), topic("t2", ["S2"], prerequisites=["t1"])],
            [topic("t3", ["S3", "S4"], prerequisites=["t1", "t2", "t1"])],
        )
        valid = validate_plan(plan, sections)
        assert [t.prerequisite_keys for t in valid.topics()] == [[], ["t1"], ["t1", "t2"]]
        assert valid.stats["dropped_prerequisites"] >= 4


    def test_an_empty_plan_still_places_every_section(self):
        valid = validate_plan(CoursePlan(units=[]), outline({"a": 2, "b": 1}))
        assert sorted(placed(valid)) == ["S1", "S2", "S3"]
        assert [t.section_ids for t in valid.topics()] == [["S1", "S2"], ["S3"]]  # one topic per file

    def test_existing_topics_can_take_new_sections_and_be_named_as_prerequisites(self):
        sections = outline({"new": 3})
        plan = CoursePlan(
            units=[PlannedUnit(title="More", summary="s", topics=[topic("n1", ["S2", "S3"], prerequisites=["E1", "E9"])])],
            additions=[SectionAddition(topic_key="E1", section_ids=["S1", "S2"]), SectionAddition(topic_key="E7", section_ids=["S3"])],
        )
        valid = validate_plan(plan, sections, existing_topic_keys=["E1", "E2"], existing_unit_keys=["U1"])
        assert valid.additions == {"E1": ["S1"]}  # S2 was already taken by the new topic, E7 is unknown
        assert valid.topics()[0].section_ids == ["S2", "S3"]
        assert valid.topics()[0].prerequisite_keys == ["E1"]


# ---------------------------------------------------------------- the large-outline path


class FakeModel:
    """Answers each plan call with topics of two sections, and records every call."""

    def __init__(self, order: Optional[List[int]] = None):
        self.plan_calls: List[List[str]] = []
        self.slots: List[Dict] = []
        self.texts: List[str] = []
        self.order_calls = 0
        self.order = order

    async def plan(self, messages, **slot):
        text = messages[-1].content
        self.slots.append(slot)
        self.texts.append(text)
        ids = [line.split(" | ")[0] for line in text.splitlines() if line.startswith("S") and " | " in line]
        self.plan_calls.append(ids)
        # Every group reuses the keys t1, t2...: the planner has to keep them apart.
        topics = [topic(f"t{n + 1}", ids[i : i + 2], prerequisites=[f"t{n}"] if n else []) for n, i in enumerate(range(0, len(ids), 2))]
        return plan_of(topics, titles=[f"Unit of {ids[0]}"])


@pytest.fixture
def fake_model(monkeypatch):
    model = FakeModel()
    monkeypatch.setattr(planner, "_plan_call", model.plan)

    async def reorder(units, syllabus, syllabus_id=""):
        model.order_calls += 1
        return list(reversed(units)) if model.order == "reverse" else units

    monkeypatch.setattr(planner, "order_units", reorder)
    return model


class TestPlanSlot:
    async def test_the_same_files_arriving_in_another_order_get_the_same_plan_on_their_own_sections(self, tmp_path, monkeypatch):
        """Review C1 (2026-12-05). The outline is numbered in upload order, so its text changes with the order files
        arrive in, and a recorded plan's section ids are positions. Found by slot, the plan must still put each topic
        on the sections of the same file, not on the other file's."""
        from app.services.llm.base import LLMProvider
        from app.services.llm.replay_provider import ReplayProvider

        class PlansOneTopicPerFile(LLMProvider):
            generate_text = stream_cited_answer = stream_turn = None  # the planner makes no other call

            async def generate_structured(self, messages, schema, *, purpose, max_tokens=16000):
                lines = [line.split(" | ") for line in messages[-1].content.splitlines() if line.startswith("S") and " | " in line]
                by_file: Dict[str, List[str]] = {}
                for sid, filename, *_ in lines:
                    by_file.setdefault(filename, []).append(sid)
                topics = [topic(f"t{n}", ids, name=f"Topic of {name}") for n, (name, ids) in enumerate(by_file.items(), 1)]
                return schema.model_validate(plan_of(topics).model_dump())

        def file_of_each_topic(valid, sections):
            filename = {s.id: s.filename for s in sections}
            return {t.name: {filename[sid] for sid in t.section_ids} for t in valid.topics()}

        first, second = outline({"a": 2, "b": 2}), outline({"b": 2, "a": 2})
        assert [s.filename for s in first] != [s.filename for s in second]
        monkeypatch.setattr(LLMFactory, "_instance", ReplayProvider(tmp_path, on_miss="record", inner=PlansOneTopicPerFile()))
        recorded = await planner.plan_sections("C", first)
        monkeypatch.setattr(LLMFactory, "_instance", ReplayProvider(tmp_path, on_miss="error"))
        replayed = await planner.plan_sections("C", second)

        assert file_of_each_topic(recorded, first) == {"Topic of a.pdf": {"a.pdf"}, "Topic of b.pdf": {"b.pdf"}}
        assert file_of_each_topic(replayed, second) == {"Topic of a.pdf": {"a.pdf"}, "Topic of b.pdf": {"b.pdf"}}


class TestLargeOutline:

    async def test_an_outline_over_the_token_limit_is_planned_per_group_then_ordered(self, fake_model, monkeypatch):
        sections = outline({"a": 6, "b": 6, "c": 6})
        one_file = planner.outline_tokens(sections[:6])
        monkeypatch.setattr(settings, "PLANNER_MAX_OUTLINE_TOKENS", one_file + 20)  # about one file a call
        fake_model.order = "reverse"

        valid = await planner.plan_sections("C", sections)

        assert len(fake_model.plan_calls) == 3
        assert [calls[0] for calls in fake_model.plan_calls] == ["S1", "S7", "S13"]
        assert fake_model.order_calls == 1
        # Every section placed once, topic keys unique across groups, units reversed by the order pass.
        assert sorted(placed(valid), key=lambda s: int(s[1:])) == [s.id for s in sections]
        keys = [t.key for t in valid.topics()]
        assert len(keys) == len(set(keys)) == 9
        assert [u.title for u in valid.units] == ["Unit of S13", "Unit of S7", "Unit of S1"]


# ---------------------------------------------------------------- against the database, with the mock model


@pytest.fixture
def mock_llm(monkeypatch):
    # The mock without the billing wrapper: these tests call the services outside a job, so there is no scope to bill.
    from app.services.llm.mock_provider import MockProvider

    monkeypatch.setattr(settings, "LLM_PROVIDER", "mock")
    monkeypatch.setattr(LLMFactory, "_instance", MockProvider())
    yield


async def add_file(db, project_id: str, filename: str, sections: List[tuple], role: str = "content",
                   status: str = "valid", uploaded: str = "", position: int = 0, material_id: str = "") -> str:
    """A material with one chunk per (heading, text) pair; page = chunk number + 1."""
    material_id = await seed_material(
        db, project_id, filename=filename, status=status, role=role, uploaded_at=uploaded, position=position, material_id=material_id
    )
    for index, (heading, text) in enumerate(sections):
        await db.execute(
            "INSERT INTO material_chunks (id, material_id, chunk_text, section_hierarchy, page_start, page_end, "
            "chunk_index, token_count) VALUES ($1, $2, $3, $4, $5, $5, $6, 300)",
            new_id(), material_id, text, heading, index + 1, index,
        )
    return material_id


def lecture(topic_name: str, count: int = 3) -> List[tuple]:
    return [(f"{topic_name} > Part {n}", f"{topic_name} part {n} explains a definition and an example.") for n in range(count)]


@pytest.fixture
async def course(db, mock_llm):
    user_id = await seed_user(db)
    project_id = await seed_project(db, user_id)
    return SimpleNamespace(db=db, user_id=user_id, project_id=project_id)


async def run_extract(course) -> Dict:
    job_id = await seed_job(
        course.db, course.user_id, "extract_topics", project_id=course.project_id,
        input_data={"projectId": course.project_id},
    )
    return await jobs.extract_topics_job(
        JobPayload(jobId=job_id, jobType="extract_topics", data={"projectId": course.project_id})
    )


async def topics_of(db, project_id: str):
    return await db.fetch(
        "SELECT * FROM topics WHERE project_id = $1 ORDER BY order_index", project_id
    )


class TestPlanningRun:
    async def test_plans_units_topics_sources_and_mappings_in_one_go(self, course):
        db = course.db
        a = await add_file(db, course.project_id, "week1.pdf", lecture("Counting", 3) + lecture("Probability", 3))
        b = await add_file(db, course.project_id, "week2.pdf", lecture("Bayes", 3))

        result = await run_extract(course)

        topics = await topics_of(db, course.project_id)
        units = await db.fetch("SELECT * FROM units WHERE project_id = $1 ORDER BY order_index", course.project_id)
        assert result["topicsCount"] == len(topics) >= 3
        assert [u["order_index"] for u in units] == list(range(len(units)))
        assert len(units) == 2  # one unit per file with the mock model
        assert all(not t["user_confirmed"] and t["unit_id"] for t in topics)
        assert [t["order_index"] for t in topics] == list(range(len(topics)))
        assert all(len(t["objectives"]) == 3 and t["estimated_minutes"] for t in topics)
        assert await db.fetchval("SELECT status FROM projects WHERE id = $1", course.project_id) == "topics_pending"

        # Every chunk of both files is a source of exactly one topic.
        sources = await db.fetch("SELECT * FROM topic_sources ORDER BY chunk_index_start")
        covered = sorted((s["material_id"], i) for s in sources for i in range(s["chunk_index_start"], s["chunk_index_end"] + 1))
        assert covered == sorted([(a, i) for i in range(6)] + [(b, i) for i in range(3)])
        assert all(s["role"] == "primary" for s in sources)
        # The topic's file list and the mappings follow the sources; prerequisites are earlier topics.
        first = topics[0]
        assert first["source_material_ids"] == [a]
        assert await db.fetchval("SELECT count(*) FROM topic_chunk_mappings WHERE topic_id = $1", first["id"]) >= 1
        order = {t["id"]: t["order_index"] for t in topics}
        for t in topics:
            assert all(order[p] < t["order_index"] for p in t["prerequisite_ids"])
        assert any(t["prerequisite_ids"] for t in topics)
        job = await db.fetchrow("SELECT result_data FROM processing_jobs WHERE job_type = 'extract_topics'")
        assert json.loads(job["result_data"])["mode"] == "full"

    async def test_a_batch_uploaded_in_one_moment_is_planned_in_the_order_it_was_chosen(self, course):
        db = course.db
        moment = "SQL:TIMESTAMP '2026-12-01 10:00:00'"
        # The ids sort against the batch order, and the later-chosen file is stored first.
        second = await add_file(db, course.project_id, "week2.pdf", lecture("Bayes", 3), uploaded=moment, position=1,
                                material_id="00000000000040008000000000000001")
        first = await add_file(db, course.project_id, "week1.pdf", lecture("Counting", 3), uploaded=moment, position=0,
                               material_id="ffffffffffff4fffbfffffffffffffff")

        await run_extract(course)

        topics = await topics_of(db, course.project_id)
        assert topics[0]["source_material_ids"] == [first]
        assert topics[-1]["source_material_ids"] == [second]

    async def test_syllabus_and_exam_files_are_not_sources(self, course):
        db = course.db
        content = await add_file(db, course.project_id, "notes.pdf", lecture("Hashing", 3))
        syllabus = await add_file(db, course.project_id, "syllabus.pdf", [("Schedule", "Week 1 hashing. Week 2 trees.")], role="syllabus")
        exam = await add_file(db, course.project_id, "midterm.pdf", [("Q1", "Question one about hashing.")], role="exam")

        await run_extract(course)

        material_ids = {r["material_id"] for r in await db.fetch("SELECT material_id FROM topic_sources")}
        assert material_ids == {content}
        assert syllabus not in material_ids and exam not in material_ids


    async def test_a_course_with_no_content_file_fails_permanently_with_a_clear_message(self, course):
        await add_file(course.db, course.project_id, "midterm.pdf", lecture("Q", 2), role="exam")

        with pytest.raises(HTTPException) as raised:
            await run_extract(course)
        assert raised.value.status_code == 400  # permanent: the dispatcher does not retry it
        row = await course.db.fetchrow("SELECT error_code, retryable, error_message FROM processing_jobs WHERE job_type = 'extract_topics'")
        assert row["error_code"] == "NO_CONTENT_MATERIALS" and row["retryable"] is False
        assert row["error_message"] == public_message("NO_CONTENT_MATERIALS")

    async def test_find_again_before_confirming_replaces_unconfirmed_topics_and_keeps_same_named_ones(self, course):
        db = course.db
        await add_file(db, course.project_id, "week1.pdf", lecture("Counting", 3))
        await run_extract(course)
        before = {t["name"]: t["id"] for t in await topics_of(db, course.project_id)}
        stale = await seed_topic(db, course.project_id, "Left over from an old run")

        await run_extract(course)

        after = {t["name"]: t["id"] for t in await topics_of(db, course.project_id)}
        assert after == before  # same names keep their rows (and their content); the stale one went
        assert stale not in after.values()
        assert await db.fetchval("SELECT count(*) FROM units WHERE project_id = $1", course.project_id) == 1
        assert await db.fetchval("SELECT count(*) FROM topic_sources") == 3  # replaced, not doubled

    async def test_confirmed_topics_survive_find_again_untouched(self, course):
        db = course.db
        await add_file(db, course.project_id, "week1.pdf", lecture("Counting", 3))
        await run_extract(course)
        await db.execute("UPDATE topics SET user_confirmed = TRUE WHERE project_id = $1", course.project_id)
        await db.execute("UPDATE topics SET name = 'My own name', description = 'mine' WHERE id = (SELECT id FROM topics LIMIT 1)")
        before = [dict(t) for t in await topics_of(db, course.project_id)]
        sources_before = await db.fetchval("SELECT count(*) FROM topic_sources")

        result = await run_extract(course)

        after = [dict(t) for t in await topics_of(db, course.project_id)]
        assert after == before  # nothing new to place: not renamed, not moved, not deleted
        assert await db.fetchval("SELECT count(*) FROM topic_sources") == sources_before
        assert result["topicsCount"] == len(before)

    async def test_new_material_after_confirmation_adds_topics_and_leaves_confirmed_ones_alone(self, course):
        db = course.db
        await add_file(db, course.project_id, "week1.pdf", lecture("Counting", 3))
        await run_extract(course)
        await db.execute("UPDATE topics SET user_confirmed = TRUE WHERE project_id = $1", course.project_id)
        await db.execute("UPDATE projects SET status = 'active' WHERE id = $1", course.project_id)
        confirmed = [dict(t) for t in await topics_of(db, course.project_id)]
        unit_ids = {t["unit_id"] for t in confirmed}

        new_file = await add_file(db, course.project_id, "week2.pdf", lecture("Bayes", 3))
        await run_extract(course)

        topics = [dict(t) for t in await topics_of(db, course.project_id)]
        kept = [t for t in topics if t["id"] in {c["id"] for c in confirmed}]
        assert kept == confirmed  # same rows, same names, same order, same units
        new = [t for t in topics if t["id"] not in {c["id"] for c in confirmed}]
        assert new and all(not t["user_confirmed"] for t in new)
        assert min(t["order_index"] for t in new) > max(c["order_index"] for c in confirmed)
        assert {t["unit_id"] for t in new}.isdisjoint(unit_ids)  # new units after the existing ones
        new_sources = await db.fetch("SELECT DISTINCT material_id FROM topic_sources WHERE topic_id = ANY($1::text[])", [t["id"] for t in new])
        assert [r["material_id"] for r in new_sources] == [new_file]
        # The confirmed topics gained nothing, and the active course stays active (the new topics wait for review).
        assert await db.fetchval("SELECT count(*) FROM topic_sources WHERE topic_id = ANY($1::text[])", [c["id"] for c in confirmed]) == 3
        assert await db.fetchval("SELECT status FROM projects WHERE id = $1", course.project_id) == "active"
        job = await db.fetchrow("SELECT result_data FROM processing_jobs ORDER BY created_at DESC LIMIT 1")
        assert json.loads(job["result_data"])["mode"] == "incremental"


class TestActiveCourse:
    """A course the student already confirmed stays active; the planner never drops studied topics."""

    @pytest.mark.parametrize("status", ["active", "completed"])
    async def test_find_again_keeps_the_status_of_a_confirmed_course(self, course, status):
        db = course.db
        await add_file(db, course.project_id, "week1.pdf", lecture("Counting", 3))
        await run_extract(course)
        await db.execute("UPDATE topics SET user_confirmed = TRUE WHERE project_id = $1", course.project_id)
        await db.execute("UPDATE projects SET status = $2 WHERE id = $1", course.project_id, status)
        before = await db.fetchval("SELECT count(*) FROM topics WHERE project_id = $1", course.project_id)
        await add_file(db, course.project_id, "week2.pdf", lecture("Bayes", 3))

        await run_extract(course)

        assert await db.fetchval("SELECT status FROM projects WHERE id = $1", course.project_id) == status
        # New topics really were created (and wait for review), so the status check means something.
        assert await db.fetchval("SELECT count(*) FROM topics WHERE project_id = $1", course.project_id) > before
        assert await db.fetchval(
            "SELECT count(*) FROM topics WHERE project_id = $1 AND NOT user_confirmed", course.project_id) > 0


    async def test_an_unconfirmed_topic_with_study_activity_is_not_deleted_by_find_again(self, course):
        db = course.db
        studied = await seed_topic(db, course.project_id, "Studied before it was confirmed")
        # Uploaded after it, so not covered. Stated, not left to two NOW()s: timestamps keep milliseconds, and a
        # tie counts the file as planned (this flaked in CI on PR 104).
        await add_file(db, course.project_id, "week1.pdf", lecture("Counting", 3), uploaded="SQL:NOW() + interval '1 second'")
        await db.execute(
            "INSERT INTO topic_content (id, topic_id, content_type, content_data, updated_at) "
            "VALUES (gen_random_uuid()::text, $1, 'section_notes', '[]'::jsonb, NOW())", studied)
        loose = await seed_topic(db, course.project_id, "Never opened")

        await run_extract(course)

        ids = {t["id"] for t in await topics_of(db, course.project_id)}
        assert studied in ids  # kept with its content
        assert loose not in ids  # an unopened unconfirmed topic is still replaced
        assert await db.fetchval("SELECT count(*) FROM topic_content WHERE topic_id = $1", studied) == 1
        # Nothing was confirmed, so the kept topic is the only anchor: untouched, and the plan is incremental
        # (new topics come after it).
        kept = await db.fetchrow("SELECT name, user_confirmed, order_index FROM topics WHERE id = $1", studied)
        assert kept["name"] == "Studied before it was confirmed" and not kept["user_confirmed"]
        new = [t for t in await topics_of(db, course.project_id) if t["id"] != studied]
        assert new and all(t["order_index"] > kept["order_index"] for t in new)
        job = await db.fetchrow("SELECT result_data FROM processing_jobs ORDER BY created_at DESC LIMIT 1")
        assert json.loads(job["result_data"])["mode"] == "incremental"

    async def test_an_unconfirmed_topic_with_the_students_notes_recall_or_tutor_chat_is_not_deleted_by_find_again(self, course):
        db = course.db
        # Review of PR 1.6: the student's own work on a topic is activity too, or a re-plan deletes the recall attempts
        # and orphans the reader tutor's state. Each of these topics has one kind of it and nothing else.
        user_id = await db.fetchval("SELECT user_id FROM projects WHERE id = $1", course.project_id)
        noted = await seed_topic(db, course.project_id, "Has a margin note")
        await db.execute(
            "INSERT INTO margin_notes (id, user_id, project_id, topic_id, chunk_id, kind, text, created_at) "
            "VALUES (gen_random_uuid()::text, $1, $2, $3, 'chunk-1', 'note', 'mine', NOW())", user_id, course.project_id, noted)
        recalled = await seed_topic(db, course.project_id, "Has a recall attempt")
        await db.execute(
            "INSERT INTO recall_attempts (id, user_id, topic_id, kind, prompt_text, answer_text, mode, result) "
            "VALUES (gen_random_uuid()::text, $1, $2, 'recall', 'p', 'a', 'text', '{}'::jsonb)", user_id, recalled)
        tutored = await seed_topic(db, course.project_id, "Has a reader tutor chat")
        await db.execute(
            "INSERT INTO tutor_states (id, user_id, scope, scope_key, updated_at) VALUES (gen_random_uuid()::text, $1, 'reader', $2, NOW())",
            user_id, f"{tutored}:chunk-1")

        loose = await seed_topic(db, course.project_id, "Never opened")
        await add_file(db, course.project_id, "week1.pdf", lecture("Counting", 3))

        await run_extract(course)

        ids = {t["id"] for t in await topics_of(db, course.project_id)}
        assert {noted, recalled, tutored} <= ids
        assert loose not in ids
        assert await db.fetchval("SELECT count(*) FROM recall_attempts WHERE topic_id = $1", recalled) == 1

    async def test_confirming_while_topics_are_being_found_does_not_duplicate_sections(self, course, monkeypatch):
        db = course.db
        await add_file(db, course.project_id, "week1.pdf", lecture("Counting", 3))
        await run_extract(course)
        await add_file(db, course.project_id, "week2.pdf", lecture("Bayes", 3))

        real_plan = jobs.plan_course
        calls = {"n": 0}

        async def plan_then_confirm(project_id):
            plan = await real_plan(project_id)
            calls["n"] += 1
            if calls["n"] == 1:  # the student presses Confirm while the model is working
                await db.execute("UPDATE topics SET user_confirmed = TRUE WHERE project_id = $1", project_id)
                await db.execute("UPDATE projects SET status = 'active' WHERE id = $1", project_id)
            return plan

        monkeypatch.setattr(jobs, "plan_course", plan_then_confirm)
        await run_extract(course)

        assert calls["n"] == 2  # planned again from the confirmed set
        topics = [dict(t) for t in await topics_of(db, course.project_id)]
        week1 = await db.fetchval("SELECT id FROM materials WHERE filename = 'week1.pdf'")
        covering = await db.fetch(
            "SELECT DISTINCT ts.topic_id FROM topic_sources ts WHERE ts.material_id = $1", week1)
        assert len(covering) == len([t for t in topics if t["user_confirmed"]])  # one topic set covers week1, no copies
        covered = [(s["chunk_index_start"], s["chunk_index_end"]) for s in await db.fetch(
            "SELECT chunk_index_start, chunk_index_end FROM topic_sources WHERE material_id = $1", week1)]
        assert len(covered) == len(set(covered))
        assert any(not t["user_confirmed"] for t in topics)  # week2's topics are new, waiting for review
        assert await db.fetchval("SELECT status FROM projects WHERE id = $1", course.project_id) == "active"

    async def test_a_file_made_a_past_exam_while_topics_are_being_found_is_no_topic_source(self, course, monkeypatch):
        db = course.db
        await add_file(db, course.project_id, "week1.pdf", lecture("Counting", 3))
        final = await add_file(db, course.project_id, "final.pdf", lecture("Bayes", 3))
        real_plan = jobs.plan_course
        calls = {"n": 0}

        async def plan_then_change_the_role(project_id):
            plan = await real_plan(project_id)
            calls["n"] += 1
            if calls["n"] == 1:
                await db.execute("UPDATE materials SET role = 'exam' WHERE id = $1", final)
            return plan

        monkeypatch.setattr(jobs, "plan_course", plan_then_change_the_role)
        await run_extract(course)

        assert calls["n"] == 2  # planned again without the exam
        assert await db.fetchval("SELECT count(*) FROM topic_sources") == 3
        assert await db.fetchval("SELECT count(*) FROM topic_sources WHERE material_id = $1", final) == 0

    async def test_write_plan_refuses_a_plan_made_before_the_confirmed_set_changed(self, course):
        db = course.db
        await add_file(db, course.project_id, "week1.pdf", lecture("Counting", 3))
        job = await planner.plan_course(course.project_id)
        mine = await seed_topic(db, course.project_id, "Confirmed meanwhile")
        await db.execute("UPDATE topics SET user_confirmed = TRUE WHERE id = $1", mine)

        with pytest.raises(planner.StalePlanError):
            await planner.write_plan(job)

        assert [t["id"] for t in await topics_of(db, course.project_id)] == [mine]

    @pytest.mark.parametrize("deleted", [True, False])
    async def test_new_topics_go_in_the_place_of_their_unit_also_when_it_was_deleted_while_the_model_worked(self, course, monkeypatch, deleted):
        """The plan puts new topics in a unit of the course. If the student deleted it meanwhile, storing the plan failed and what
        was paid for it was lost (review of PR 133, round 5). Then it was made again at the end of the course (review of PR 143),
        and the topics went to the end too, as they did in a unit that was still there when it got more than one."""
        db = course.db
        await add_file(db, course.project_id, "week1.pdf", lecture("Counting", 3))
        await run_extract(course)
        await db.execute("UPDATE topics SET user_confirmed = TRUE WHERE project_id = $1", course.project_id)
        await db.execute("UPDATE units SET title = 'Counting', week_label = 'Week 1', order_index = 1 WHERE project_id = $1", course.project_id)
        await db.execute("UPDATE topics SET order_index = 1 WHERE project_id = $1", course.project_id)
        for title, place in (("Before", 0), ("After", 2)):
            await db.execute("INSERT INTO units (id, project_id, title, order_index) VALUES ($1, $2, $3, $4)", unit_id := new_id(), course.project_id, title, place)
            await db.execute(
                "INSERT INTO topics (id, project_id, name, order_index, unit_id, user_confirmed) VALUES ($1, $2, $3, $4, $5, TRUE)",
                new_id(), course.project_id, title, place, unit_id,
            )
        await add_file(db, course.project_id, "week2.pdf", lecture("Bayes", 4))

        async def into_the_unit(messages, **_):
            ids = [line.split(" | ")[0] for line in messages[-1].content.splitlines() if line.startswith("S") and " | " in line]
            plan = plan_of([topic("t1", ids[:2])], [topic("t2", ids[2:])], titles=["Joined", "Joined"])
            for unit in plan.units:
                unit.existing_unit_key = "U2"
            return plan

        monkeypatch.setattr(planner, "_plan_call", into_the_unit)
        job = await planner.plan_course(course.project_id)
        kept = await db.fetchval("SELECT count(*) FROM topics WHERE project_id = $1 AND order_index = 1", course.project_id)
        if deleted:
            # The unit's topics are taken out, it is deleted, and the web app numbers the others again.
            await db.execute("DELETE FROM units WHERE project_id = $1 AND title = 'Counting'", course.project_id)
            await db.execute("UPDATE units SET order_index = 1 WHERE project_id = $1 AND title = 'After'", course.project_id)
            await db.execute("UPDATE topics SET order_index = 3 WHERE project_id = $1 AND unit_id IS NULL", course.project_id)
        await planner.write_plan(job)

        rows = await db.fetch(
            "SELECT u.title, u.week_label, t.user_confirmed FROM topics t LEFT JOIN units u ON u.id = t.unit_id "
            "WHERE t.project_id = $1 ORDER BY t.order_index", course.project_id
        )
        before, new, after = ("Before", None, True), [("Counting", "Week 1", False)] * 2, ("After", None, True)
        old = [(None, None, True) if deleted else ("Counting", "Week 1", True)] * kept
        assert [tuple(row) for row in rows] == ([before, *new, after, *old] if deleted else [before, *old, *new, after])
        units = await db.fetch("SELECT title FROM units WHERE project_id = $1 ORDER BY order_index", course.project_id)
        assert [row["title"] for row in units] == ["Before", "Counting", "After"]

    async def test_a_plan_takes_the_topics_in_id_order_and_a_deadlock_does_not_pay_for_it_again(self, course, monkeypatch):
        """A plan stored its topics in plan order while a past exam's map took them in id order. When the two overlapped and
        Postgres ended the plan, the job ran again and paid for the plan's model calls twice (review of PR 133)."""
        db = course.db
        await add_file(db, course.project_id, "week1.pdf", lecture("Counting", 3) + lecture("Probability", 3))
        await run_extract(course)
        ids = sorted(topic["id"] for topic in await topics_of(db, course.project_id))
        assert len(ids) > 1
        # The next plan drops this one before it writes any other, and its id is the last: without the lock on all of them first,
        # the plan always has it in its hands when it gets to the topic that is held below.
        await db.execute(
            "INSERT INTO topics (id, project_id, name, order_index) VALUES ($1, $2, 'Left over from an old run', 99)",
            stale := f"z-{course.project_id}", course.project_id,
        )
        # Not planned from these files yet, as far as the job knows: the next run plans the same topics again.
        await add_file(db, course.project_id, "week2.pdf", lecture("Bayes", 3))

        plans, writes = [], []
        real_plan, real_sources = jobs.plan_course, planner._write_sources

        async def plan(project_id):
            plans.append(project_id)
            return await real_plan(project_id)

        async def loses_once(*args, **kwargs):
            writes.append(1)
            if len(writes) == 1:
                raise asyncpg.DeadlockDetectedError("deadlock detected")
            return await real_sources(*args, **kwargs)

        monkeypatch.setattr(jobs, "plan_course", plan)
        monkeypatch.setattr(planner, "_write_sources", loses_once)

        # Another write holds the first topic. The plan waits for it with no other topic in its hands, so that write gets the rest.
        other = await asyncpg.connect(settings.DATABASE_URL)
        try:
            async with other.transaction():
                await other.execute("SELECT id FROM topics WHERE id = $1 FOR NO KEY UPDATE", ids[0])
                running = asyncio.create_task(run_extract(course))
                while not await other.fetchval("SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))"):
                    assert not running.done(), "the plan did not wait"
                    await asyncio.sleep(0.02)
                await other.execute("SELECT id FROM topics WHERE id = ANY($1::text[]) ORDER BY id FOR NO KEY UPDATE NOWAIT", [*ids, stale])
        finally:
            await other.close()
        await running

        assert (len(plans), len(writes) > 1) == (1, True)
        assert await db.fetchval("SELECT count(*) FROM topics WHERE project_id = $1", course.project_id) > len(ids)
