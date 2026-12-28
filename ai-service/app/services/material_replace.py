"""Replacing a file: the earlier copies go when the new one has been read.

The web app uploads the new file with the ids of the files it replaces (`materials.replaces_ids`) and deletes nothing
itself. `remove_replaced_files` runs in the transaction that completes the new file's chunk job, so the new file becomes
ready and the earlier copies go together. A new file that is refused, cannot be read or is removed never gets there, and
the earlier copies stay.

The delete is the one the web app's Delete does (`deleteMaterial` in frontend/src/lib/materials/references.ts, which lists
every pointer to a file and its rule); a change to one belongs in the other.
"""
from typing import Any, List

from app.db.connection import execute_query


async def remove_replaced_files(conn, material_id: str) -> List[Any]:
    """Delete the files `material_id` replaces, inside the caller's transaction. Returns them (id, role); a file already
    gone, or one of another course, is not among them."""
    # The new file's own row is locked with them: if the student removed it meanwhile, there is nothing to replace with.
    # In id order, so two replacements of the same file never wait for each other.
    rows = await conn.fetch(
        """
        SELECT m.id, m.role, m.gcs_path, m.project_id, m.id = $1 AS is_new
        FROM materials m
        JOIN materials n ON n.id = $1 AND n.project_id = m.project_id AND (m.id = n.id OR m.id = ANY(n.replaces_ids))
        ORDER BY m.id
        FOR UPDATE OF m
        """,
        material_id,
    )
    old = [row for row in rows if not row["is_new"]]
    if not old or len(old) == len(rows):
        return []
    ids = [row["id"] for row in old]
    # What the foreign keys do not do: the topics' plain arrays, and drafts of quick checks keyed by the file's claims.
    await conn.execute(
        """
        UPDATE topics
        SET source_material_ids = ARRAY(SELECT kept FROM unnest(source_material_ids) AS kept WHERE kept <> ALL($2::text[]))
        WHERE project_id = $1 AND source_material_ids && $2::text[]
        """,
        old[0]["project_id"],
        ids,
    )
    await conn.execute(
        """
        DELETE FROM study_drafts
        WHERE surface = 'reader_check'
          AND scope_key IN (SELECT id FROM concept_claims WHERE material_id = ANY($1::text[]))
        """,
        ids,
    )
    # The stored files and their figure images: queued here, removed by the reaper (file_deletions.py). A chunk job writing
    # new figure rows holds a lock on the file's row, so the paths read here are all of them.
    await conn.execute(
        """
        INSERT INTO pending_file_deletions (path, reason)
        SELECT path, 'material_replaced' FROM (
            SELECT gcs_path AS path FROM materials WHERE id = ANY($1::text[])
            UNION
            SELECT storage_path FROM material_figures WHERE material_id = ANY($1::text[])
        ) AS stored
        WHERE path <> ''
        """,
        ids,
    )
    await conn.execute("DELETE FROM materials WHERE id = ANY($1::text[])", ids)
    return old


async def topics_to_requote(project_id: str) -> List[str]:
    """Topics of the course with an idea left without a claim and some text to find new quotes in (the web app's
    `topicsToRequote`, requote-jobs.ts)."""
    rows = await execute_query(
        """
        SELECT DISTINCT c.topic_id FROM concepts c
        WHERE c.project_id = $1 AND c.status = 'active' AND c.origin <> 'student'
          AND NOT EXISTS (SELECT 1 FROM concept_claims cc WHERE cc.concept_id = c.id)
          AND (EXISTS (SELECT 1 FROM topic_sources ts WHERE ts.topic_id = c.topic_id)
               OR EXISTS (SELECT 1 FROM topic_chunk_mappings tm WHERE tm.topic_id = c.topic_id))
        """,
        project_id,
    )
    return [row["topic_id"] for row in rows]
