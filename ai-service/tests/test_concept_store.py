"""Writing a concept graph also converts a brand-new topic (finding 94), and keeps to the lock order of a course's rows."""
import asyncio

import asyncpg
import pytest

from app.config import settings

from app.services.concepts import linker, store
from app.services.concepts.validate import ValidatedGraph
from app.services.llm.schemas import ConceptLinks, ExtractedClaim, ExtractedConcept, ExtractedEdge, ProposedLink
from tests.db_helpers import add_chunk, new_id, seed_material, seed_project, seed_topic, seed_user


@pytest.fixture(autouse=True)
def embeddings(monkeypatch):
    async def fake(texts):
        return [[0.1] * 384 for _ in texts]

    monkeypatch.setattr(store, "generate_embeddings", fake)


def _graph():
    return ValidatedGraph(concepts=[ExtractedConcept(key="c1", name="Mean", summary="The average.", kind="concept", objective_indexes=[], difficulty=0.3)])


async def _topic(db):
    user = await seed_user(db)
    return await seed_topic(db, await seed_project(db, user)), user


async def test_a_topic_with_no_history_is_converted_by_its_first_concepts(db):
    topic_id, _ = await _topic(db)
    await store.store_graph(topic_id, _graph())
    assert (await db.fetchrow("SELECT evidence_backfilled_at FROM topics WHERE id = $1", topic_id))["evidence_backfilled_at"] is not None


async def test_a_topic_with_quiz_history_is_left_for_the_history_conversion(db):
    topic_id, user = await _topic(db)
    await db.execute(
        "INSERT INTO quiz_attempts (id, user_id, topic_id, answers, results, score) VALUES ($1, $2, $3, '{}'::jsonb, '{}'::jsonb, 50)",
        new_id(), user, topic_id,
    )
    await store.store_graph(topic_id, _graph())
    assert (await db.fetchrow("SELECT evidence_backfilled_at FROM topics WHERE id = $1", topic_id))["evidence_backfilled_at"] is None


async def _concept(db, project_id, topic_id, name):
    return await db.fetchval(
        "INSERT INTO concepts (id, project_id, topic_id, name, summary, kind, order_index, origin) "
        "VALUES ($1, $2, $3, $4, 's', 'concept', 0, 'llm') RETURNING id",
        new_id(), project_id, topic_id, name,
    )


async def _until_waiting(other, task):
    while not await other.fetchval("SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))"):
        assert not task.done(), f"the write did not wait: {task}"
        await asyncio.sleep(0.02)


@pytest.fixture
async def course(db):
    """A topic with a concept that has no claims, two files with a chunk each, and one paid write of each kind."""
    project_id = await seed_project(db, await seed_user(db))
    topic_id = await seed_topic(db, project_id)
    concept_id = await _concept(db, project_id, topic_id, "Median")
    files = [await seed_material(db, project_id, filename=name, status="valid") for name in ("gone.pdf", "kept.pdf")]
    chunks = [await add_chunk(db, file, 0, "The mean is the sum over the count.") for file in files]

    def claims(key):
        return [ExtractedClaim(concept_key=key, text=f"claim {n}", quote="The mean", chunk_id=chunk) for n, chunk in enumerate(chunks)]

    graph = _graph()
    graph.claims = claims("c1")
    writes = {"extraction": lambda: store.store_graph(topic_id, graph), "re-quote": lambda: store.store_requoted_claims(topic_id, claims(concept_id))}
    other = await asyncpg.connect(settings.DATABASE_URL)
    yield project_id, topic_id, files, writes, other
    await other.close()


@pytest.mark.parametrize("kind, deleted", [("extraction", "projects"), ("re-quote", "projects"), ("extraction", "topics")])
async def test_a_delete_finds_nothing_it_needs_in_the_hands_of_a_concept_write(db, course, kind, deleted):
    """The write held the course, the ideas or a file when it asked for the topic's own row, so it and a delete of the course
    or the topic each waited for the other (review of PR 133, round 5)."""
    project_id, topic_id, _, writes, other = course
    async with other.transaction():
        # lockCourses and lockCourseTopics in lib/topics/lock-topics.ts
        for table in ("processing_jobs", "materials", "topics", "units") if deleted == "projects" else ("topics",):
            await other.execute(f"SELECT id FROM {table} WHERE project_id = $1 ORDER BY id FOR NO KEY UPDATE", project_id)
        write = asyncio.create_task(writes[kind]())
        await _until_waiting(other, write)
        await other.execute("SET LOCAL lock_timeout = '300ms'")
        await other.execute(f"DELETE FROM {deleted} WHERE id = $1", project_id if deleted == "projects" else topic_id)
    if kind == "extraction":
        with pytest.raises(LookupError):
            await write
    else:
        assert await write == {}


