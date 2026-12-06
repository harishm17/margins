"""The billing scope: no model call is made, or free, without an account behind it.

Every route that can reach the model is listed here with a request that does. A new route that is in neither list
fails `test_every_route_is_billed_or_says_why_not`, so it cannot ship unbilled by omission.
"""
import ast
import asyncio
import contextlib
import pathlib

import httpx
import pytest

from app.api.routes.jobs import router as jobs_router
from app.config import settings
from app.main import app
from app.services import billing as billing_module
from app.services import budget as budget_module
from app.services.billing import BillingProvider, UnbilledModelCall, billed, current_scope, unbilled
from app.services.budget import DailyBudgetExceeded
from app.services.llm.base import LLMMessage, LLMProvider, LLMUnavailableError, LLMUsage
from app.services.llm.factory import LLMFactory
from app.services.llm.mock_provider import MockProvider
from app.services.llm.limiter import call_limit
from app.services.llm.usage import note_request_sent, record_usage
from tests.billing_helpers import UsageProvider, install_billed
from tests.db_helpers import seed_voice_session, seed_project, seed_usage, seed_user
from tests.test_grading_waits import SHORT
from tests.test_tutor_practice import request as practice_request
from tests.test_tutor_reader import request as reader_request

pytestmark = pytest.mark.asyncio

APP_DIR = pathlib.Path(__file__).resolve().parents[1] / "app"


class Spy(LLMProvider):
    """Remembers the scope each call was made in, then fails as an unreachable model would."""

    def __init__(self):
        self.scopes = []

    def _seen(self):
        self.scopes.append(current_scope())
        raise LLMUnavailableError("spy")

    async def generate_text(self, messages, *, purpose, max_tokens=16000):
        self._seen()

    async def generate_structured(self, messages, schema, *, purpose, max_tokens=16000):
        self._seen()

    async def stream_cited_answer(self, **kwargs):
        self._seen()
        yield

    async def stream_turn(self, **kwargs):
        self._seen()
        yield


async def seed_student(db):
    """The user and project the route bodies name."""
    await seed_user(db, "u1")
    await db.execute("INSERT INTO projects (id, user_id, name, updated_at) VALUES ('p1', 'u1', 'P', NOW())")
    await seed_voice_session(db, "u1", "p1", session_id="s1")


async def post(path, body):
    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        return await client.post(path, json=body)


# ---- the provider

async def test_a_model_call_outside_any_scope_raises(monkeypatch):
    inner = Spy()
    with pytest.raises(UnbilledModelCall):
        await BillingProvider(inner).generate_text([], purpose="x")
    assert inner.scopes == []
    # The provider the factory hands out is the strict one.
    monkeypatch.setattr(settings, "LLM_PROVIDER", "mock")
    LLMFactory.reset()
    try:
        with pytest.raises(UnbilledModelCall):
            await LLMFactory.get_provider().generate_text([], purpose="x")
    finally:
        LLMFactory.reset()


async def test_each_call_in_a_scope_is_one_row_and_unbilled_scopes_write_none(db, monkeypatch):
    user_id = await seed_user(db)
    project_id = await seed_project(db, user_id)
    usage = LLMUsage(model="claude-haiku-5-5", input_tokens=1000, output_tokens=100)
    provider = install_billed(monkeypatch, UsageProvider(usage, usage, usage))

    async with billed(user_id, project_id, "tutor", "s1"):
        await provider.generate_text([], purpose="a")
        await provider.generate_text([], purpose="b")
    with unbilled("eval"):
        await provider.generate_text([], purpose="c")

    rows = await db.fetch("SELECT user_id, project_id, source, source_id, input_tokens FROM llm_usage_events")
    assert [(r["user_id"], r["project_id"], r["source"], r["source_id"], r["input_tokens"]) for r in rows] == [
        (user_id, project_id, "tutor", "s1", 1000)
    ] * 2


