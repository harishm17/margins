"""POST /voice/turn: the Claude provider's request and content blocks, the mock provider's
script, the NDJSON route, error mapping, the daily budget and the usage ledger."""
from __future__ import annotations

import json
from datetime import datetime, timezone
from types import SimpleNamespace
from typing import Any, List

import pytest
from anthropic.types.beta import BetaFallbackBlock, BetaRawContentBlockDeltaEvent, BetaTextDelta
from fastapi.testclient import TestClient

from app.api.routes import voice as voice_route
from app.config import settings
from app.main import app
from app.services.budget import Allowance
from app.services.llm.anthropic_provider import AnthropicProvider
from app.services.llm.base import (
    LLMProvider,
    LLMRateLimitError,
    LLMRefusalError,
    LLMUsage,
    TurnDone,
    TurnText,
    TurnToolUse,
)
from app.services.llm.factory import LLMFactory
from app.services.llm.mock_provider import MockProvider
from app.services.ownership import NotOwnedError

TOOLS = [
    {"name": "get_next_question", "description": "Next question", "input_schema": {"type": "object", "properties": {}}},
    {"name": "record_answer", "description": "Record", "input_schema": {"type": "object", "properties": {}}},
]


def delta(text: str) -> BetaRawContentBlockDeltaEvent:
    return BetaRawContentBlockDeltaEvent(
        type="content_block_delta", index=0, delta=BetaTextDelta(type="text_delta", text=text)
    )


def final_message(content, stop_reason="end_turn", model="claude-haiku-5-5", stop_details=None):
    return SimpleNamespace(
        model=model,
        stop_reason=stop_reason,
        stop_details=stop_details,
        content=content,
        usage=SimpleNamespace(
            input_tokens=900, output_tokens=40, cache_read_input_tokens=0, cache_creation_input_tokens=0
        ),
    )


class FakeStream:
    def __init__(self, events: List[Any], final, error: BaseException | None = None):
        self._events, self._final, self._error = events, final, error

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def __aiter__(self):
        yield SimpleNamespace(type="message_start", message=self._final)
        for event in self._events:
            yield event
        if self._error is not None:
            raise self._error
        yield SimpleNamespace(type="message_stop")

    async def get_final_message(self):
        return self._final


def claude(events, final, error=None) -> tuple[AnthropicProvider, list]:
    provider = AnthropicProvider(api_key="test-key")
    calls: list = []

    def stream(**params):
        calls.append(params)
        return FakeStream(events, final, error)

    provider.client = SimpleNamespace(beta=SimpleNamespace(messages=SimpleNamespace(stream=stream)))
    return provider, calls


async def collect(provider, **overrides):
    args = dict(system="Be a coach.", messages=[{"role": "user", "content": "hi"}], tools=TOOLS)
    args.update(overrides)
    return [event async for event in provider.stream_turn(**args)]


# ---- the Claude provider -------------------------------------------------------------------


class TestClaudeTurn:
    async def test_text_streams_then_tool_use_then_done_with_the_blocks_as_returned(self):
        content = [
            SimpleNamespace(type="thinking", thinking="", signature="sig"),
            SimpleNamespace(type="text", text="Let me get one."),
            SimpleNamespace(type="tool_use", id="toolu_1", name="get_next_question", input={}, caller=None),
        ]
        provider, _ = claude([delta("Let me "), delta("get one.")], final_message(content, "tool_use"))
        events = await collect(provider)

        assert [e.type for e in events] == ["text", "text", "tool_use", "done"]
        assert "".join(e.text for e in events if isinstance(e, TurnText)) == "Let me get one."
        assert events[2] == TurnToolUse(id="toolu_1", name="get_next_question", input={})
        done = events[-1]
        assert isinstance(done, TurnDone) and done.stop_reason == "tool_use"
        assert done.content == [
            {"type": "thinking", "thinking": "", "signature": "sig"},
            {"type": "text", "text": "Let me get one."},
            {"type": "tool_use", "id": "toolu_1", "name": "get_next_question", "input": {}},
        ]
        assert done.usage.input_tokens == 900 and done.usage.model == "claude-haiku-5-5"

    async def test_a_turn_a_model_declined_part_way_is_sent_back_as_the_api_wants_it(self):
        def handover(declined, to):
            return BetaFallbackBlock.model_validate(
                {"type": "fallback", "from": {"model": declined}, "to": {"model": to}, "trigger": {"type": "refusal", "category": "cyber"}}
            )

        content = [
            handover("claude-opus-5-5", "claude-opus-5"),
            SimpleNamespace(type="thinking", thinking="", signature="declined"),
            SimpleNamespace(type="text", text="Let me "),
            SimpleNamespace(type="tool_use", id="toolu_1", name="get_next_question", input={}),
            handover("claude-opus-5", "claude-opus-4-8"),
            SimpleNamespace(type="thinking", thinking="", signature="answered"),
            SimpleNamespace(type="text", text="get one."),
            SimpleNamespace(type="tool_use", id="toolu_2", name="get_next_question", input={}),
        ]
        provider, calls = claude([delta("Let me "), delta("get one.")], final_message(content, "tool_use"))
        events = await collect(provider)
        assert [e.id for e in events if isinstance(e, TurnToolUse)] == ["toolu_2"]
        assert "betas" not in calls[0]

        messages = [
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": events[-1].content},
            {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "toolu_2", "content": "{}"}]},
        ]
        await collect(provider, messages=messages)
        assert calls[1]["messages"][1]["content"] == [
            {"type": "fallback", "from": {"model": "claude-opus-5-5"}, "to": {"model": "claude-opus-5"}},
            {"type": "text", "text": "Let me "},
            {"type": "fallback", "from": {"model": "claude-opus-5"}, "to": {"model": "claude-opus-4-8"}},
            {"type": "thinking", "thinking": "", "signature": "answered"},
            {"type": "text", "text": "get one."},
            {"type": "tool_use", "id": "toolu_2", "name": "get_next_question", "input": {}},
        ]
        # The voice model has no fallback of its own, and the API refuses a `fallback` block without the beta.
        assert calls[1]["betas"] == ["server-side-fallback-2026-07-01"] and "fallbacks" not in calls[1]

    async def test_refusal_raises_with_usage(self):
        final = final_message([], "refusal", stop_details=SimpleNamespace(category="cyber"))
        provider, _ = claude([], final)
        with pytest.raises(LLMRefusalError) as caught:
            await collect(provider)
        assert caught.value.usage is not None and caught.value.usage.output_tokens == 40



