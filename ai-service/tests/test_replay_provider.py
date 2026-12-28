"""Tests for the record/replay provider: record a real run once, replay it for free."""
from __future__ import annotations

import asyncio
import gc
import json
import shutil
import uuid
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
from app.services.llm.limiter import call_limit
from app.services.llm.replay_provider import (
    LLMReplayInvalidError,
    LLMReplayMissError,
    LLMReplayStoppedError,
    ReplayProvider,
    normalise,
    recording_cost,
)
from app.services.llm.slot import files_digest, llm_slot
from app.services.llm.usage import billing_sink, note_partial_usage, record_usage, track_llm_usage

TOPIC_A = "0b6f1c1e-1111-4a4a-8a8a-000000000001"
TOPIC_B = "0b6f1c1e-2222-4b4b-8b8b-000000000002"
NEW_A = "9d9d9d9d-3333-4c4c-8c8c-000000000003"
NEW_B = "9d9d9d9d-4444-4d4d-8d8d-000000000004"


class Linked(BaseModel):
    topic_id: str
    reason: str


def _messages(first: str, second: str, extra: str = "") -> List[LLMMessage]:
    """Two concepts, each described by its name, as the app's prompts list them."""
    return [
        LLMMessage(role="system", content="You link ideas to topics."),
        LLMMessage(
            role="user",
            content=f'{extra}<concepts>\n<concept id="{first}">Sorting: puts items in order</concept>\n'
            f'<concept id="{second}">Hashing: maps keys to buckets</concept>\n</concepts>\nPick the one about sorting.',
        ),
    ]


def _first_id(messages: List[LLMMessage]) -> str:
    return messages[-1].content.split('<concept id="')[1].split('"')[0]


def _excerpts(locations: List[str], extra: str = "") -> List[LLMMessage]:
    """A generation prompt whose excerpts are numbered in the order given, as the content generator numbers them."""
    blocks = "\n".join(
        f'<excerpt index="{index}" source="lecture-2.pdf" location="{where}">\nThe text on {where}.\n</excerpt>'
        for index, where in enumerate(locations, start=6)
    )
    return [
        LLMMessage(role="system", content="You write warm-ups."),
        LLMMessage(role="user", content=f'<concept id="{TOPIC_A}">Sorting: orders lists</concept>\n<concept id="{TOPIC_B}">Hashing: maps keys</concept>\n{extra}Supporting excerpts:\n{blocks}'),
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
        return schema(topic_id=_first_id(messages), reason=f"call {self.calls}")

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

    def test_an_id_or_date_right_after_an_escaped_newline_is_replaced_too(self):
        """Review I3 (2026-12-05): after json.dumps a newline is the two characters backslash-n, and an id or date at the
        start of a line kept its raw value, so the request's key changed on every run (and every day)."""
        text, found = normalise(json.dumps(f"first line\n{TOPIC_A}\n2026-12-05 and {TOPIC_A}\n\t2026-12-06"))
        assert TOPIC_A not in text and "2026-12" not in text
        assert text.count("⟨id1⟩") == 2 and set(found) == {"⟨id1⟩", "⟨date1⟩", "⟨date2⟩"}

    async def test_a_recording_made_under_the_old_rule_still_matches_by_exact_key(self, tmp_path):
        """The old rule left an id after a backslash-n raw, and numbered the placeholders without it. The recording is
        re-keyed as it is read, so a request made now (all ids replaced) finds it, and its answer has the new ids."""
        messages = _messages(TOPIC_A, TOPIC_B, extra=f"Earlier note:\n{TOPIC_B} was asked before.\n")
        old_text = json.dumps({"messages": [{"content": m.content, "role": m.role} for m in messages]}, sort_keys=True, ensure_ascii=False)
        old_text = old_text.replace(f"\\n{TOPIC_B} was", "\\n@@RAW@@ was").replace(TOPIC_A, "⟨id1⟩").replace(TOPIC_B, "⟨id2⟩").replace("@@RAW@@", TOPIC_B)
        assert TOPIC_B in old_text  # the stored text has one raw id, as the old rule left it
        path = tmp_path / "structured" / "concepts" / "old.json"
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps({
            "key": "0" * 64, "method": "structured", "purpose": "concepts", "schema": "Linked", "request": old_text,
            "recorded_values": {"⟨id1⟩": TOPIC_A, "⟨id2⟩": TOPIC_B},
            "response": {"result": {"topic_id": "⟨id1⟩", "reason": "old"}, "usage": []},
        }))
        replayed = await _replayer(tmp_path).generate_structured(
            _messages(NEW_A, NEW_B, extra=f"Earlier note:\n{NEW_B} was asked before.\n"), Linked, purpose="concepts"
        )
        assert replayed == Linked(topic_id=NEW_A, reason="old")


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

    async def test_a_request_never_recorded_fails_clearly_without_retries(self, tmp_path):
        with pytest.raises(LLMReplayMissError, match="concepts") as raised:
            await _replayer(tmp_path).generate_structured(_messages(NEW_A, NEW_B), Linked, purpose="concepts")
        assert raised.value.code == "LLM_REPLAY_MISS"
        assert raised.value.retryable is False

    @pytest.mark.parametrize("change", ["reworded instructions", "other data", "excerpts in another order"])
    async def test_a_request_that_only_looks_like_a_recording_is_a_miss_not_a_stand_in(self, tmp_path, change):
        """WF10 (2026-12-03): a near match served a recording about another question and the coach read it out. Looking
        alike is no longer a way to be found: only the exact request, or the same slot, is."""
        await _recorder(tmp_path).generate_structured(_excerpts(["p. 1", "p. 5"]), Linked, purpose="warmup")
        if change == "excerpts in another order":
            changed = _excerpts(["p. 5", "p. 1"])
        elif change == "other data":
            changed = _excerpts(["p. 1", "p. 5"], extra="The student opened the reader. ")
        else:
            changed = _excerpts(["p. 1", "p. 5"])
            changed[0] = LLMMessage(role="system", content="You write short warm-ups.")
        with pytest.raises(LLMReplayMissError, match="No recording for"):
            await _replayer(tmp_path).generate_structured(changed, Linked, purpose="warmup")
        inner = FakeModel()
        await _recorder(tmp_path, inner).generate_structured(changed, Linked, purpose="warmup")
        assert inner.calls == 1  # record mode pays for it: nothing similar stands in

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
        return schema(topic_id=_first_id(messages), quote=self.quote)


