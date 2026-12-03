"""The daily LLM allowance, shared by background jobs, chat, voice, tutor and grading: one per account and one for
everyone together. `allowance_today` is the one function that decides; the billing scope (billing.py) calls it before
every model call, the status route and the web app's allowance view read it.

Spend is read from the `llm_usage_events` ledger, which is append-only: a row is written for every model call, and
nothing deletes it when the job, thread or project it came from is deleted. Rows are summed by `spend_key`, a one-way
key derived from the Google account (frontend/src/lib/account/spend-key.ts) that the account-deletion function keeps
on the rows it unlinks, so deleting an account and signing in again does not reset the day's allowance. A "day" is the
current UTC day. The check runs before a call starts, so one call can end a little over the cap.

A call in flight is in no ledger row yet, so `reserve_call` records a reservation for it (table `llm_reservations`) in
the same database transaction that checks the allowance, under an advisory lock per account (and one for the global
cap), so two calls starting together cannot both pass on the same remaining room. The spend a call is checked against
is the ledger plus the unexpired reservations of calls still in flight, for the account and for everyone together. A
call is still allowed while the account is under its cap, so one call can end a little over it; calls started together
can no longer each do so. The reservation is an estimate of the call (`estimate_call_cost_usd`); it is removed in the
transaction that writes the call's ledger row (`record_usage_event`), and stops counting by itself at its expiry if
the process died. `allowance_today` counts reservations as used, so the status route and the web app's allowance view
show what a refusal is decided on.

Sign-up is open and the API key is shared, so on top of the per-account cap there is a global one
(GLOBAL_DAILY_LLM_BUDGET_USD) over the same ledger, of which the share GLOBAL_RESERVE_SHARE is kept for accounts older
than GLOBAL_RESERVE_MIN_AGE_DAYS. New accounts also have a smaller first-day allowance. Students see the web app's own
text for each refusal (their screens never show dollar amounts); the figures are only in logs and job errors.
"""
import logging
import time
import uuid
from dataclasses import dataclass
from datetime import datetime
from typing import Any, Awaitable, Callable, Optional

from app.errors import describe_exception
from app.config import settings
from app.db.connection import UTC_NOW, execute_in_transaction, execute_one, execute_update
from app.services import ai_status, ops
from app.services.llm.base import LLMUsage
from app.services.llm.usage import estimate_cost_usd

logger = logging.getLogger(__name__)


async def record_usage_event(
    *,
    user_id: str,
    project_id: Optional[str],
    source: str,
    source_id: str,
    models: str,
    input_tokens: int,
    output_tokens: int,
    cost_usd: float,
    cache_read_tokens: int = 0,
    cache_write_tokens: int = 0,
    reservation_id: Optional[str] = None,
) -> None:
    """Append one row to the ledger. `source` is 'job', 'chat', 'voice', 'tutor', 'recall', 'quiz' or 'drill'; nothing
    is written for a call that cost nothing. `input_tokens` includes the cache reads and writes, which are also given
    apart (`usage.ledger_figures` makes all of these from a list of calls). Never raises: a ledger failure must not
    fail the work that was billed (a retry would bill it again), so it is logged loudly instead.

    A call that finishes after its account was deleted (a job that was already running) is kept too: a trigger on the
    table (migrations 20261121000000_account_deletion and 20261208000000_spend_key_and_drill_sets) clears the user,
    project and source ids instead of letting the foreign key refuse the row, and stamps the account's spend_key from
    its tombstone. So the money still counts toward the global daily cap and the account's allowance.

    `reservation_id` is the call's reservation (`reserve_call`): it is deleted in the same transaction as the insert,
    so the call is never counted twice nor not at all. If the insert fails the reservation is still released."""
    if cost_usd <= 0 and input_tokens <= 0 and output_tokens <= 0:
        await release_reservation(reservation_id)
        return

    async def write(conn) -> None:
        await conn.execute(
            f"""
            INSERT INTO llm_usage_events
                (id, user_id, project_id, source, source_id, models,
                 input_tokens, output_tokens, cost_usd, cache_read_tokens, cache_write_tokens, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, {UTC_NOW})
            """,
            uuid.uuid4().hex,
            user_id,
            project_id,
            source,
            source_id,
            models,
            input_tokens,
            output_tokens,
            cost_usd,
            cache_read_tokens,
            cache_write_tokens,
        )
        if reservation_id:
            await conn.execute("DELETE FROM llm_reservations WHERE id = $1", reservation_id)

    try:
        await execute_in_transaction(write)
    except Exception as exc:
        await release_reservation(reservation_id)
        logger.exception(
            "Could not record %s usage (user %s, source %s, $%.6f): it will not count toward the daily budget",
            source, user_id, source_id, cost_usd,
        )
        await ops.note("ledger_write_failed", f"{source} ${cost_usd:.4f} not in the ledger: {describe_exception(exc)}")


