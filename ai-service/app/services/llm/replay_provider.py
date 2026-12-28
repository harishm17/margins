"""Record a real run's model calls once, then replay them for free (LLM_PROVIDER=replay).

The workflow suite (frontend/tests/workflows) drives the whole app through a browser. Its first run
records every model call against the real API; later runs replay the recordings, so the suite can
run as often as needed without spending.

A call is found in two steps, and only two. Nothing else stands in for a recording.

1. Exactly: the request with its volatile parts taken out (volatile.py). Ids, emails and dates become numbered
   placeholders in order of first appearance (`⟨id1⟩`, `⟨email1⟩`, `⟨date1⟩`), so a fresh user with new ids still
   matches. Answers are stored with the same placeholders and filled with the new request's values on replay, so an
   answer that names a topic id names the new topic.
2. By slot. The call site says what the call is about (llm/slot.py: a task and the identity of what the answer depends
   on, such as the topic, the byte hashes of the files behind the excerpts, the count asked, the student's words). A
   recording that states the same slot, for the same method, purpose and schema, is the answer even when the request's
   bytes changed (a fixed text extraction, files in another order).

   The answer points at things by position (`⟨id3⟩` is the third id of the request, `2` the second excerpt, `S4` the
   fourth outline section), and the new request may list the same things in another order. So a slot hit is never
   replayed as it was recorded: every reference in it is turned into an anchor (what it labels, read from the
   recorded request), the anchor is found in the new request, and the reference is replaced by the new request's
   own (llm/anchors.py). A reference whose anchor the recorded request does not describe, that the new request no
   longer has, or that is shared by two things in either request cannot be mapped: the recording is an invalid
   fixture (LLMReplayInvalidError, a kind of miss), never replayed. So is every slot hit whose slot says that a file
   name stands for more than one file (`files_digest` ends with CLASH): requests carry names, not hashes, so no
   excerpt or section can be told apart by file. Then every id the answer names must be one the request names, and
   every quote it holds must be found in the text it quotes: in the excerpt it cites when it cites one (any object
   with a quote and `source_excerpts` or an `index`), in the request otherwise. An exact hit is replayed as recorded.

   A reference resolves by content alone: nothing maps by the place it sits (three reviews found a wrong replay in each
   such place), and two references of one answer that land on the same new thing are refused. Anchors are read in the
   request's real dates and emails, so a file name with a date in it is that name. A date or email in an answer is not a
   reference (an answer points at things by id, number and key): on a slot hit it is the value recorded, and the
   recording does not fit unless the new request holds that value too. Filled by its number it could name another
   file's date once the files come in another order, and no quote check would see it.

   The reference classes (every response schema of llm/schemas.py and every request builder was read for this list;
   tests/test_prompt_contract.py fails when one is added without an anchor), and the anchor of each:

   - id: a concept id, a claim id, a chunk id (`⟨idN⟩`; the claim ids of a gap and of a recall grading, the chunk
     ids of an extraction and of a cited answer's `chunk:<id>`, an id only a voice tool result names). A concept: its
     name and its topic's name. A chunk: its file name, page label, section heading and a digest of its text. A claim:
     its concept's name and a digest of its text. A concept listed by its id alone (the grader's `<concepts>`): its
     place in that list, which the call's slot fixes (it states the names in that order). An id only a tool result
     names: a digest of that result with its ids taken out, the key path it sits at (no list places) and the plain
     values beside it; two ids that sit alike are refused.
   - excerpt: a number in `source_excerpts`, a support citation's `index`. Anchor as a chunk; an excerpt shown without a
     source is its text digest.
   - item: the `id` of a support-check verdict. Its question text.
   - objective: `objective_indexes`, `objective_index`. A digest of the objective's text.
   - section: a plan's `section_ids` (`S3`). The outline line's file name, page label and heading.
   - unit_key, topic_key: the existing unit (`U2`) or topic (`E4`) a plan adds to, and the exam topics (`T3`) a
     question tests. The unit title, or the topic name.
   - exam: the exam file number of an exam question. The file name.
   - unit_number: the unit numbers of an ordering. The unit's listed title.

   A slot is one recording, chosen by one rule wherever it is chosen (at load, and when a recording is made): of the
   recordings that state it, the one whose path sorts first answers it. The others are logged (`replay slot conflict`,
   counted by scripts/workflows.sh) and still serve their own exact requests. A stream that was stopped is its own
   recording (it holds a `stopped` marker); tell calls apart with an `attempt` in the slot.

A call with neither is a miss (LLMReplayMissError, LLM_REPLAY_MISS=error): it is not served by a recording that
looks similar. With LLM_REPLAY_MISS=record it calls the real model and stores the answer with its slot. A recording
found by its exact key that is an invalid fixture, or no longer fits the schema or the event types, is dropped from the
folder and made again. A recording found by slot that does not fit this request stays (it is still the exact answer of
its own request), but loses the slot (on disk too), and the call is recorded with the slot in its place: the slot has one
recording, no conflict; any other recording that states the slot loses it as well. A stream that was stopped is
replayed as stopped only when no model can be called; record mode makes the call again. Whether its consumer stopped it
or went away cannot be told from the stream: a consumer cancelled while it waits on something else leaves the stream to
be closed later, from another task.

- A request is recorded once. Every repeat replays that answer, in this run and later ones: each workflow signs up
  a fresh user and builds the same course, and the recording run pays for it once. (A regenerate whose prompt is
  unchanged therefore shows the same content on replay.)
- Recordings made under an older volatile-token rule are re-keyed as they are read (never rewritten on disk): see
  `volatile.renumbered`.
- Seeding (LLM_REPLAY_WRITE_SLOTS): a replay run writes each recording it served, with the slot of the call that
  served it (never the slot it was recorded with, so a changed slot definition is refreshed), into a new folder, with
  no model call. A slot served by two different recordings is written once and listed in `_conflicts.jsonl` there; a
  later run reads that list and what is already written, so it neither forgets a conflict nor lists it twice.
- Replayed calls report the recorded token usage, so the allowance and the cost ledger behave as they
  did when recorded.
- Failed calls are not recorded.
- LLM_FAULT_FILE stages a provider outage (staged_fault.py): every call fails with the staged error
  before any lookup. Nothing is recorded or counted meanwhile.

Recordings hold the course's text, so they live outside the repository (LLM_CASSETTE_DIR). Refused in
production.
"""
from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import os
import re
import tempfile
from pathlib import Path
from typing import Any, AsyncGenerator, Callable, Dict, List, Optional, Tuple, Type