@pytest.mark.parametrize("kind", ["extraction", "re-quote"])
async def test_a_file_deleted_while_its_claims_are_written_costs_only_those_claims(db, course, kind):
    """The insert failed on the deleted file, and the job paid for the model call again (review of PR 133, round 5)."""
    _, topic_id, (gone, kept), writes, other = course
    async with other.transaction():
        await other.execute("DELETE FROM materials WHERE id = $1", gone)
        write = asyncio.create_task(writes[kind]())
        await _until_waiting(other, write)
    await write
    rows = await db.fetch("SELECT k.material_id FROM concept_claims k JOIN concepts c ON c.id = k.concept_id WHERE c.topic_id = $1", topic_id)
    assert [row["material_id"] for row in rows] == [kept]


async def test_an_idea_deleted_while_new_ideas_are_linked_to_it_costs_only_that_link(db, course):
    """The new ideas of a topic can point at an idea of another topic. When that topic was deleted meanwhile, the insert failed on
    the deleted idea and the whole extraction was lost (review of PR 143)."""
    project_id, topic_id, _, _, other = course
    linked = await seed_topic(db, project_id, "Spread")
    idea = await _concept(db, project_id, linked, "Variance")
    graph = _graph()
    graph.edges = [ExtractedEdge(source=idea, target="c1", type="prerequisite", weight=1.0, confidence=0.9)]
    async with other.transaction():
        await other.execute("DELETE FROM topics WHERE id = $1", linked)
        write = asyncio.create_task(store.store_graph(topic_id, graph))
        await _until_waiting(other, write)
    await write
    assert await db.fetchval("SELECT count(*) FROM concepts WHERE topic_id = $1 AND name = 'Mean'", topic_id) == 1
    assert await db.fetchval("SELECT count(*) FROM concept_edges") == 0


async def _unit_of_three(db, course, monkeypatch):
    """A unit of three topics with an idea each, for which the model links the first to the second and the second to the third."""
    project_id, topic_id, *_ = course
    unit_id = await db.fetchval("INSERT INTO units (id, project_id, title, order_index) VALUES ($1, $2, 'Unit', 0) RETURNING id", new_id(), project_id)
    topics = [topic_id, await seed_topic(db, project_id, "Spread"), await seed_topic(db, project_id, "Shape")]
    await db.execute("UPDATE topics SET unit_id = $1", unit_id)
    ids = [await _concept(db, project_id, topic, f"Idea {n}") for n, topic in enumerate(topics)]
    pairs = [tuple(sorted(pair)) for pair in ((ids[0], ids[1]), (ids[1], ids[2]))]

    async def candidates(*_):
        return set(pairs)

    class Links:
        async def generate_structured(self, *_, **__):
            return ConceptLinks(edges=[ProposedLink(source=a, target=b, type="confusable", weight=1.0, confidence=0.9, evidence_quote=None) for a, b in pairs])

    monkeypatch.setattr(linker, "_candidate_pairs", candidates)
    monkeypatch.setattr(linker.LLMFactory, "get_provider", lambda *_: Links())
    return unit_id, topics, pairs


@pytest.mark.parametrize("kind", ["extraction", "re-quote", "links"])
async def test_a_paid_write_that_postgres_ends_in_a_deadlock_is_done_again(db, course, monkeypatch, kind):
    """Another write took the rows the other way round, and the job paid for the model call again (review of PR 143)."""
    _, topic_id, files, writes, other = course
    if kind == "links":
        unit_id, topics, _ = await _unit_of_three(db, course, monkeypatch)
        table, first, last, write = "topics", min(topics), max(topics), lambda: linker.link_unit(unit_id)
    else:
        table, first, last, write = "materials", files[0], topic_id, writes[kind]
    async with other.transaction():
        await other.execute("SELECT id FROM topics WHERE id = $1 FOR NO KEY UPDATE", last)
        task = asyncio.create_task(write())
        await _until_waiting(other, task)
        # The write has waited longer, so Postgres ends the write and not this one.
        await other.execute(f"SELECT id FROM {table} WHERE id = $1 FOR NO KEY UPDATE", first)
    await task
    stored = "concept_edges" if kind == "links" else "concept_claims"
    assert await db.fetchval(f"SELECT count(*) FROM {stored}") == 2


async def test_a_topic_deleted_while_its_links_are_written_costs_only_those_links(db, course, monkeypatch):
    """The same for the links between the topics of a unit: the look for the concept and the insert were two moments."""
    *_, other = course
    unit_id, topics, pairs = await _unit_of_three(db, course, monkeypatch)
    async with other.transaction():
        await other.execute("DELETE FROM topics WHERE id = $1", topics[0])
        write = asyncio.create_task(linker.link_unit(unit_id))
        await _until_waiting(other, write)
    assert await write == 1
    assert [tuple(row) for row in await db.fetch("SELECT source_id, target_id FROM concept_edges")] == [pairs[1]]
