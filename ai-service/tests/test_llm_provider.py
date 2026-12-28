"""Tests for the Claude provider, the mock provider and the factory."""
from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import anthropic
import httpx2
import pytest
from anthropic.types.beta import BetaMessage
from pydantic import BaseModel

from app.services.llm.anthropic_provider import AnthropicProvider
from app.services.llm.base import (
    LLMAuthError,
    LLMCreditError,
    LLMMessage,
    LLMNotConfiguredError,
    LLMOutputError,
    LLMRateLimitError,
    LLMRefusalError,
    LLMRequestError,
    LLMUnavailableError,
)
from app.services.llm.factory import LLMFactory
from app.services.llm.usage import billing_sink, summarize_usage, track_llm_usage


class Verdict(BaseModel):
    ok: bool
    reason: str


def _usage(input_tokens=100, output_tokens=20, cache_read=0, cache_write=0):
    return SimpleNamespace(
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        cache_read_input_tokens=cache_read,
        cache_creation_input_tokens=cache_write,
    )


def _response(*texts, stop_reason="end_turn", model="claude-opus-5-5", content=None, stop_details=None):
    blocks = content if content is not None else [SimpleNamespace(type="text", text=t) for t in texts]
    return SimpleNamespace(
        model=model,
        stop_reason=stop_reason,
        stop_details=stop_details,
        content=blocks,
        usage=_usage(),
    )


def _provider(reply) -> tuple[AnthropicProvider, AsyncMock]:
    provider = AnthropicProvider(api_key="test-key")
    create = AsyncMock(side_effect=reply) if isinstance(reply, BaseException) else AsyncMock(return_value=reply)
    provider.client = SimpleNamespace(beta=SimpleNamespace(messages=SimpleNamespace(create=create)))
    return provider, create


MESSAGES = [
    LLMMessage(role="system", content="You are a grader."),
    LLMMessage(role="user", content="Shared excerpts", cache=True),
    LLMMessage(role="user", content="Task instructions"),
]


class TestRequestShape:
    @pytest.mark.asyncio
    async def test_main_model_request(self):
        provider, create = _provider(_response('{"ok": true, "reason": "fine"}'))
        await provider.generate_structured(MESSAGES, Verdict, max_tokens=4000, purpose="topic_quiz")

        params = create.call_args.kwargs
        assert params["model"] == "claude-opus-5-5"
        assert params["max_tokens"] == 4000
        # Only the block a message marks is cached; consecutive user turns merge into one message.
        assert params["system"] == [{"type": "text", "text": "You are a grader."}]
        assert len(params["messages"]) == 1
        first, second = params["messages"][0]["content"]
        assert first["cache_control"] == {"type": "ephemeral"}
        assert "cache_control" not in second
        assert params["output_config"]["effort"] == "medium"
        assert params["output_config"]["format"]["type"] == "json_schema"
        assert params["output_config"]["format"]["schema"]["additionalProperties"] is False
        # Opus gets the server-side refusal fallback.
        assert params["fallbacks"] == "default"
        assert params["betas"] == ["server-side-fallback-2026-07-01"]
        assert "thinking" not in params and "temperature" not in params

    @pytest.mark.asyncio
    async def test_a_call_capped_above_the_stream_threshold_is_streamed_and_billed_when_cut_off(self):
        # Prompt audit R7: a non-streamed request with a large cap can outlast the HTTP timeout.
        # Review of PR #90: the streamed call never reported its usage as it went, so a stream that failed or was
        # cancelled part way was billed nothing (or only an input estimate) though the output was already charged.
        provider, create = _provider(_response('{"ok": true, "reason": "fine"}'))
        streamed = []
        cut = {"on": False}
        start = SimpleNamespace(
            type="message_start",
            message=SimpleNamespace(model="claude-opus-5-5", usage=SimpleNamespace(input_tokens=900, output_tokens=1)),
        )
        delta = SimpleNamespace(type="message_delta", usage=SimpleNamespace(output_tokens=5000))

        class Stream:
            request_id = "req_1"

            async def __aenter__(self):
                return self

            async def __aexit__(self, *exc):
                return False

            async def __aiter__(self):
                yield start
                yield delta
                if cut["on"]:
                    raise anthropic.APIConnectionError(
                        request=httpx2.Request("POST", "https://api.anthropic.com/v1/messages")
                    )

            async def get_final_message(self):
                return _response('{"ok": true, "reason": "long"}')

        def stream(**params):
            streamed.append(params)
            return Stream()

        provider.client.beta.messages.stream = stream
        assert (await provider.generate_structured(MESSAGES, Verdict, max_tokens=16000, purpose="topic_quiz")).reason == "fine"
        assert (await provider.generate_structured(MESSAGES, Verdict, max_tokens=24000, purpose="topic_quiz")).reason == "long"
        assert create.call_count == 1
        assert [p["max_tokens"] for p in streamed] == [24000]

        class Sink:
            seen = None

            def add(self, usage):
                pass

            def partial(self, usage):
                Sink.seen = usage

            def sent(self):
                pass

        cut["on"] = True
        with billing_sink(Sink()), pytest.raises(LLMUnavailableError):
            await provider.generate_structured(MESSAGES, Verdict, max_tokens=24000, purpose="topic_quiz")
        assert (Sink.seen.input_tokens, Sink.seen.output_tokens) == (900, 5000)

