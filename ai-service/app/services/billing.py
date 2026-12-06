"""The billing scope: every model call is made for an account, checked against its allowance, and written to the ledger.

    async with billed(user_id, project_id, "chat", thread_id):
        ...  # every call the provider makes in here is billed to that account

`LLMFactory.get_provider()` returns a provider (`BillingProvider`, below) that

1. refuses a call made outside any scope (`UnbilledModelCall`), so a new call site cannot forget to bill;
2. before each call, checks the allowance and reserves room for the call in one step (`budget.reserve_call`: the
   ledger plus the calls in flight, under a database lock per account) and raises `DailyBudgetExceeded` when it is
   spent, so calls started together cannot all pass on the last cent. The reservation is an estimate of the call
   from its input size and `max_tokens` (`budget.estimate_call_cost_usd`), renewed while the call is in flight. A
   job's call refused only because calls in flight hold the room left waits for them to settle and asks again;
3. writes one `llm_usage_events` row for each call as soon as the call returns or fails with usage, and removes the
   call's reservation in the same transaction (a call that reported nothing just releases it). The write is
   shielded from cancellation, so a student who closes the tab or a job that is killed still pays for the calls
   already made. A stream that is cut off is billed for the usage it had reported so far (the input tokens at least),
   and a call cancelled before it returned (the student left, the job was killed) for an estimate of its input: the
   request was sent, so it is paid for. A call cancelled while it still waited for a model slot (limiter.call_limit) was
   never sent and is not billed: its reservation is released.

`unbilled(reason)` is for evals, replay recording, scripts and tests: no check and no row. Production code under app/
does not use it (tests/test_billing.py greps for it).

The scope is a ContextVar, so a scope opened inside a streaming response's generator covers the stream. Open it there,
not in the route function: Starlette iterates the generator in another task, after the route has returned.
"""
import asyncio
import logging
from contextlib import aclosing, asynccontextmanager, contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, AsyncGenerator, AsyncIterator, Callable, Dict, Iterator, List, Optional, Type

from pydantic import BaseModel

from app.config import settings
from app.services.budget import (
    DailyBudgetExceeded,
    estimate_call_cost_usd,
    record_usage_event,
    release_reservation,
    renew_reservation,
    reserve_call,
)
from app.services.llm.base import (
    AnswerEvent,
    LLMMessage,
    LLMProvider,
    LLMResponse,
    LLMUsage,
    SchemaT,
    TurnEvent,
)
from app.services.llm.slot import require_slot
from app.services.llm.usage import billing_sink, ledger_figures

logger = logging.getLogger(__name__)


class UnbilledModelCall(RuntimeError):
    """A model call was made with no billing scope open: it would be free to the student and invisible to the budget."""


@dataclass(frozen=True)
class Scope:
    user_id: str
    project_id: Optional[str]
    source: str
    source_id: str
    # Set for unbilled scopes: why, for the log.
    unbilled_reason: Optional[str] = None

    @property
    def billed(self) -> bool:
        return self.unbilled_reason is None


_scope: ContextVar[Optional[Scope]] = ContextVar("billing_scope", default=None)


def current_scope() -> Optional[Scope]:
    return _scope.get()


@contextmanager
def _entered(scope: Scope) -> Iterator[None]:
    token = _scope.set(scope)
    try:
        yield
    finally:
        try:
            _scope.reset(token)
        except ValueError:  # an abandoned stream closed from another task: its context is gone with it
            pass


@asynccontextmanager
async def billed(
    user_id: str, project_id: Optional[str], source: str, source_id: Optional[str] = None
) -> AsyncIterator[Scope]:
    """Bill every model call made inside the block to `user_id`. `source` is 'job', 'chat', 'voice', 'tutor', 'recall',
    'quiz' or 'drill'; `source_id` names the thing it was for (job id, voice session id)."""
    if not user_id:
        raise ValueError("A billing scope needs a user_id")
    scope = Scope(user_id, project_id, source, source_id or "")
    with _entered(scope):
        yield scope


@contextmanager
def unbilled(reason: str) -> Iterator[Scope]:
    """No allowance check and no ledger row for the model calls made inside the block (evals, scripts, tests)."""
    if not reason:
        raise ValueError("unbilled() needs a reason")
    scope = Scope("", None, "unbilled", "", unbilled_reason=reason)
    with _entered(scope):
        yield scope


