"""Syllabus and past-exam files stay out of topic mapping and generation retrieval, not out of chat."""
import pytest

from app.services.embeddings import search
from tests.db_helpers import add_chunk, seed_material, seed_project, seed_user, unit


@pytest.fixture(autouse=True)
def query_is_e0(monkeypatch):
    async def embed(text):
        return unit(1.0)

    monkeypatch.setattr(search, "generate_query_embedding", embed)


@pytest.fixture
async def files(db):
    user_id = await seed_user(db)
    project_id = await seed_project(db, user_id)
    ids = {}
    for role in ("content", "syllabus", "exam", "other"):
        material = await seed_material(db, project_id, filename=f"{role}.pdf", status="valid", role=role)
        ids[role] = (material, await add_chunk(db, material, 0, f"krebs cycle in the {role} file", unit(1.0, 0.1)))
    return project_id, ids


async def test_topic_search_skips_syllabus_and_exam_files_by_default(db, files):
    project_id, ids = files

    found = await search.hybrid_search_chunks(project_id, "Krebs cycle", "", [], limit=10)

    assert {c["filename"] for c in found} == {"content.pdf", "other.pdf"}


async def test_chat_can_still_find_every_file(db, files):
    project_id, _ = files

    found = await search.search_chunks_for_question(project_id, "what is the krebs cycle", limit=10, min_similarity=0.5)

    assert {c["filename"] for c in found} == {"content.pdf", "syllabus.pdf", "exam.pdf", "other.pdf"}