class DailyBudgetExceeded(Exception):
    """The allowance is used up: the call is refused before it starts. Jobs treat it like the AI being unavailable
    (see job_runner); routes answer 429 LLM_DAILY_BUDGET (main.py)."""

    code = "LLM_DAILY_BUDGET"
    retryable = False

    def __init__(self, message: str, reason: Optional[str] = None, held: bool = False):
        super().__init__(message)
        self.reason = reason
        # Refused only because calls in flight hold the room left (`Allowance.held`): a job waits for them to settle,
        # not for the reset.
        self.held = held


@dataclass(frozen=True)
class Allowance:
    """What one account may still spend today. `limit_usd` is None when no per-account cap applies. `used_usd` is the
    settled spend plus the reservations of calls in flight (`reserved_usd` is the second part). `refused` is why a
    call is refused now, or None: "user" (the day's allowance is spent), "first_day" (the smaller allowance of an
    account under 24 hours old), "reserve" (a young account while the shared cap is down to the share kept for older
    accounts) or "global" (the shared cap is spent). `held` is true when the refusal is only because calls in flight
    hold the room left (a background call's decision, see `_decide`). `message` is for logs and job errors; students
    see the web app's own text for the reason."""

    limit_usd: Optional[float]
    used_usd: float
    resets_at: datetime
    refused: Optional[str] = None
    message: Optional[str] = None
    reserved_usd: float = 0.0
    held: bool = False


# Runs one query on the connection a decision is made on: the pool for a plain read, the transaction's for a reservation.
FetchRow = Callable[..., Awaitable[Any]]


async def _account_facts(user_id: str, fetchrow: FetchRow = execute_one) -> tuple[Optional[str], Optional[float]]:
    """(spend_key, account age in seconds) of the user. A deleted account (a job still running) is found by its
    tombstone. A user with no key yet has none, and their spend is read by user_id."""
    row = await fetchrow(
        f"""
        SELECT u.spend_key,
               EXTRACT(EPOCH FROM ({UTC_NOW} - COALESCE(sa.first_seen_at, u.created_at)))::float8 AS age_seconds
        FROM users u
        LEFT JOIN spend_accounts sa ON sa.spend_key = u.spend_key
        WHERE u.id = $1
        """,
        user_id,
    )
    if row is not None:
        return row["spend_key"], row["age_seconds"]
    row = await fetchrow(
        f"""
        SELECT d.spend_key,
               EXTRACT(EPOCH FROM ({UTC_NOW} - sa.first_seen_at))::float8 AS age_seconds
        FROM deleted_accounts d
        LEFT JOIN spend_accounts sa ON sa.spend_key = d.spend_key
        WHERE d.user_id = $1
        """,
        user_id,
    )
    return (row["spend_key"], row["age_seconds"]) if row else (None, None)


