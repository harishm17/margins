"""Tests for the record/replay provider: record a real run once, replay it for free."""
from __future__ import annotations

import json
from typing import Any, AsyncIterator, List
from unittest.mock import patch

import pytest
from pydantic import BaseModel

from app.services.llm.base import (
    AnswerCitation,
    AnswerDone,
    AnswerText,
    Excerpt,
    LLMMessage,
    LLMNotConfiguredError,
    LLMProvider,
    LLMResponse,
    LLMUnavailableError,
    LLMUsage,
    TurnDone,
    TurnText,
    TurnToolUse,
)
from app.services.llm.factory import LLMFactory
from app.services.llm.replay_provider import (
    LLMReplayDuplicateError,
    LLMReplayInvalidError,
    LLMReplayMissError,
    LLMReplayStoppedError,
    ReplayProvider,
    normalise,
)
from app.services.llm.slot import llm_slot
from app.services.llm.usage import billing_sink, note_partial_usage, record_usage, track_llm_usage

TOPIC_A = "0b6f1c1e-1111-4a4a-8a8a-000000000001"
TOPIC_B = "0b6f1c1e-2222-4b4b-8b8b-000000000002"
NEW_A = "9d9d9d9d-3333-4c4c-8c8c-000000000003"
NEW_B = "9d9d9d9d-4444-4d4d-8d8d-000000000004"


class Linked(BaseModel):
    topic_id: str
    reason: str


def _messages(first: str, second: str, extra: str = "") -> List[LLMMessage]:
    return [
        LLMMessage(role="system", content="You link ideas to topics."),
        LLMMessage(role="user", content=f"Topics: {first} (Sorting), {second} (Hashing). {extra}Pick the one about sorting."),
    ]


def _excerpts(locations: List[str], extra: str = "") -> List[LLMMessage]:
    """A generation prompt whose excerpts are numbered in the order given, as the content generator numbers them."""
    blocks = "\n".join(
        f'<excerpt index="{index}" source="lecture-2.pdf" location="{where}">\nThe text on {where}.\n</excerpt>'
        for index, where in enumerate(locations, start=6)
    )
    return [
        LLMMessage(role="system", content="You write warm-ups."),
        LLMMessage(role="user", content=f"Topics: {TOPIC_A} (Sorting), {TOPIC_B} (Hashing).\n{extra}Supporting excerpts:\n{blocks}"),
    ]


class FakeModel(LLMProvider):
    """Stands in for the real API: answers from the request and records usage the way the real provider does."""

    def __init__(self):
        self.calls = 0

    def _usage(self, purpose: str) -> LLMUsage:
        return LLMUsage(model="claude-haiku-5-5", purpose=purpose, input_tokens=99 + self.calls, output_tokens=10)

    async def generate_text(self, messages, *, purpose, max_tokens=16000):
        self.calls += 1
        usage = self._usage(purpose)
        record_usage(usage)
        return LLMResponse(content=f"answer {self.calls}", model=usage.model, stop_reason="end_turn", usage=usage)

    async def generate_structured(self, messages, schema, *, purpose, max_tokens=16000):
        self.calls += 1
        record_usage(self._usage(purpose))
        first_id = messages[-1].content.split("Topics: ")[1].split(" ")[0]
        return schema(topic_id=first_id, reason=f"call {self.calls}")

    async def stream_cited_answer(self, *, system, history, question, excerpts, max_tokens=4000, purpose="chat", cache_system=False) -> AsyncIterator[Any]:
        self.calls += 1
        usage = self._usage(purpose)
        yield AnswerText(text="Merge sort splits the list.")
        citation = AnswerCitation(ref=excerpts[0].ref, cited_text="splits", start_block_index=0, end_block_index=1, offset=27)
        yield citation
        record_usage(usage)
        yield AnswerDone(text="Merge sort splits the list.", citations=[citation], stop_reason="end_turn", usage=usage)

    async def stream_turn(self, *, system, messages, tools, max_tokens=800, purpose="voice") -> AsyncIterator[Any]:
        self.calls += 1
        usage = self._usage(purpose)
        yield TurnText(text="Let's check.")
        yield TurnToolUse(id="toolu_01", name="grade", input={"topic_id": TOPIC_A})
        record_usage(usage)
        yield TurnDone(stop_reason="tool_use", content=[{"type": "text", "text": "Let's check."}], usage=usage)


def _recorder(tmp_path, inner=None):
    return ReplayProvider(tmp_path, on_miss="record", inner=inner or FakeModel())


def _replayer(tmp_path):
    return ReplayProvider(tmp_path, on_miss="error")


