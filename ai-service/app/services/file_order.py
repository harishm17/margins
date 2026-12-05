"""The one order of a course's files, used by every list of them.

A student drops several files at once and they upload side by side, so the time a file arrived says little about the
order the student chose them in. The web app stores each file's position in its upload batch (`materials.upload_position`);
files sort by that position, then by upload time, then by id. Two runs over the same files give the same course outline
and the same order of excerpts. The web app orders the same way (frontend `src/lib/reader/file-order.ts`).

A file uploaded before the position was stored has position 0, so those files keep their old order among themselves.
"""
from __future__ import annotations

from typing import Any, Mapping, Tuple


# The ORDER BY terms for a query over `materials`: aliased `m`, or with no alias. Plain constants, not a function, so
# the schema contract test (tests/sql_inventory.py) can fill them into each statement and check the columns exist.
FILE_ORDER = "m.upload_position, m.uploaded_at, m.id"
MATERIALS_FILE_ORDER = "upload_position, uploaded_at, id"
# What a file is, for the slot of a model call (llm/slot.py `source_digest`): the hash of its bytes, which the upload check
# stores in `metadata.sha256` (stable under a text-extraction fix and under the order files arrive in). A file checked
# before that was stored is told by name and size.
FILE_ID = "COALESCE(m.metadata->>'sha256', m.filename || ':' || m.size_bytes::text)"


def file_place(position: Any, uploaded_at: Any, material_id: Any) -> Tuple:
    """The same order for a row already in memory: a missing position is 0, a missing time sorts last, the id breaks the rest."""
    return (position or 0, uploaded_at is None, uploaded_at, str(material_id or ""))


def row_file_place(row: Mapping[str, Any]) -> Tuple:
    """`file_place` of a chunk row that carries `material_upload_position`, `material_uploaded_at` and `material_id`."""
    return file_place(row.get("material_upload_position"), row.get("material_uploaded_at"), row.get("material_id"))
