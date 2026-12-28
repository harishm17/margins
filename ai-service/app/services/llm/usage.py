"""Token usage: collected per job for its totals, and handed to the billing scope (app/services/billing.py) call by
call so every call reaches the ledger."""
import logging
from contextlib import contextmanager
from contextvars import ContextVar
from itertools import groupby
from typing import Dict, Generator, List, NamedTuple, Optional, Protocol, Sequence, TypedDict

from app.services.llm.base import LLMUsage

logger = logging.getLogger(__name__)

_collector: ContextVar[Optional[List[LLMUsage]]] = ContextVar("llm_usage_collector", default=None)


class UsageSink(Protocol):
    """The billing provider's record of one call (billing.py)."""

    def add(self, usage: LLMUsage) -> None: ...

    def partial(self, usage: LLMUsage) -> None: ...

    def sent(self) -> None: ...


# Set by the billing provider around each call it makes.
_billing_sink: ContextVar[Optional[UsageSink]] = ContextVar("llm_billing_sink", default=None)


class Prices(NamedTuple):
    """USD per million tokens. Cache writes are at the 5-minute rate, the only cache lifetime the app asks for."""

    input: float
    output: float
    cache_read: float
    cache_write: float


# https://platform.claude.com/docs/en/about-claude/pricing (checked 2026-12-28). Cache reads are not one share of the
# input price: 0.05x on Opus 5.5 and Sonnet 5.5, 0.1x on the others here.
_PRICES: Dict[str, Prices] = {
    "claude-opus-5-5": Prices(4.00, 20.00, 0.20, 5.00),
    "claude-sonnet-5-5": Prices(2.00, 10.00, 0.10, 2.50),
    "claude-haiku-5-5": Prices(0.10, 0.50, 0.01, 0.125),
    # The models that may answer when Opus 5.5 or Sonnet 5.5 declines (the server-side fallback in
    # anthropic_provider.py). Each attempt is billed at the prices of the model that ran it.
    "claude-opus-5": Prices(5.00, 25.00, 0.50, 6.25),
    "claude-opus-4-8": Prices(5.00, 25.00, 0.50, 6.25),
    "claude-sonnet-5": Prices(2.00, 10.00, 0.20, 2.50),
}

# A request whose prompt is over this many tokens, cache reads and writes included, pays these prices for all of it.
# The other models above have one price at any length.
_LONG_PROMPT_TOKENS = 100_000
_LONG_PROMPT_PRICES: Dict[str, Prices] = {
    "claude-haiku-5-5": Prices(0.50, 2.50, 0.05, 0.625),
}


def record_usage(usage: LLMUsage, *, bill: bool = True) -> None:
    """Providers call this once for each call, the moment its usage is known (also when the call then fails or is cut
    off). The job's collector keeps it for the job row; the billing scope writes it to the ledger. `bill=False` is for a
    provider that repeats usage an inner provider already reported (the replay provider recording a real call)."""
    collector = _collector.get()
    if collector is not None:
        collector.append(usage)
    sink = _billing_sink.get()
    if bill and sink is not None:
        sink.add(usage)


def current_sink() -> Optional[UsageSink]:
    """The billing sink the running call reports to, for a wrapper that watches usage on its way through."""
    return _billing_sink.get()


def note_partial_usage(usage: LLMUsage) -> None:
    """A stream reports what it has seen of its usage so far, so whoever stops it knows it has been charged for before it
    has ended. The `record_usage` at its end, however it ends, replaces this."""
    sink = _billing_sink.get()
    if sink is not None:
        sink.partial(usage)


def note_request_sent() -> None:
    """A provider calls this once the request is about to leave: it holds its slot (limiter.call_limit does this for every
    provider). A call cancelled before this (still waiting for a slot) cost nothing, so billing writes no estimate for it."""
    sink = _billing_sink.get()
    if sink is not None:
        sink.sent()


@contextmanager
def billing_sink(sink: UsageSink) -> Generator[None]:
    """Route the usage recorded inside the block to `sink` (the billing provider's one call)."""
    token = _billing_sink.set(sink)
    try:
        yield
    finally:
        try:
            _billing_sink.reset(token)
        except ValueError:  # an abandoned stream closed from another task: its context is gone with it
            pass


