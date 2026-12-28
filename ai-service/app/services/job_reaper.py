"""Recover jobs whose worker died or that were never picked up.

A job still `processing` after its lease ran out has lost its worker. If it has attempts
left it is dispatched again (the claim takes it over because the lease expired); if not, it
is failed with JOB_LEASE_EXPIRED.

A job still `pending` and never started after JOB_PENDING_REDISPATCH_SECONDS was never
delivered. It is dispatched again, with growing gaps (the Nth re-dispatch waits N times the
threshold since creation), and failed with JOB_DISPATCH_FAILED after JOB_MAX_REDISPATCHES.
The claim means a duplicate dispatch can never run a job twice.

A job back in `pending` after a retryable failure (it has started, and has attempts left) is the
dispatcher's to retry. `lease_until` on it marks when the reaper takes over if nothing has claimed
it: the reaper dispatches it again then, and after JOB_MAX_REDISPATCHES fails it with its last
error.

A job waiting for the AI (stage `waiting_for_ai`, see job_runner._defer) is sent again once its
`lease_until` has passed and the AI status reads available, or, when it waits for the daily
allowance, once the allowance has reset. Waiting does not count towards JOB_MAX_REDISPATCHES; a job
that has waited JOB_AI_WAIT_MAX_SECONDS fails with its reason, whether or not the AI came back.

On a failed job, `retryable` says whether starting the same work again may help, so a job lost
to a dead worker or a dispatch that never arrived is retryable: the student can start it again.

The reaper is the only owner of both cases; the frontend does not close stuck jobs itself.

Each run also drains the queue of stored files to delete (app/services/file_deletions.py).
"""
import asyncio
import json
import logging
import time
from typing import Any, Dict

from app.errors import describe_exception, public_message
from app.config import settings
from app.db.connection import LOST_RACE, UTC_NOW, execute_in_transaction, execute_query
from app.db.schema_version import migration_applied
from app.services import ai_status, ops
from app.services.dispatch import JOB_ENDPOINTS, enqueue_job
from app.services.file_deletions import drain_pending_deletions
from app.services.job_runner import WAITING_FOR_AI
from app.services.material_replace import remove_replaced_files, unfinished_replacements

logger = logging.getLogger(__name__)


def dispatch_data(job_type: str, input_data: Any) -> Dict[str, Any]:
    """The `data` a job endpoint expects, rebuilt from the stored input."""
    if isinstance(input_data, str):
        input_data = json.loads(input_data)
    data = input_data if isinstance(input_data, dict) else {}
    if job_type == "grade_exam":
        # The submission holds the answers; the task body carries only its id.
        return {"submissionId": data.get("submissionId")}
    if job_type == "grade_quiz":
        # The submission holds the questions and answers.
        return {"submissionId": data.get("submissionId")}
    return data


async def _redispatch(rows) -> int:
    sent = 0
    for job in rows:
        if job["job_type"] not in JOB_ENDPOINTS:
            continue
        try:
            await enqueue_job(
                job["id"], job["job_type"], dispatch_data(job["job_type"], job["input_data"])
            )
            sent += 1
        except Exception as exc:
            logger.error("Could not re-dispatch job %s: %s", job["id"], exc)
            await ops.note("dispatch_failed", f"re-dispatch of {job['job_type']} job {job['id']}: {describe_exception(exc)}")
    return sent


