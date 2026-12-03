"""The daily budget sums the append-only usage ledger, so deleting things cannot lower it."""
import pytest

from app.config import settings
from app.services import budget as budget_module
from app.services.budget import (
    DailyBudgetExceeded,
    global_spent_today_usd,
    over_budget_message,
    record_usage_event,
    spent_today_usd,
)
from tests.db_helpers import seed_chat_message, seed_chat_thread, seed_project, seed_usage, seed_user

pytestmark = pytest.mark.asyncio

TWO_DAYS_AGO = "SQL:(NOW() AT TIME ZONE 'UTC') - interval '2 days'"


@pytest.fixture(autouse=True)
def budget(monkeypatch):
    monkeypatch.setattr(settings, "DAILY_LLM_BUDGET_USD", 1.00)


async def user_with_project(db):
    user_id = await seed_user(db)
    return user_id, await seed_project(db, user_id)


async def test_spend_adds_jobs_and_chat_answers(db):
    user_id, project_id = await user_with_project(db)
    await seed_usage(db, user_id, 0.30, source="job", project_id=project_id)
    await seed_usage(db, user_id, 0.45, source="chat", project_id=project_id)

    assert await spent_today_usd(user_id) == pytest.approx(0.75)
    assert await over_budget_message(user_id) is None


@pytest.mark.parametrize(
    "spends, shown",
    [
        ([("job", 1.25)], "$1.25 of $1.00"),
        ([("chat", 1.10)], "$1.10 of $1.00"),
        ([("job", 0.60), ("chat", 0.50)], None),
    ],
    ids=["job_alone", "chat_alone", "job_and_chat_together"],
)
async def test_job_or_chat_spend_can_use_up_the_budget(db, spends, shown):
    user_id, _ = await user_with_project(db)
    for source, amount in spends:
        await seed_usage(db, user_id, amount, source=source)

    message = await over_budget_message(user_id)
    assert message is not None
    if shown:
        assert shown in message


async def test_deleting_a_project_does_not_lower_the_total(db):
    user_id, project_id = await user_with_project(db)
    thread_id = await seed_chat_thread(db, user_id, project_id)
    await seed_chat_message(db, thread_id, cost=0.40)
    await seed_usage(db, user_id, 0.40, source="chat", project_id=project_id)
    await seed_usage(db, user_id, 0.70, source="job", project_id=project_id)

    await db.execute("DELETE FROM projects WHERE id = $1", project_id)

    assert await db.fetchval("SELECT count(*) FROM chat_threads") == 0
    assert await spent_today_usd(user_id) == pytest.approx(1.10)
    assert await over_budget_message(user_id) is not None


async def test_deleting_the_user_unlinks_their_ledger_and_the_global_total_keeps_it(db):
    # A plain user delete still keeps the rows: the foreign key sets user_id to NULL
    # (delete_user_account also clears project_id and source_id; test_account_deletion_ledger.py).
    user_id, _ = await user_with_project(db)
    await seed_usage(db, user_id, 2.0)
    await db.execute("DELETE FROM users WHERE id = $1", user_id)
    assert await db.fetchval("SELECT count(*) FROM llm_usage_events WHERE user_id IS NULL") == 1
    assert await spent_today_usd(user_id) == 0
    assert await global_spent_today_usd() == pytest.approx(2.0)


async def test_other_users_and_earlier_days_do_not_count(db):
    user_id, _ = await user_with_project(db)
    other, _ = await user_with_project(db)
    await seed_usage(db, other, 9)
    await seed_usage(db, user_id, 9, created_at=TWO_DAYS_AGO)

    assert await spent_today_usd(user_id) == 0
    assert await over_budget_message(user_id) is None


@pytest.mark.parametrize(
    "user_cap, global_cap, spends",
    [(0, 0, [500]), (3.00, 0, [2.90, 2.90])],
    ids=["both_caps_off", "global_cap_off"],
)
async def test_zero_turns_the_budget_off(db, monkeypatch, user_cap, global_cap, spends):
    monkeypatch.setattr(settings, "DAILY_LLM_BUDGET_USD", user_cap)
    monkeypatch.setattr(settings, "GLOBAL_DAILY_LLM_BUDGET_USD", global_cap)
    user_id, _ = await user_with_project(db)
    for amount in spends[:-1]:
        other, _ = await user_with_project(db)
        await seed_usage(db, other, amount)
    await seed_usage(db, user_id, spends[-1])

    assert await over_budget_message(user_id) is None


