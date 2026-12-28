"""The watchdog reads failure state and alerts once per kind (OPS-H2, OPS-M5).

Each test seeds one kind of state in a real database, runs the watchdog, and checks exactly one alert of that kind
goes out, and that a second run inside the cooldown sends nothing more.
"""
import asyncio
import re
from datetime import UTC, datetime, timedelta
from pathlib import Path

import asyncpg
import pytest

from app.config import settings
from app.services import job_reaper, ops, watchdog
from tests.db_helpers import (
    seed_job,
    seed_material,
    seed_project,
    seed_topic,
    seed_usage,
    seed_user,
)

NOW = datetime.now(UTC)


@pytest.fixture
def posts(monkeypatch):
    sent = []

    async def post(title, text):
        sent.append((title, text))
        return True

    monkeypatch.setattr(ops, "post", post)
    monkeypatch.setattr(settings, "OPS_ALERT_WEBHOOK_URL", "https://ntfy.sh/margins-test")
    monkeypatch.setattr(settings, "GLOBAL_DAILY_LLM_BUDGET_USD", 40.0)
    monkeypatch.setattr(settings, "BACKUPS_EXPECTED", False)
    monkeypatch.setattr(settings, "S3_BUCKET", "")
    watchdog.error_counter.take()
    return sent


async def kinds_after_two_runs(posts):
    first = await watchdog.run_watchdog(NOW)
    sent_first = len(posts)
    await watchdog.run_watchdog(NOW + timedelta(minutes=5))
    assert len(posts) == sent_first, "a second run inside the cooldown sends nothing"
    return {finding.kind for finding in first}


def test_the_evidence_limit_matches_the_web_app():
    source = (Path(__file__).resolve().parents[2] / "frontend/src/lib/learning/evidence-retry-budget.ts").read_text()
    assert int(re.search(r"EVIDENCE_MAX_ATTEMPTS = (\d+)", source).group(1)) == watchdog.EVIDENCE_MAX_ATTEMPTS


@pytest.mark.asyncio
async def test_a_quiet_system_sends_nothing_and_records_the_run(db, posts):
    assert await watchdog.run_watchdog(NOW) == []
    assert posts == []
    assert await ops.get_state("watchdog_last_run") == NOW.isoformat()
    assert await ops.get_state("embedding_model") == settings.EMBEDDING_MODEL


@pytest.mark.asyncio
async def test_failed_jobs_alert_once_per_code_over_the_rate(db, posts, monkeypatch):
    monkeypatch.setattr(settings, "WATCHDOG_FAILED_JOBS_PER_HOUR", 3)
    user_id = await seed_user(db)
    for _ in range(3):
        await seed_job(db, user_id, status="failed", error_code="LLM_OUTPUT_INVALID",
                       completed_at="SQL:(NOW() AT TIME ZONE 'UTC')")
    for _ in range(2):  # under the rate
        await seed_job(db, user_id, status="failed", error_code="NO_CONTENT",
                       completed_at="SQL:(NOW() AT TIME ZONE 'UTC')")
    await seed_job(db, user_id, status="failed", error_code="NO_CONTENT",
                   completed_at="SQL:(NOW() AT TIME ZONE 'UTC') - interval '2 hours'")

    assert await kinds_after_two_runs(posts) == {"jobs_failed:LLM_OUTPUT_INVALID"}
    assert len(posts) == 1 and "3 jobs failed with LLM_OUTPUT_INVALID" in posts[0][1]


@pytest.mark.asyncio
async def test_the_ai_status_row_is_read_directly(db, posts):
    await db.execute(
        "INSERT INTO ai_status (id, state, reason, since, checked_at) VALUES ('global', 'unavailable', "
        "'LLM_CREDIT_EXHAUSTED', (NOW() AT TIME ZONE 'UTC') - interval '3 hours', (NOW() AT TIME ZONE 'UTC') "
        "- interval '3 hours')"
    )
    # get_status would call this stale row "unknown, try again"; the watchdog still reports it.
    assert await kinds_after_two_runs(posts) == {"ai_unavailable"}
    assert "LLM_CREDIT_EXHAUSTED" in posts[0][1]


@pytest.mark.asyncio
async def test_spend_drill_with_a_one_cent_cap(db, posts, monkeypatch):
    monkeypatch.setattr(settings, "GLOBAL_DAILY_LLM_BUDGET_USD", 0.01)
    user_id = await seed_user(db)
    await seed_usage(db, user_id, 0.009)
    assert await kinds_after_two_runs(posts) == {"spend_80"}

    await seed_usage(db, user_id, 0.002)
    assert {f.kind for f in await watchdog.run_watchdog(NOW + timedelta(minutes=10))} == {"spend_100"}
    assert [title for title, _ in posts] == ["spend at 80%", "spend cap reached"]


