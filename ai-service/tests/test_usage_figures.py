"""The figures one billed piece of work writes (A4): the ledger row, with cache reads and writes kept apart from the
input they are part of, and a job's usage summary, split by purpose so the calls inside one job can be told apart."""
import pytest

from app.services.chat import _add_usage, usage_payload
from app.services.llm.base import LLMUsage
from app.services.llm.usage import estimate_cost_usd, has_price, ledger_figures, summarize_usage

OPUS = "claude-opus-5-5"
HAIKU = "claude-haiku-5-5"


def call(purpose="", model=OPUS, fresh=0, out=0, read=0, write=0):
    return LLMUsage(
        model=model, purpose=purpose, input_tokens=fresh, output_tokens=out,
        cache_read_input_tokens=read, cache_creation_input_tokens=write,
    )


def test_ledger_figures_count_cache_tokens_as_input_and_give_them_apart():
    usages = [call("tutor", fresh=1000, out=100, read=8000), call("leak_check", model=HAIKU, fresh=500, out=10, write=2000)]
    figures = ledger_figures(usages)
    assert figures["models"] == f"{HAIKU},{OPUS}"
    assert figures["input_tokens"] == 1000 + 8000 + 500 + 2000
    assert figures["output_tokens"] == 110
    assert (figures["cache_read_tokens"], figures["cache_write_tokens"]) == (8000, 2000)
    assert figures["cost_usd"] == pytest.approx(sum(estimate_cost_usd(u) for u in usages), abs=1e-6)


@pytest.mark.parametrize(
    "model, usage, usd",
    [
        # The bug: Sonnet 5.5 cache reads were billed at $0.20 per million, twice the price, so a tutor's or grader's
        # reuse of its cached prompt used up the student's daily allowance too fast.
        ("claude-sonnet-5-5", dict(read=1_000_000), 0.10),
        ("claude-sonnet-5-5", dict(fresh=1_000_000, out=1_000_000, write=1_000_000), 2 + 10 + 2.50),
        (OPUS, dict(fresh=1_000_000, out=1_000_000, read=1_000_000, write=1_000_000), 4 + 20 + 0.20 + 5),
        # Haiku 5.5 costs more for a prompt over 100,000 tokens, cache reads and writes included.
        (HAIKU, dict(fresh=40_000, read=40_000, write=20_000, out=10_000), 0.004 + 0.0004 + 0.0025 + 0.005),
        (HAIKU, dict(fresh=40_001, read=40_000, write=20_000, out=10_000), 0.0200005 + 0.002 + 0.0125 + 0.025),
        # The models that answer when Opus 5.5 or Sonnet 5.5 declines, each kind of token on its own.
        *[
            (model, {kind: 1_000_000}, usd)
            for model, prices in {
                "claude-opus-5": dict(fresh=5, out=25, read=0.50, write=6.25),
                "claude-opus-4-8": dict(fresh=5, out=25, read=0.50, write=6.25),
                "claude-sonnet-5": dict(fresh=2, out=10, read=0.20, write=2.50),
            }.items()
            for kind, usd in prices.items()
        ],
    ],
)
def test_a_call_costs_what_the_pricing_page_says(model, usage, usd):
    # A model with no row is billed at the highest price, which is what two of the fallback models cost.
    assert has_price(model)
    assert estimate_cost_usd(call(model=model, **usage)) == pytest.approx(usd)


def test_a_job_summary_keeps_its_totals_and_splits_them_by_purpose():
    usages = [
        call("topic_quiz", fresh=100, out=50, read=900),
        call("topic_quiz", fresh=100, out=40, write=900),
        call("support_check", model=HAIKU, fresh=300, out=5),
    ]
    summary = summarize_usage(usages)
    assert (summary["calls"], summary["input_tokens"], summary["cache_read_input_tokens"]) == (3, 500, 900)
    by_purpose = summary["by_purpose"]
    assert set(by_purpose) == {"topic_quiz", "support_check"}
    quiz = by_purpose["topic_quiz"]
    assert (quiz["calls"], quiz["models"], quiz["output_tokens"]) == (2, [OPUS], 90)
    assert (quiz["cache_read_input_tokens"], quiz["cache_creation_input_tokens"]) == (900, 900)
    assert by_purpose["support_check"]["models"] == [HAIKU]
    assert sum(p["estimated_cost_usd"] for p in by_purpose.values()) == pytest.approx(summary["estimated_cost_usd"], abs=2e-6)
    assert "by_purpose" not in quiz


def test_a_call_one_model_declined_is_one_call_and_two_attempts_at_one_cost():
    """Review of PR #135: a job counted such a request as two calls, and an Ask reply rounded each attempt on its own, so
    what it stored could differ from its ledger row ($0.0000004 twice is $0.000001, not 0)."""
    usage = call("chat", model=HAIKU, fresh=4).model_copy(update={"declined": [call("chat", model=HAIKU, fresh=4)]})
    summary = summarize_usage([usage])
    assert (summary["calls"], summary["attempts"], summary["input_tokens"]) == (1, 2, 8)
    assert usage_payload(usage)["cost_usd"] == ledger_figures([usage])["cost_usd"] == 0.000001


def test_an_ask_reply_carries_its_cache_reads_and_writes_and_they_add_up():
    first = usage_payload(call("chat", fresh=1000, out=100, read=6000, write=0))
    assert (first["input_tokens"], first["cache_read_tokens"], first["cache_write_tokens"]) == (7000, 6000, 0)
    routed = usage_payload(call("chat_route", model=HAIKU, fresh=200, out=5, write=300))
    total = _add_usage(routed, first)
    assert (total["input_tokens"], total["cache_read_tokens"], total["cache_write_tokens"]) == (7500, 6000, 300)
    assert usage_payload(None)["cache_read_tokens"] == 0 and usage_payload(None)["cache_write_tokens"] == 0
    # A total from before the cache figures existed still adds up.
    assert _add_usage({"model": OPUS, "input_tokens": 1, "output_tokens": 1, "cost_usd": 0.0}, first)["cache_read_tokens"] == 6000