class TestGlobalBudget:
    """One cap for all users together, over the same ledger and the same student-facing copy."""

    @pytest.fixture(autouse=True)
    def caps(self, monkeypatch):
        monkeypatch.setattr(settings, "DAILY_LLM_BUDGET_USD", 3.00)
        monkeypatch.setattr(settings, "GLOBAL_DAILY_LLM_BUDGET_USD", 5.00)
        budget_module._global_log.update(at=None, blocked=0)

    async def test_many_users_under_their_own_cap_can_use_up_the_global_one(self, db):
        spenders = [await user_with_project(db) for _ in range(3)]
        for user_id, _ in spenders:
            await seed_usage(db, user_id, 1.80)  # each is under the 3.00 cap; together 5.40
        newcomer, _ = await user_with_project(db)

        assert await spent_today_usd(newcomer) == 0
        assert await global_spent_today_usd() == pytest.approx(5.40)
        message = await over_budget_message(newcomer)
        assert message is not None and "whole service" in message


    async def test_the_per_user_cap_still_applies_first(self, db):
        user_id, _ = await user_with_project(db)
        await seed_usage(db, user_id, 3.50)

        message = await over_budget_message(user_id)
        assert message is not None and "$3.50 of $3.00" in message


    async def test_the_job_runner_fails_the_job_with_the_allowance_code(self, db):
        from app.services.job_runner import DailyBudgetExceeded, _enforce_ai_ready, JobContext

        spender, _ = await user_with_project(db)
        await seed_usage(db, spender, 6.00)
        user_id, project_id = await user_with_project(db)
        job = JobContext(id="j", job_type="generate_content", user_id=user_id, project_id=project_id,
                         attempt=1, max_attempts=3, lease_seconds=60)

        with pytest.raises(DailyBudgetExceeded) as raised:
            await _enforce_ai_ready(job)
        assert raised.value.code == "LLM_DAILY_BUDGET"


async def test_record_usage_event_appends_and_skips_free_calls(db):
    user_id, project_id = await user_with_project(db)
    args = dict(user_id=user_id, project_id=project_id, source="job", source_id="j1", models="m")
    await record_usage_event(**args, input_tokens=10, output_tokens=5, cost_usd=0.25)
    await record_usage_event(**args, input_tokens=0, output_tokens=0, cost_usd=0)

    assert await db.fetchval("SELECT count(*) FROM llm_usage_events") == 1
    assert await spent_today_usd(user_id) == pytest.approx(0.25)




async def test_a_ledger_failure_is_logged_not_raised(db, monkeypatch, caplog):
    # The database refuses the row: the work that was billed must not fail.
    async def broken(*args, **kwargs):
        raise RuntimeError("database is down")

    monkeypatch.setattr(budget_module, "execute_in_transaction", broken)
    user_id, _ = await user_with_project(db)
    with caplog.at_level("ERROR", logger="app.services.budget"):
        await record_usage_event(
            user_id=user_id, project_id=None, source="job", source_id="j", models="", input_tokens=1,
            output_tokens=1, cost_usd=1.0,
        )
    assert any("Could not record job usage" in r.getMessage() for r in caplog.records)
    assert await db.fetchval("SELECT count(*) FROM llm_usage_events") == 0


@pytest.mark.parametrize(
    "age_days, own, others, refused",
    [
        (0, 3.9, 0, None),  # under the first-day allowance ($4)
        (0, 4.0, 0, "first_day"),
        (2, 4.0, 0, None),  # past the first day: the full $8 applies
        (30, 8.0, 0, "user"),
        (0, 0, 14.9, None),  # the global cap is $20, the reserve starts at 75% of it
        (0, 0, 15.0, "reserve"),  # a day-old account is paused ...
        (3, 0, 15.0, "reserve"),  # ... and so is one under 7 days
        (30, 0, 15.0, None),  # an older account is not
        (30, 0, 20.0, "global"),  # everyone is, at the cap
    ],
)
async def test_first_day_allowance_and_the_reserve_for_older_accounts(db, monkeypatch, age_days, own, others, refused):
    monkeypatch.setattr(settings, "DAILY_LLM_BUDGET_USD", 8.0)
    monkeypatch.setattr(settings, "FIRST_DAY_LLM_BUDGET_USD", 4.0)
    monkeypatch.setattr(settings, "GLOBAL_DAILY_LLM_BUDGET_USD", 20.0)
    user_id = await seed_user(db, age_days=age_days)
    if own:
        await seed_usage(db, user_id, own)
    if others:
        await seed_usage(db, await seed_user(db), others)
    assert (await budget_module.allowance_today(user_id)).refused == refused


async def test_deleting_the_account_and_signing_in_again_does_not_give_the_allowance_back(db, monkeypatch):
    # The same Google account has the same spend_key after it is deleted and created again.
    monkeypatch.setattr(settings, "DAILY_LLM_BUDGET_USD", 8.0)
    first = await seed_user(db, spend_key="key-of-one-google-account")
    await seed_usage(db, first, 8.0)
    assert (await budget_module.allowance_today(first)).refused == "user"

    assert await db.fetchval("SELECT delete_user_account($1)", first) is True
    second = await seed_user(db, age_days=0, spend_key="key-of-one-google-account")

    allowance = await budget_module.allowance_today(second)
    assert allowance.refused == "user" and allowance.used_usd == pytest.approx(8.0)
    # It is a new account, but not a new person: no first-day allowance either.
    assert allowance.limit_usd == 8.0