async def test_a_call_over_the_allowance_is_refused_before_the_model_and_an_unbilled_one_is_not(db, monkeypatch):
    monkeypatch.setattr(settings, "DAILY_LLM_BUDGET_USD", 1.0)
    user_id = await seed_user(db)
    await seed_usage(db, user_id, 1.5)
    inner = Spy()
    provider = BillingProvider(inner)

    async with billed(user_id, None, "chat"):
        with pytest.raises(DailyBudgetExceeded) as raised:
            await provider.generate_text([], purpose="x")
    assert raised.value.reason == "user" and inner.scopes == []
    with unbilled("eval"), pytest.raises(LLMUnavailableError):
        await provider.generate_text([], purpose="x")
    assert len(inner.scopes) == 1


async def test_a_stream_the_reader_drops_is_billed_for_what_it_reported(db, monkeypatch):
    user_id = await seed_user(db)

    class Streams(Spy):
        async def stream_turn(self, **kwargs):
            record_usage(LLMUsage(model="claude-haiku-5-5", input_tokens=700, output_tokens=0))
            yield "first"
            yield "never read"

    provider = BillingProvider(Streams())
    async with billed(user_id, None, "voice", "s1"):
        stream = provider.stream_turn()
        assert await stream.__anext__() == "first"
        await stream.aclose()
    assert await db.fetchval("SELECT SUM(input_tokens) FROM llm_usage_events WHERE user_id = $1", user_id) == 700


@pytest.mark.parametrize("kind", ["structured", "stream"])
async def test_a_call_cancelled_before_it_returns_is_billed_for_its_input(db, kind):
    """Review of PR 1.8-1.9b: a tutor or drill call cut off by a dropped request wrote no row, so repeated aborts
    spent money outside the allowance. A stream cancelled before its first event (which carries the input tokens) too."""
    user_id = await seed_user(db)
    started = asyncio.Event()

    class Slow(Spy):
        def model_for(self, purpose):
            return "claude-haiku-5-5"

        async def generate_structured(self, messages, schema, *, purpose, max_tokens=16000):
            note_request_sent()
            started.set()
            await asyncio.sleep(60)

        async def stream_turn(self, **kwargs):
            note_request_sent()
            started.set()
            await asyncio.sleep(60)
            yield "never"

    provider = BillingProvider(Slow())

    async def call():
        async with billed(user_id, None, "drill", "t1"):
            if kind == "structured":
                await provider.generate_structured([LLMMessage(role="user", content="x" * 4000)], object, purpose="drill")
            else:
                async for _ in provider.stream_turn(system="", messages=[{"content": "x" * 4000}], tools=[], purpose="voice"):
                    pass

    task = asyncio.create_task(call())
    await started.wait()
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    row = await db.fetchrow("SELECT input_tokens, cost_usd FROM llm_usage_events WHERE user_id = $1", user_id)
    # About 4 characters a token: the 4000-character input, plus a few short fields (the role, the purpose).
    assert 1000 <= row["input_tokens"] <= 1005 and row["cost_usd"] > 0