# ---- the route -----------------------------------------------------------------------------


class ScriptedProvider(LLMProvider):
    def __init__(self, events=None, error=None):
        self.events, self.error, self.calls = events or [], error, []

    async def generate_text(self, *a, **k):
        raise AssertionError("not used")

    async def generate_structured(self, *a, **k):
        raise AssertionError("not used")

    async def stream_cited_answer(self, **k):
        raise AssertionError("not used")

    async def stream_turn(self, **kwargs):
        self.calls.append(kwargs)
        for event in self.events:
            yield event
        if self.error is not None:
            raise self.error


def usage(model="claude-haiku-5-5", **cache):
    return LLMUsage(model=model, purpose="voice", input_tokens=1000, output_tokens=100, **cache)


@pytest.fixture
def client():
    return TestClient(app)


@pytest.fixture
def wired(monkeypatch):
    """The route with the database, budget and ledger replaced by stand-ins."""
    state: dict = {"budget": None, "project": {"id": "p1"}, "provider": MockProvider()}

    async def assert_owns(user_id, **ids):
        if state["project"] is None:
            raise NotOwnedError()

    async def allowance(user_id):
        state["budget_user"] = user_id
        refused = state["budget"]
        return Allowance(
            limit_usd=3.0, used_usd=3.1 if refused else 0.0, resets_at=datetime.now(timezone.utc),
            refused="user" if refused else None, message=refused,
        )

    monkeypatch.setattr(voice_route, "assert_owns", assert_owns)
    monkeypatch.setattr(voice_route, "allowance_today", allowance)
    monkeypatch.setattr(settings, "LLM_PROVIDER", "mock")
    monkeypatch.setattr(LLMFactory, "get_provider", classmethod(lambda cls: state["provider"]))
    return state


def post(client, **overrides):
    body = {
        "user_id": "u1",
        "project_id": "p1",
        "session_id": "s1",
        "system": "You are a coach.",
        "messages": [{"role": "user", "content": "Start"}],
        "tools": TOOLS,
    }
    body.update(overrides)
    return client.post("/voice/turn", json=body)


def lines(response):
    return [json.loads(line) for line in response.text.splitlines() if line.strip()]