async def reap_expired_jobs() -> Dict[str, int]:
    """Fail exhausted jobs, and re-dispatch jobs that lost their worker or were never claimed."""
    failed = await execute_query(
        f"""
        UPDATE processing_jobs
        SET status = 'failed',
            error_code = 'JOB_LEASE_EXPIRED',
            error_message = $1,
            retryable = TRUE,
            completed_at = {UTC_NOW},
            lease_until = NULL
        WHERE status = 'processing'
          AND (lease_until IS NULL OR lease_until < {UTC_NOW})
          AND attempt_count >= max_attempts
        RETURNING id
        """,
        public_message("JOB_LEASE_EXPIRED"),
    )
    stale = await execute_query(
        f"""
        SELECT id, job_type, input_data
        FROM processing_jobs
        WHERE status = 'processing'
          AND (lease_until IS NULL OR lease_until < {UTC_NOW})
          AND attempt_count < max_attempts
        ORDER BY created_at
        LIMIT 100
        """
    )
    redispatched = await _redispatch(stale)

    # Never-claimed pending jobs. The Nth re-dispatch is due N * threshold after creation;
    # counting it in the same UPDATE hands each re-dispatch to exactly one reaper.
    threshold = settings.JOB_PENDING_REDISPATCH_SECONDS
    due = f"""
        status = 'pending'
        AND started_at IS NULL
        AND created_at < {UTC_NOW} - make_interval(secs => $1::float8 * (dispatch_count + 1))
    """
    undelivered = await execute_query(
        f"""
        UPDATE processing_jobs
        SET status = 'failed',
            error_code = 'JOB_DISPATCH_FAILED',
            error_message = $3,
            retryable = TRUE,
            completed_at = {UTC_NOW}
        WHERE {due} AND dispatch_count >= $2
        RETURNING id
        """,
        threshold,
        settings.JOB_MAX_REDISPATCHES,
        public_message("JOB_DISPATCH_FAILED"),
    )
    pending = await execute_query(
        f"""
        UPDATE processing_jobs
        SET dispatch_count = dispatch_count + 1
        WHERE id IN (
            SELECT id FROM processing_jobs
            WHERE {due} AND dispatch_count < $2
            ORDER BY created_at
            LIMIT 100
        )
        RETURNING id, job_type, input_data
        """,
        threshold,
        settings.JOB_MAX_REDISPATCHES,
    )
    pending_redispatched = await _redispatch(pending)

    # Jobs back in pending for a retry that nothing claimed by their lease_until mark (the
    # dispatcher gave up or died). The error they keep is their last attempt's.
    retry_due = f"""
        status = 'pending'
        AND started_at IS NOT NULL
        AND stage IS DISTINCT FROM '{WAITING_FOR_AI}'
        AND (lease_until IS NULL OR lease_until < {UTC_NOW})
    """
    retry_failed = await execute_query(
        f"""
        UPDATE processing_jobs
        SET status = 'failed', completed_at = {UTC_NOW}, lease_until = NULL
        WHERE {retry_due} AND dispatch_count >= $1
        RETURNING id
        """,
        settings.JOB_MAX_REDISPATCHES,
    )
    retries = await execute_query(
        f"""
        UPDATE processing_jobs
        SET dispatch_count = dispatch_count + 1,
            lease_until = {UTC_NOW} + make_interval(secs => $1::float8)
        WHERE id IN (
            SELECT id FROM processing_jobs
            WHERE {retry_due} AND dispatch_count < $2
            ORDER BY created_at
            LIMIT 100
        )
        RETURNING id, job_type, input_data
        """,
        threshold,
        settings.JOB_MAX_REDISPATCHES,
    )
    retries_redispatched = await _redispatch(retries)

    # Jobs that have waited for the AI longer than JOB_AI_WAIT_MAX_SECONDS fail, whatever the AI
    # status: with no key, or an account never topped up, no handler would run to notice. The
    # reason they waited for stays as the failure reason; retryable says Grade again may work later.
    waiting_expired = await execute_query(
        f"""
        UPDATE processing_jobs
        SET status = 'failed', retryable = TRUE, completed_at = {UTC_NOW}, lease_until = NULL
        WHERE status = 'pending'
          AND stage = '{WAITING_FOR_AI}'
          AND created_at < {UTC_NOW} - make_interval(secs => $1::float8)
        RETURNING id
        """,
        float(settings.JOB_AI_WAIT_MAX_SECONDS),
    )

    # Jobs waiting for the AI: sent again once the AI reads available (the status expires after
    # AI_STATUS_TTL_S, so during a long outage one real call per TTL tests it), or for the
    # allowance, once it has reset (their lease_until is the reset).
    ai_available = (await ai_status.get_status()).available
    waiting = await execute_query(
        f"""
        UPDATE processing_jobs
        SET lease_until = {UTC_NOW} + make_interval(secs => $1::float8)
        WHERE id IN (
            SELECT id FROM processing_jobs
            WHERE status = 'pending'
              AND stage = '{WAITING_FOR_AI}'
              AND (lease_until IS NULL OR lease_until < {UTC_NOW})
              AND (error_code = 'LLM_DAILY_BUDGET' OR $2::boolean)
            ORDER BY created_at
            LIMIT 100
        )
        RETURNING id, job_type, input_data
        """,
        threshold,
        ai_available,
    )
    waiting_redispatched = await _redispatch(waiting)

    counts = {
        "failed": len(failed),
        "redispatched": redispatched,
        "pending_failed": len(undelivered),
        "pending_redispatched": pending_redispatched,
        "retry_failed": len(retry_failed),
        "retry_redispatched": retries_redispatched,
        "waiting_redispatched": waiting_redispatched,
        "waiting_expired": len(waiting_expired),
    }
    if any(counts.values()):
        logger.warning("Job reaper: %s", counts)
    return counts