from pydantic import BaseModel, ValidationError

from app.services.llm.anchors import Anchors, Unmappable, anchors_of, remap, strings_of, tags_of
from app.services.llm.base import (
    AnswerCitation,
    AnswerDone,
    AnswerEvent,
    AnswerReset,
    AnswerText,
    Excerpt,
    LLMError,
    LLMMessage,
    LLMNotConfiguredError,
    LLMProvider,
    LLMResponse,
    LLMUsage,
    SchemaT,
    TurnDone,
    TurnEvent,
    TurnText,
    TurnToolUse,
)
from app.services.llm.models import resolve_model
from app.services.llm.slot import current_slot, names_clash, slot_key
from app.services.llm.staged_fault import staged_fault
from app.services.llm.usage import billing_sink, current_sink, note_partial_usage, record_usage, track_llm_usage
from app.services.llm.volatile import PLACEHOLDER, filled, normalise, renumbered, with_placeholders

logger = logging.getLogger(__name__)

_ANSWER_EVENTS: Dict[str, Type[BaseModel]] = {"text": AnswerText, "citation": AnswerCitation, "reset": AnswerReset, "done": AnswerDone}
_TURN_EVENTS: Dict[str, Type[BaseModel]] = {"text": TurnText, "tool_use": TurnToolUse, "done": TurnDone}


class LLMReplayMissError(LLMError):
    """No recording for this request. Not retried: the same request misses again."""

    code = "LLM_REPLAY_MISS"
    retryable = False


class LLMReplayInvalidError(LLMReplayMissError):
    """A recording was found for the call, but its answer does not fit this request (it points at something the request
    does not have, quotes text it does not hold, or no longer fits the schema). The recording is stale: record that
    call again."""

    code = "LLM_REPLAY_INVALID"


class LLMReplayStoppedError(LLMError):
    """A replayed stream was read past the point where its recording was stopped (the original consumer stopped it
    there). Never a normal finish: a consumer that reads on is told the stream did not finish."""

    code = "LLM_REPLAY_STOPPED"
    retryable = False


class _Request:
    """One call, normalised: its key, its placeholder values and its slot."""

    def __init__(self, method: str, purpose: str, schema: str, body: Dict[str, Any]):
        self.method, self.purpose, self.schema = method, purpose, schema
        raw = json.dumps(body, sort_keys=True, ensure_ascii=False)
        self.text, self.values = normalise(raw)
        self.key = hashlib.sha256(f"{method}\n{purpose}\n{schema}\n{self.text}".encode()).hexdigest()
        # What the call site said the call is about (llm/slot.py); None for a call that said nothing.
        self.slot = current_slot()
        self.slot_key = slot_key(self.slot) if self.slot else None
        self._anchors: Optional[Anchors] = None

    @property
    def anchors(self) -> Anchors:
        if self._anchors is None:
            self._anchors = anchors_of(self.text, self.values)
        return self._anchors

    @property
    def group(self) -> Tuple[str, str, str]:
        return (self.method, self.purpose, self.schema)

    @property
    def logical(self) -> Optional[Tuple[str, str, str, str]]:
        """The logical key: the call's method, purpose and schema with its slot. None when it has no slot."""
        return (*self.group, self.slot_key) if self.slot_key else None

    def describe(self) -> str:
        what = f"{self.method} purpose={self.purpose}"
        what = f"{what} schema={self.schema}" if self.schema else what
        return f"{what} slot={self.slot_key}" if self.slot_key else f"{what} (no slot)"


