"""The one order of a course's files, used by every list of them.

A student drops several files at once and they upload side by side, so the time a file arrived says little about the
order the student chose them in. The web app stores each file's position in its upload batch (`materials.upload_position`);
files sort by that position, then by upload time, then by id. Two runs over the same files give the same course outline
and the same order of excerpts. The web app orders the same way (frontend `src/lib/reader/file-order.ts`).

A file uploaded before the position was stored has position 0, so those files keep their old order among themselves.
"""
from __future__ import annotations

from typing import Any, Mapping, Tuple


def file_order_sql(alias: str = "m") -> str:
    """The ORDER BY terms for a query over `materials` (as `alias`; none for a query with no alias)."""
    prefix = f"{alias}." if alias else ""
    return f"{prefix}upload_position, {prefix}uploaded_at, {prefix}id"


def file_place(position: Any, uploaded_at: Any, material_id: Any) -> Tuple:
    """The same order for a row already in memory: a missing position is 0, a missing time sorts last, the id breaks the rest."""
    return (position or 0, uploaded_at is None, uploaded_at, str(material_id or ""))


def row_file_place(row: Mapping[str, Any]) -> Tuple:
    """`file_place` of a chunk row that carries `material_upload_position`, `material_uploaded_at` and `material_id`."""
    return file_place(row.get("material_upload_position"), row.get("material_uploaded_at"), row.get("material_id"))