@dataclass
class _Call:
    """The usage one model call reports (see usage.record_usage and usage.note_partial_usage)."""

    usages: List[LLMUsage] = field(default_factory=list)
    seen: Optional[LLMUsage] = None
    # Set when the provider is about to send the request (usage.note_request_sent), after any wait for a slot.
    request_sent: bool = False
    # The call's reservation (budget.reserve_call), removed when its ledger row is written.
    reservation_id: Optional[str] = None
    # Renews the reservation while the call is in flight (_keep_reserved); stopped by _write.
    lease: Optional[asyncio.Task] = None

    def add(self, usage: LLMUsage) -> None:
        self.usages.append(usage)

    def partial(self, usage: LLMUsage) -> None:
        self.seen = usage
        self.request_sent = True  # usage came back, so the request was sent

    def sent(self) -> None:
        self.request_sent = True


def _text_length(value: Any) -> int:
    """The characters of text in a call's input: messages, excerpts, history, tool definitions."""
    if isinstance(value, str):
        return len(value)
    if isinstance(value, LLMMessage):
        # A picture costs its visual tokens as input, at about 4 characters a token like the text.
        return len(value.content) + 4 * sum(image.visual_tokens() for image in value.images)
    if isinstance(value, BaseModel):
        return _text_length(value.model_dump())
    if isinstance(value, dict):
        return sum(_text_length(item) for item in value.values())
    if isinstance(value, (list, tuple)):
        return sum(_text_length(item) for item in value)
    return 0


# Ledger writes in flight. A task nobody references can be collected before it finishes.
_writes: set[asyncio.Task] = set()


async def _write(scope: Scope, call: _Call) -> None:
    if call.lease is not None:
        call.lease.cancel()
    usages = call.usages or ([call.seen] if call.seen is not None else [])
    if not usages:
        task = asyncio.ensure_future(release_reservation(call.reservation_id))
    else:
        task = asyncio.ensure_future(
            record_usage_event(
                user_id=scope.user_id,
                project_id=scope.project_id,
                source=scope.source,
                source_id=scope.source_id,
                reservation_id=call.reservation_id,
                **ledger_figures(usages),
            )
        )
    _writes.add(task)
    task.add_done_callback(_writes.discard)
    # Cancelling the caller cancels this wait, not the write. record_usage_event and release_reservation never raise.
    await asyncio.shield(task)


async def _begin(estimate: Callable[[], float]) -> Optional[tuple[Scope, _Call]]:
    """Open the call: refuse it when the allowance is spent, otherwise reserve `estimate()` dollars for it."""
    scope = _scope.get()
    if scope is None:
        raise UnbilledModelCall(
            "A model call was made outside a billing scope: open `billed(...)` (or `unbilled(reason)` in a script or test)"
        )
    if not scope.billed:
        return None
    # A job's call is refused while calls in flight hold the room left; a call the student is waiting on is decided
    # on the settled spend alone (reserve_call).
    background = scope.source == "job"
    waited = 0.0
    while True:
        try:
            reservation_id = await _reserve(scope.user_id, estimate(), background)
            break
        except DailyBudgetExceeded as exc:
            # Held room comes back as those calls settle: wait for them here, so every call of every job (one in the
            # middle of a handler too) goes on without failing or redoing the calls before it. Past the bound the job
            # is put back to wait, as when the AI is busy (job_runner).
            if not (exc.held and waited < settings.LLM_HELD_WAIT_SECONDS):
                raise
            await asyncio.sleep(settings.LLM_HELD_RECHECK_SECONDS)
            waited += settings.LLM_HELD_RECHECK_SECONDS
    call = _Call(reservation_id=reservation_id)
    call.lease = asyncio.ensure_future(_keep_reserved(reservation_id))
    return scope, call


async def _reserve(user_id: str, amount: float, background: bool) -> str:
    """reserve_call, shielded: a caller cancelled while the reservation is being written (the student left, the job
    was killed) can no longer leave it behind. The insert may commit after the wait is cancelled, and nothing else
    knows its id, so it held that much of the allowance until it lapsed (LLM_RESERVATION_TTL_SECONDS, 10 minutes).
    The reservation is released once written, and the cancellation goes on."""
    task = asyncio.ensure_future(reserve_call(user_id, amount, background=background))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        undo = asyncio.ensure_future(_release_when_reserved(task))
        _writes.add(undo)
        undo.add_done_callback(_writes.discard)
        raise


async def _release_when_reserved(task: "asyncio.Future[str]") -> None:
    try:
        reservation_id = await task
    except Exception:  # noqa: BLE001 (refused or failed: nothing was reserved)
        return
    await release_reservation(reservation_id)


async def _keep_reserved(reservation_id: str) -> None:
    """Renew a call's reservation until _write cancels this: a call can outlast LLM_RESERVATION_TTL_SECONDS while it
    waits for a slot (limiter), retries or streams, and must keep counting toward the allowance until it is billed.
    If the process dies the renewals stop and the reservation lapses within one TTL."""
    while True:
        await asyncio.sleep(settings.LLM_RESERVATION_TTL_SECONDS / 3)
        await renew_reservation(reservation_id)