class _Entry:
    """One recording. A recording made under an older volatile-token rule is re-keyed as it is read (never on disk):
    see `volatile.renumbered`."""

    def __init__(self, path: Path, data: Dict[str, Any]):
        self.path = path
        recorded = data.get("recorded_values") or {}
        text, values, moved = renumbered(data["request"], recorded)
        if text != data["request"] or values != recorded:
            answer = json.dumps(data["response"], ensure_ascii=False)
            schema = data.get("schema") or ""
            key = hashlib.sha256(f"{data['method']}\n{data['purpose']}\n{schema}\n{text}".encode()).hexdigest()
            data = {
                **data, "key": key, "request": text, "recorded_values": values,
                "response": json.loads(PLACEHOLDER.sub(lambda m: moved.get(m.group(0), m.group(0)), answer)),
            }
        self.data = data
        self._anchors: Optional[Anchors] = None

    @property
    def anchors(self) -> Anchors:
        if self._anchors is None:
            self._anchors = anchors_of(self.data["request"], self.data.get("recorded_values"))
        return self._anchors

    @property
    def group(self) -> Tuple[str, str, str]:
        return (self.data["method"], self.data["purpose"], self.data.get("schema") or "")

    @property
    def logical(self) -> Optional[Tuple[str, str, str, str]]:
        slot = self.data.get("slot")
        return (*self.group, slot_key(slot)) if slot else None

    @property
    def payload(self) -> Any:
        answer = self.data["response"]
        return answer["result"] if "result" in answer else answer["events"]