def _quote_request(topic: str, text: str) -> List[LLMMessage]:
    return [
        LLMMessage(role="system", content="Quote it."),
        LLMMessage(role="user", content=f'<concept id="{topic}">Sorting: puts items in order</concept>\nPassage: {text}'),
    ]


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

    async def test_two_recordings_of_one_slot_do_not_stop_the_load(self, tmp_path):
        """Calls that ran at once can record one slot twice with different bytes. The first (by path) is the slot's
        answer, the other still answers its exact request, and the load reports the conflict instead of failing."""
        with llm_slot("link_concepts", unit="Sorting"):
            await _recorder(tmp_path / "a").generate_structured(_messages(TOPIC_A, TOPIC_B), Linked, purpose="concepts")
            await _recorder(tmp_path / "b").generate_structured(_messages(TOPIC_A, TOPIC_B, extra="Other bytes. "), Linked, purpose="concepts")
        shutil.copytree(tmp_path / "a", tmp_path / "both")
        shutil.copytree(tmp_path / "b", tmp_path / "both", dirs_exist_ok=True)
        replayer = _replayer(tmp_path / "both")
        assert len(replayer.conflicts) == 1 and "link_concepts" in replayer.conflicts[0]
        assert (await replayer.generate_structured(_messages(NEW_A, NEW_B, extra="Other bytes. "), Linked, purpose="concepts")).reason == "call 1"

    async def test_a_record_run_and_the_replay_after_it_serve_the_same_recording_for_a_slot(self, tmp_path):
        """Review minor (2026-12-05): load kept the first recording by path and a record run made the newest the slot's
        answer, so the replay after a record run could serve another recording than the run itself."""
        recorder = _recorder(tmp_path)
        with llm_slot("link_concepts", unit="Sorting"):
            for extra in ("", "Other bytes. ", "More bytes. "):
                await recorder.generate_structured(_messages(TOPIC_A, TOPIC_B, extra=extra), Linked, purpose="concepts")
            fresh = _messages(NEW_A, NEW_B, extra="Changed bytes. ")
            during = await recorder.generate_structured(fresh, Linked, purpose="concepts")
            after = await _replayer(tmp_path).generate_structured(fresh, Linked, purpose="concepts")
        assert during.reason == after.reason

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

    async def test_seeding_lists_a_conflict_once_across_restarts_and_writes_the_slot_of_the_call(self, tmp_path):
        old, new = tmp_path / "old", tmp_path / "new"
        await _recorder(old).generate_structured(_messages(TOPIC_A, TOPIC_B), Linked, purpose="concepts")
        await _recorder(old).generate_structured(_messages(TOPIC_A, TOPIC_B, extra="Other. "), Linked, purpose="concepts")
        with llm_slot("link_concepts", unit="Hashing-old"):
            await _recorder(old).generate_structured(_messages(TOPIC_A, TOPIC_B, extra="Third. "), Linked, purpose="concepts")  # has a slot
        for _ in range(2):  # the service restarts between the runs
            with llm_slot("link_concepts", unit="Sorting"):
                seeding = ReplayProvider(old, on_miss="error", write_slots=new)
                for extra in ("", "Other. "):
                    await seeding.generate_structured(_messages(NEW_A, NEW_B, extra=extra), Linked, purpose="concepts")
            with llm_slot("link_concepts", unit="Hashing"):  # the slot definition changed since the third was recorded
                await ReplayProvider(old, on_miss="error", write_slots=new).generate_structured(
                    _messages(NEW_A, NEW_B, extra="Third. "), Linked, purpose="concepts")
        assert len((new / "_conflicts.jsonl").read_text().splitlines()) == 1
        written = sorted(json.loads(path.read_text())["slot"]["unit"] for path in new.rglob("*.json"))
        assert written == ["Hashing", "Sorting"]  # the first of the two that shared a slot, and the third with its new slot


