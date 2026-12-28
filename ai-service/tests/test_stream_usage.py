"""What a streamed call is billed for, however it ends. The Anthropic SDK runs for real here: only the HTTP response, the
server-sent events of one reply, is made up. Every case runs through each of the three calls the app streams."""
import json

import httpx2
import pytest
from anthropic import AsyncAnthropic

from app.services.chat import usage_payload
from app.services.llm.anthropic_provider import AnthropicProvider
from app.services.llm.base import Excerpt, LLMError, LLMMessage, LLMUnavailableError
from app.services.llm.usage import billing_sink, ledger_figures, track_llm_usage

OPUS_5_5, OPUS_5, OPUS_4_8 = "claude-opus-5-5", "claude-opus-5", "claude-opus-4-8"
M = 1_000_000


def start(model, input_tokens=M):
    usage = {"input_tokens": input_tokens, "output_tokens": 1, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}
    return {"type": "message_start", "message": {
        "id": "msg_1", "type": "message", "role": "assistant", "model": model, "content": [], "stop_reason": None, "stop_sequence": None, "usage": usage,
    }}


def block(index, content, text=None):
    delta = [{"type": "content_block_delta", "index": index, "delta": {"type": "text_delta", "text": text}}] if text else []
    return [{"type": "content_block_start", "index": index, "content_block": content}, *delta, {"type": "content_block_stop", "index": index}]


def words(index, text="Some words."):
    return block(index, {"type": "text", "text": ""}, text)


def handover(index, declined, to, category):
    return block(index, {"type": "fallback", "from": {"model": declined}, "to": {"model": to}, "trigger": {"type": "refusal", "category": category}})


def attempt(kind, model, input_tokens, output_tokens):
    return {"type": kind, "model": model, "input_tokens": input_tokens, "output_tokens": output_tokens, "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0}


def ending(output_tokens, *iterations, stop_reason="end_turn", category=None):
    """The last message_delta. Like the API's, it can leave out the input counts and carry only what has changed."""
    details = {"type": "refusal", "category": category} if stop_reason == "refusal" else None
    usage = {"output_tokens": output_tokens, **({"iterations": list(iterations)} if iterations else {})}
    return {"type": "message_delta", "delta": {"stop_reason": stop_reason, "stop_sequence": None, "stop_details": details}, "usage": usage}


STOP = {"type": "message_stop"}
OVERLOADED = {"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}}
LOST = httpx2.ReadError("connection lost")

# Opus 5.5 declines part way (1M in, 50,000 out: $4 + $1) and Opus 4.8 answers (1.2M in, 100,000 out: $6 + $2.50).
DECLINED_PART_WAY = [
    start(OPUS_5_5), *words(0), *handover(1, OPUS_5_5, OPUS_4_8, "cyber"), *words(2),
    ending(100_000, attempt("message", OPUS_5_5, M, 50_000), attempt("fallback_message", OPUS_4_8, 1_200_000, 100_000)),
]

CASES = {
    # The bug: the answering model was priced from the counts of the one that declined, which the last event did not replace.
    "declined part way, then answered": ([*DECLINED_PART_WAY, STOP], None, 5 + 8.50),
    "connection lost after the last counts": ([*DECLINED_PART_WAY, LOST], LLMUnavailableError, 5 + 8.50),
    # The bug: a reply that broke off with no error was stored as a whole one.
    "ended without message_stop": ([start(OPUS_5_5), *words(0)], LLMUnavailableError, 4 + 0.00002),
    "all but message_stop": ([start(OPUS_5_5), *words(0), ending(50_000)], LLMUnavailableError, 5),
    # The refusal's zero replaces the one output token of the first event, so nothing was written and it is free.
    "free refusal, then an error": ([start(OPUS_5_5), ending(0, stop_reason="refusal", category="cyber"), OVERLOADED], LLMError, 0),
    "unknown refusal category, then an error": (
        [start(OPUS_5_5), ending(0, stop_reason="refusal", category="a_new_category"), OVERLOADED], LLMError, 4,
    ),
    # Opus 5.5 declines before any output in a billed category ($4), Opus 5 part way in one that is free only before
    # output ($5 + $1.25). With the two categories the other way round the first would be free.
    "two models declined": (
        [
            start(OPUS_5), *handover(0, OPUS_5_5, OPUS_5, "bio"), *words(1), *handover(2, OPUS_5, OPUS_4_8, "cyber"), *words(3),
            ending(100_000, attempt("message", OPUS_5_5, M, 0), attempt("message", OPUS_5, M, 50_000), attempt("fallback_message", OPUS_4_8, 1_200_000, 100_000)),
            STOP,
        ],
        None, 4 + 6.25 + 8.50,
    ),
    # Later turns of a declined conversation go straight to the fallback model: one attempt and no handover.
    "sent straight to the fallback model": (
        [start(OPUS_4_8), *words(0), ending(100_000, attempt("fallback_message", OPUS_4_8, M, 100_000)), LOST], LLMUnavailableError, 5 + 2.50,
    ),
}


class Body(httpx2.AsyncByteStream):
    def __init__(self, events):
        self.events = events

    async def __aiter__(self):
        for event in self.events:
            if isinstance(event, Exception):
                raise event
            yield f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode()


def replying(events) -> AnthropicProvider:
    provider = AnthropicProvider(api_key="test-key")
    transport = httpx2.MockTransport(lambda request: httpx2.Response(200, headers={"content-type": "text/event-stream"}, stream=Body(events)))
    provider.client = AsyncAnthropic(api_key="test-key", max_retries=0, http_client=httpx2.AsyncClient(transport=transport))
    return provider


async def ask(provider):
    excerpts = [Excerpt(ref="chunk:a", title="notes.pdf", text="A heap is a tree.")]
    return [e async for e in provider.stream_cited_answer(system="s", history=[], question="q", excerpts=excerpts)][-1].usage


async def turn(provider):
    messages = [{"role": "user", "content": "hi"}]
    return [e async for e in provider.stream_turn(system="s", messages=messages, tools=[], purpose="chat")][-1].usage


async def long_call(provider):
    return (await provider.generate_text([LLMMessage(role="user", content="hi")], purpose="section_notes", max_tokens=24_000)).usage


class Ledger:
    def __init__(self):
        self.calls = []

    def add(self, usage):
        self.calls.append(usage)

    def partial(self, usage):
        pass

    def sent(self):
        pass


@pytest.mark.parametrize("call", [ask, turn, long_call])
@pytest.mark.parametrize("events, error, usd", CASES.values(), ids=CASES.keys())
async def test_a_streamed_call_is_billed_once_for_every_attempt_however_it_ends(call, events, error, usd):
    ledger = Ledger()
    with track_llm_usage() as job, billing_sink(ledger):
        if error is None:
            usage = await call(replying(events))
        else:
            with pytest.raises(error) as raised:
                await call(replying(events))
            usage = raised.value.usage
    # The ledger, the job's totals and what an Ask reply stores all have the one call, at the same cost.
    assert ledger.calls == job == [usage]
    assert ledger_figures(job)["cost_usd"] == usage_payload(usage)["cost_usd"] == pytest.approx(usd)