class ReplayProvider(LLMProvider):
    def __init__(
        self,
        cassette_dir: Path | str,
        *,
        on_miss: str = "error",
        inner: Optional[LLMProvider] = None,
        fault_file: Optional[str] = None,
        write_slots: Optional[Path | str] = None,
    ):
        if on_miss not in ("error", "record"):
            raise LLMNotConfiguredError(f"LLM_REPLAY_MISS must be error or record, not {on_miss!r}")
        if on_miss == "record" and inner is None:
            raise LLMNotConfiguredError("LLM_REPLAY_MISS=record needs the real model (ANTHROPIC_API_KEY)")
        self.dir = Path(cassette_dir)
        self.on_miss = on_miss
        self.inner = inner
        self.fault_file = fault_file or None
        # Seeding mode (module docstring): every recording served is also written here with the call's slot.
        self.write_slots = Path(write_slots) if write_slots else None
        if self.write_slots is not None and (on_miss == "record" or self.write_slots.resolve() == self.dir.resolve()):
            raise LLMNotConfiguredError("LLM_REPLAY_WRITE_SLOTS needs LLM_REPLAY_MISS=error and a folder other than LLM_CASSETTE_DIR")
        self._entries: Dict[str, _Entry] = {}
        self._by_slot: Dict[Tuple[str, str, str, str], _Entry] = {}
        self._seeded: Dict[Tuple[str, str, str, str], str] = {}
        self._listed: set = set()
        # Slots that two recordings of the folder state (the first is kept): what the report counts.
        self.conflicts: List[str] = []
        self._load()
        if self.write_slots is not None:
            self._read_seeded()

    def _load(self) -> None:
        if not self.dir.exists():
            return
        for path in sorted(self.dir.rglob("*.json")):
            try:
                data = json.loads(path.read_text())
                data["key"]  # noqa: B018 - a recording without its key is unreadable
                entry = _Entry(path, data)
            except (OSError, ValueError, KeyError):
                logger.warning("replay: skipped unreadable recording %s", path)
                continue
            self._entries[entry.data["key"]] = entry
            self._claim_slot(entry)
        logger.info(
            "replay: %d recordings loaded from %s, %d with a slot, %d slot conflicts (on miss: %s)",
            len(self._entries), self.dir, len(self._by_slot), len(self.conflicts), self.on_miss,
        )

    def _claim_slot(self, entry: _Entry) -> None:
        """Make the recording the answer of its slot, by the one winner rule (module docstring): of the recordings that
        state a slot, the one whose path sorts first answers it, at load and after a recording is made alike. The others
        still answer their exact requests; each pair is logged and counted as a conflict."""
        logical = entry.logical
        if logical is None:
            return
        twin = self._by_slot.get(logical)
        if twin is None or twin is entry:
            self._by_slot[logical] = entry
            return
        keep = twin if str(twin.path) <= str(entry.path) else entry
        self._by_slot[logical] = keep
        message = (
            f"replay slot conflict: {logical[3]} for {logical[0]} purpose={logical[1]} is stated by {twin.path.name} "
            f"and {entry.path.name}; keeping {keep.path.name}"
        )
        self.conflicts.append(message)
        logger.warning("%s", message)

    def _read_seeded(self) -> None:
        """What an earlier seeding run already wrote into the new folder, so this run adds to it and neither forgets a
        conflict nor lists it twice."""
        assert self.write_slots is not None
        for path in sorted(self.write_slots.rglob("*.json")):
            with contextlib.suppress(OSError, ValueError, KeyError):
                data = json.loads(path.read_text())
                if data.get("slot"):
                    self._seeded.setdefault((data["method"], data["purpose"], data.get("schema") or "", slot_key(data["slot"])), data["key"])
        listed = self.write_slots / "_conflicts.jsonl"
        if listed.exists():
            for line in listed.read_text().splitlines():
                with contextlib.suppress(ValueError, KeyError):
                    found = json.loads(line)
                    self._listed.add((found["method"], found["purpose"], found.get("schema") or "", slot_key(found["slot"])))

    def model_for(self, purpose: str) -> Optional[str]:
        return resolve_model(purpose).model

    def _real_model(self) -> LLMProvider:
        # Only reached in record mode, which always has the real model; replay raises a miss first.
        if self.inner is None:
            raise LLMReplayMissError("No recording, and LLM_REPLAY_MISS=error does not call the model")
        return self.inner

    # -- lookup and storage -------------------------------------------------------------------

    def _find(self, request: _Request, parse: Callable[[Any], Any]) -> Optional[Tuple[_Entry, Dict[str, Any], Any]]:
        """The recording to replay, its answer, and the answer as the caller wants it (`parse` of the decoded payload);
        or None when the real model must be called (record mode)."""
        fault = staged_fault(self.fault_file)
        if fault is not None:
            logger.info("replay fault %s: %s", request.describe(), fault.code)
            raise fault
        if request.slot is None:
            logger.warning("replay unslotted %s key=%s", request.describe(), request.key[:12])
        entry, by_slot = self._entries.get(request.key), False
        if entry is None and request.logical:
            entry, by_slot = self._by_slot.get(request.logical), True
        if entry is not None:
            try:
                parsed = self._replayable(request, entry, parse, by_slot)
            except LLMReplayInvalidError as invalid:
                # Logged here as well, as a miss is: a job that fails on it logs only the error's code.
                logger.warning("replay invalid fixture: %s", invalid)
                if self.on_miss != "record":
                    raise
                if not by_slot:
                    self._drop(entry)  # stale for its own request: the call is made again and its answer takes the place
                else:
                    # A slot hit that does not fit is still the exact answer of its own request: it stays, without the
                    # slot, and the call is recorded with it (so the slot has one recording and no conflict).
                    self._unslot(entry)
            else:
                logger.info("replay %s %s key=%s -> %s", "slot hit" if by_slot else "hit", request.describe(), request.key[:12], entry.path.name)
                self._seed(request, entry)
                return entry, entry.data["response"], parsed
        if self.on_miss == "record":
            return None
        of_this_call = sum(1 for other in self._entries.values() if other.group == request.group)
        detail = f"; {of_this_call} recordings of this call exist, none states this slot" if request.slot and of_this_call else ""
        message = f"No recording for {request.describe()} (key {request.key[:12]}{detail})"
        # Logged here as well: a job that fails on it logs only the error's code.
        logger.warning("replay miss: %s", message)
        raise LLMReplayMissError(message)

    def _replayable(self, request: _Request, entry: _Entry, parse: Callable[[Any], Any], by_slot: bool) -> Any:
        """The recorded answer for this request, parsed. An exact hit is the answer as recorded; a slot hit has every
        reference moved onto this request first (module docstring) and must still be an answer to it. Raises
        LLMReplayInvalidError naming the slot and the reason."""
        problem: Optional[str] = None
        answer: Any = entry.payload
        stopped = entry.data["response"].get("stopped")
        if self.on_miss == "record" and stopped is not None:
            # Nothing says whether this consumer stops at the same place (module docstring): the call is made again.
            problem = "it is the recording of a stream that was stopped"
        elif by_slot and (names_clash(request.slot) or names_clash(entry.data.get("slot"))):
            problem = "a file name in the request stands for more than one file, so no excerpt or section can be told apart by file"
        elif by_slot:
            try:
                answer = remap(answer, entry.anchors, request.anchors)
            except Unmappable as moved:
                problem = str(moved)
        if problem is None and by_slot:
            answer, problem = _recorded_values_kept(answer, entry.data["recorded_values"], request.values)
        if problem is None:
            answer = json.loads(filled(json.dumps(answer, ensure_ascii=False), request.values, entry.data["recorded_values"]))
            problem = _answer_problem(request, answer) if by_slot else None
        if problem is None:
            try:
                return parse(answer)
            except (ValidationError, KeyError, TypeError) as exc:
                problem = f"it no longer fits the expected shape ({type(exc).__name__})"
        raise LLMReplayInvalidError(f"Recording {entry.path.name} for {request.describe()} does not fit this request: {problem}")

    def _drop(self, entry: _Entry) -> None:
        """Remove a stale recording: from the index and from disk."""
        self._entries.pop(entry.data["key"], None)
        if entry.logical is not None and self._by_slot.get(entry.logical) is entry:
            del self._by_slot[entry.logical]
            for other in sorted(self._entries.values(), key=lambda e: str(e.path)):
                if other.logical == entry.logical:
                    self._by_slot[entry.logical] = other
                    break
        entry.path.unlink(missing_ok=True)

    def _unslot(self, entry: _Entry) -> None:
        """Take the slot off a recording, and off every other recording that states it (a conflict the folder already
        held), on disk and in the index, so the call recorded next is the slot's one recording. What is on disk is read
        again, so a recording read under an older volatile-token rule is not rewritten in its new keys."""
        logical = entry.logical
        if logical is not None:
            self._by_slot.pop(logical, None)
        for other in [entry] if logical is None else [e for e in self._entries.values() if e.logical == logical]:
            with contextlib.suppress(OSError, ValueError):
                stored = json.loads(other.path.read_text())
                stored.pop("slot", None)
                self._write_entry(other.path, stored)
            other.data.pop("slot", None)

    def _seed(self, request: _Request, entry: _Entry) -> None:
        """In seeding mode (LLM_REPLAY_WRITE_SLOTS) the recording that served the call is also written to the new
        folder with the call's slot, which is how recordings made before slots
        get theirs without a paid call; always the call's current slot, never the one a recording was made with, so a changed slot
        definition is refreshed by seeding. A slot that two different recordings served is not written twice: it is listed
        in `_conflicts.jsonl` there, once, for a person to decide (a regenerate, or a call that needs an `attempt`)."""
        if self.write_slots is None:
            return
        slot = request.slot
        if not slot:
            return
        logical = (*request.group, slot_key(slot))
        served = entry.data["key"]
        first = self._seeded.setdefault(logical, served)
        if first != served:
            if logical in self._listed:
                return
            self._listed.add(logical)
            line = {
                "method": request.method, "schema": request.schema, "slot": slot, "purpose": request.purpose,
                "kept": first, "also_served_by": served, "file": entry.path.name,
            }
            self.write_slots.mkdir(parents=True, exist_ok=True)
            with open(self.write_slots / "_conflicts.jsonl", "a") as handle:
                handle.write(json.dumps(line, ensure_ascii=False) + "\n")
            logger.warning("replay seed conflict %s: served by %s and %s", request.describe(), first[:12], served[:12])
            return
        digest = hashlib.sha256("\n".join(logical).encode()).hexdigest()[:24]
        path = self.write_slots / request.method / (request.purpose or "none") / f"{digest}.json"
        if not path.exists():
            self._write_entry(path, {**entry.data, "slot": slot})

    @staticmethod
    def _write_entry(path: Path, data: Dict[str, Any]) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=path.parent, suffix=".tmp")
        with os.fdopen(fd, "w") as handle:
            json.dump(data, handle, ensure_ascii=False, indent=1)
        os.replace(tmp, path)

    def _store(self, request: _Request, answer: Dict[str, Any]) -> None:
        path = self.dir / request.method / (request.purpose or "none") / f"{request.key[:24]}.json"
        entry = _Entry(path, {
            "key": request.key,
            "method": request.method,
            "purpose": request.purpose,
            "schema": request.schema,
            **({"slot": request.slot} if request.slot else {}),
            "request": request.text,
            "recorded_values": request.values,
            "response": answer,
        })
        self._entries[request.key] = entry
        self._claim_slot(entry)
        self._write_entry(path, entry.data)
        logger.info("replay recorded %s key=%s", request.describe(), request.key[:12])

    @staticmethod
    def _encode(request: _Request, value: Any) -> Any:
        return json.loads(with_placeholders(json.dumps(value, ensure_ascii=False), request.values))

    @staticmethod
    def _replay_usage(usages: List[Dict[str, Any]]) -> None:
        for usage in usages:
            record_usage(LLMUsage.model_validate(usage))

    # -- the provider interface ------------------------------------------------------------------

    @staticmethod
    def _message_body(messages: List[LLMMessage]) -> Dict[str, Any]:
        # A picture is keyed by its digest, so a cassette never holds image bytes. A call with no pictures has the
        # same body as before.
        return {
            "messages": [
                {"role": m.role, "content": m.content, **({"images": [hashlib.sha256(i.data).hexdigest() for i in m.images]} if m.images else {})}
                for m in messages
            ]
        }

    async def generate_text(self, messages: List[LLMMessage], *, purpose: str, max_tokens: int = 16000) -> LLMResponse:
        request = _Request("text", purpose, "", self._message_body(messages))
        found = self._find(request, LLMResponse.model_validate)
        if found is not None:
            _, answer, response = found
            self._replay_usage(answer["usage"])
            return response
        with track_llm_usage() as usages:
            response = await self._real_model().generate_text(messages, purpose=purpose, max_tokens=max_tokens)
        for usage in usages:
            record_usage(usage, bill=False)  # the real call already billed it
        self._store(request, {"result": self._encode(request, response.model_dump(mode="json")), "usage": [u.model_dump() for u in usages]})
        return response

    async def generate_structured(
        self, messages: List[LLMMessage], schema: Type[SchemaT], *, purpose: str, max_tokens: int = 16000
    ) -> SchemaT:
        request = _Request("structured", purpose, schema.__name__, self._message_body(messages))
        found = self._find(request, schema.model_validate)
        if found is not None:
            _, answer, result = found
            self._replay_usage(answer["usage"])
            return result
        with track_llm_usage() as usages:
            result = await self._real_model().generate_structured(messages, schema, purpose=purpose, max_tokens=max_tokens)
        for usage in usages:
            record_usage(usage, bill=False)  # the real call already billed it
        self._store(request, {"result": self._encode(request, result.model_dump(mode="json")), "usage": [u.model_dump() for u in usages]})
        return result

    async def stream_cited_answer(
        self,
        *,
        system: str,
        history: List[LLMMessage],
        question: str,
        excerpts: List[Excerpt],
        max_tokens: int = 4000,
        purpose: str = "chat",
        cache_system: bool = False,
    ) -> AsyncGenerator[AnswerEvent, None]:
        body = {
            "system": system,
            "history": [{"role": m.role, "content": m.content} for m in history],
            "question": question,
            "excerpts": [e.model_dump() for e in excerpts],
        }
        request = _Request("cited_answer", purpose, "", body)
        found = self._find(request, _events_of(_ANSWER_EVENTS))
        if found is not None:
            async with contextlib.aclosing(self._replay_stream(request, *found, AnswerDone)) as replayed:
                async for event in replayed:
                    yield event
            return
        real = self._real_model().stream_cited_answer(
            system=system, history=history, question=question, excerpts=excerpts, max_tokens=max_tokens, purpose=purpose,
            cache_system=cache_system,
        )
        # aclosing: a consumer closing this stream must reach the recorder at once, not when it is collected.
        async with contextlib.aclosing(self._record_stream(request, real)) as events:
            async for event in events:
                yield event

    async def stream_turn(
        self,
        *,
        system: str,
        messages: List[Dict[str, Any]],
        tools: List[Dict[str, Any]],
        max_tokens: int = 800,
        purpose: str = "voice",
    ) -> AsyncGenerator[TurnEvent, None]:
        body = {"system": system, "messages": messages, "tools": sorted(t.get("name", "") for t in tools)}
        request = _Request("turn", purpose, "", body)
        found = self._find(request, _events_of(_TURN_EVENTS))
        if found is not None:
            async with contextlib.aclosing(self._replay_stream(request, *found, TurnDone)) as replayed:
                async for event in replayed:
                    yield event
            return
        real = self._real_model().stream_turn(system=system, messages=messages, tools=tools, max_tokens=max_tokens, purpose=purpose)
        # aclosing: a consumer closing this stream must reach the recorder at once, not when it is collected.
        async with contextlib.aclosing(self._record_stream(request, real)) as events:
            async for event in events:
                yield event

    async def _replay_stream(
        self, request: _Request, entry: _Entry, answer: Dict[str, Any], events: List[Any], done_type: type
    ) -> AsyncGenerator[Any, None]:
        """The recorded events of a stream (already checked against the event types, so a stale one failed before the
        first event went out). A recording of a stream that was stopped (see `_record_stream`) gives the events the
        consumer got and then raises LLMReplayStoppedError when asked for more: a consumer that stopped there before
        stops there again, and one that reads on is told so, never given a finish that did not happen. Record mode never
        replays one (see `_replayable`)."""
        stopped = answer.get("stopped")
        # What the original reported before it was stopped, reported the way it was then: before the first event, and as
        # the call's usage however this stream ends. A call that reported nothing is billed as one that was cut off
        # (billing.py), the same as it was then.
        reported = LLMUsage.model_validate(stopped["partial_usage"]) if stopped and stopped.get("partial_usage") else None
        if reported is not None:
            note_partial_usage(reported)
        try:
            for event in events:
                if isinstance(event, done_type):
                    record_usage(event.usage)
                yield event
            if stopped is not None:
                raise LLMReplayStoppedError(
                    f"The recording of {request.describe()} was stopped after {stopped['after_events']} events (last: {stopped.get('last_event')})"
                )
        finally:
            if reported is not None:
                record_usage(reported)

    async def _record_stream(self, request: _Request, real: AsyncGenerator[Any, None]) -> AsyncGenerator[Any, None]:
        """Pass the real model's stream through and keep it. A stream that ends is kept as a finished one. A stream its
        consumer stops (a closed generator, a cancelled task: the tutor stopping on a leak, a browser that went away, a
        voice turn the student cut in on) is kept with a `stopped` marker holding where it stopped and the usage the
        model had reported by then, so replay does not turn it into a finish."""
        events: List[Dict[str, Any]] = []
        capture = _Capture()
        stream = real.__aiter__()
        try:
            while True:
                capture.outer = current_sink()
                with billing_sink(capture):
                    try:
                        event = await stream.__anext__()
                    except StopAsyncIteration:
                        break
                events.append(event.model_dump(mode="json"))
                yield event
            self._store(request, {"events": self._encode(request, events)})
        except (asyncio.CancelledError, GeneratorExit):
            seen = capture.seen
            marker = {
                "after_events": len(events),
                "last_event": events[-1]["type"] if events else None,
                "partial_usage": seen.model_dump() if seen is not None else None,
            }
            self._store(request, {"events": self._encode(request, events), "stopped": marker})
            raise
        finally:
            with contextlib.suppress(Exception):
                await stream.aclose()  # type: ignore[attr-defined]


