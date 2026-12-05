"""Record a real run's model calls once, then replay them for free (LLM_PROVIDER=replay).

The workflow suite (frontend/tests/workflows) drives the whole app through a browser. Its first run
records every model call against the real API; later runs replay the recordings, so the suite can
run as often as needed without spending.

A request is matched by its content with the volatile parts taken out: ids, emails and dates become
numbered placeholders in order of first appearance (`⟨id1⟩`, `⟨email1⟩`, `⟨date1⟩`), so a fresh user
with new ids still matches the recording. Answers are stored with the same placeholders and filled
with the new request's values on replay, so an answer that names a topic id names the new topic.

- A request is recorded once. Every repeat replays that answer, in this run and later ones: each
  workflow signs up a fresh user and builds the same course, and the recording run pays for it once.
  (A regenerate whose prompt is unchanged therefore shows the same content on replay.)
- A request whose lines are a recording's lines in another order, excerpt numbers aside, replays that
  recording in both modes. Retrieval breaks score ties by random chunk ids, so the same excerpts can
  come back in a different order from run to run; the content is the same, so is the answer.
- With LLM_REPLAY_MISS=error, a request with no exact recording replays the nearest recording of the
  same call (same method, purpose and schema) with the same data when they share at least half their
  word triples, and otherwise fails with LLMReplayMissError. The data is everything but the
  instructions: the messages other than the system prompt (the conversation, the question, the
  excerpts, the tools) and the tagged blocks inside the system prompt (`<notes>...</notes>`). A near
  match stands in for a reworded prompt, never for another student's answer or another question: one
  that did made the coach read out a question that was not on the board (WF10, 2026-12-03). With LLM_REPLAY_MISS=record, it calls the real model and
  stores the answer.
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
from typing import Any, AsyncIterator, Dict, List, Optional, Tuple, Type

from pydantic import BaseModel, ValidationError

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
from app.services.llm.slot import current_slot, slot_key
from app.services.llm.staged_fault import staged_fault
from app.services.llm.usage import billing_sink, current_sink, note_partial_usage, record_usage, track_llm_usage

logger = logging.getLogger(__name__)

NEAR_MATCH_MIN = 0.5

_VOLATILE = re.compile(
    r"(?P<id>\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b)"
    r"|(?P<email>\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b)"
    r"|(?P<date>\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?)"
)
_PLACEHOLDER = re.compile(r"⟨(?:id|email|date)\d+⟩")

_ANSWER_EVENTS: Dict[str, Type[BaseModel]] = {"text": AnswerText, "citation": AnswerCitation, "reset": AnswerReset, "done": AnswerDone}
_TURN_EVENTS: Dict[str, Type[BaseModel]] = {"text": TurnText, "tool_use": TurnToolUse, "done": TurnDone}


class LLMReplayMissError(LLMError):
    """No recording for this request. Not retried: the same request misses again."""

    code = "LLM_REPLAY_MISS"
    retryable = False


class LLMReplayInvalidError(LLMReplayMissError):
    """A recording was found by the call's slot, but its answer does not fit this request (it names an id, an excerpt
    or a quote the request does not hold). The recording is stale: record that call again."""

    code = "LLM_REPLAY_INVALID"


class LLMReplayStoppedError(LLMError):
    """A replayed stream was read past the point where its recording was stopped (the original consumer stopped it
    there). Never a normal finish: a consumer that reads on is told the stream did not finish."""

    code = "LLM_REPLAY_STOPPED"
    retryable = False


class LLMReplayDuplicateError(LLMNotConfiguredError):
    """Two recordings state the same slot: replay could not tell which one a call means."""


def normalise(text: str, found: Optional[Dict[str, str]] = None) -> Tuple[str, Dict[str, str]]:
    """Replace ids, emails and dates with numbered placeholders.

    Returns the text and the placeholders it used ({placeholder: original}). Pass `found` to continue
    numbering across several texts of one request. Ids compare case-insensitively.
    """
    found = {} if found is None else found
    by_value = {value.lower(): placeholder for placeholder, value in found.items()}
    counts: Dict[str, int] = {}
    for placeholder in found:
        kind = placeholder[1:].rstrip("⟩").rstrip("0123456789")
        counts[kind] = counts.get(kind, 0) + 1

    def swap(match: re.Match) -> str:
        kind = match.lastgroup or "id"
        value = match.group(0)
        key = value.lower()
        if key not in by_value:
            counts[kind] = counts.get(kind, 0) + 1
            placeholder = f"⟨{kind}{counts[kind]}⟩"
            by_value[key] = placeholder
            found[placeholder] = value
        return by_value[key]

    return _VOLATILE.sub(swap, text), found


def _with_placeholders(text: str, found: Dict[str, str]) -> str:
    """An answer's text with the request's values put back as placeholders (other values are kept)."""
    by_value = {value.lower(): placeholder for placeholder, value in found.items()}
    return _VOLATILE.sub(lambda m: by_value.get(m.group(0).lower(), m.group(0)), text)


def _filled(text: str, values: Dict[str, str], fallback: Dict[str, str]) -> str:
    """A recorded answer's placeholders filled with this request's values (the recorded ones if it has none)."""
    return _PLACEHOLDER.sub(lambda m: values.get(m.group(0), fallback.get(m.group(0), m.group(0))), text)


_EXCERPT_NUMBER = re.compile(r'index=\\*"\d+\\*"')


def _content(text: str) -> Tuple[str, ...]:
    """A request's lines in sorted order, excerpt numbers aside: equal for the same content listed in another order."""
    return tuple(sorted(_EXCERPT_NUMBER.sub("index", text).replace("\\n", "\n").splitlines()))