async def remove_stale_uploads() -> int:
    """Remove uploads whose request was lost (the web process stopped mid-upload), with anything they stored.

    The web app writes a material's row, as `uploading`, before it reads the file, so the course counts the file and
    the planner waits for it (`_start_topic_extraction`). A request that ends in an error removes its own row; this
    removes the rows no request is left to finish: a streaming upload touches `uploaded_at` every 30 seconds, so a row
    untouched for UPLOAD_STALE_SECONDS has no request left. The queued path is the row's stored path; a bare key from
    an older row is made into one by the deletion worker (`storage.to_stored_path`). The courses they held back are planned by `plan_settled_courses`.
    """
    removed = await execute_query(
        f"""
        WITH gone AS (
            DELETE FROM materials WHERE id IN (
                SELECT id FROM materials
                WHERE validation_status = 'uploading'
                  AND uploaded_at < {UTC_NOW} - make_interval(secs => $1::float8)
                ORDER BY id FOR UPDATE SKIP LOCKED
            )
            RETURNING gcs_path
        )
        INSERT INTO pending_file_deletions (path, reason)
        SELECT gcs_path, 'upload_stale' FROM gone
        RETURNING id
        """,
        settings.UPLOAD_STALE_SECONDS,
    )
    return len(removed)


async def plan_settled_courses() -> int:
    """Start the first plan of each course whose files have all settled and that was never planned.

    A file finishing its reading starts the plan (`chunk_material_job`). When the last file the planner waited for
    ends any other way (found not to be course material, unreadable, deleted, or an upload that never finished),
    nothing else did, and the course sat unplanned until the student pressed Find topics. A course planned once is
    left alone: a file that failed adds nothing to plan from, and a plan that failed is retried by the student.
    """
    if not settings.AUTO_EXTRACT_TOPICS_ON_CHUNK:
        return 0
    from app.api.routes.jobs import _start_topic_extraction

    courses = await execute_query(
        f"""
        SELECT p.id AS project_id, p.user_id
        FROM projects p
        WHERE EXISTS (
                SELECT 1 FROM material_chunks mc JOIN materials m ON m.id = mc.material_id
                WHERE m.project_id = p.id
            )
          AND NOT EXISTS (SELECT 1 FROM topics t WHERE t.project_id = p.id)
          AND NOT EXISTS (
                SELECT 1 FROM processing_jobs j WHERE j.project_id = p.id AND j.job_type = 'extract_topics'
            )
          -- Only a course something settled in lately, so the first run after a deploy does not plan (and spend model
          -- calls on) every old course that never had a plan. The files' last change is projects.files_changed_at, kept
          -- by a trigger on materials: a file added, deleted (the one that blocked the plan, or a reaped upload) or given
          -- another status all count, though a delete leaves no timestamp of its own and ends no job.
          AND (
                p.files_changed_at > {UTC_NOW} - make_interval(secs => $1::float8)
                OR EXISTS (
                    SELECT 1 FROM processing_jobs j
                    WHERE j.project_id = p.id AND j.completed_at > {UTC_NOW} - make_interval(secs => $1::float8)
                )
            )
          AND NOT EXISTS (
                SELECT 1 FROM materials m
                WHERE m.project_id = p.id AND m.validation_status IN ('uploading', 'pending')
            )
          AND NOT EXISTS (
                SELECT 1 FROM processing_jobs j
                WHERE j.project_id = p.id
                  AND j.job_type IN ('validate_material', 'chunk_material')
                  AND j.status IN ('pending', 'processing')
            )
        LIMIT 20
        """,
        settings.PLAN_SWEEP_WINDOW_SECONDS,
    )
    started = 0
    for course in courses:
        # One course failing to start must not hold back the courses after it on every run.
        try:
            await _start_topic_extraction(course["project_id"], course["user_id"])
            started += 1
        except Exception:
            logger.exception("Could not start the plan of course %s", course["project_id"])
    return started