@pytest.mark.asyncio
async def test_jobs_stuck_past_their_lease(db, posts):
    user_id = await seed_user(db)
    await seed_job(db, user_id, status="processing",
                   lease_until="SQL:(NOW() AT TIME ZONE 'UTC') - interval '20 minutes'")
    await seed_job(db, user_id, status="processing",
                   lease_until="SQL:(NOW() AT TIME ZONE 'UTC') - interval '5 minutes'")  # the reaper's to take
    assert await kinds_after_two_runs(posts) == {"leases"}
    assert posts[0][1].startswith("1 jobs")


@pytest.mark.asyncio
async def test_the_voice_purge_must_have_run(db, posts, monkeypatch):
    monkeypatch.setattr(settings, "VOICE_RETENTION_INTERVAL_SECONDS", 86400.0)
    monkeypatch.setattr(settings, "VOICE_RETENTION_DAYS", 180)
    await ops.set_state("voice_retention_last_run", (NOW - timedelta(hours=30)).isoformat())
    assert await watchdog.run_watchdog(NOW) == []

    await ops.set_state("voice_retention_last_run", (NOW - timedelta(hours=50)).isoformat())
    assert await kinds_after_two_runs(posts) == {"voice_retention"}
    assert "50 h ago" in posts[0][1]


@pytest.mark.asyncio
async def test_given_up_evidence(db, posts):
    user_id = await seed_user(db)
    topic_id = await seed_topic(db, await seed_project(db, user_id))
    for attempts in (5, 2):
        await db.execute(
            "INSERT INTO quiz_attempts (id, user_id, topic_id, answers, results, score, evidence_attempts, "
            "evidence_tried_at) VALUES (gen_random_uuid()::text, $1, $2, '{}', '{}', 50, $3, "
            "(NOW() AT TIME ZONE 'UTC'))",
            user_id, topic_id, attempts,
        )
    assert await kinds_after_two_runs(posts) == {"lost_evidence"}
    assert "1 quiz attempts and 0 exams" in posts[0][1]


@pytest.mark.asyncio
async def test_backup_freshness_when_backups_are_expected(db, posts, monkeypatch):
    assert await watchdog.run_watchdog(NOW) == []  # not expected: nothing to say

    monkeypatch.setattr(settings, "BACKUPS_EXPECTED", True)
    assert [f.kind for f in await watchdog.run_watchdog(NOW)] == ["backup"]
    assert "No backup has ever" in posts[-1][1]

    await ops.set_state("backup_last_success", (NOW - timedelta(hours=20)).isoformat())
    await db.execute("DELETE FROM ops_alerts")
    assert await watchdog.run_watchdog(NOW) == []

    await ops.set_state("backup_last_success", (NOW - timedelta(hours=40)).isoformat())
    assert [f.kind for f in await watchdog.run_watchdog(NOW)] == ["backup"]
    assert "40 h old" in posts[-1][1]


@pytest.mark.asyncio
async def test_vectors_from_another_embedding_model(db, posts):
    await ops.set_state("embedding_model", "some/other-model")
    assert await kinds_after_two_runs(posts) == {"embedding_model"}
    assert settings.EMBEDDING_MODEL in posts[0][1]


async def seed_bucket(db, monkeypatch, *, kept=30, lost=("u/p/lost.pdf",), figures=()):
    """A bucket with `kept` files that have materials, the `lost` ones that don't, a fresh upload, a non-material file
    and the `figures` keys, each the stored figure of the first material."""
    from app.services.document_processor import storage

    monkeypatch.setattr(settings, "S3_BUCKET", "uploads")
    project_id = await seed_project(db, await seed_user(db))
    old = NOW - timedelta(days=2)
    listed = [("ops/deletions/u.json", old), ("u/p/new.pdf", NOW)]
    for i in range(kept):
        await seed_material(db, project_id, gcs_path=f"s3://uploads/u/p/kept{i}.pdf")
        listed.append((f"u/p/kept{i}.pdf", old))
    listed += [(key, old) for key in lost]
    for key in figures:
        listed.append((key, old))
        await db.execute(
            "INSERT INTO material_figures (id, material_id, key, mime, width, height, size_bytes, storage_path) "
            "SELECT gen_random_uuid()::text, id, 'p1-1', 'image/png', 80, 60, 100, $1 FROM materials LIMIT 1",
            f"s3://uploads/{key}",
        )
    deleted: list[str] = []

    async def list_objects():
        return listed

    async def delete_objects(keys):
        deleted.extend(keys)

    monkeypatch.setattr(storage, "list_bucket_objects", list_objects)
    monkeypatch.setattr(storage, "delete_bucket_objects", delete_objects)
    return deleted