async def _spent_today(user_id: str, spend_key: Optional[str], fetchrow: FetchRow = execute_one) -> float:
    # Rows not stamped yet (before the web app's backfill ran) are still the user's, by user_id.
    row = await fetchrow(
        f"""
        SELECT COALESCE(SUM(cost_usd), 0)::float8 AS spent
        FROM llm_usage_events
        WHERE created_at >= date_trunc('day', {UTC_NOW})
          AND (spend_key = $1 OR (spend_key IS NULL AND user_id = $2))
        """,
        spend_key,
        user_id,
    )
    return float(row["spent"]) if row else 0.0


async def _reserved(user_id: str, spend_key: Optional[str], fetchrow: FetchRow = execute_one) -> float:
    """The estimates of the account's calls in flight (unexpired reservations)."""
    row = await fetchrow(
        f"""
        SELECT COALESCE(SUM(amount_usd), 0)::float8 AS reserved
        FROM llm_reservations
        WHERE expires_at > {UTC_NOW}
          AND (spend_key = $1 OR (spend_key IS NULL AND user_id = $2))
        """,
        spend_key,
        user_id,
    )
    return float(row["reserved"]) if row else 0.0


async def spent_today_usd(user_id: str) -> float:
    """What the account (every sign-in it ever had, by spend_key) has spent since midnight UTC, settled calls only."""
    spend_key, _ = await _account_facts(user_id)
    return await _spent_today(user_id, spend_key)


async def global_spent_today_usd(fetchrow: FetchRow = execute_one) -> float:
    """What every user's jobs, chat answers and voice turns have cost since midnight UTC (settled calls only)."""
    row = await fetchrow(
        f"""
        SELECT COALESCE(SUM(cost_usd), 0)::float8 AS spent
        FROM llm_usage_events
        WHERE created_at >= date_trunc('day', {UTC_NOW})
        """
    )
    return float(row["spent"]) if row else 0.0


async def _global_reserved(fetchrow: FetchRow = execute_one) -> float:
    row = await fetchrow(
        f"SELECT COALESCE(SUM(amount_usd), 0)::float8 AS reserved FROM llm_reservations WHERE expires_at > {UTC_NOW}"
    )
    return float(row["reserved"]) if row else 0.0


async def global_committed_today_usd() -> float:
    """What the shared cap is checked against: everyone's settled spend today plus the calls in flight."""
    return await global_spent_today_usd() + await _global_reserved()


# The global cap blocks calls for the rest of the day, so it is logged, but at most once a
# minute (with how many calls it stopped) rather than on each of them.
_GLOBAL_LOG_INTERVAL_SECONDS = 60.0
_global_log = {"at": None, "blocked": 0}


def _log_global_trip(spent: float, budget: float) -> None:
    _global_log["blocked"] += 1
    now = time.monotonic()
    last = _global_log["at"]
    if last is not None and now - last < _GLOBAL_LOG_INTERVAL_SECONDS:
        return
    logger.warning(
        "GLOBAL daily LLM budget reached: $%.2f of $%.2f spent today (UTC) by all users; "
        "%s call(s) refused since the last report. Calls resume after midnight UTC or when "
        "GLOBAL_DAILY_LLM_BUDGET_USD is raised.",
        spent, budget, _global_log["blocked"],
    )
    _global_log["at"] = now
    _global_log["blocked"] = 0