@pytest.mark.parametrize("kind", ["structured", "stream"])
async def test_a_call_cancelled_while_it_waits_for_a_model_slot_is_not_billed(db, monkeypatch, kind):
    """Review of the tutor stream: the checks on a stopped reply that were still queued for a slot were each billed an
    input estimate for a request that never left. The estimate is charged only once the provider holds its slot."""
    monkeypatch.setattr(settings, "LLM_MAX_CONCURRENCY", 1)
    user_id = await seed_user(db)
    holding, waiting = asyncio.Event(), asyncio.Event()

    class Slotted(Spy):
        def model_for(self, purpose):
            return "claude-haiku-5-5"

        async def generate_structured(self, messages, schema, *, purpose, max_tokens=16000):
            waiting.set()
            async with call_limit():
                await asyncio.sleep(60)

        async def stream_turn(self, **kwargs):
            waiting.set()
            async with call_limit():
                await asyncio.sleep(60)
            yield "never"

    async def hold():
        async with call_limit():
            holding.set()
            await asyncio.sleep(60)

    provider = BillingProvider(Slotted())
    blocker = asyncio.create_task(hold())
    await holding.wait()

    async def call():
        async with billed(user_id, None, "tutor", "t1"):
            if kind == "structured":
                await provider.generate_structured([LLMMessage(role="user", content="x" * 4000)], object, purpose="tutor")
            else:
                async for _ in provider.stream_turn(system="", messages=[{"content": "x" * 4000}], tools=[], purpose="tutor"):
                    pass

    task = asyncio.create_task(call())
    await waiting.wait()
    await asyncio.sleep(0.05)  # in the limiter's queue now
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    blocker.cancel()
    await asyncio.gather(blocker, return_exceptions=True)
    assert await db.fetchval("SELECT count(*) FROM llm_usage_events WHERE user_id = $1", user_id) == 0
    assert await db.fetchval("SELECT count(*) FROM llm_reservations") == 0


# ---- the routes

FILES = [{"id": "c1", "text": "t", "page": 1}]
MODEL_ROUTES = {
    # path: (body, source of its ledger rows, can the spy reach the model with this body)
    "/tutor/practice": (practice_request().model_dump(mode="json"), "tutor", True),
    "/tutor/practice/stream": (practice_request().model_dump(mode="json"), "tutor", True),
    "/tutor/reader": (reader_request().model_dump(mode="json"), "tutor", True),
    "/grade/quiz": ({"user_id": "u1", "project_id": "p1", "questions": [SHORT], "answers": {"0": "x"}}, "quiz", True),
    "/grade/recall": (
        {"user_id": "u1", "project_id": "p1", "prompt": "Explain", "answer": "A hash table maps keys to buckets with a hash function",
         "claims": [{"id": "k1", "text": "A claim"}]},
        "recall", True,
    ),
    "/voice/generate-drill": ({"user_id": "u1", "project_id": "p1", "notes": "notes", "count": 3}, "drill", True),
    "/voice/turn": (
        {"user_id": "u1", "project_id": "p1", "session_id": "s1", "system": "s",
         "messages": [{"role": "user", "content": "hi"}], "tools": []},
        "voice", True,
    ),
    # Needs a project and retrieval to get as far as the model: its scope is covered in test_chat.py.
    "/chat/answer": ({"user_id": "u1", "project_id": "p1", "question": "What?", "history": []}, "chat", False),
}
NO_MODEL_ROUTES = {
    "/chat/exam-guard": "a pattern check, no model",
    "/voice/retention": "deletes old transcripts",
    "/jobs/reap": "SQL only",
}


async def test_every_route_is_billed_or_says_why_not():
    for path, item in app.openapi()["paths"].items():
        if "post" not in item:
            continue
        if path.startswith("/jobs/") and path not in NO_MODEL_ROUTES:
            route = next(r for r in jobs_router.routes if r.path == path)
            assert hasattr(route.endpoint, "__wrapped__"), f"{path} is not a @job_handler, which opens the job's scope"
        else:
            assert path in MODEL_ROUTES or path in NO_MODEL_ROUTES, f"{path} is not in test_billing.py"


@pytest.mark.parametrize("prompts", ["", "all"])  # the audited prompts (PROMPTS_V2) take the same billed path
@pytest.mark.parametrize("path", [p for p, (_, _, reachable) in MODEL_ROUTES.items() if reachable])
async def test_a_model_call_made_for_a_route_carries_the_students_account(path, prompts, db, monkeypatch):
    body, source, _ = MODEL_ROUTES[path]
    monkeypatch.setattr(settings, "PROMPTS_V2", prompts)
    await seed_student(db)
    spy = Spy()
    monkeypatch.setattr(LLMFactory, "_instance", BillingProvider(spy))
    # The spy sits behind the real billing provider, which reserves room in the real allowance: the student has spent
    # nothing, so it passes. The voice route reads the allowance first: let that read pass.
    async def open_allowance(user_id):
        return budget_module.Allowance(None, 0.0, budget_module.ai_status.next_reset_utc())

    monkeypatch.setattr("app.api.routes.voice.allowance_today", open_allowance)
    monkeypatch.setattr("app.api.routes.tutor.allowance_today", open_allowance)
    await post(path, body)
    assert spy.scopes, f"{path} never reached the model"
    assert (spy.scopes[0].user_id, spy.scopes[0].project_id, spy.scopes[0].source) == ("u1", "p1", source)