@pytest.mark.asyncio
async def test_orphaned_files_are_found_once_a_week_and_only_reported_on_a_dry_run(db, posts, monkeypatch, caplog):
    deleted = await seed_bucket(db, monkeypatch)
    assert settings.STORAGE_SWEEP_DRY_RUN is True
    assert await kinds_after_two_runs(posts) == {"storage_orphans"}
    # The fresh upload, the file with a material and the non-material prefix are never counted.
    assert "1 files" in posts[0][1] and "dry run" in posts[0][1]
    assert "u/p/lost.pdf" in caplog.text and "new.pdf" not in caplog.text
    assert deleted == []

    # Not scanned again within the week, even with the alert's cooldown cleared.
    await db.execute("DELETE FROM ops_alerts")
    assert await watchdog.run_watchdog(NOW + timedelta(days=3)) == []


@pytest.mark.asyncio
async def test_the_sweep_deletes_orphans_once_the_dry_run_is_off(db, posts, monkeypatch):
    deleted = await seed_bucket(db, monkeypatch)
    monkeypatch.setattr(settings, "STORAGE_SWEEP_DRY_RUN", False)
    await watchdog.run_watchdog(NOW)
    assert deleted == ["u/p/lost.pdf"]


@pytest.mark.asyncio
async def test_the_sweep_keeps_the_figures_of_a_material(db, posts, monkeypatch):
    live = "u/p/materials/m/figures/p1-1-abc.png"
    deleted = await seed_bucket(db, monkeypatch, figures=(live,))
    monkeypatch.setattr(settings, "STORAGE_SWEEP_DRY_RUN", False)
    await watchdog.run_watchdog(NOW)
    assert deleted == ["u/p/lost.pdf"]


@pytest.mark.asyncio
async def test_the_sweep_refuses_to_delete_a_large_share_of_the_bucket(db, posts, monkeypatch):
    """A listing that does not match the materials table (a wrong bucket, an empty table) must not wipe the bucket."""
    deleted = await seed_bucket(db, monkeypatch, kept=3, lost=[f"u/p/lost{i}.pdf" for i in range(10)])
    monkeypatch.setattr(settings, "STORAGE_SWEEP_DRY_RUN", False)
    assert {f.kind for f in await watchdog.run_watchdog(NOW)} == {"storage_sweep_refused"}
    assert deleted == []
@pytest.mark.asyncio
async def test_handled_failures_counted_where_they_happen(db, posts, caplog):
    await ops.note("ledger_write_failed", "grade_quiz $0.0100 not in the ledger")
    for _ in range(4):  # under the dispatch threshold
        await ops.note("dispatch_failed", "job x")
    assert await kinds_after_two_runs(posts) == {"event:ledger_write_failed"}
    assert "grade_quiz" not in posts[0][1] and "grade_quiz" in caplog.text


@pytest.mark.asyncio
async def test_web_app_failures_count_too(db, posts, caplog):
    await db.execute("INSERT INTO ops_events (kind, source, detail) VALUES ('storage_delete_failed', 'web', 'u/p/x')")
    assert await kinds_after_two_runs(posts) == {"event:storage_delete_failed"}
    assert "1 × storage_delete_failed" in posts[0][1]
    # Paths and ids name users and their files: they stay in the log, not in the third-party alert.
    assert "u/p/x" not in posts[0][1] and "web: u/p/x" in caplog.text


@pytest.mark.asyncio
@pytest.mark.parametrize("error, reported", [(asyncpg.DeadlockDetectedError("deadlock detected"), set()), (RuntimeError("broken"), {"event:reaper_failed"})])
async def test_a_clean_up_that_gave_way_to_a_delete_is_not_reported(db, posts, monkeypatch, error, reported):
    """Postgres ends the clean-up of stuck jobs when it meets a course being deleted, and the next run does the work, but the
    operator was told that it failed (review of PR 133, round 5)."""
    second_run = asyncio.Event()
    runs = []

    async def clean_up():
        runs.append(1)
        if len(runs) == 1:
            raise error
        second_run.set()

    monkeypatch.setattr(settings, "JOB_REAPER_INTERVAL_SECONDS", 0.01)
    monkeypatch.setattr(settings, "WATCHDOG_INTERVAL_SECONDS", 0)
    monkeypatch.setattr(job_reaper, "reap_expired_jobs", clean_up)
    loop = asyncio.create_task(job_reaper.reaper_loop())
    await asyncio.wait_for(second_run.wait(), 10)
    loop.cancel()
    await asyncio.gather(loop, return_exceptions=True)
    assert await kinds_after_two_runs(posts) == reported


@pytest.mark.asyncio
async def test_a_failure_the_database_could_not_hold_is_still_reported(db, posts, monkeypatch):
    async def broken(*args, **kwargs):
        raise RuntimeError("database went away")

    monkeypatch.setattr(ops, "execute_update", broken)
    await ops.note("ledger_write_failed")
    assert ops._unrecorded["ledger_write_failed"] == 1