class Cited(BaseModel):
    quote: str = ""
    source_excerpts: List[int] = []


class Noted(BaseModel):
    note: str = ""
    source_excerpts: List[int] = []


class Pointed(BaseModel):
    concept_ids: List[str] = []
    source_excerpts: List[int] = []
    objective_indexes: List[int] = []
    section_ids: List[str] = []


class _Pointing(FakeModel):
    """Answers with the references it was given, the way a model points at what a request lists."""

    def __init__(self, **answer):
        super().__init__()
        self.answer = answer

    async def generate_structured(self, messages, schema, *, purpose, max_tokens=16000):
        self.calls += 1
        record_usage(self._usage(purpose))
        return schema(**self.answer)


_IDS = {"first": {"Sorting": TOPIC_A, "Hashing": TOPIC_B, "Heaps": "0b6f1c1e-5555-4e5e-8e8e-000000000005"},
        "second": {"Sorting": NEW_A, "Hashing": NEW_B, "Heaps": "9d9d9d9d-6666-4f6f-8f8f-000000000006"}}


def _pointing(run: str, *, concepts=("Sorting", "Hashing"), excerpts=(("a.pdf", "p. 1"), ("b.pdf", "p. 5")),
              objectives=("Define a problem", "Prove it"), sections=(("a.pdf", "p. 1"), ("b.pdf", "p. 3"))) -> List[LLMMessage]:
    """One request listing concepts, excerpts, objectives and outline sections in the order given."""
    ids = _IDS[run]
    # a name listed twice gets a second id, so "two concepts it cannot tell apart" are two concepts
    lines = [f'<concept id="{ids[name] if concepts.index(name) == n else str(uuid.uuid5(uuid.NAMESPACE_DNS, run + name + str(n)))}">{name}: about {name.lower()}</concept>' for n, name in enumerate(concepts)]
    lines += [f'<excerpt index="{n}" source="{file}" location="{page}" section="s">\n{(text or [f"text of {file} {page}"])[0]}\n</excerpt>' for n, (file, page, *text) in enumerate(excerpts, 1)]
    lines += [f'<objective index="{n}">{text}</objective>' for n, text in enumerate(objectives)]
    lines += [f'S{n} | {file} | {page}, 100 tokens | {(heading or ["heading"])[0]} | "start"' for n, (file, page, *heading) in enumerate(sections, 1)]
    return [LLMMessage(role="system", content="Point at things."), LLMMessage(role="user", content="\n".join(lines))]


_REVERSED = dict(concepts=("Hashing", "Sorting"), excerpts=(("b.pdf", "p. 5"), ("a.pdf", "p. 1")),
                 objectives=("Prove it", "Define a problem"), sections=(("b.pdf", "p. 3"), ("a.pdf", "p. 1")))


