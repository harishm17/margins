"""Figures of a material: stored beside the file, replaced on re-chunk, deleted with the material."""
import os

from app.config import settings
from app.db.connection import execute_in_transaction
from app.services import file_deletions
from app.services.document_processor.parse_types import ExtractedFigure
from app.services.material_figures import figures_in_chunks, replace_figures, store_figures
from tests.db_helpers import seed_material, seed_project, seed_user
from tests.figure_fixtures import picture_png

MATERIAL_PATH = "local://u1/p1/materials/m1/notes.pdf"
FIGURES_FOLDER = "local://u1/p1/materials/m1/figures/"


def figure(tmp_path, key: str, color) -> ExtractedFigure:
    data = open(picture_png(tmp_path / f"{key}.png", 80, 60, color), "rb").read()
    return ExtractedFigure(key=key, page=1, width=80, height=60, mime="image/png", caption=f"Figure {key}", data=data)


def stored_files(root) -> list[str]:
    found = []
    for folder, _, names in os.walk(root):
        found += [os.path.join(folder, name) for name in names]
    return sorted(found)


async def test_figures_are_stored_beside_the_file_replaced_on_rechunk_and_deleted_with_the_material(
    db, tmp_path, monkeypatch
):
    uploads = tmp_path / "uploads"
    monkeypatch.setattr(settings, "LOCAL_UPLOADS_DIR", str(uploads))
    project_id = await seed_project(db, await seed_user(db))
    material_id = await seed_material(db, project_id, gcs_path=MATERIAL_PATH, filename="notes.pdf")

    async def chunk(figures):
        stored = await store_figures(MATERIAL_PATH, figures)

        async def swap(conn):
            return await replace_figures(conn, material_id, stored)

        await execute_in_transaction(swap)

    await chunk([figure(tmp_path, "p1-1", (200, 0, 0)), figure(tmp_path, "p2-1", (0, 200, 0))])
    rows = await db.fetch("SELECT key, caption, storage_path FROM material_figures ORDER BY key")
    assert [row["key"] for row in rows] == ["p1-1", "p2-1"]
    assert all(row["storage_path"].startswith(FIGURES_FOLDER) for row in rows)
    first_files = stored_files(uploads / "u1/p1/materials/m1/figures")
    assert len(first_files) == 2

    # Chunking again replaces the rows and queues the old objects; the new ones are different objects.
    await chunk([figure(tmp_path, "p1-1", (0, 0, 200))])
    assert await db.fetchval("SELECT count(*) FROM material_figures") == 1
    queued = {row["path"] for row in await db.fetch("SELECT path FROM pending_file_deletions")}
    assert queued == {row["storage_path"] for row in rows}
    await file_deletions.drain_pending_deletions()
    assert len(stored_files(uploads / "u1/p1/materials/m1/figures")) == 1

    # Deleting the material removes the rows with it; the web app queues the figures folder in the same transaction.
    await db.execute("DELETE FROM materials WHERE id = $1", material_id)
    await db.execute("INSERT INTO pending_file_deletions (path, reason) VALUES ($1, 'material_deleted')", FIGURES_FOLDER)
    assert await db.fetchval("SELECT count(*) FROM material_figures") == 0
    await file_deletions.drain_pending_deletions()
    assert stored_files(uploads) == []


def test_only_the_figures_a_chunk_shows_are_kept(tmp_path):
    shown, hidden = figure(tmp_path, "p1-1", (1, 2, 3)), figure(tmp_path, "p2-1", (3, 2, 1))
    kept = figures_in_chunks([shown, hidden], ["Text\n\n![Figure p1-1](figure:p1-1)\n\nMore"])
    assert [f.key for f in kept] == ["p1-1"]
