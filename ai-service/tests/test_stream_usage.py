"""What a streamed call returns and is billed for, however it ends. The Anthropic SDK runs for real here: only the HTTP
responses, the server-sent events of each reply, are made up. A case runs through each of the calls the app streams."""
import json

import httpx2
import pytest
from anthropic import AsyncAnthropic

from app.services.chat import usage_payload
from app.services.llm import anthropic_provider
from app.services.llm.anthropic_provider import AnthropicProvider
from app.services.llm.base import AnswerText, Excerpt, LLMMessage, LLMRequestError, LLMUnavailableError, TurnText
from app.services.llm.held import reply_held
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
SERVER_ERROR = {"type": "error", "error": {"type": "api_error", "message": "Internal server error"}}
REJECTED = {"type": "error", "error": {"type": "invalid_request_error", "message": "No"}}
LOST = httpx2.ReadError("connection lost")

# Opus 5.5 declines part way (1M in, 50,000 out: $4 + $1) and Opus 4.8 answers (1.2M in, 100,000 out: $6 + $2.50).
DECLINED_PART_WAY = [
    start(OPUS_5_5), *words(0, "A heap is "), *handover(1, OPUS_5_5, OPUS_4_8, "cyber"), *words(2, "a tree."),
    ending(100_000, attempt("message", OPUS_5_5, M, 50_000), attempt("fallback_message", OPUS_4_8, 1_200_000, 100_000)),
]



async def ask(provider):
    excerpts = [Excerpt(ref="chunk:a", title="notes.pdf", text="A heap is a tree.")]
    *streamed, done = [e async for e in provider.stream_cited_answer(system="s", history=[], question="q", excerpts=excerpts)]
    assert "".join(e.text for e in streamed if isinstance(e, AnswerText)) == done.text
    return done.text, done.usage


async def held_ask(provider):
    """An Ask reply that is checked whole before the student sees any of it."""
    with reply_held():
        return await ask(provider)


async def turn(provider):
    messages = [{"role": "user", "content": "hi"}]
    *streamed, done = [e async for e in provider.stream_turn(system="s", messages=messages, tools=[], purpose="chat")]
    text = "".join(block["text"] for block in done.content)
    assert "".join(e.text for e in streamed if isinstance(e, TurnText)) == text
    return text, done.usage


async def long_call(provider):
    reply = await provider.generate_text([LLMMessage(role="user", content="hi")], purpose="section_notes", max_tokens=24_000)
    return reply.content, reply.usage


SHOWN, UNSEEN = [ask, turn], [held_ask, long_call]
EVERY = SHOWN + UNSEEN
STARTED = 4 + 0.00002  # 1M in and the one output token of the first event
ANSWERED = [start(OPUS_5_5), *words(0), ending(50_000), STOP]  # $4 + $1