class TestSlotHitsMoveTheirReferences:
    """Review C1 (2026-12-05): a slot hit used to hand back the old answer's positions, so the same plan replayed for
    files that arrived the other way round put each topic on the other file's sections. Each reference class of the
    module docstring is moved by what it labels, or the recording is an invalid fixture."""

    @pytest.mark.parametrize("name, recorded, request_kwargs, expected", [
        ("a concept", dict(concept_ids=[TOPIC_B]), _REVERSED, dict(concept_ids=[NEW_B])),
        ("an excerpt number", dict(source_excerpts=[2]), _REVERSED, dict(source_excerpts=[1])),
        ("an objective index", dict(objective_indexes=[1]), _REVERSED, dict(objective_indexes=[0])),
        ("an outline section", dict(section_ids=["S2"]), _REVERSED, dict(section_ids=["S1"])),
        ("everything at once", dict(concept_ids=[TOPIC_A, TOPIC_B], source_excerpts=[1, 2], section_ids=["S1", "S2"]), _REVERSED,
         dict(concept_ids=[NEW_A, NEW_B], source_excerpts=[2, 1], section_ids=["S2", "S1"])),
        ("the same order", dict(source_excerpts=[2], section_ids=["S2"]), {}, dict(source_excerpts=[2], section_ids=["S2"])),
    ])
    async def test_a_reference_follows_what_it_labels(self, tmp_path, name, recorded, request_kwargs, expected):
        with llm_slot("pointing", n=1):
            await _recorder(tmp_path, _Pointing(**recorded)).generate_structured(_pointing("first"), Pointed, purpose="warmup")
            replayed = await _replayer(tmp_path).generate_structured(_pointing("second", **request_kwargs), Pointed, purpose="warmup")
        assert replayed == Pointed(**{**Pointed().model_dump(), **expected}), name

    @pytest.mark.parametrize("recorded, request_kwargs", [
        (dict(source_excerpts=[2]), dict(excerpts=(("a.pdf", "p. 1"),))),  # the excerpt it cites is gone
        (dict(concept_ids=[TOPIC_B]), dict(concepts=("Sorting", "Heaps"))),  # the concept it names is gone
        (dict(section_ids=["S2"]), dict(sections=(("a.pdf", "p. 1"), ("c.pdf", "p. 9")))),  # the section is another file's
        (dict(concept_ids=[TOPIC_A]), dict(concepts=("Sorting", "Sorting"))),  # two concepts it cannot tell apart
    ])
    async def test_a_reference_that_cannot_be_moved_is_an_invalid_fixture(self, tmp_path, recorded, request_kwargs):
        with llm_slot("pointing", n=1):
            await _recorder(tmp_path, _Pointing(**recorded)).generate_structured(_pointing("first"), Pointed, purpose="warmup")
            with pytest.raises(LLMReplayInvalidError, match="does not fit this request"):
                await _replayer(tmp_path).generate_structured(_pointing("second", **request_kwargs), Pointed, purpose="warmup")
            inner = _Pointing(**recorded)
            await _recorder(tmp_path, inner).generate_structured(_pointing("second", **request_kwargs), Pointed, purpose="warmup")
        assert inner.calls == 1  # record mode asks again, and the recording that did not fit stays: it answers its own request
        assert len(list(tmp_path.rglob("*.json"))) == 2
        with llm_slot("pointing", n=1):
            assert await _replayer(tmp_path).generate_structured(_pointing("first"), Pointed, purpose="warmup") == Pointed(**recorded)

    @pytest.mark.parametrize("recorded, new, expected", [
        ("Beta", (("a.pdf", "p. 1", "Beta"), ("a.pdf", "p. 1", "Alpha")), [1]),  # the chunks of a page arrive the other way round
        ("Beta", (("a.pdf", "p. 1", "Beta"),), [1]),  # a chunk of the page went away
        # Nothing maps by place: where the cited text is gone the reference is unresolvable, whatever the count.
        ("Beta", (("a.pdf", "p. 1", "Alpha, fixed"), ("a.pdf", "p. 1", "Beta, fixed")), None),  # the text changed, the count did not
        ("Beta", (("a.pdf", "p. 1", "Beta, fixed"), ("a.pdf", "p. 1", "Alpha")), None),  # Review A (re-check 2): [X,Y] -> [Y',X]
        ("Beta", (("a.pdf", "p. 1", "Alpha, fixed"), ("a.pdf", "p. 1", "Beta, fixed"), ("a.pdf", "p. 1", "Gamma")), None),
    ])
    async def test_excerpts_of_one_page_are_told_apart_by_their_text(self, tmp_path, recorded, new, expected):
        first = (("a.pdf", "p. 1", "Alpha"), ("a.pdf", "p. 1", "Beta"))
        with llm_slot("pointing", n=1):
            await _recorder(tmp_path, _Pointing(source_excerpts=[2])).generate_structured(_pointing("first", excerpts=first), Pointed, purpose="warmup")
            replay = _replayer(tmp_path).generate_structured(_pointing("second", excerpts=new), Pointed, purpose="warmup")
            if expected is None:
                with pytest.raises(LLMReplayInvalidError, match="no longer has"):
                    await replay
            else:
                assert (await replay).source_excerpts == expected

    async def test_a_quote_must_be_in_the_excerpt_it_cites(self, tmp_path):
        """Review I1 (2026-12-05): a quote was only looked for in the whole request, so a citation moved onto the wrong
        excerpt passed."""
        first = (("a.pdf", "p. 1", "Alpha"), ("a.pdf", "p. 2", "Beta"))
        with llm_slot("pointing", n=1):
            inner = _Pointing(source_excerpts=[2], quote="Beta")
            await _recorder(tmp_path, inner).generate_structured(_pointing("first", excerpts=first), Cited, purpose="warmup")
            same = await _replayer(tmp_path).generate_structured(_pointing("second", excerpts=first[::-1]), Cited, purpose="warmup")
            assert same == Cited(quote="Beta", source_excerpts=[1])
            broken = _Pointing(source_excerpts=[2], quote="Alpha")  # recorded against a request whose excerpt 2 said so, then hand-edited
            await _recorder(tmp_path / "other", broken).generate_structured(_pointing("first", excerpts=first), Cited, purpose="warmup")
            with pytest.raises(LLMReplayInvalidError, match="not in the excerpt it cites"):
                await _replayer(tmp_path / "other").generate_structured(_pointing("second", excerpts=first[::-1]), Cited, purpose="warmup")

    async def test_an_extracted_claim_must_quote_the_chunk_it_cites(self, tmp_path):
        """Re-check 2 (A, sibling): a claim cites by `chunk_id`, which the quote check did not read."""

        class Claim(BaseModel):
            quote: str
            chunk_id: str

        def request(ids, reverse=False):
            chunks = [("Alpha text about heaps.", ids[0]), ("Beta text about stacks.", ids[1])]
            chunks = chunks[::-1] if reverse else chunks
            body = "\n".join(f'<excerpt chunk_id="{cid}" source="a.pdf" location="p. 1" section="s">\n{text}\n</excerpt>' for text, cid in chunks)
            return [LLMMessage(role="system", content="Extract."), LLMMessage(role="user", content=body)]

        with llm_slot("extract", n=1):
            await _recorder(tmp_path / "ok", _Pointing(quote="Beta text", chunk_id=TOPIC_B)).generate_structured(request([TOPIC_A, TOPIC_B]), Claim, purpose="warmup")
            await _recorder(tmp_path / "bad", _Pointing(quote="Alpha text", chunk_id=TOPIC_B)).generate_structured(request([TOPIC_A, TOPIC_B]), Claim, purpose="warmup")
            assert (await _replayer(tmp_path / "ok").generate_structured(request([NEW_A, NEW_B]), Claim, purpose="warmup")).chunk_id == NEW_B
            reordered = request([NEW_A, NEW_B], reverse=True)  # the same chunks in the other order
            assert (await _replayer(tmp_path / "ok").generate_structured(reordered, Claim, purpose="warmup")).chunk_id == NEW_B
            with pytest.raises(LLMReplayInvalidError, match="not in the excerpt it cites"):
                await _replayer(tmp_path / "bad").generate_structured(reordered, Claim, purpose="warmup")

    async def test_a_file_name_that_stands_for_two_files_maps_nothing(self, tmp_path):
        """Review I2 (2026-12-05): two `notes.pdf` swapped places and the answer followed the wrong one."""
        files = [("notes.pdf", "hash-one"), ("notes.pdf", "hash-two")]
        both = (("notes.pdf", "p. 3", "One"), ("notes.pdf", "p. 3", "Two"))
        with llm_slot("pointing", files=files_digest(files)):
            await _recorder(tmp_path, _Pointing(source_excerpts=[1])).generate_structured(_pointing("first", excerpts=both), Pointed, purpose="warmup")
            with pytest.raises(LLMReplayInvalidError, match="more than one file"):
                await _replayer(tmp_path).generate_structured(_pointing("second", excerpts=both[::-1]), Pointed, purpose="warmup")
        with llm_slot("pointing", files=files_digest(files[:1])):  # one file of that name: nothing to confuse
            await _recorder(tmp_path / "one", _Pointing(source_excerpts=[1])).generate_structured(_pointing("first", excerpts=both[:1]), Pointed, purpose="warmup")
            assert await _replayer(tmp_path / "one").generate_structured(_pointing("second", excerpts=both[:1], concepts=("Hashing", "Sorting")), Pointed, purpose="warmup")

    async def test_files_with_dates_in_their_names_keep_their_own_excerpts_when_they_arrive_the_other_way_round(self, tmp_path):
        """Review C (re-check 2): the dates in two file names were numbered by place, so a reorder swapped them."""
        first = (("notes 2026-09-01.pdf", "p. 1", "Week one."), ("notes 2026-09-08.pdf", "p. 1", "Week two."))
        with llm_slot("pointing", n=1):
            await _recorder(tmp_path, _Pointing(source_excerpts=[1])).generate_structured(_pointing("first", excerpts=first), Pointed, purpose="warmup")
            same = await _replayer(tmp_path).generate_structured(_pointing("second", excerpts=first[::-1]), Pointed, purpose="warmup")
            assert same.source_excerpts == [2]
            fixed = (("notes 2026-09-08.pdf", "p. 1", "Week two, fixed."), ("notes 2026-09-01.pdf", "p. 1", "Week one, fixed."))
            with pytest.raises(LLMReplayInvalidError):
                await _replayer(tmp_path).generate_structured(_pointing("second", excerpts=fixed), Pointed, purpose="warmup")

    async def test_a_date_in_an_answer_stays_the_date_recorded_and_must_be_in_the_new_request(self, tmp_path):
        """Review re-check 3: on a slot hit a date in the answer's text was filled by its number in the new request, so
        with the files the other way round the note named the other file."""
        first = (("notes 2026-09-01.pdf", "p. 1", "Week one."), ("notes 2026-09-08.pdf", "p. 1", "Week two."))
        with llm_slot("noting", n=1):
            await _recorder(tmp_path, _Pointing(note="Read notes 2026-09-01.pdf first", source_excerpts=[1])).generate_structured(
                _pointing("first", excerpts=first), Noted, purpose="warmup")
            replayed = await _replayer(tmp_path).generate_structured(_pointing("second", excerpts=first[::-1]), Noted, purpose="warmup")
            assert replayed == Noted(note="Read notes 2026-09-01.pdf first", source_excerpts=[2])
        with llm_slot("noting", n=2):  # a note with no excerpt to move: only its date ties it to a file
            await _recorder(tmp_path / "plain", _Pointing(note="Read notes 2026-09-01.pdf first")).generate_structured(
                _pointing("first", excerpts=first), Noted, purpose="warmup")
            other = (("notes 2026-09-08.pdf", "p. 1", "Week two."), ("notes 2026-09-15.pdf", "p. 1", "Week three."))
            with pytest.raises(LLMReplayInvalidError, match="date or email"):
                await _replayer(tmp_path / "plain").generate_structured(_pointing("second", excerpts=other), Noted, purpose="warmup")

    async def test_a_record_run_that_stored_beside_a_misfit_leaves_no_conflict_for_the_next_load(self, tmp_path):
        """Review B (re-check 2): the misfit kept its slot, so every load counted a conflict."""
        with llm_slot("pointing", n=1):
            await _recorder(tmp_path, _Pointing(source_excerpts=[2])).generate_structured(_pointing("first"), Pointed, purpose="warmup")
            await _recorder(tmp_path, _Pointing(source_excerpts=[1])).generate_structured(
                _pointing("second", excerpts=(("a.pdf", "p. 1", "Other."),)), Pointed, purpose="warmup")
            loaded = _replayer(tmp_path)
            assert loaded.conflicts == []
            assert (await loaded.generate_structured(_pointing("first"), Pointed, purpose="warmup")).source_excerpts == [2]  # its exact request

    async def test_a_misfit_in_a_folder_that_already_held_a_conflict_leaves_the_new_recording_alone_in_its_slot(self, tmp_path):
        """Review re-check 3 (B): only the slot's winner lost the slot, so the older loser came back as the next load's answer."""
        with llm_slot("pointing", n=1):
            await _recorder(tmp_path / "a", _Pointing(source_excerpts=[2])).generate_structured(_pointing("first"), Pointed, purpose="warmup")
            await _recorder(tmp_path / "b", _Pointing(source_excerpts=[1])).generate_structured(
                _pointing("first", excerpts=(("a.pdf", "p. 1"), ("b.pdf", "p. 5"), ("c.pdf", "p. 2"))), Pointed, purpose="warmup")
            shutil.copytree(tmp_path / "a", tmp_path / "both")
            shutil.copytree(tmp_path / "b", tmp_path / "both", dirs_exist_ok=True)
            assert len(_replayer(tmp_path / "both").conflicts) == 1
            new = _pointing("second", excerpts=(("d.pdf", "p. 4"),))  # neither recording fits it
            await _recorder(tmp_path / "both", _Pointing(source_excerpts=[1])).generate_structured(new, Pointed, purpose="warmup")
            loaded = _replayer(tmp_path / "both")
            assert loaded.conflicts == []
            moved = _pointing("second", excerpts=(("d.pdf", "p. 4"),), concepts=("Hashing", "Sorting"))  # other bytes, same slot
            assert (await loaded.generate_structured(moved, Pointed, purpose="warmup")).source_excerpts == [1]

    async def test_an_id_that_only_a_tool_result_names_follows_the_result(self, tmp_path):
        def turn(concept_id, system):
            result = {"type": "tool_result", "tool_use_id": "t1", "content": json.dumps({"concept_id": concept_id, "name": "Heaps"})}
            return dict(system=system, messages=[{"role": "user", "content": [result]}], tools=[])

        class Assessing(FakeModel):
            async def stream_turn(self, **request):
                concept_id = json.loads(request["messages"][0]["content"][0]["content"])["concept_id"]
                done = TurnDone(stop_reason="tool_use", content=[], usage=self._usage("voice"))
                yield TurnToolUse(id="t2", name="assess", input={"concept_id": concept_id})
                yield done

        with llm_slot("voice", n=1):
            _ = [e async for e in _recorder(tmp_path, Assessing()).stream_turn(**turn(TOPIC_A, "Coach rules."))]
            found = [e async for e in _replayer(tmp_path).stream_turn(**turn(NEW_A, "Coach rules, reworded."))]  # a slot hit
        assert found[0].input == {"concept_id": NEW_A}

    async def test_ids_listed_in_a_tool_result_map_by_what_each_one_is_not_by_place(self, tmp_path):
        """Review re-check 3: an id only a tool result names was anchored by the 40 characters before it, so two ids in a
        list that swapped places mapped by place."""
        def turn(listed, system):
            result = {"type": "tool_result", "tool_use_id": "t1", "content": json.dumps(listed)}
            return dict(system=system, messages=[{"role": "user", "content": [result]}], tools=[])

        class PicksFirst(FakeModel):
            async def stream_turn(self, **request):
                listed = json.loads(request["messages"][0]["content"][0]["content"])
                first = listed["concepts"][0]
                yield TurnToolUse(id="t2", name="assess", input={"concept_id": first["id"] if isinstance(first, dict) else first})
                yield TurnDone(stop_reason="tool_use", content=[], usage=self._usage("voice"))

        named = lambda a, b: {"concepts": [{"id": a, "name": "Heaps"}, {"id": b, "name": "Tries"}]}  # noqa: E731
        with llm_slot("voice", n=2):
            _ = [e async for e in _recorder(tmp_path, PicksFirst()).stream_turn(**turn(named(TOPIC_A, TOPIC_B), "Coach rules."))]
            swapped = {"concepts": named(NEW_A, NEW_B)["concepts"][::-1]}  # Heaps is now second
            found = [e async for e in _replayer(tmp_path).stream_turn(**turn(swapped, "Coach rules, reworded."))]
        assert found[0].input == {"concept_id": NEW_A}
        with llm_slot("voice", n=3):  # bare ids: nothing tells them apart but their place, so nothing maps
            _ = [e async for e in _recorder(tmp_path, PicksFirst()).stream_turn(**turn({"concepts": [TOPIC_A, TOPIC_B]}, "Coach rules."))]
            with pytest.raises(LLMReplayInvalidError):
                _ = [e async for e in _replayer(tmp_path).stream_turn(**turn({"concepts": [NEW_B, NEW_A]}, "Coach rules, reworded."))]

    async def test_a_recording_that_no_longer_fits_its_schema_is_invalid_and_made_again_in_record_mode(self, tmp_path):
        await _recorder(tmp_path).generate_structured(_messages(TOPIC_A, TOPIC_B), Linked, purpose="concepts")
        (path,) = tmp_path.rglob("*.json")
        data = json.loads(path.read_text())
        del data["response"]["result"]["reason"]
        path.write_text(json.dumps(data))
        with pytest.raises(LLMReplayInvalidError, match="does not fit this request"):
            await _replayer(tmp_path).generate_structured(_messages(NEW_A, NEW_B), Linked, purpose="concepts")
        inner = FakeModel()
        await _recorder(tmp_path, inner).generate_structured(_messages(NEW_A, NEW_B), Linked, purpose="concepts")
        assert inner.calls == 1

    async def test_a_replayed_stream_event_that_fails_validation_is_an_llm_error(self, tmp_path):
        recorder = _recorder(tmp_path)
        _ = [e async for e in recorder.stream_turn(system="Coach.", messages=[], tools=[])]
        (path,) = tmp_path.rglob("*.json")
        data = json.loads(path.read_text())
        data["response"]["events"][0] = {"type": "text"}
        path.write_text(json.dumps(data))
        with pytest.raises(LLMReplayInvalidError):
            _ = [e async for e in _replayer(tmp_path).stream_turn(system="Coach.", messages=[], tools=[])]