class TestRoute:
    def test_streams_ndjson_from_the_mock_provider(self, client, wired):
        response = post(client)
        assert response.status_code == 200
        assert response.headers["content-type"].startswith("application/x-ndjson")
        assert response.headers["cache-control"] == "no-cache, no-transform"
        events = lines(response)
        assert [e["type"] for e in events] == ["tool_use", "done"]
        assert events[0]["name"] == "get_next_question" and events[0]["input"] == {}
        done = events[-1]
        assert done["stop_reason"] == "tool_use"
        assert done["content"][0]["type"] == "tool_use" and done["content"][0]["id"] == events[0]["id"]

    def test_over_budget_is_refused_before_the_model_runs(self, client, wired):
        wired["provider"] = ScriptedProvider(error=AssertionError("the model must not be called"))
        wired["budget"] = "Daily AI usage limit reached ($3.10 of $3.00 used today, UTC)."
        response = post(client)
        assert response.status_code == 429
        body = response.json()
        assert body["error_code"] == "LLM_DAILY_BUDGET" and "$" not in body["detail"]
        assert wired["budget_user"] == "u1"
        assert wired["provider"].calls == []

    def test_unknown_project_is_404(self, client, wired):
        wired["project"] = None
        response = post(client)
        assert response.status_code == 404 and response.json()["error_code"] == "PROJECT_NOT_FOUND"

    @pytest.mark.parametrize("ours,theirs,status", [("", True, 409), ("voice", False, 409), ("voice", True, 200), ("", None, 200)])
    def test_a_voice_flag_that_differs_from_the_web_apps_is_refused(self, client, wired, monkeypatch, ours, theirs, status):
        """Prompt audit R9: a half-set voice flag would mix the web app's coach prompt with this service's handling.
        A web app that sends no flag (mid-deploy) is served as before. The drill route shares the same check."""
        monkeypatch.setattr(settings, "PROMPTS_V2", ours)
        response = post(client, prompts_v2_voice=theirs)
        assert response.status_code == status
        if status == 409:
            assert response.json()["error_code"] == "PROMPTS_MISMATCH" and response.json()["retryable"] is True

    @pytest.mark.parametrize(
        "error,code,retryable",
        [
            (LLMRateLimitError("slow down"), "LLM_RATE_LIMITED", True),
            (LLMRefusalError("declined"), "LLM_REFUSED", False),
            (RuntimeError("boom"), "VOICE_TURN_FAILED", True),
        ],
    )
    def test_errors_become_error_events(self, client, wired, error, code, retryable):
        wired["provider"] = ScriptedProvider([TurnText(text="Well")], error=error)
        response = post(client)
        assert response.status_code == 200  # the stream had started
        last = lines(response)[-1]
        assert (last["type"], last["code"], last["retryable"]) == ("error", code, retryable)
        assert last["message"]


# ---- prompt audit 2026-11-09, area "voice" (M6): a cache breakpoint on the last message ----------------


class TestMessageCacheBreakpoint:
    async def test_off_by_default_the_messages_go_as_they_are(self, monkeypatch):
        monkeypatch.setattr(settings, "PROMPTS_V2", "")
        provider, calls = claude([delta("Hi.")], final_message([SimpleNamespace(type="text", text="Hi.")]))
        await collect(provider)
        assert calls[0]["messages"] == [{"role": "user", "content": "hi"}]

    async def test_v2_puts_a_breakpoint_on_the_last_block_of_the_last_message_and_keeps_the_system_one(self, monkeypatch):
        monkeypatch.setattr(settings, "PROMPTS_V2", "voice")
        provider, calls = claude([delta("Hi.")], final_message([SimpleNamespace(type="text", text="Hi.")]))
        messages = [
            {"role": "user", "content": "first"},
            {"role": "assistant", "content": [{"type": "text", "text": "ok"}]},
            {
                "role": "user",
                "content": [
                    {"type": "tool_result", "tool_use_id": "t1", "content": "{}"},
                    {"type": "text", "text": "the answer"},
                ],
            },
        ]
        original = json.loads(json.dumps(messages))
        await collect(provider, messages=messages)
        sent = calls[0]["messages"]
        assert sent[-1]["content"][-1] == {"type": "text", "text": "the answer", "cache_control": {"type": "ephemeral"}}
        assert "cache_control" not in sent[-1]["content"][0]
        assert sent[:-1] == original[:-1]
        assert calls[0]["system"][0]["cache_control"] == {"type": "ephemeral"}
        assert messages == original  # the caller's list is not edited
        marks = json.dumps(calls[0]).count("cache_control")
        assert marks <= 4

    async def test_v2_turns_a_plain_string_message_into_a_block(self, monkeypatch):
        monkeypatch.setattr(settings, "PROMPTS_V2", "all")
        provider, calls = claude([delta("Hi.")], final_message([SimpleNamespace(type="text", text="Hi.")]))
        await collect(provider)
        assert calls[0]["messages"] == [
            {"role": "user", "content": [{"type": "text", "text": "hi", "cache_control": {"type": "ephemeral"}}]}
        ]

    async def test_v2_leaves_a_thinking_block_unmarked(self, monkeypatch):
        monkeypatch.setattr(settings, "PROMPTS_V2", "voice")
        provider, calls = claude([delta("Hi.")], final_message([SimpleNamespace(type="text", text="Hi.")]))
        messages = [
            {"role": "user", "content": "hi"},
            {"role": "assistant", "content": [{"type": "thinking", "thinking": "x", "signature": "s"}]},
        ]
        await collect(provider, messages=messages)
        assert calls[0]["messages"] == messages

    async def test_a_reply_cut_by_max_tokens_is_logged(self, caplog):
        provider, _ = claude([delta("Hi")], final_message([SimpleNamespace(type="text", text="Hi")], stop_reason="max_tokens"))
        with caplog.at_level("WARNING"):
            await collect(provider)
        assert any("max_tokens" in record.getMessage() for record in caplog.records)