@pytest.mark.asyncio
async def test_unrecorded_failures_reach_the_alert(db, posts):
    ops._unrecorded["ledger_write_failed"] += 2
    kinds = {f.kind for f in await watchdog.run_watchdog(NOW)}
    assert kinds == {"event:ledger_write_failed"}
    assert ops.take_unrecorded() == {}


@pytest.mark.asyncio
async def test_many_logged_errors_alert(db, posts, caplog):
    import logging

    for _ in range(watchdog.ERRORS_PER_INTERVAL):
        watchdog.error_counter.emit(logging.makeLogRecord({"name": "app.x", "msg": "boom", "levelno": 40}))
    assert {f.kind for f in await watchdog.run_watchdog(NOW)} == {"errors_logged"}
    assert "boom" not in posts[0][1] and "app.x: boom" in caplog.text


@pytest.mark.asyncio
async def test_a_check_that_raises_is_itself_a_finding(db, posts, monkeypatch, caplog):
    async def broken():
        raise RuntimeError("column does not exist")

    monkeypatch.setattr(watchdog, "check_leases", broken)
    assert {f.kind for f in await watchdog.run_watchdog(NOW)} == {"check_failed:leases"}
    assert "RuntimeError" in posts[0][1] and "column does not exist" not in posts[0][1]
    assert "column does not exist" not in caplog.text  # exception text stays out of the log (app/logging_utils.py)


@pytest.mark.asyncio
async def test_the_cooldown_ends(db, posts, monkeypatch):
    monkeypatch.setattr(settings, "OPS_ALERT_COOLDOWN_SECONDS", 3600.0)
    await ops.set_state("embedding_model", "some/other-model")
    await watchdog.run_watchdog(NOW)
    await db.execute("UPDATE ops_alerts SET last_sent_at = last_sent_at - interval '2 hours'")
    await watchdog.run_watchdog(NOW)
    assert len(posts) == 2


@pytest.mark.asyncio
async def test_two_processes_send_one_alert(db, posts):
    import asyncio

    results = await asyncio.gather(*[ops.alert("same", "t", "x") for _ in range(5)])
    assert sum(results) == 1 and len(posts) == 1


@pytest.mark.asyncio
async def test_old_events_are_pruned(db, posts):
    await db.execute("INSERT INTO ops_events (kind, source, created_at) VALUES ('x', 'ai', "
                     "(NOW() AT TIME ZONE 'UTC') - interval '40 days')")
    await watchdog.run_watchdog(NOW)
    assert await db.fetchval("SELECT count(*) FROM ops_events") == 0


@pytest.mark.asyncio
async def test_the_dead_man_is_pinged_every_run(db, posts, monkeypatch):
    pinged = []

    async def ping():
        pinged.append(True)

    monkeypatch.setattr(ops, "ping_deadman", ping)
    await watchdog.run_watchdog(NOW)
    await watchdog.run_watchdog(NOW)
    assert len(pinged) == 2


@pytest.mark.asyncio
async def test_without_a_webhook_nothing_is_posted(db, posts, monkeypatch):
    monkeypatch.setattr(settings, "OPS_ALERT_WEBHOOK_URL", "")
    await ops.set_state("embedding_model", "some/other-model")
    assert [f.kind for f in await watchdog.run_watchdog(NOW)] == ["embedding_model"]
    assert posts == []


@pytest.mark.asyncio
async def test_an_alert_the_webhook_did_not_take_is_sent_on_the_next_run(db, posts, monkeypatch):
    results = iter([False, True])

    async def post(title, text):
        posts.append((title, text))
        return next(results)

    monkeypatch.setattr(ops, "post", post)
    await ops.set_state("embedding_model", "some/other-model")
    await watchdog.run_watchdog(NOW)
    await watchdog.run_watchdog(NOW + timedelta(minutes=5))
    assert len(posts) == 2, "the failed post left no cooldown, so the next run tried again"
    await watchdog.run_watchdog(NOW + timedelta(minutes=10))
    assert len(posts) == 2, "the delivered one did"


@pytest.mark.asyncio
async def test_a_failed_orphan_scan_is_tried_again_on_the_next_run(db, posts, monkeypatch):
    from app.services.document_processor import storage

    monkeypatch.setattr(settings, "S3_BUCKET", "uploads")
    calls = []

    async def list_objects():
        calls.append(1)
        raise RuntimeError("bucket unreachable")

    monkeypatch.setattr(storage, "list_bucket_objects", list_objects)
    await watchdog.run_watchdog(NOW)
    await watchdog.run_watchdog(NOW + timedelta(minutes=5))
    assert len(calls) == 2