class TestResponses:
    @pytest.mark.asyncio
    async def test_schema_mismatch_is_an_output_error(self):
        provider, _ = _provider(_response('{"ok": "maybe"}'))
        with pytest.raises(LLMOutputError, match="Verdict"):
            await provider.generate_structured(MESSAGES, Verdict, purpose="topic_quiz")

    @pytest.mark.asyncio
    async def test_truncated_output_is_an_output_error(self):
        provider, _ = _provider(_response('{"ok": tr', stop_reason="max_tokens"))
        with pytest.raises(LLMOutputError, match="max_tokens"):
            await provider.generate_structured(MESSAGES, Verdict, purpose="topic_quiz")

    @pytest.mark.asyncio
    async def test_refusal_is_not_retryable(self):
        provider, _ = _provider(
            _response("", stop_reason="refusal", stop_details=SimpleNamespace(category="cyber"))
        )
        with pytest.raises(LLMRefusalError, match="cyber") as excinfo:
            await provider.generate_text(MESSAGES, purpose="section_notes")
        assert excinfo.value.retryable is False

    @pytest.mark.asyncio
    async def test_only_text_after_a_fallback_block_counts(self):
        content = [
            SimpleNamespace(type="thinking", thinking=""),
            SimpleNamespace(type="text", text='{"ok": false, "re'),
            SimpleNamespace(type="fallback"),
            SimpleNamespace(type="text", text='{"ok": true, "reason": "rescued"}'),
        ]
        provider, _ = _provider(_response(content=content))
        result = await provider.generate_structured(MESSAGES, Verdict, purpose="topic_quiz")
        assert result.reason == "rescued"

    @pytest.mark.asyncio
    async def test_usage_is_recorded_with_cost(self):
        provider, _ = _provider(_response("hello"))
        with track_llm_usage() as usages:
            await provider.generate_text(MESSAGES, purpose="section_notes")
            await provider.generate_text(MESSAGES, purpose="section_notes")
        assert [u.purpose for u in usages] == ["section_notes", "section_notes"]
        summary = summarize_usage(usages)
        assert summary["calls"] == 2
        assert summary["input_tokens"] == 200
        # 200 input at $4/M + 40 output at $20/M
        assert summary["estimated_cost_usd"] == pytest.approx(0.0016)

    # Opus 5.5 declines 1M input tokens ($4, output $20 per million) and Opus 4.8 answers them in 100,000 ($5 + $2.50).
    @pytest.mark.parametrize(
        "category, declined_output, answered, usd",
        [
            # The bug: only the attempt that answered was counted, so a declined one that was billed cost the student nothing.
            ("cyber", 50_000, True, 4 + 1 + 7.50),
            ("bio", 0, True, 4 + 7.50),
            # A refusal reports its tokens even when it is not billed.
            ("cyber", 0, True, 7.50),
            (None, 0, True, 7.50),
            ("general_harms", 0, False, 0),
            ("reasoning_extraction", 0, False, 4),
        ],
    )
    @pytest.mark.asyncio
    async def test_a_declined_attempt_costs_what_it_was_billed(self, category, declined_output, answered, usd):
        def counts(output, input_tokens=1_000_000):
            return dict(input_tokens=input_tokens, output_tokens=output, cache_read_input_tokens=0, cache_creation_input_tokens=0)

        iterations = [dict(type="message", model="claude-opus-5-5", **counts(declined_output))]
        reply = dict(id="msg_1", type="message", role="assistant", stop_sequence=None)
        if answered:
            iterations.append(dict(type="fallback_message", model="claude-opus-4-8", **counts(100_000)))
            handover = {"type": "fallback", "from": {"model": "claude-opus-5-5"}, "to": {"model": "claude-opus-4-8"},
                        "trigger": {"type": "refusal", "category": category}}
            reply |= dict(model="claude-opus-4-8", content=[handover, {"type": "text", "text": "hi"}], stop_reason="end_turn",
                          usage=dict(**counts(100_000), iterations=iterations))
        else:
            reply |= dict(model="claude-opus-5-5", content=[], stop_reason="refusal",
                          stop_details={"type": "refusal", "category": category},
                          usage=dict(**counts(declined_output), iterations=iterations))
        provider, _ = _provider(BetaMessage.model_validate(reply))
        with track_llm_usage() as usages:
            try:
                await provider.generate_text(MESSAGES, purpose="section_notes")
            except LLMRefusalError:
                assert not answered
        assert summarize_usage(usages)["estimated_cost_usd"] == pytest.approx(usd)


def _status_error(cls, status, message="error"):
    request = httpx2.Request("POST", "https://api.anthropic.com/v1/messages")
    return cls(message, response=httpx2.Response(status, request=request), body=None)


