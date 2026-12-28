"""The A1 runner's own logic (run_a1.py): the text arm, costs, the spend cap, the aggregates and the report. No network.
Neutral text only; the committed pages are OpenStax (CC BY 4.0)."""
import os
import sys
from pathlib import Path
from types import SimpleNamespace as NS

import pytest

os.environ.setdefault("DATABASE_URL", "postgresql://user:pass@localhost:5432/unused")
sys.path.insert(0, str(Path(__file__).resolve().parent))

import pages  # noqa: E402
import run_a1  # noqa: E402
import score  # noqa: E402


def _entry(page_id):
    return next(e for e in pages.load_corpus()["pages"] if e["id"] == page_id)


def test_the_text_arm_reads_a_typed_page_as_the_app_does_and_a_scan_as_nothing():
    corpus = pages.load_corpus()
    typed = run_a1.text_read(corpus, _entry("os-tables-1"))
    assert typed["how"] in ("document", "page") and typed["outcome"] == "ok"
    key = score.parse_markdown(pages.key_path(_entry("os-tables-1")).read_text())
    assert score.score_page(key, score.parse_markdown(typed["markdown"]))["words_dropped"] < 0.3

    scan = run_a1.text_read(corpus, _entry("os-scans-1"))
    assert scan == {"markdown": "", "how": "page", "outcome": "empty"}


def test_a_batched_call_costs_half_the_app_price():
    def reply(output_tokens, stop_reason, category=None):
        usage = NS(input_tokens=1_000_000, output_tokens=output_tokens, cache_read_input_tokens=None, cache_creation_input_tokens=0)
        return NS(model="claude-sonnet-5-5", content=[], usage=usage, stop_reason=stop_reason, stop_details=NS(category=category))

    assert run_a1.batch_cost_usd("claude-sonnet-5-5", reply(100_000, "end_turn")) == pytest.approx((2.00 + 1.00) / 2)
    # A page refused before any output was counted at full price though Anthropic does not bill it (review of PR #135).
    assert run_a1.batch_cost_usd("claude-sonnet-5-5", reply(0, "refusal", "cyber")) == 0


def test_a_run_whose_estimate_passes_the_cap_is_refused():
    run_a1.check_cap(estimate=2.0, spent=1.0, max_usd=3.5)
    with pytest.raises(SystemExit, match="cap"):
        run_a1.check_cap(estimate=2.0, spent=2.0, max_usd=3.5)


def _record(page_id, cls, arm, outcome="ok", **scores):
    full = {name: None for name in score.SCORES}
    full.update(scores)
    return {"id": page_id, "class": cls, "arm": arm, "outcome": outcome, "usd": 0.01, "scores": None if outcome.startswith("error") else full}


def test_scores_are_averaged_per_class_and_arm_over_the_pages_that_have_them():
    records = [
        _record("t1", "tables", "haiku", table_cells=1.0, words_dropped=0.0),
        _record("t2", "tables", "haiku", table_cells=0.5, words_dropped=0.2),
        _record("m1", "maths", "haiku", formulas_exact=0.25, words_dropped=0.1),
        _record("t1", "tables", "text", table_cells=0.0, words_dropped=0.4),
        _record("t2", "tables", "text", outcome="error: overloaded"),
    ]
    summary = run_a1.aggregate(records)
    haiku_tables = summary["by_class"]["tables"]["haiku"]
    assert haiku_tables["table_cells"] == pytest.approx(0.75) and haiku_tables["pages"] == 2
    assert haiku_tables["formulas_exact"] is None
    assert summary["by_class"]["tables"]["text"]["pages"] == 1
    assert summary["by_class"]["all"]["haiku"]["words_dropped"] == pytest.approx(0.1)
    assert summary["outcomes"]["text"] == {"ok": 1, "error: overloaded": 1}
    assert summary["usd"]["haiku"] == pytest.approx(0.03)


def test_a_read_that_stopped_or_broke_is_scored_as_an_empty_read():
    key = score.parse_markdown("# Title\n\nSome words here.")
    assert run_a1.scores_for(key, "", "max_tokens")["words_dropped"] == 1.0
    assert run_a1.scores_for(key, "", "error: overloaded") is None