def _events_of(kinds: Dict[str, Type[BaseModel]]) -> Callable[[Any], List[Any]]:
    """The parser of a recorded stream: every event checked against its type, all of them before the first is sent."""

    def parse(raw_events: Any) -> List[Any]:
        return [kinds[raw["type"]].model_validate(raw) for raw in raw_events]

    return parse


class _Capture:
    """A usage sink that remembers what a stream reported and passes it on to the sink that was there."""

    def __init__(self) -> None:
        self.outer: Optional[Any] = None
        self.seen: Optional[LLMUsage] = None

    def add(self, usage: LLMUsage) -> None:
        self.seen = usage
        if self.outer is not None:
            self.outer.add(usage)

    def partial(self, usage: LLMUsage) -> None:
        self.seen = usage
        if self.outer is not None:
            self.outer.partial(usage)

    def sent(self) -> None:
        if self.outer is not None:
            self.outer.sent()


_QUOTES = {"quote", "evidence_quote", "student_quote", "cited_text"}
_UUID = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.IGNORECASE)


def _recorded_values_kept(answer: Any, recorded: Dict[str, str], current: Dict[str, str]) -> Tuple[Any, Optional[str]]:
    """A slot hit's answer with each date and email placeholder put back to the value recorded (module docstring), and
    why it does not fit when this request does not hold that value. Ids are left for `filled`: the remap has already
    moved them onto this request."""
    held = {value.lower() for value in current.values()}
    missing: List[str] = []

    def kept(match: re.Match) -> str:
        placeholder = match.group(0)
        if placeholder.startswith("⟨id"):
            return placeholder
        value = recorded.get(placeholder)
        if value is None or value.lower() not in held:
            missing.append(placeholder)
            return placeholder
        return json.dumps(value, ensure_ascii=False)[1:-1]

    text = PLACEHOLDER.sub(kept, json.dumps(answer, ensure_ascii=False))
    if missing:
        return answer, f"it names a date or email this request does not hold ({', '.join(sorted(set(missing)))})"
    return json.loads(text), None