# name: (the calls it runs through, the events of the reply to each request, the error or the text, what it costs)
CASES = {
    # Two bugs: the answering model was priced from the counts of the one that declined, which the last event did not
    # replace; and the words the student had already read were taken away, though the fallback model goes on from them.
    "declined part way, then answered": (EVERY, [[*DECLINED_PART_WAY, STOP]], "A heap is a tree.", 5 + 8.50),
    "connection lost after the last counts": (EVERY, [[*DECLINED_PART_WAY, LOST]], LLMUnavailableError, 5 + 8.50),
    # The bug: a reply that broke off with no error was stored as a whole one.
    "ended without message_stop": (EVERY, [[start(OPUS_5_5), *words(0)]], LLMUnavailableError, STARTED),
    "all but message_stop": (EVERY, [[start(OPUS_5_5), *words(0), ending(50_000)]], LLMUnavailableError, 5),
    # The refusal's zero replaces the one output token of the first event, so nothing was written and it is free.
    "free refusal, then a lost connection": (EVERY, [[start(OPUS_5_5), ending(0, stop_reason="refusal", category="cyber"), LOST]], LLMUnavailableError, 0),
    "unknown refusal category, then a lost connection": (
        EVERY, [[start(OPUS_5_5), ending(0, stop_reason="refusal", category="a_new_category"), LOST]], LLMUnavailableError, 4,
    ),
    # Opus 5.5 declines before any output in a billed category ($4), Opus 5 part way in one that is free only before
    # output ($5 + $1.25). With the two categories the other way round the first would be free.
    "two models declined": (
        EVERY,
        [[
            start(OPUS_5), *handover(0, OPUS_5_5, OPUS_5, "bio"), *words(1, "One, "), *handover(2, OPUS_5, OPUS_4_8, "cyber"), *words(3, "two."),
            ending(100_000, attempt("message", OPUS_5_5, M, 0), attempt("message", OPUS_5, M, 50_000), attempt("fallback_message", OPUS_4_8, 1_200_000, 100_000)),
            STOP,
        ]],
        "One, two.", 4 + 6.25 + 8.50,
    ),
    # Later turns of a declined conversation go straight to the fallback model: one attempt and no handover.
    "sent straight to the fallback model": (
        EVERY, [[start(OPUS_4_8), *words(0), ending(100_000, attempt("fallback_message", OPUS_4_8, M, 100_000)), LOST]], LLMUnavailableError, 5 + 2.50,
    ),
    # The bug: an error inside a stream arrives with status 200, was taken as a rejected request and never tried again.
    "overloaded before any text, then answered": (EVERY, [[start(OPUS_5_5), OVERLOADED], ANSWERED], "Some words.", STARTED + 5),
    "a server error before anything, then answered": (EVERY, [[SERVER_ERROR], ANSWERED], "Some words.", 5),
    "overloaded every time": (EVERY, [[start(OPUS_5_5), OVERLOADED]] * 3, LLMUnavailableError, 3 * STARTED),
    "overloaded after the student had text": (SHOWN, [[start(OPUS_5_5), *words(0), OVERLOADED]], LLMUnavailableError, STARTED),
    "overloaded after text nobody had seen": (UNSEEN, [[start(OPUS_5_5), *words(0), OVERLOADED], ANSWERED], "Some words.", STARTED + 5),
    "a request the API rejects": (EVERY, [[start(OPUS_5_5), REJECTED]], LLMRequestError, STARTED),
}


class Body(httpx2.AsyncByteStream):
    def __init__(self, events):
        self.events = events

    async def __aiter__(self):
        for event in self.events:
            if isinstance(event, Exception):
                raise event
            yield f"event: {event['type']}\ndata: {json.dumps(event)}\n\n".encode()


def replying(replies) -> AnthropicProvider:
    """The provider with a client that gets these replies, one for each request, and may send a request three times."""
    provider = AnthropicProvider(api_key="test-key")
    transport = httpx2.MockTransport(lambda request: httpx2.Response(200, headers={"content-type": "text/event-stream"}, stream=Body(replies.pop(0))))
    provider.client = AsyncAnthropic(api_key="test-key", max_retries=2, http_client=httpx2.AsyncClient(transport=transport))
    return provider


class Ledger:
    def __init__(self):
        self.calls = []

    def add(self, usage):
        self.calls.append(usage)

    def partial(self, usage):
        pass

    def sent(self):
        pass


@pytest.mark.parametrize(
    "call, replies, outcome, usd",
    [pytest.param(call, *case, id=f"{name}-{call.__name__}") for name, (calls, *case) in CASES.items() for call in calls],
)
async def test_a_streamed_call_is_billed_once_for_every_attempt_however_it_ends(monkeypatch, call, replies, outcome, usd):
    monkeypatch.setattr(anthropic_provider, "_RETRY_FIRST_SECONDS", 0)
    ledger, replies = Ledger(), list(replies)
    with track_llm_usage() as job, billing_sink(ledger):
        if isinstance(outcome, str):
            text, usage = await call(replying(replies))
            assert text == outcome
        else:
            with pytest.raises(outcome) as raised:
                await call(replying(replies))
            usage = raised.value.usage
    assert not replies  # every request that should have been sent was
    # The ledger, the job's totals and what an Ask reply stores all have the one call, at the same cost.
    assert ledger.calls == job == [usage]
    assert ledger_figures(job)["cost_usd"] == usage_payload(usage)["cost_usd"] == pytest.approx(usd)