class TestErrorTranslation:
    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "error,expected,retryable",
        [
            (_status_error(anthropic.AuthenticationError, 401), LLMAuthError, False),
            (
                _status_error(anthropic.BadRequestError, 400, "Your credit balance is too low"),
                LLMCreditError,
                False,
            ),
            (_status_error(anthropic.BadRequestError, 400, "max_tokens too large"), LLMRequestError, False),
            (_status_error(anthropic.RateLimitError, 429), LLMRateLimitError, True),
            (_status_error(anthropic.OverloadedError, 529), LLMUnavailableError, True),
            (
                anthropic.APITimeoutError(request=httpx2.Request("POST", "https://api.anthropic.com")),
                LLMUnavailableError,
                True,
            ),
        ],
    )
    async def test_sdk_errors_map_to_typed_errors(self, error, expected, retryable):
        provider, _ = _provider(error)
        with pytest.raises(expected) as excinfo:
            await provider.generate_text(MESSAGES, purpose="section_notes")
        assert excinfo.value.retryable is retryable




# A complete production configuration: tests change one field of it at a time.
PRODUCTION = {
    "ENVIRONMENT": "production",
    "LLM_PROVIDER": "anthropic",
    "S3_BUCKET": "uploads",
    "AI_INTERNAL_TOKEN": "a-shared-token",
    "ANTHROPIC_API_KEY": "sk-test",
}


class TestFactory:
    def teardown_method(self):
        LLMFactory.reset()

    def test_the_mock_provider_is_refused_in_production(self):
        with patch("app.services.llm.factory.settings") as settings:
            settings.LLM_PROVIDER = "mock"
            settings.is_production = True
            LLMFactory.reset()
            with pytest.raises(LLMNotConfiguredError, match="production"):
                LLMFactory.get_provider()
        LLMFactory.reset()

    def test_the_service_does_not_start_in_production_with_the_mock_provider(self):
        from pydantic import ValidationError

        from app.config import Settings

        with pytest.raises(ValidationError, match="LLM_PROVIDER=mock"):
            Settings(**{**PRODUCTION, "LLM_PROVIDER": "Mock"})
        assert Settings(ENVIRONMENT="development", LLM_PROVIDER="mock").LLM_PROVIDER == "mock"
        assert Settings(**PRODUCTION).is_production

    def test_the_service_does_not_start_in_production_without_a_bucket(self):
        from pydantic import ValidationError

        from app.config import Settings

        with pytest.raises(ValidationError, match="S3_BUCKET"):
            Settings(**{**PRODUCTION, "S3_BUCKET": ""})
        assert Settings(ENVIRONMENT="development", LLM_PROVIDER="anthropic").S3_BUCKET == ""

    def test_a_missing_or_misspelt_environment_never_means_development(self, monkeypatch):
        """SEC-L2: no default for ENVIRONMENT, and the spelling is exact."""
        from pydantic import ValidationError

        from app.config import Settings

        monkeypatch.delenv("ENVIRONMENT", raising=False)
        with pytest.raises(ValidationError, match="ENVIRONMENT"):
            Settings(_env_file=None)
        for value in ("Production", "prod", "staging", "", "productoin"):
            with pytest.raises(ValidationError, match="ENVIRONMENT must be one of"):
                Settings(ENVIRONMENT=value)
        for value in ("development", "test", "production"):
            assert Settings(**{**PRODUCTION, "ENVIRONMENT": value}).ENVIRONMENT == value

    def test_the_internal_token_is_required_outside_development(self):
        from pydantic import ValidationError

        from app.config import Settings

        assert Settings(ENVIRONMENT="development", AI_INTERNAL_TOKEN="").AI_INTERNAL_TOKEN == ""
        for environment in ("test", "production"):
            for token in ("", "   "):
                with pytest.raises(ValidationError, match="AI_INTERNAL_TOKEN"):
                    Settings(**{**PRODUCTION, "ENVIRONMENT": environment, "AI_INTERNAL_TOKEN": token})
        assert Settings(ENVIRONMENT="test", AI_INTERNAL_TOKEN="tok").ENVIRONMENT == "test"

    def test_production_needs_every_budget_above_zero_and_a_model_key(self):
        """A budget of 0 turns its cap off; production refuses to start with a cap off."""
        from pydantic import ValidationError

        from app.config import Settings

        for name in ("DAILY_LLM_BUDGET_USD", "GLOBAL_DAILY_LLM_BUDGET_USD", "FIRST_DAY_LLM_BUDGET_USD"):
            with pytest.raises(ValidationError, match=name):
                Settings(**{**PRODUCTION, name: 0})
        with pytest.raises(ValidationError, match="ANTHROPIC_API_KEY"):
            Settings(**{**PRODUCTION, "ANTHROPIC_API_KEY": ""})
        assert Settings(ENVIRONMENT="development", DAILY_LLM_BUDGET_USD=0).DAILY_LLM_BUDGET_USD == 0