def _answer_problem(request: _Request, answer: Any) -> Optional[str]:
    """Why a recorded answer, after its references were moved onto this request and its values filled in, is not an
    answer to this request. None when it fits. (That every reference exists is settled by the move itself.)

    An id the answer names must be in the request; and a quote it gives must be in the text the request holds, with the
    app's own rule for quotes (concepts/validate.py): in the text of the excerpt it cites when it cites one (a cited
    answer's `cited_text` by its `ref`; an extracted claim by its `chunk_id`; any other object that holds a quote and
    `source_excerpts` or an `index`), and
    anywhere in the request when it cites none."""
    from app.services.concepts.validate import normalize_for_match, quote_in

    mine = {value.lower() for value in request.values.values()}
    for found in _UUID.findall(json.dumps(answer, ensure_ascii=False)):
        if found.lower() not in mine:
            return f"it names the id {found}, which this request does not have"
    body = json.loads(request.text)
    by_value = {value.lower(): placeholder for placeholder, value in request.values.items()}
    shown: Dict[str, str] = {}
    if isinstance(body.get("excerpts"), list):
        shown = {str(e.get("ref")): str(e.get("text") or "") for e in body["excerpts"] if isinstance(e, dict)}
    numbered: Dict[int, str] = {}
    by_chunk: Dict[str, str] = {}
    for attrs, inner in tags_of("\n".join(strings_of(body)), "excerpt"):
        if attrs.get("index", "").isdigit():
            numbered[int(attrs["index"])] = inner
        if attrs.get("chunk_id"):
            by_chunk[attrs["chunk_id"]] = inner
    haystack: Optional[str] = None

    def cited_text(node: Dict[str, Any]) -> Tuple[Optional[str], Optional[str]]:
        """The text of the excerpts this object cites (None when it cites none), or why that cannot be read."""
        if "ref" in node and str(node.get("ref", "")):
            cited = shown.get(_UUID.sub(lambda m: by_value.get(m.group(0).lower(), m.group(0)), str(node["ref"])))
            return (normalize_for_match(cited), None) if cited is not None else (None, None)
        if isinstance(node.get("chunk_id"), str) and node["chunk_id"]:  # an extracted claim cites its chunk
            chunk = by_chunk.get(_UUID.sub(lambda m: by_value.get(m.group(0).lower(), m.group(0)), node["chunk_id"]))
            return (normalize_for_match(chunk), None) if chunk is not None else (None, f"it cites chunk {node['chunk_id']}, which this request does not show")
        numbers = [n for n in (node.get("source_excerpts") or []) if isinstance(n, int) and not isinstance(n, bool)]
        if isinstance(node.get("index"), int) and not isinstance(node.get("index"), bool):
            numbers.append(node["index"])
        if not numbers:
            return None, None
        missing = [n for n in numbers if n not in numbered]
        if missing:
            return None, f"it cites excerpt {missing[0]}, which this request does not show"
        return normalize_for_match("\n".join(numbered[n] for n in numbers)), None

    def walk(value: Any) -> Optional[str]:
        nonlocal haystack
        if isinstance(value, list):
            return next((p for v in value if (p := walk(v))), None)
        if not isinstance(value, dict):
            return None
        quotes = [(k, v) for k, v in value.items() if k in _QUOTES and isinstance(v, str) and v.strip()]
        if quotes:
            text, why = cited_text(value)
            if why:
                return why
            if text is None:
                if haystack is None:
                    haystack = normalize_for_match("\n".join(strings_of(body)))
                text = haystack
            for _, quote in quotes:
                if not quote_in(quote, text):
                    where = "the excerpt it cites" if text is not haystack else "this request"
                    return f"it quotes {quote[:60]!r}, which is not in {where}"
        return next((p for v in value.values() if (p := walk(v))), None)

    return walk(answer)


