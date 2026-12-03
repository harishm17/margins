"""The figures of a material: the images stored beside the uploaded file and the rows that point at them.

Chunking a file stores its figures in two steps that the database cannot make atomic with the storage:

1. `store_figures` writes each image to `<the file's folder>/figures/<key>-<token>.<ext>`. The token is new on every
   write, so a re-chunk never overwrites an image a student may be looking at.
2. `replace_figures` runs inside the transaction that replaces the chunks: it removes the material's old rows, inserts
   the new ones and queues the old objects in `pending_file_deletions`, so the new rows, the removed rows and the promise to
   delete the old objects commit together.

If the transaction fails, `discard_figures` removes the objects step 1 wrote; the watchdog's orphan sweep is the
backstop (it counts every `material_figures.storage_path` as known, and anything else under a user's folder as an
orphan after its grace period).

Deleting a material, a course or an account needs nothing here: the rows go with the material (ON DELETE CASCADE). The
web app queues a deleted file's figure paths with it, read under a lock on the material row so a chunk job committing
new rows meanwhile is waited for (or fails on the deleted row and discards its images), and a deleted course's or
account's folder whole (frontend/src/lib/materials/references.ts).
"""
import logging
import uuid
from dataclasses import dataclass
from typing import Iterable, List, Sequence

from app.db.connection import UTC_NOW
from app.services.document_processor import storage
from app.services.document_processor.figures import FIGURE_LINE
from app.services.document_processor.parse_types import ExtractedFigure

logger = logging.getLogger(__name__)

_EXTENSIONS = {"image/png": "png", "image/jpeg": "jpg"}


@dataclass(frozen=True)
class StoredFigure:
    key: str
    page: int | None
    caption: str
    mime: str
    width: int
    height: int
    size_bytes: int
    storage_path: str


def figures_in_chunks(figures: Iterable[ExtractedFigure], chunk_texts: Sequence[str]) -> List[ExtractedFigure]:
    """The figures whose line made it into a chunk. Only those are stored: a figure no chunk shows is never served."""
    used = {match.group("key") for text in chunk_texts if "](figure:" in text for match in FIGURE_LINE.finditer(text)}
    return [figure for figure in figures if figure.key in used and figure.data]


async def store_figures(material_path: str, figures: Sequence[ExtractedFigure]) -> List[StoredFigure]:
    """Write the images of one material to storage. On a failure the images already written are removed and the
    StorageError goes on (the job is retried)."""
    token = uuid.uuid4().hex[:12]
    stored: List[StoredFigure] = []
    try:
        for figure in figures:
            extension = _EXTENSIONS.get(figure.mime)
            if extension is None:
                continue
            path = storage.figure_storage_path(material_path, figure.key, token, extension)
            await storage.put_stored(path, figure.data, figure.mime)
            stored.append(
                StoredFigure(
                    key=figure.key,
                    page=figure.page,
                    caption=figure.caption,
                    mime=figure.mime,
                    width=figure.width,
                    height=figure.height,
                    size_bytes=len(figure.data),
                    storage_path=path,
                )
            )
    except Exception:
        await discard_figures(stored)
        raise
    return stored


async def discard_figures(stored: Sequence[StoredFigure]) -> None:
    """Best effort: remove images that no row points at. Never raises; the orphan sweep is the backstop."""
    for figure in stored:
        try:
            await storage.delete_stored(figure.storage_path)
        except Exception as exc:
            logger.warning("Could not remove an unused figure (the orphan sweep will): %s", exc)


async def replace_figures(conn, material_id: str, stored: Sequence[StoredFigure]) -> int:
    """Inside the chunk transaction: swap the material's figure rows for `stored` and queue the old objects."""
    old = await conn.fetch("SELECT storage_path FROM material_figures WHERE material_id = $1", material_id)
    await conn.execute("DELETE FROM material_figures WHERE material_id = $1", material_id)
    if stored:
        await conn.executemany(
            f"""
            INSERT INTO material_figures
            (id, material_id, key, page, caption, mime, width, height, size_bytes, storage_path, created_at)
            VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5, $6, $7, $8, $9, {UTC_NOW})
            """,
            [
                (
                    material_id,
                    figure.key,
                    figure.page,
                    figure.caption.replace("\x00", ""),
                    figure.mime,
                    figure.width,
                    figure.height,
                    figure.size_bytes,
                    figure.storage_path,
                )
                for figure in stored
            ],
        )
    if old:
        await conn.executemany(
            "INSERT INTO pending_file_deletions (path, reason) VALUES ($1, 'figures_replaced')",
            [(row["storage_path"],) for row in old],
        )
    return len(stored)
