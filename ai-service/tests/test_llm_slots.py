"""Every model call states what it is about (app/services/llm/slot.py).

Replay finds a recording by this statement, so a call site without one would fall back to byte matching, the thing
that cost a $4 to $5 re-record whenever a harmless change touched the data of a request.
"""
import ast
from pathlib import Path

import pytest

from app.services import billing
from app.services.llm import slot
from app.services.llm.mock_provider import MockProvider
from app.services.llm.slot import MissingSlotError, digest, llm_slot, require_slot, set_digest

APP = Path(__file__).resolve().parents[1] / "app"
CALLS = {"generate_text", "generate_structured", "stream_cited_answer", "stream_turn"}
# The provider layers themselves pass calls through; the slot is the caller's.
SKIP = {APP / "services" / "billing.py"}


def _unslotted(path: Path):
    tree = ast.parse(path.read_text())
    parents = {child: node for node in ast.walk(tree) for child in ast.iter_child_nodes(node)}
    for node in ast.walk(tree):
        if not (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in CALLS):
            continue
        up, slotted = node, False
        while up in parents:
            up = parents[up]
            if isinstance(up, (ast.With, ast.AsyncWith)) and any(
                isinstance(item.context_expr, ast.Call) and getattr(item.context_expr.func, "id", "") == "llm_slot" for item in up.items
            ):
                slotted = True
                break
        if not slotted:
            yield f"{path.relative_to(APP.parent)}:{node.lineno}"


def test_every_model_call_site_sets_a_slot():
    missing = [
        site
        for path in sorted(APP.rglob("*.py"))
        if "services/llm/" not in path.as_posix() and path not in SKIP
        for site in _unslotted(path)
    ]
    assert missing == [], "model calls outside `with llm_slot(...)`: " + ", ".join(missing)


class TestSlot:
    def test_a_slot_is_stated_whole_not_inherited(self):
        with llm_slot("outer", topic="Limits", said="x"):
            with llm_slot("inner", n=1):
                assert slot.current_slot() == {"task": "inner", "n": 1}
            assert slot.current_slot() == {"task": "outer", "topic": "Limits", "said": "x"}
        assert slot.current_slot() is None

    def test_fields_must_be_plain_values(self):
        with pytest.raises(TypeError):
            with llm_slot("t", topic=["not", "plain"]):
                pass

    def test_digests_ignore_case_spacing_and_order(self):
        assert digest("The  answer\n") == digest("the answer")
        assert set_digest(["b", "a"]) == set_digest(["a", "b"]) != set_digest(["a"])

    def test_a_call_with_no_slot_raises_when_strict_and_is_otherwise_logged(self, monkeypatch):
        monkeypatch.setattr(slot, "STRICT", False)
        assert require_slot("text purpose=x") is None
        monkeypatch.setattr(slot, "STRICT", True)
        with pytest.raises(MissingSlotError):
            require_slot("text purpose=x")
        with llm_slot("t"):
            assert require_slot("text purpose=x") == {"task": "t"}