_TAGGED = re.compile(r"<([a-z_]+)(?: [^>]*)?>(.*?)</\1>", re.DOTALL)


def _data(text: str) -> str:
    """What a normalised request is about, without its instructions (see the module docstring)."""
    try:
        body = json.loads(text)
    except ValueError:
        return text
    system = [str(body.get("system") or "")]
    rest = {key: value for key, value in body.items() if key != "system"}
    if isinstance(body.get("messages"), list):
        messages = body["messages"]
        system += [str(m.get("content")) for m in messages if isinstance(m, dict) and m.get("role") == "system"]
        rest["messages"] = [m for m in messages if not (isinstance(m, dict) and m.get("role") == "system")]
    rest["system_data"] = sorted(_TAGGED.findall("\n".join(system)))
    return json.dumps(rest, sort_keys=True, ensure_ascii=False)


def _shingles(text: str) -> set:
    words = re.findall(r"\w+|[^\w\s]", text.lower())
    return {" ".join(words[i : i + 3]) for i in range(max(len(words) - 2, 1))}


class _Request:
    """One call, normalised: its key, its placeholder values and the text used for near matches."""

    def __init__(self, method: str, purpose: str, schema: str, body: Dict[str, Any]):
        self.method, self.purpose, self.schema = method, purpose, schema
        raw = json.dumps(body, sort_keys=True, ensure_ascii=False)
        self.text, self.values = normalise(raw)
        self.key = hashlib.sha256(f"{method}\n{purpose}\n{schema}\n{self.text}".encode()).hexdigest()
        # What the call site said the call is about (llm/slot.py); None for a call that said nothing.
        self.slot = current_slot()
        self.slot_key = slot_key(self.slot) if self.slot else None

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
    def __init__(self, path: Path, data: Dict[str, Any]):
        self.path = path
        self.data = data
        self._shingles: Optional[set] = None
        self._content: Optional[Tuple[str, ...]] = None
        self._data: Optional[str] = None

    @property
    def group(self) -> Tuple[str, str, str]:
        return (self.data["method"], self.data["purpose"], self.data.get("schema") or "")

    @property
    def logical(self) -> Optional[Tuple[str, str, str, str]]:
        slot = self.data.get("slot")
        return (*self.group, slot_key(slot)) if slot else None

    @property
    def shingles(self) -> set:
        if self._shingles is None:
            self._shingles = _shingles(self.data["request"])
        return self._shingles

    @property
    def content(self) -> Tuple[str, ...]:
        if self._content is None:
            self._content = _content(self.data["request"])
        return self._content

    @property
    def request_data(self) -> str:
        if self._data is None:
            self._data = _data(self.data["request"])
        return self._data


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
        self._load()

    def _load(self) -> None:
        if not self.dir.exists():
            return
        for path in sorted(self.dir.rglob("*.json")):
            try:
                data = json.loads(path.read_text())
                key, entry = data["key"], _Entry(path, data)
            except (OSError, ValueError, KeyError):
                logger.warning("replay: skipped unreadable recording %s", path)
                continue
            self._entries[key] = entry
            logical = entry.logical
            if logical is not None:
                twin = self._by_slot.get(logical)
                if twin is not None:
                    raise LLMReplayDuplicateError(
                        f"Two recordings state the same slot {logical[3]} for {logical[0]} purpose={logical[1]}: "
                        f"{twin.path} and {path}. Keep one, or tell the calls apart: an `attempt` in the slot for a repeated call. "
                        f"A stream that was stopped is a different recording from one that finished (it holds a `stopped` marker): give the call that stops its own `attempt`."
                    )
                self._by_slot[logical] = entry
        logger.info(
            "replay: %d recordings loaded from %s, %d with a slot (on miss: %s)",
            len(self._entries), self.dir, len(self._by_slot), self.on_miss,
        )

    def model_for(self, purpose: str) -> Optional[str]:
        return resolve_model(purpose).model

    def _real_model(self) -> LLMProvider:
        # Only reached in record mode, which always has the real model; replay raises a miss first.
        if self.inner is None:
            raise LLMReplayMissError("No recording, and LLM_REPLAY_MISS=error does not call the model")
        return self.inner

    # -- lookup and storage -------------------------------------------------------------------

    def _nearest(self, request: _Request) -> Tuple[Optional[_Entry], float]:
        """The closest recording of the same call with the same data, and how close it is."""
        wanted, data = _shingles(request.text), _data(request.text)
        best, best_score = None, 0.0
        for entry in self._entries.values():
            if entry.group != request.group or entry.request_data != data:
                continue
            union = len(wanted | entry.shingles)
            score = len(wanted & entry.shingles) / union if union else 0.0
            if score > best_score:
                best, best_score = entry, score
        return best, best_score

    def _reordered(self, request: _Request) -> Optional[_Entry]:
        """A recording of the same call whose request has the same lines in another order (excerpt numbers aside)."""
        content = _content(request.text)
        return next((entry for entry in self._entries.values() if entry.group == request.group and entry.content == content), None)

    def _find(self, request: _Request) -> Optional[Tuple[_Entry, Dict[str, Any]]]:
        """The answer to replay, or None when the real model must be called (record mode)."""
        fault = staged_fault(self.fault_file)
        if fault is not None:
            logger.info("replay fault %s: %s", request.describe(), fault.code)
            raise fault
        if request.slot is None:
            logger.warning("replay unslotted %s key=%s", request.describe(), request.key[:12])
        entry = self._entries.get(request.key)
        if entry is not None:
            logger.info("replay hit %s key=%s", request.describe(), request.key[:12])
            return self._seed(request, entry)
        entry = self._by_slot.get(request.logical) if request.logical else None
        if entry is not None:
            try:
                self._validate(request, entry)
            except LLMReplayInvalidError as invalid:
                logger.warning("replay invalid: %s", invalid)
                if self.on_miss != "record":
                    raise
                self._drop(entry)  # stale: the call is made again and its answer takes the slot
            else:
                logger.info("replay slot hit %s key=%s -> %s", request.describe(), request.key[:12], entry.path.name)
                return self._seed(request, entry)
        entry = self._reordered(request)
        if entry is not None:
            logger.info("replay reordered %s key=%s -> %s", request.describe(), request.key[:12], entry.path.name)
            return self._seed(request, entry)
        if self.on_miss == "record":
            return None
        near, score = self._nearest(request)
        if near is not None and score >= NEAR_MATCH_MIN:
            logger.info("replay near match %s key=%s score=%.2f -> %s", request.describe(), request.key[:12], score, near.path.name)
            return self._seed(request, near)
        detail = f"; nearest with the same data shares {score:.2f}" if near is not None else "; every recording of it has other data"
        if not any(entry.group == request.group for entry in self._entries.values()):
            detail = ""
        message = f"No recording for {request.describe()} (key {request.key[:12]}{detail})"
        # Logged here as well: a job that fails on it logs only the error's code.
        logger.warning("replay miss: %s", message)
        raise LLMReplayMissError(message)

    def _validate(self, request: _Request, entry: _Entry) -> None:
        """A recording found by slot must still be an answer to this request. Raises LLMReplayInvalidError naming the
        slot and the reason; the module docstring says what is checked."""
        answer = entry.data["response"]
        payload = answer["result"] if "result" in answer else answer["events"]
        problem = _answer_problem(request, self._decode(request, entry, payload))
        if problem:
            message = f"Recording {entry.path.name} for {request.describe()} does not fit this request: {problem}"
            # Logged here as well, as a miss is: a job that fails on it logs only the error's code.
            logger.warning("replay invalid fixture: %s", message)
            raise LLMReplayInvalidError(message)

    def _drop(self, entry: _Entry) -> None:
        """Remove a stale recording: from the index and from disk."""
        self._entries.pop(entry.data["key"], None)
        if entry.logical is not None and self._by_slot.get(entry.logical) is entry:
            del self._by_slot[entry.logical]
        entry.path.unlink(missing_ok=True)

    def _seed(self, request: _Request, entry: _Entry) -> Tuple[_Entry, Dict[str, Any]]:
        """The answer to replay. In seeding mode (LLM_REPLAY_WRITE_SLOTS) the recording that served the call is also
        written to the new folder with the call's slot, which is how recordings made before slots get theirs without
        a paid call. A slot that two different recordings served is not written twice: it is listed in
        `_conflicts.jsonl` there, for a person to decide (a regenerate, or a call that needs an `attempt` field)."""
        if self.write_slots is not None and request.logical is not None and entry.data.get("slot") is None:
            served = entry.data["key"]
            first = self._seeded.setdefault(request.logical, served)
            digest = hashlib.sha256("\n".join(request.logical).encode()).hexdigest()[:24]
            path = self.write_slots / request.method / (request.purpose or "none") / f"{digest}.json"
            if first != served:
                line = {"slot": request.slot, "purpose": request.purpose, "kept": first, "also_served_by": served, "file": entry.path.name}
                self.write_slots.mkdir(parents=True, exist_ok=True)
                with open(self.write_slots / "_conflicts.jsonl", "a") as handle:
                    handle.write(json.dumps(line, ensure_ascii=False) + "\n")
                logger.warning("replay seed conflict %s: served by %s and %s", request.describe(), first[:12], served[:12])
            elif not path.exists():
                self._write_entry(path, {**entry.data, "slot": request.slot})
        return entry, entry.data["response"]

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
        if request.logical is not None:
            self._by_slot[request.logical] = entry
        path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=path.parent, suffix=".tmp")
        with os.fdopen(fd, "w") as handle:
            json.dump(entry.data, handle, ensure_ascii=False, indent=1)
        os.replace(tmp, path)
        logger.info("replay recorded %s key=%s", request.describe(), request.key[:12])

    @staticmethod
    def _encode(request: _Request, value: Any) -> Any:
        return json.loads(_with_placeholders(json.dumps(value, ensure_ascii=False), request.values))

    @staticmethod
    def _decode(request: _Request, entry: _Entry, value: Any) -> Any:
        recorded = entry.data.get("recorded_values") or {}
        return json.loads(_filled(json.dumps(value, ensure_ascii=False), request.values, recorded))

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
        found = self._find(request)
        if found is not None:
            entry, answer = found
            self._replay_usage(answer["usage"])
            return LLMResponse.model_validate(self._decode(request, entry, answer["result"]))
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
        found = self._find(request)
        if found is not None:
            entry, answer = found
            try:
                result = schema.model_validate(self._decode(request, entry, answer["result"]))
            except ValidationError as exc:
                raise LLMReplayMissError(f"The recording for {request.describe()} no longer fits {schema.__name__}") from exc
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
    ) -> AsyncIterator[AnswerEvent]:
        body = {
            "system": system,
            "history": [{"role": m.role, "content": m.content} for m in history],
            "question": question,
            "excerpts": [e.model_dump() for e in excerpts],
        }
        request = _Request("cited_answer", purpose, "", body)
        found = self._find(request)
        if found is not None:
            async for event in self._replay_stream(request, *found, _ANSWER_EVENTS, AnswerDone):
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
    ) -> AsyncIterator[TurnEvent]:
        body = {"system": system, "messages": messages, "tools": sorted(t.get("name", "") for t in tools)}
        request = _Request("turn", purpose, "", body)
        found = self._find(request)
        if found is not None:
            async for event in self._replay_stream(request, *found, _TURN_EVENTS, TurnDone):
                yield event
            return
        real = self._real_model().stream_turn(system=system, messages=messages, tools=tools, max_tokens=max_tokens, purpose=purpose)
        # aclosing: a consumer closing this stream must reach the recorder at once, not when it is collected.
        async with contextlib.aclosing(self._record_stream(request, real)) as events:
            async for event in events:
                yield event

    async def _replay_stream(
        self, request: _Request, entry: _Entry, answer: Dict[str, Any], kinds: Dict[str, Type[BaseModel]], done_type: type
    ) -> AsyncIterator[Any]:
        """The recorded events of a stream. A recording of a stream that was stopped (see `_record_stream`) gives the
        events the consumer got and then raises LLMReplayStoppedError when asked for more: a consumer that stopped
        there before stops there again, and one that reads on is told so, never given a finish that did not happen."""
        for raw in self._decode(request, entry, answer["events"]):
            event = kinds[raw["type"]].model_validate(raw)
            if isinstance(event, done_type):
                record_usage(event.usage)
            yield event
        stopped = answer.get("stopped")
        if stopped is not None:
            # What the original reported before it was stopped: a call that reported nothing is billed as a call that
            # was cut off (billing.py), the same as it was then.
            if stopped.get("partial_usage"):
                note_partial_usage(LLMUsage.model_validate(stopped["partial_usage"]))
            raise LLMReplayStoppedError(
                f"The recording of {request.describe()} was stopped after {stopped['after_events']} events (last: {stopped.get('last_event')})"
            )

    async def _record_stream(self, request: _Request, real: AsyncIterator[Any]) -> AsyncIterator[Any]:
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