class _StoppingModel(FakeModel):
    """A voice stream that takes its slot the way every provider does (call_limit marks the request sent) and reports
    usage as it goes."""

    async def stream_turn(self, *, system, messages, tools, max_tokens=800, purpose="voice") -> AsyncIterator[Any]:
        self.calls += 1
        async with call_limit():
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

    def sent(self):
        self.was_sent = True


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
        assert [u.input_tokens for u in sink.partials] == [100] and sink.added == sink.partials

    async def test_a_stopped_recording_costs_every_attempt_the_call_made(self, tmp_path):
        """Review of PR #135: the cost of a recording run left out the models that declined before one answered."""
        model = _StoppingModel()
        declined = LLMUsage(model="claude-opus-5-5", input_tokens=1_000_000)
        model._usage = lambda purpose: LLMUsage(model="claude-opus-4-8", input_tokens=1_000_000, declined=[declined])
        stream = self._turn(_recorder(tmp_path, model))
        await stream.__anext__()
        await stream.aclose()
        cost = recording_cost(tmp_path)
        assert (cost["calls"], cost["attempts"], cost["cost_usd"]) == (1, 2, pytest.approx(4 + 5))

    async def test_a_consumer_that_stops_itself_at_the_same_point_sees_no_error(self, tmp_path):
        await self._record_stopped(tmp_path)
        replayed = self._turn(_replayer(tmp_path))
        await replayed.__anext__()
        await replayed.aclose()

    async def test_a_finished_stream_is_kept_without_a_stopped_marker(self, tmp_path):
        """The record pass of the tutor stream: recording's own usage sink had no sent(), so every streamed call crashed
        when its slot marked the request sent. The billing sink outside still learns the request went out."""
        sink = _Sink()
        with billing_sink(sink):
            _ = [e async for e in self._turn(_recorder(tmp_path, _StoppingModel()))]
        assert sink.was_sent
        replayed = [e async for e in self._turn(_replayer(tmp_path))]
        assert [e.type for e in replayed] == ["text", "text", "done"]


    @pytest.mark.parametrize("stop", ["closed", "cancelled while waiting elsewhere"])
    async def test_in_record_mode_a_stopped_stream_is_made_again_for_the_current_consumer(self, tmp_path, stop):
        """Review re-check 3 (E): a consumer cancelled while it waits on something else leaves its stream to be closed
        by the collector from another task, which read as a stream its consumer closed; and a closed one replayed in
        record mode failed a consumer that read on. However it stopped, record mode makes the call again."""
        if stop == "closed":
            await self._record_stopped(tmp_path)
        else:
            started, stream = asyncio.Event(), self._turn(_recorder(tmp_path, _StoppingModel()))

            async def consume():
                await stream.__anext__()
                started.set()
                await asyncio.sleep(10)  # waiting on something else, the way a response waits on its send

            task = asyncio.ensure_future(consume())
            await started.wait()
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            del stream
            gc.collect()
            for _ in range(10):  # the collector's close runs as its own task, a layer at a time
                await asyncio.sleep(0)
        assert ['"stopped"' in path.read_text() for path in tmp_path.rglob("*.json")] == [True]
        model = _StoppingModel()
        assert [e.type async for e in self._turn(_recorder(tmp_path, model))] == ["text", "text", "done"]
        assert model.calls == 1
        assert [e.type async for e in self._turn(_replayer(tmp_path))] == ["text", "text", "done"]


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