class BillingProvider(LLMProvider):
    """The provider every caller gets (factory.py): the configured one, inside the billing scope."""

    def __init__(self, inner: LLMProvider):
        self.inner = inner

    def __getattr__(self, name: str) -> Any:
        # Anything else (the SDK client, test hooks) is the wrapped provider's.
        return getattr(self.inner, name)

    def model_for(self, purpose: str) -> Optional[str]:
        return self.inner.model_for(purpose)

    def _cut_off(self, call: _Call, sent: Any, purpose: str) -> None:
        """A call cancelled (or a stream closed) after its request was sent but before it reported usage: bill an estimate of the input it sent, about 4
        characters a token. An unknown model id is priced at the highest price (usage.estimate_cost_usd)."""
        if call.usages or call.seen is not None or not call.request_sent:
            return  # reported already, or never left (cancelled while waiting for a slot): nothing to pay for
        chars = _text_length(sent)
        model = self.inner.model_for(purpose) or "unknown"
        call.partial(LLMUsage(model=model, purpose=purpose, input_tokens=max(1, chars // 4)))

    def _estimate(self, sent: Any, purpose: str, max_tokens: int) -> Callable[[], float]:
        """The reservation for a call: its input and `max_tokens` of output at its model's prices."""
        return lambda: estimate_call_cost_usd(self.inner.model_for(purpose), _text_length(sent), max_tokens)

    async def generate_text(self, messages: List[LLMMessage], *, purpose: str, max_tokens: int = 16000) -> LLMResponse:
        require_slot(f"text purpose={purpose}")
        begun = await _begin(self._estimate(messages, purpose, max_tokens))
        if begun is None:
            return await self.inner.generate_text(messages, purpose=purpose, max_tokens=max_tokens)
        scope, call = begun
        try:
            with billing_sink(call):
                return await self.inner.generate_text(messages, purpose=purpose, max_tokens=max_tokens)
        except asyncio.CancelledError:
            self._cut_off(call, messages, purpose)
            raise
        finally:
            await _write(scope, call)

    async def generate_structured(
        self, messages: List[LLMMessage], schema: Type[SchemaT], *, purpose: str, max_tokens: int = 16000
    ) -> SchemaT:
        require_slot(f"structured purpose={purpose}")
        begun = await _begin(self._estimate(messages, purpose, max_tokens))
        if begun is None:
            return await self.inner.generate_structured(messages, schema, purpose=purpose, max_tokens=max_tokens)
        scope, call = begun
        try:
            with billing_sink(call):
                return await self.inner.generate_structured(messages, schema, purpose=purpose, max_tokens=max_tokens)
        except asyncio.CancelledError:
            self._cut_off(call, messages, purpose)
            raise
        finally:
            await _write(scope, call)

    async def _stream(
        self, events: AsyncGenerator[Any, None], sent: Dict[str, Any], purpose: str, default_max_tokens: int
    ) -> AsyncGenerator[Any, None]:
        """Pass a stream through, billing it once when it ends however it ends: finished, failed, cancelled or closed
        early. The call's usage is reported while the inner stream runs, so the sink is set only while it advances. A
        stream cancelled or closed before its first event (which carries the input tokens) is billed an estimate."""
        begun = await _begin(self._estimate(sent, purpose, sent.get("max_tokens") or default_max_tokens))
        if begun is None:
            async with aclosing(events) as unbilled_events:  # closed here, in this task, however this stream ends
                async for event in unbilled_events:
                    yield event
            return
        scope, call = begun
        try:
            while True:
                with billing_sink(call):
                    try:
                        event = await events.__anext__()
                    except StopAsyncIteration:
                        break
                yield event
        except (asyncio.CancelledError, GeneratorExit):
            self._cut_off(call, sent, purpose)
            raise
        finally:
            try:
                with billing_sink(call):
                    await events.aclose()
            finally:
                await _write(scope, call)

    def stream_cited_answer(self, **kwargs: Any) -> AsyncGenerator[AnswerEvent, None]:
        require_slot(f"cited_answer purpose={kwargs.get('purpose', 'chat')}")
        return self._stream(self.inner.stream_cited_answer(**kwargs), kwargs, kwargs.get("purpose", "chat"), 4000)

    def stream_turn(self, **kwargs: Any) -> AsyncGenerator[TurnEvent, None]:
        require_slot(f"turn purpose={kwargs.get('purpose', 'voice')}")
        return self._stream(self.inner.stream_turn(**kwargs), kwargs, kwargs.get("purpose", "voice"), 800)