_CITES = "excerpt"  # a key holding excerpt numbers has this in its name
_QUOTES = {"quote", "evidence_quote", "student_quote", "cited_text"}
_UUID = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.IGNORECASE)
_EXCERPT_NUMBER_VALUE = re.compile(r'index=\\*"(\d+)\\*"')


def _strings(value: Any) -> List[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        return [s for item in value.values() for s in _strings(item)]
    if isinstance(value, list):
        return [s for item in value for s in _strings(item)]
    return []


def _answer_problem(request: _Request, answer: Any) -> Optional[str]:
    """Why a recorded answer, filled with this request's values, is not an answer to this request. None when it fits.

    An id the answer names must be in the request; so must every excerpt number it cites; and a quote it gives must be
    in the text the request holds (with the app's own rule for quotes, concepts/validate.py)."""
    from app.services.concepts.validate import normalize_for_match, quote_in

    mine = {value.lower() for value in request.values.values()}
    for found in _UUID.findall(json.dumps(answer, ensure_ascii=False)):
        if found.lower() not in mine:
            return f"it names the id {found}, which this request does not have"
    body = json.loads(request.text)
    numbers = {int(n) for n in _EXCERPT_NUMBER_VALUE.findall(request.text)}
    haystack: Optional[str] = None

    def walk(value: Any, key: str) -> Optional[str]:
        nonlocal haystack
        if isinstance(value, dict):
            return next((p for k, v in value.items() if (p := walk(v, k))), None)
        if isinstance(value, list):
            if _CITES in key and all(isinstance(n, int) for n in value):
                missing = [n for n in value if n not in numbers]
                return f"it cites excerpt {missing[0]}, which this request does not have" if missing else None
            return next((p for v in value if (p := walk(v, key))), None)
        if isinstance(value, int) and not isinstance(value, bool) and _CITES in key:
            return f"it cites excerpt {value}, which this request does not have" if value not in numbers else None
        if isinstance(value, str) and key in _QUOTES and value.strip():
            if haystack is None:
                haystack = normalize_for_match("\n".join(_strings(body)))
            if not quote_in(value, haystack):
                return f"it quotes {value[:60]!r}, which is not in this request's text"
        return None

    return walk(answer, "")


def _usages(response: Dict[str, Any]) -> List[LLMUsage]:
    if "usage" in response:
        return [LLMUsage.model_validate(u) for u in response["usage"]]
    found = [LLMUsage.model_validate(e["usage"]) for e in response.get("events", []) if e.get("type") == "done"]
    partial = (response.get("stopped") or {}).get("partial_usage")
    return found or ([LLMUsage.model_validate(partial)] if partial else [])


def recording_cost(cassette_dir: Path | str, *, since: float = 0.0) -> Dict[str, Any]:
    """What the recordings written at or after `since` (a Unix time) cost to make: a recording run's spend."""
    from app.services.llm.usage import estimate_cost_usd, has_price

    recordings, usages = 0, []
    for path in Path(cassette_dir).rglob("*.json"):
        if path.stat().st_mtime < since:
            continue
        recordings += 1
        usages.extend(_usages(json.loads(path.read_text())["response"]))
    return {
        "recordings": recordings,
        "calls": len(usages),
        "cost_usd": sum(estimate_cost_usd(u) for u in usages),
        "unpriced_calls": sum(1 for u in usages if not has_price(u.model)),
    }


def duplicate_recordings(cassette_dir: Path | str) -> List[List[Path]]:
    """Recordings the reordered rule treats as one request, each group sorted. A group should not exist: replay picks
    its member by the run's excerpt order, so what follows from the answer differs from run to run. Groups are left
    from before the rule, when each order was recorded with an answer of its own; keep one recording of each."""
    groups: Dict[Tuple[Tuple[str, str, str], Tuple[str, ...]], List[Path]] = {}
    for entry in ReplayProvider(cassette_dir, on_miss="error")._entries.values():
        groups.setdefault((entry.group, entry.content), []).append(entry.path)
    return [sorted(paths) for paths in groups.values() if len(paths) > 1]


if __name__ == "__main__":
    # python -m app.services.llm.replay_provider CASSETTE_DIR [SINCE_UNIX_TIME]
    # Prints what the recordings made since then cost, and any groups of recordings that replay as one request.
    import sys

    if len(sys.argv) not in (2, 3):
        sys.exit("usage: python -m app.services.llm.replay_provider CASSETTE_DIR [SINCE_UNIX_TIME]")
    root = Path(sys.argv[1])
    summary = recording_cost(root, since=float(sys.argv[2]) if len(sys.argv) == 3 else 0.0)
    summary["duplicates"] = [[str(p.relative_to(root)) for p in group] for group in duplicate_recordings(root)]
    print(json.dumps(summary))
