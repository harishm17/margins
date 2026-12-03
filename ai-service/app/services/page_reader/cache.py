"""The answers of the image reader for one material, kept in `material_page_reads` while its chunk job runs.

A page read costs a model call. A job that waits for the allowance, is retried after a crash or is cancelled when its
lease is lost runs again from the start; the answers kept here let it carry on instead of paying for the same pages
again. A row is keyed by the page's place in the file and the hash of the page image that was read.
"""
from __future__ import annotations

import json
import logging
from typing import Dict, Tuple

from app.db.connection import execute_query, execute_update
from app.services.page_reader.schema import PageRead

logger = logging.getLogger(__name__)

Key = Tuple[int, str]  # (page index, image sha256)


async def load_reads(material_id: str) -> Dict[Key, PageRead]:
    rows = await execute_query(
        "SELECT page_index, image_sha, reading FROM material_page_reads WHERE material_id = $1", material_id
    )
    reads: Dict[Key, PageRead] = {}
    for row in rows:
        try:
            raw = row["reading"]
            reads[(row["page_index"], row["image_sha"])] = PageRead.model_validate(
                json.loads(raw) if isinstance(raw, str) else raw
            )
        except ValueError:
            logger.warning("Ignoring a stored page read of material %s that no longer fits the schema", material_id)
    return reads


async def save_read(material_id: str, index: int, image_sha: str, model: str, read: PageRead) -> None:
    """Keep one answer. A failure is logged and the job goes on: the cache only saves money."""
    try:
        await execute_update(
            """
            INSERT INTO material_page_reads (id, material_id, page_index, image_sha, model, reading)
            VALUES (gen_random_uuid()::text, $1, $2, $3, $4, $5::jsonb)
            ON CONFLICT (material_id, page_index, image_sha) DO NOTHING
            """,
            material_id,
            index,
            image_sha,
            model,
            read.model_dump_json(),
        )
    except Exception as exc:
        logger.warning("Could not keep the page read of material %s page %d: %s", material_id, index, exc)