@pytest.mark.parametrize("path", list(MODEL_ROUTES))
async def test_a_student_who_has_spent_the_allowance_gets_a_429_on_every_model_route(path, db, monkeypatch):
    body, _, _ = MODEL_ROUTES[path]
    monkeypatch.setattr(settings, "DAILY_LLM_BUDGET_USD", 1.0)
    await seed_student(db)
    await seed_usage(db, "u1", 1.5)
    spy = Spy()
    monkeypatch.setattr(LLMFactory, "_instance", BillingProvider(spy))

    response = await post(path, body)

    assert response.status_code == 429
    assert response.json()["error_code"] == "LLM_DAILY_BUDGET" and response.json()["budget_reason"] == "user"
    assert spy.scopes == []


async def test_nothing_under_app_opens_an_unbilled_scope():
    for path in APP_DIR.rglob("*.py"):
        if path.name == "billing.py":
            continue
        for node in ast.walk(ast.parse(path.read_text())):
            if isinstance(node, ast.Call) and getattr(node.func, "id", getattr(node.func, "attr", None)) == "unbilled":
                pytest.fail(f"{path.name}:{node.lineno} opens unbilled(): only evals, scripts and tests may")


class InFlight(LLMProvider):
    """Holds each call open for a moment, reports the usage it was given, and counts the reservations it saw while open."""

    def __init__(self, db, usage=None, error=None, hold=0.15):
        self.db, self.usage, self.error, self.hold = db, usage, error, hold
        self.started = 0
        self.open = self.most_open = 0
        self.reserved_while_open = []

    async def generate_text(self, messages, *, purpose, max_tokens=16000):
        note_request_sent()
        self.started += 1
        self.open += 1
        self.most_open = max(self.most_open, self.open)
        await asyncio.sleep(self.hold)
        self.open -= 1
        self.reserved_while_open.append(await self.db.fetchval(
            "SELECT COALESCE(SUM(amount_usd), 0)::float8 FROM llm_reservations WHERE expires_at > (NOW() AT TIME ZONE 'UTC')"))
        if self.usage is not None:
            record_usage(self.usage.model_copy(update={"purpose": purpose}))
        if self.error is not None:
            raise self.error
        return None

    async def generate_structured(self, messages, schema, *, purpose, max_tokens=16000):
        raise NotImplementedError

    def stream_cited_answer(self, **kwargs):
        raise NotImplementedError

    def stream_turn(self, **kwargs):
        raise NotImplementedError