class TestNormalise:
    def test_ids_become_numbered_placeholders_in_order_of_first_appearance(self):
        text, found = normalise(f"{TOPIC_B} then {TOPIC_A} then {TOPIC_B.upper()}")
        assert text == "⟨id1⟩ then ⟨id2⟩ then ⟨id1⟩"
        assert found == {"⟨id1⟩": TOPIC_B, "⟨id2⟩": TOPIC_A}

class TestStructured:
    async def test_a_recorded_answer_replays_with_the_new_requests_ids(self, tmp_path):
        inner = FakeModel()
        recorded = await _recorder(tmp_path, inner).generate_structured(_messages(TOPIC_A, TOPIC_B), Linked, purpose="concepts")
        assert recorded.topic_id == TOPIC_A and inner.calls == 1

        replayed = await _replayer(tmp_path).generate_structured(_messages(NEW_A, NEW_B), Linked, purpose="concepts")
        assert replayed == Linked(topic_id=NEW_A, reason="call 1")

    async def test_a_request_is_recorded_once_and_every_repeat_replays_it(self, tmp_path):
        # Each workflow signs up a fresh user and builds the same course: the recording run pays for it once.
        inner = FakeModel()
        recorder = _recorder(tmp_path, inner)
        first = await recorder.generate_structured(_messages(TOPIC_A, TOPIC_B), Linked, purpose="concepts")
        again = await recorder.generate_structured(_messages(NEW_A, NEW_B), Linked, purpose="concepts")
        assert inner.calls == 1
        assert (first.reason, again.reason, again.topic_id) == ("call 1", "call 1", NEW_A)

        second_run = FakeModel()
        await _recorder(tmp_path, second_run).generate_structured(_messages(NEW_A, NEW_B), Linked, purpose="concepts")
        assert second_run.calls == 0

    async def test_the_same_excerpts_in_another_order_replay_the_recording(self, tmp_path):
        # Retrieval breaks ties by random chunk ids (finding 92), so one course can list the same excerpts in another
        # order, renumbered. Record mode replays the recording instead of paying for the same content again.
        inner = FakeModel()
        await _recorder(tmp_path, inner).generate_structured(_excerpts(["p. 1", "p. 5"]), Linked, purpose="warmup")
        again = await _recorder(tmp_path, inner).generate_structured(_excerpts(["p. 5", "p. 1"]), Linked, purpose="warmup")
        assert inner.calls == 1
        assert again.reason == "call 1"

    async def test_a_request_never_recorded_fails_clearly_without_retries(self, tmp_path):
        with pytest.raises(LLMReplayMissError, match="concepts") as raised:
            await _replayer(tmp_path).generate_structured(_messages(NEW_A, NEW_B), Linked, purpose="concepts")
        assert raised.value.code == "LLM_REPLAY_MISS"
        assert raised.value.retryable is False

    @pytest.mark.parametrize("change, replays", [("instructions", True), ("data", False)])
    async def test_a_near_match_replays_only_when_the_data_is_the_same(self, tmp_path, change, replays):
        """WF10 (2026-12-03): a changed voice prompt near-matched a recording about another question, and the coach read
        out a question that was not on the board. A near match stands in for a reworded prompt, never for other data."""
        await _recorder(tmp_path).generate_structured(_messages(TOPIC_A, TOPIC_B), Linked, purpose="concepts")
        changed = _messages(NEW_A, NEW_B, extra="The student opened the reader. " if change == "data" else "")
        if change == "instructions":
            changed[0] = LLMMessage(role="system", content="You link ideas to topics, closest first.")
        if replays:
            replayed = await _replayer(tmp_path).generate_structured(changed, Linked, purpose="concepts")
            assert replayed.topic_id == NEW_A
        else:
            with pytest.raises(LLMReplayMissError, match="other data"):
                await _replayer(tmp_path).generate_structured(changed, Linked, purpose="concepts")