async def _decide(user_id: str, fetchrow: FetchRow = execute_one, *, hold: bool = False) -> tuple[Allowance, Optional[str]]:
    """The allowance decision (see `allowance_today`) and the account's spend_key, on the given connection.

    A refusal is decided on settled spend (the ledger): that room is gone until the reset. With `hold` (a background
    call, see `reserve_call`), a call is also turned away while the room left is held by calls in flight (the ledger
    plus the unexpired reservations reaches a cap): `held` is then true, and the room comes back as those calls settle,
    which is usually well under a reservation's estimate."""
    # Vision's half allowance (PR 8) is decided here too: it will lower `limit` for that purpose.
    resets_at = ai_status.next_reset_utc()
    spend_key, age_seconds = await _account_facts(user_id, fetchrow)
    reserved = await _reserved(user_id, spend_key, fetchrow)
    settled = await _spent_today(user_id, spend_key, fetchrow)
    used = settled + reserved

    limit: Optional[float] = None
    reason = "user"
    if settings.DAILY_LLM_BUDGET_USD > 0:
        limit = settings.DAILY_LLM_BUDGET_USD
        first_day = settings.FIRST_DAY_LLM_BUDGET_USD
        if first_day > 0 and age_seconds is not None and age_seconds < 24 * 3600 and first_day < limit:
            limit, reason = first_day, "first_day"
    if limit is not None and (settled >= limit or (hold and used >= limit)):
        held = settled < limit
        message = (
            f"Daily AI usage limit reached (${used:.2f} of ${limit:.2f} used today, UTC"
            f"{', first-day allowance' if reason == 'first_day' else ''}). "
            + ("The calls in flight hold the rest; it frees up as they finish." if held
               else "It is available again after midnight UTC.")
        )
        logger.info("User %s is over the daily AI budget: %s", user_id, message)
        return Allowance(limit, used, resets_at, reason, message, reserved, held), spend_key

    global_budget = settings.GLOBAL_DAILY_LLM_BUDGET_USD
    if global_budget > 0:
        global_settled = await global_spent_today_usd(fetchrow)
        global_used = global_settled + await _global_reserved(fetchrow)
        global_counted = global_used if hold else global_settled
        if global_counted >= global_budget:
            _log_global_trip(global_used, global_budget)
            message = (
                f"Daily AI usage limit reached for the whole service (${global_used:.2f} of "
                f"${global_budget:.2f} used today, UTC). It is available again after midnight UTC."
            )
            return Allowance(limit, used, resets_at, "global", message, reserved, global_settled < global_budget), spend_key
        young = age_seconds is None or age_seconds < settings.GLOBAL_RESERVE_MIN_AGE_DAYS * 86400
        threshold = global_budget * (1 - settings.GLOBAL_RESERVE_SHARE)
        if young and global_counted >= threshold:
            _log_global_trip(global_used, global_budget)
            message = (
                f"New accounts are paused for today: the service is at ${global_used:.2f} of ${global_budget:.2f} "
                "(UTC), and the rest is kept for older accounts. It is available again after midnight UTC."
            )
            return Allowance(limit, used, resets_at, "reserve", message, reserved, global_settled < threshold), spend_key
    return Allowance(limit, used, resets_at, reserved_usd=reserved), spend_key


async def allowance_today(user_id: str) -> Allowance:
    """Whether an account may start another model call, as far as a read can tell (`reserve_call` decides at the start
    of a call, and takes the room).

    Per account (by spend_key, so deleting and re-creating the account does not reset it): DAILY_LLM_BUDGET_USD, or
    FIRST_DAY_LLM_BUDGET_USD while the account is under 24 hours old. For everyone together: GLOBAL_DAILY_LLM_BUDGET_USD;
    an account younger than GLOBAL_RESERVE_MIN_AGE_DAYS is refused once the day's global spend reaches
    (1 - GLOBAL_RESERVE_SHARE) of it, so a few new accounts cannot use up what older accounts rely on. A cap set to 0
    is off. A refusal is decided on settled spend; `used_usd` also counts the reservations of calls in flight, so what
    a student is shown includes the work running for them.
    """
    return (await _decide(user_id))[0]