async def reserve_directly(db, *, user_id=None, spend_key=None, amount, expires="interval '10 minutes'"):
    await db.execute(
        f"INSERT INTO llm_reservations (id, user_id, spend_key, amount_usd, expires_at) "
        f"VALUES (md5(random()::text), $1, $2, $3, (NOW() AT TIME ZONE 'UTC') + {expires})",
        user_id, spend_key, amount,
    )


async def test_calls_in_flight_hold_room_from_jobs_but_not_from_the_student(db):
    # A job's call is decided on the ledger plus the calls in flight; a call the student is waiting on on the ledger
    # alone, so the student's own running jobs never turn their question away. Both count what is in flight as used.
    user_id, _ = await user_with_project(db)
    await seed_usage(db, user_id, 0.30)
    await reserve_directly(db, user_id=user_id, amount=0.50)
    await reserve_directly(db, user_id=user_id, amount=0.90, expires="interval '-1 minute'")  # its process died

    allowance = await budget_module.allowance_today(user_id)
    assert allowance.used_usd == pytest.approx(0.80) and allowance.reserved_usd == pytest.approx(0.50)
    assert allowance.refused is None
    await reserve_directly(db, user_id=user_id, amount=0.20)  # 0.30 settled + 0.70 in flight: the cap is held
    with pytest.raises(DailyBudgetExceeded) as held:
        await budget_module.reserve_call(user_id, 0.01, background=True)
    assert (held.value.reason, held.value.held) == ("user", True)
    assert (await budget_module.allowance_today(user_id)).refused is None
    await budget_module.reserve_call(user_id, 0.01)  # Ask, a tutor reply, a voice turn
    await seed_usage(db, user_id, 0.70)  # now settled: the room is gone until the reset, for every call
    with pytest.raises(DailyBudgetExceeded) as spent:
        await budget_module.reserve_call(user_id, 0.01)
    assert (spent.value.reason, spent.value.held) == ("user", False)


async def test_reservations_hold_the_global_cap_and_the_reserve_for_older_accounts_from_jobs(db, monkeypatch):
    monkeypatch.setattr(settings, "DAILY_LLM_BUDGET_USD", 8.0)
    monkeypatch.setattr(settings, "GLOBAL_DAILY_LLM_BUDGET_USD", 20.0)
    young = await seed_user(db, age_days=2)
    old = await seed_user(db)
    other_key = await seed_user(db, spend_key="someone-else")
    await seed_usage(db, other_key, 10.0)

    async def job_refusal(user_id):
        try:
            await budget_module.reserve_call(user_id, 0.0, background=True)
        except DailyBudgetExceeded as exc:
            return exc.reason, exc.held
        return None

    await reserve_directly(db, spend_key="someone-else", amount=4.9)
    assert await job_refusal(young) is None  # 14.9 of 20: the reserve starts at 15
    await reserve_directly(db, spend_key="someone-else", amount=0.1)
    assert await job_refusal(young) == ("reserve", True)
    assert (await budget_module.allowance_today(young)).refused is None  # settled spend is 10
    assert await job_refusal(old) is None
    await reserve_directly(db, spend_key="someone-else", amount=5.0)
    assert await job_refusal(old) == ("global", True)
    assert await budget_module.global_committed_today_usd() == pytest.approx(20.0)
    assert await global_spent_today_usd() == pytest.approx(10.0)  # the alerts and the ledger report settled spend
    await seed_usage(db, other_key, 10.0)
    assert (await budget_module.allowance_today(old)).refused == "global"


async def test_a_call_in_flight_keeps_counting_after_its_account_is_deleted(db, monkeypatch):
    monkeypatch.setattr(settings, "DAILY_LLM_BUDGET_USD", 8.0)
    keyed = await seed_user(db, spend_key="key-of-one-google-account")
    unkeyed = await seed_user(db)
    await budget_module.reserve_call(keyed, 1.0)
    await budget_module.reserve_call(unkeyed, 1.0)
    rows = await db.fetch("SELECT user_id, spend_key FROM llm_reservations ORDER BY spend_key NULLS LAST")
    # Only an account with no spend_key yet is stored by user_id.
    assert [(row["user_id"], row["spend_key"]) for row in rows] == [(None, "key-of-one-google-account"), (unkeyed, None)]

    assert await db.fetchval("SELECT delete_user_account($1)", keyed) is True
    assert await db.fetchval("SELECT delete_user_account($1)", unkeyed) is True

    assert await db.fetchval("SELECT count(*) FROM llm_reservations") == 2  # no foreign key: the calls are still running
    assert await db.fetchval("SELECT count(*) FROM llm_reservations WHERE user_id IS NOT NULL") == 0
    again = await seed_user(db, spend_key="key-of-one-google-account")
    assert (await budget_module.allowance_today(again)).reserved_usd == pytest.approx(1.0)