class TestStreams:
    async def test_a_cited_answer_replays_its_events_with_the_new_excerpt_refs(self, tmp_path):
        def excerpts(chunk):
            return [Excerpt(ref=f"chunk:{chunk}", title="Lecture 3", text="Merge sort splits the list in half.")]

        recorder = _recorder(tmp_path)
        recorded = [e async for e in recorder.stream_cited_answer(system="Answer from the excerpts.", history=[], question="How does merge sort work?", excerpts=excerpts(TOPIC_A))]
        with track_llm_usage() as usage:
            replayed = [e async for e in _replayer(tmp_path).stream_cited_answer(system="Answer from the excerpts.", history=[], question="How does merge sort work?", excerpts=excerpts(NEW_A))]
        assert [e.type for e in replayed] == [e.type for e in recorded] == ["text", "citation", "done"]
        assert replayed[1].ref == f"chunk:{NEW_A}"
        assert [u.input_tokens for u in usage] == [100]

    async def test_a_voice_turn_replays_its_text_tool_call_and_usage(self, tmp_path):
        def turn(provider, topic):
            return provider.stream_turn(system="Coach.", messages=[{"role": "user", "content": f"Quiz me on {topic}"}], tools=[{"name": "grade"}])

        recorded = [e async for e in turn(_recorder(tmp_path), TOPIC_A)]
        with track_llm_usage() as usage:
            replayed = [e async for e in turn(_replayer(tmp_path), NEW_A)]
        assert [e.type for e in replayed] == [e.type for e in recorded] == ["text", "tool_use", "done"]
        assert replayed[1].input == {"topic_id": NEW_A}
        assert len(usage) == 1


class Quoted(BaseModel):
    topic_id: str
    quote: str


class QuotingModel(FakeModel):
    """Answers every structured call with a fixed quote and the first id of the request."""

    def __init__(self, quote: str):
        super().__init__()
        self.quote = quote

    async def generate_structured(self, messages, schema, *, purpose, max_tokens=16000):
        self.calls += 1
        record_usage(self._usage(purpose))
        first_id = messages[-1].content.split("Topics: ")[1].split(" ")[0]
        return schema(topic_id=first_id, quote=self.quote)


def _quote_request(topic: str, text: str) -> List[LLMMessage]:
    return [LLMMessage(role="system", content="Quote it."), LLMMessage(role="user", content=f"Topics: {topic} (Sorting).\nPassage: {text}")]


class TestLogicalKeys:
    """A call is also found by what it is (its slot), so a harmless change to its data costs no recording."""

    async def test_a_changed_request_replays_the_recording_of_the_same_slot(self, tmp_path):
        with llm_slot("link_concepts", unit="Sorting"):
            await _recorder(tmp_path).generate_structured(_messages(TOPIC_A, TOPIC_B), Linked, purpose="concepts")
            changed = _messages(NEW_A, NEW_B, extra="A new line the text fix added. ")
            replayed = await _replayer(tmp_path).generate_structured(changed, Linked, purpose="concepts")
        assert replayed == Linked(topic_id=NEW_A, reason="call 1")

    async def test_another_slot_does_not_borrow_the_recording(self, tmp_path):
        with llm_slot("link_concepts", unit="Sorting"):
            await _recorder(tmp_path).generate_structured(_messages(TOPIC_A, TOPIC_B), Linked, purpose="concepts")
        with llm_slot("link_concepts", unit="Hashing"), pytest.raises(LLMReplayMissError):
            await _replayer(tmp_path).generate_structured(_messages(NEW_A, NEW_B, extra="Other. "), Linked, purpose="concepts")

    async def test_a_recorded_quote_the_new_text_no_longer_holds_is_an_invalid_fixture(self, tmp_path):
        with llm_slot("requote", file="a.pdf"):
            await _recorder(tmp_path, QuotingModel("merge sort splits")).generate_structured(
                _quote_request(TOPIC_A, "Merge sort splits the list."), Quoted, purpose="requote"
            )
            ok = await _replayer(tmp_path).generate_structured(_quote_request(NEW_A, "Now merge sort splits the list twice."), Quoted, purpose="requote")
            assert ok.topic_id == NEW_A
            with pytest.raises(LLMReplayInvalidError, match="requote") as raised:
                await _replayer(tmp_path).generate_structured(_quote_request(NEW_A, "Hashing maps keys to buckets."), Quoted, purpose="requote")
        assert raised.value.code == "LLM_REPLAY_INVALID" and isinstance(raised.value, LLMReplayMissError)

    async def test_two_recordings_of_one_slot_stop_the_load_naming_both(self, tmp_path):
        with llm_slot("link_concepts", unit="Sorting"):
            await _recorder(tmp_path).generate_structured(_messages(TOPIC_A, TOPIC_B), Linked, purpose="concepts")
        (original,) = tmp_path.rglob("*.json")
        copy = json.loads(original.read_text())
        copy["key"] = "f" * 64
        (original.parent / "copy.json").write_text(json.dumps(copy))
        with pytest.raises(LLMReplayDuplicateError) as raised:
            _replayer(tmp_path)
        assert original.name in str(raised.value) and "copy.json" in str(raised.value)

    async def test_seeding_writes_the_served_recording_with_its_slot_into_the_new_folder(self, tmp_path):
        old, new = tmp_path / "old", tmp_path / "new"
        await _recorder(old).generate_structured(_messages(TOPIC_A, TOPIC_B), Linked, purpose="concepts")  # an old recording: no slot
        with llm_slot("link_concepts", unit="Sorting"):
            await ReplayProvider(old, on_miss="error", write_slots=new).generate_structured(_messages(NEW_A, NEW_B), Linked, purpose="concepts")
            replayed = await ReplayProvider(new, on_miss="error").generate_structured(
                _messages(NEW_A, NEW_B, extra="Changed. "), Linked, purpose="concepts"
            )
        assert replayed.reason == "call 1"
        assert '"slot"' not in next(old.rglob("*.json")).read_text()  # the old folder is never edited