def _usages(response: Dict[str, Any]) -> List[LLMUsage]:
    if "usage" in response:
        return [LLMUsage.model_validate(u) for u in response["usage"]]
    found = [LLMUsage.model_validate(e["usage"]) for e in response.get("events", []) if e.get("type") == "done"]
    partial = (response.get("stopped") or {}).get("partial_usage")
    return found or ([LLMUsage.model_validate(partial)] if partial else [])


def recording_cost(cassette_dir: Path | str, *, since: float = 0.0) -> Dict[str, Any]:
    """What the recordings written at or after `since` (a Unix time) cost to make: a recording run's spend."""
    from app.services.llm.usage import all_attempts, estimate_cost_usd, has_price

    recordings, usages = 0, []
    for path in Path(cassette_dir).rglob("*.json"):
        if path.stat().st_mtime < since:
            continue
        recordings += 1
        usages.extend(_usages(json.loads(path.read_text())["response"]))
    return {
        "recordings": recordings,
        "calls": len(usages),
        "attempts": len(all_attempts(usages)),
        "cost_usd": sum(estimate_cost_usd(u) for u in usages),
        "unpriced_calls": sum(1 for u in usages if not all(has_price(a.model) for a in u.attempts())),
    }


if __name__ == "__main__":
    # python -m app.services.llm.replay_provider CASSETTE_DIR [SINCE_UNIX_TIME]
    # Prints what the recordings made since then cost.
    import sys

    if len(sys.argv) not in (2, 3):
        sys.exit("usage: python -m app.services.llm.replay_provider CASSETTE_DIR [SINCE_UNIX_TIME]")
    root = Path(sys.argv[1])
    summary = recording_cost(root, since=float(sys.argv[2]) if len(sys.argv) == 3 else 0.0)
    print(json.dumps(summary))