@contextmanager
def track_llm_usage() -> Generator[List[LLMUsage]]:
    """Collect every call made inside the block (including concurrent tasks it starts)."""
    collected: List[LLMUsage] = []
    token = _collector.set(collected)
    try:
        yield collected
    finally:
        _collector.reset(token)


_priciest = Prices(*map(max, zip(*_PRICES.values(), *_LONG_PROMPT_PRICES.values())))
_unpriced_logged: set[str] = set()


def has_price(model: str) -> bool:
    return model in _PRICES


def estimate_cost_usd(usage: LLMUsage) -> float:
    """What one call cost, unrounded: each of its attempts (`LLMUsage.attempts`) at its own model's prices. Never give it
    a sum of several calls: the price can depend on how long each prompt is."""
    return sum(_attempt_cost_usd(attempt) for attempt in usage.attempts())


def _attempt_cost_usd(usage: LLMUsage) -> float:
    """A model with no price is billed at the most expensive known price, never $0, and logged once (the start-up check in
    app/config.py keeps every configured model priced, so this is a stray response.model)."""
    prices = _PRICES.get(usage.model)
    if prices is None:
        if usage.model not in _unpriced_logged:
            _unpriced_logged.add(usage.model)
            logger.error("No price for model %r: billing its calls at the most expensive known price", usage.model)
        prices = _priciest
    prompt_tokens = usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens
    if prompt_tokens > _LONG_PROMPT_TOKENS:
        prices = _LONG_PROMPT_PRICES.get(usage.model, prices)
    total = (
        usage.input_tokens * prices.input
        + usage.output_tokens * prices.output
        + usage.cache_read_input_tokens * prices.cache_read
        + usage.cache_creation_input_tokens * prices.cache_write
    )
    return total / 1_000_000


def summarize_usage(usages: List[LLMUsage]) -> Dict[str, object]:
    """Totals for a job's result_data, and the same totals for each purpose (a call with none is "unnamed"), so the
    calls inside one job (the writing call and its checks, say) can be told apart (A4)."""
    def purpose(usage: LLMUsage) -> str:
        return usage.purpose or "unnamed"

    by_purpose = {name: _totals(list(group)) for name, group in groupby(sorted(usages, key=purpose), key=purpose)}
    return {**_totals(usages), "by_purpose": by_purpose}


class LedgerFigures(TypedDict):
    models: str
    input_tokens: int
    output_tokens: int
    cache_read_tokens: int
    cache_write_tokens: int
    cost_usd: float


def ledger_figures(usages: Sequence[LLMUsage]) -> LedgerFigures:
    """The figures of one ledger row (`budget.record_usage_event`) for the calls of one billed piece of work: a job
    attempt, a tutor or grading reply, a voice turn. Input counts cache reads and writes, as the API bills them; they
    are also given apart (A4)."""
    attempts = all_attempts(usages)
    return LedgerFigures(
        models=",".join(sorted({a.model for a in attempts})),
        input_tokens=sum(a.input_tokens + a.cache_read_input_tokens + a.cache_creation_input_tokens for a in attempts),
        output_tokens=sum(a.output_tokens for a in attempts),
        cache_read_tokens=sum(a.cache_read_input_tokens for a in attempts),
        cache_write_tokens=sum(a.cache_creation_input_tokens for a in attempts),
        cost_usd=round(sum(estimate_cost_usd(u) for u in usages), 6),
    )


def all_attempts(usages: Sequence[LLMUsage]) -> List[LLMUsage]:
    """The attempts of several calls: what to sum tokens over (a call's own counts are only those of its last attempt)."""
    return [attempt for usage in usages for attempt in usage.attempts()]


def _totals(usages: Sequence[LLMUsage]) -> Dict[str, object]:
    attempts = all_attempts(usages)
    return {
        # One that a model declined and another answered, or that broke off and was sent again, is one call and two attempts.
        "calls": len(usages),
        "attempts": len(attempts),
        "models": sorted({a.model for a in attempts}),
        "input_tokens": sum(a.input_tokens for a in attempts),
        "output_tokens": sum(a.output_tokens for a in attempts),
        "cache_read_input_tokens": sum(a.cache_read_input_tokens for a in attempts),
        "cache_creation_input_tokens": sum(a.cache_creation_input_tokens for a in attempts),
        "estimated_cost_usd": round(sum(estimate_cost_usd(u) for u in usages), 6) if usages else None,
    }