class _StoppingModel(FakeModel):
    """A voice stream that reports usage as it goes."""

    async def stream_turn(self, *, system, messages, tools, max_tokens=800, purpose="voice") -> AsyncIterator[Any]:
        self.calls += 1
        note_partial_usage(self._usage(purpose))
        yield TurnText(text="Let's che")
        yield TurnText(text="ck.")
        record_usage(self._usage(purpose))
        yield TurnDone(stop_reason="end_turn", content=[], usage=self._usage(purpose))


class _Sink:
    def __init__(self):
        self.added: List[LLMUsage] = []
        self.partials: List[LLMUsage] = []

    def add(self, usage):
        self.added.append(usage)

    def partial(self, usage):
        self.partials.append(usage)


class TestStoppedStreams:
    """A stream its consumer stopped (the tutor on a leak, a browser that left, a voice turn cut in on) must replay as
    stopped, never as a finish (the tutor stream depends on this)."""

    @staticmethod
    def _turn(provider):
        return provider.stream_turn(system="Coach.", messages=[{"role": "user", "content": "Quiz me"}], tools=[])

    async def _record_stopped(self, tmp_path):
        stream = self._turn(_recorder(tmp_path, _StoppingModel()))
        assert (await stream.__anext__()).text == "Let's che"
        await stream.aclose()

    async def test_a_stopped_recording_replays_its_events_and_then_raises_instead_of_finishing(self, tmp_path):
        await self._record_stopped(tmp_path)
        sink = _Sink()
        with billing_sink(sink):
            replayed = self._turn(_replayer(tmp_path))
            assert (await replayed.__anext__()).text == "Let's che"
            with pytest.raises(LLMReplayStoppedError):
                await replayed.__anext__()
        assert [u.input_tokens for u in sink.partials] == [100] and sink.added == []

    async def test_a_consumer_that_stops_itself_at_the_same_point_sees_no_error(self, tmp_path):
        await self._record_stopped(tmp_path)
        replayed = self._turn(_replayer(tmp_path))
        await replayed.__anext__()
        await replayed.aclose()

    async def test_a_finished_stream_is_kept_without_a_stopped_marker(self, tmp_path):
        _ = [e async for e in self._turn(_recorder(tmp_path, _StoppingModel()))]
        replayed = [e async for e in self._turn(_replayer(tmp_path))]
        assert [e.type for e in replayed] == ["text", "text", "done"]


class TestWiring:
    def teardown_method(self):
        LLMFactory.reset()

    def test_the_factory_refuses_replay_in_production(self, tmp_path):
        with patch("app.services.llm.factory.settings") as settings:
            settings.LLM_PROVIDER = "replay"
            settings.is_production = True
            settings.LLM_CASSETTE_DIR = str(tmp_path)
            LLMFactory.reset()
            with pytest.raises(LLMNotConfiguredError, match="production"):
                LLMFactory.get_provider()

class TestProviderFault:
    """A workflow turns a provider outage on and off with a file, so every surface can be seen failing (WF11)."""

    async def test_every_call_fails_with_the_code_in_the_fault_file(self, tmp_path):
        await _recorder(tmp_path / "rec").generate_structured(_messages(TOPIC_A, TOPIC_B), Linked, purpose="concepts")
        fault = tmp_path / "fault"
        fault.write_text("LLM_UNAVAILABLE\n")
        replayer = ReplayProvider(tmp_path / "rec", on_miss="error", fault_file=str(fault))
        with pytest.raises(LLMUnavailableError):
            await replayer.generate_structured(_messages(NEW_A, NEW_B), Linked, purpose="concepts")
        with pytest.raises(LLMUnavailableError):
            await replayer.generate_text(_messages(NEW_A, NEW_B), purpose="section_notes")