@pytest.mark.parametrize("first_call", ["spends the rest", "costs little"])
async def test_jobs_started_together_on_the_last_cent(db, monkeypatch, first_call):
    # Before a call's cost is in the ledger it is a reservation: four calls starting at once cannot each pass on
    # the same remaining room (three jobs once ran past the cap together). The others wait for the call in flight
    # to settle, then start if the settled spend leaves room: a topic's sibling jobs near the cap used to fail with
    # the allowance spent while it was not.
    monkeypatch.setattr(settings, "DAILY_LLM_BUDGET_USD", 1.0)
    monkeypatch.setattr(settings, "LLM_HELD_RECHECK_SECONDS", 0.02)
    # Shorter than a call (`hold` below): the reservation of a call still running is kept alive, not left to lapse.
    # Renewed every TTL/3, so the margin is wide enough for a busy runner: 0.1 s lapsed on one stall in CI (PR 107).
    monkeypatch.setattr(settings, "LLM_RESERVATION_TTL_SECONDS", 0.6)
    user_id = await seed_user(db)
    room = budget_module.estimate_call_cost_usd(None, 2, 16000) / 2  # less than one call's reservation
    await seed_usage(db, user_id, 1.0 - room)
    big = first_call == "spends the rest"
    inner = InFlight(db, LLMUsage(model="claude-haiku-5-5", input_tokens=10, output_tokens=1_000_000 if big else 10), hold=1.0)  # costs more than the room left
    provider = BillingProvider(inner)

    async def call():
        async with billed(user_id, None, "job", "j"):
            await provider.generate_text([LLMMessage(role="user", content="hi")], purpose="x")

    results = await asyncio.gather(*(call() for _ in range(4)), return_exceptions=True)

    refused = [result for result in results if isinstance(result, Exception)]
    assert inner.most_open == 1  # never two calls on room for one
    assert all(amount > 0 for amount in inner.reserved_while_open)  # each call in flight was counted while it ran
    if big:
        assert (inner.started, [type(r) for r in refused]) == (1, [DailyBudgetExceeded] * 3)
        assert not any(r.held for r in refused)  # refused as spent, once the first call settled
    else:
        assert (inner.started, refused) == (4, [])
        assert await db.fetchval("SELECT SUM(cost_usd)::float8 FROM llm_usage_events WHERE user_id = $1", user_id) < 1.0


async def _until(check, seconds: float = 5.0) -> None:
    for _ in range(int(seconds / 0.01)):
        if await check():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("timed out")


@pytest.mark.parametrize(
    "outcome", ["succeeds", "fails with usage", "fails with none", "is cancelled", "is cancelled while reserving"]
)
async def test_a_reservation_is_removed_when_its_call_is_written(db, monkeypatch, outcome):
    user_id = await seed_user(db)
    cancelled = outcome.startswith("is cancelled")
    usage = None if outcome == "fails with none" or cancelled else LLMUsage(model="claude-haiku-5-5", input_tokens=10)
    error = RuntimeError("boom") if outcome.startswith("fails") else None
    inner = InFlight(db, usage, error)
    provider = BillingProvider(inner)
    reservations = lambda: db.fetchval("SELECT count(*) FROM llm_reservations")
    if outcome == "is cancelled while reserving":
        # The reservation is written but its id is not back yet when the caller is cancelled. Before the fix the row
        # stayed and held that room for LLM_RESERVATION_TTL_SECONDS (main's CI flaked on the cancel landing here).
        reserve = billing_module.reserve_call

        async def slow_reserve(*args, **kwargs):
            reservation_id = await reserve(*args, **kwargs)
            await asyncio.sleep(0.3)
            return reservation_id

        monkeypatch.setattr(billing_module, "reserve_call", slow_reserve)

    async def call():
        async with billed(user_id, None, "job", "j"):
            await provider.generate_text([LLMMessage(role="user", content="hi")], purpose="x")

    task = asyncio.ensure_future(call())
    if outcome == "is cancelled":
        await _until(lambda: _true(inner.started == 1))
        task.cancel()
    elif outcome == "is cancelled while reserving":
        await _until(lambda: _equals(reservations(), 1))
        task.cancel()
    with pytest.raises((RuntimeError, asyncio.CancelledError)) if outcome != "succeeds" else contextlib.nullcontext():
        await task

    await _until(lambda: _equals(reservations(), 0), seconds=2.0)
    ledger = await db.fetchval("SELECT count(*) FROM llm_usage_events")
    assert ledger == (1 if outcome in ("succeeds", "fails with usage", "is cancelled") else 0)
    assert inner.started == (0 if outcome == "is cancelled while reserving" else 1)


async def _true(value: bool) -> bool:
    return value


async def _equals(awaitable, expected) -> bool:
    return await awaitable == expected