def estimate_call_cost_usd(model: Optional[str], input_chars: int, max_tokens: int) -> float:
    """What a call can cost at most, for its reservation: its input at about 4 characters a token plus `max_tokens` of
    output, at the model's prices with no cache discount. An unknown model is priced at the highest price."""
    return estimate_cost_usd(
        LLMUsage(
            model=model or "unknown",
            input_tokens=max(1, input_chars // 4), output_tokens=max(0, max_tokens),
        )
    )


def _lock_key(user_id: str, spend_key: Optional[str]) -> str:
    return f"allowance:{spend_key}" if spend_key else f"allowance:user:{user_id}"


async def reserve_call(user_id: str, estimate_usd: float, *, background: bool = False) -> str:
    """Check the allowance and record a reservation for a call that is about to start, in one step. Returns the
    reservation's id (pass it to `record_usage_event`, or `release_reservation` if the call never ran). Raises
    DailyBudgetExceeded, reserving nothing, when the allowance is spent.

    One transaction: it takes the advisory transaction lock of the account (and of the global cap while that is on),
    decides, and inserts the reservation. A second start for the same account waits for the lock and then sees the
    first's reservation, whichever replica it runs on. The locks are always taken in the same order (account, then
    global) and held only for these few queries.

    A `background` call (a job) is decided on the ledger plus the unexpired reservations, so jobs started together
    cannot all pass on the last cent; refused only because of calls in flight, it raises with `held` set, and the
    job's call waits for them to settle (billing._begin), not for the reset. A call the student is waiting on (Ask, a tutor
    reply, a voice turn) is decided on the ledger alone, as one call has always been, so a student's own running jobs
    never turn their question away; it still reserves, so the jobs see it.
    """
    spend_key, _ = await _account_facts(user_id)
    reservation_id = uuid.uuid4().hex

    async def reserve(conn) -> Optional[Allowance]:
        await conn.execute("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", _lock_key(user_id, spend_key))
        if settings.GLOBAL_DAILY_LLM_BUDGET_USD > 0:
            await conn.execute("SELECT pg_advisory_xact_lock(hashtextextended('allowance:global', 0))")
        allowance, key = await _decide(user_id, conn.fetchrow, hold=background)
        if allowance.refused:
            return allowance
        await conn.execute(
            f"""
            INSERT INTO llm_reservations (id, user_id, spend_key, amount_usd, created_at, expires_at)
            VALUES ($1, $2, $3, $4, {UTC_NOW}, {UTC_NOW} + make_interval(secs => $5))
            """,
            reservation_id,
            None if key else user_id,
            key,
            max(0.0, estimate_usd),
            settings.LLM_RESERVATION_TTL_SECONDS,
        )
        # Rows long past their expiry are of no use to anyone.
        await conn.execute(f"DELETE FROM llm_reservations WHERE expires_at < {UTC_NOW} - interval '1 hour'")
        return None

    refused = await execute_in_transaction(reserve)
    if refused is not None:
        raise DailyBudgetExceeded(refused.message or "Daily AI usage limit reached", refused.refused, refused.held)
    return reservation_id


async def renew_reservation(reservation_id: str) -> None:
    """Push a reservation's expiry one LLM_RESERVATION_TTL_SECONDS on, for a call still in flight. Never raises: a
    missed renewal only lets the reservation lapse early."""
    try:
        await execute_update(
            f"UPDATE llm_reservations SET expires_at = {UTC_NOW} + make_interval(secs => $2) WHERE id = $1",
            reservation_id,
            float(settings.LLM_RESERVATION_TTL_SECONDS),
        )
    except Exception:
        logger.exception("Could not renew reservation %s", reservation_id)


async def release_reservation(reservation_id: Optional[str]) -> None:
    """Remove a reservation whose call has ended without a ledger row. Never raises: an unremoved row expires."""
    if not reservation_id:
        return
    try:
        await execute_update("DELETE FROM llm_reservations WHERE id = $1", reservation_id)
    except Exception:
        logger.exception("Could not release reservation %s; it will expire on its own", reservation_id)


async def over_budget_message(user_id: str) -> Optional[str]:
    """None while the user may start another LLM call; otherwise what to tell them (see `allowance_today`)."""
    return (await allowance_today(user_id)).message