async def finish_replacements() -> int:
    """Remove the earlier copies that a ready file replaces and that are still in the course (material_replace.py says how
    that comes about). Returns how many files were removed.

    Nothing until the database has this code's migrations: the reaper starts with the service, which can be minutes before
    the web app's deploy adds `replaces_ids`."""
    from app.api.routes.jobs import follow_up_replaced

    if not await migration_applied():
        return 0
    removed = 0
    for new in await unfinished_replacements():
        # One course failing must not hold back the others on every run.
        try:
            old = await execute_in_transaction(lambda conn, new_id=new["id"]: remove_replaced_files(conn, new_id), attempts=3)
            removed += len(old)
            await follow_up_replaced(old, new["project_id"], new["user_id"])
        except Exception:
            logger.exception("Could not remove the files that material %s replaces", new["id"])
    return removed


async def _run_failed(what: str, kind: str, exc: Exception) -> None:
    """Log a part of the run that failed, and tell the operator. Not when Postgres ended it to let another write through (a
    course being deleted takes the same job rows): nothing is lost, and the next run does the work."""
    if isinstance(exc, LOST_RACE):
        logger.warning("%s gave way to another write and runs again next time: %s", what, describe_exception(exc))
        return
    logger.error("%s failed", what, exc_info=exc)
    await ops.note(kind, describe_exception(exc))


async def reaper_loop() -> None:
    """Run the reaper every JOB_REAPER_INTERVAL_SECONDS, and the watchdog every WATCHDOG_INTERVAL_SECONDS, until
    cancelled. The watchdog's first run is one interval after start."""
    from app.services.watchdog import run_watchdog

    interval = settings.JOB_REAPER_INTERVAL_SECONDS
    watchdog_due = time.monotonic() + settings.WATCHDOG_INTERVAL_SECONDS
    while True:
        await asyncio.sleep(interval)
        try:
            await reap_expired_jobs()
        except Exception as exc:
            await _run_failed("Job reaper run", "reaper_failed", exc)
        try:
            stale = await remove_stale_uploads()
            planned = await plan_settled_courses()
            if stale or planned:
                logger.warning("Reaper: removed %d unfinished uploads, started %d first plans", stale, planned)
        except Exception as exc:
            await _run_failed("Upload and plan sweep", "reaper_failed", exc)
        try:
            replaced = await finish_replacements()
            if replaced:
                logger.warning("Reaper: removed %d files that a ready one replaces", replaced)
        except Exception as exc:
            await _run_failed("Replaced files sweep", "reaper_failed", exc)
        try:
            await drain_pending_deletions()
        except Exception as exc:
            await _run_failed("File deletion queue run", "file_deletion_queue_failed", exc)
        if settings.WATCHDOG_INTERVAL_SECONDS > 0 and time.monotonic() >= watchdog_due:
            watchdog_due = time.monotonic() + settings.WATCHDOG_INTERVAL_SECONDS
            await run_watchdog()
