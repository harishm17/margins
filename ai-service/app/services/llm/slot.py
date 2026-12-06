"""A logical identity for every model call, set where the call is made.

The replay provider (replay_provider.py) cannot tell from a request's bytes what the call is about, so one harmless
change to the data of a request (a fixed text extraction, files arriving in another order) used to miss every
recording. The code that makes a call does know: the job knows its topic, the tutor route its step, voice its
question. It states that in a slot, for example `{"task": "practice_set", "topic": "Limits", "n": 1}`:

    with llm_slot("notes", topic=topic_title, section=n):
        await provider.generate_text(...)

A slot is a small dict of strings, numbers and booleans. Rules for what goes in it:

- Stable across runs: titles, content digests, step positions, question order. Never database ids, timestamps or the
  order things arrived in. `digest()` takes ids, emails and dates out of its text, so none can reach a field by
  accident.
- Every input that can change the answer: source files by byte hash (never filename), entities by name or content
  (never ids), parameters by value, free text a student or a file supplied by a digest of it, existing course state
  by content. Never the prompt's wording or its fixed rule text: that is the contract test's business
  (tests/test_prompt_contract.py), and a slot that hashed it would miss on every prompt edit.
- The student's own words (a message, an answer, spoken text) go in as `said=digest(text)`, so another answer never
  replays this one's grade.
- A call that is given excerpts carries `files=source_digest(chunks)`, the byte hashes of the files they come from,
  and every parameter of the request (count, difficulty, focus, the earlier questions to avoid, the course's topic
  list). A slot with only the topic would serve one course's quiz to another, or a 12-question quiz for an 8.
- A call whose answer depends on a set that can be partial (the concepts of a unit while topics are still being
  extracted) carries a digest of that set's identity (names, not text), so a partial set is a different call.
- A call that can repeat for the same input (a leak retry, a regenerate, a job retry) carries `attempt`.

A slot is not inherited: each call site states all of its own fields, so what identifies a call can be read at the call
and a field left over from an outer block can never leak into another call's key. The static check in
tests/test_llm_slots.py sees that no call site is missing one; the provider chain checks at run time (`require_slot`).
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, Dict, Iterable, Iterator, Optional

from app.services.llm.base import LLMError
from app.services.llm.volatile import normalise

logger = logging.getLogger(__name__)

Slot = Dict[str, Any]

_slot: ContextVar[Optional[Slot]] = ContextVar("llm_slot", default=None)

# Set by tests and the workflow stack (LLM_STRICT_SLOTS=1): a call without a slot raises instead of only being logged.
STRICT = os.environ.get("LLM_STRICT_SLOTS") == "1"


class MissingSlotError(LLMError):
    """A model call was made with no slot. A code fault: the call site must say what the call is."""

    code = "LLM_SLOT_MISSING"
    retryable = False


def current_slot() -> Optional[Slot]:
    return _slot.get()


@contextmanager
def llm_slot(task: str, **fields: Any) -> Iterator[Slot]:
    """State what the model calls made inside the block are about. Replaces the slot of an enclosing block."""
    stated: Slot = {}
    for name, value in fields.items():
        if not isinstance(value, (str, int, float, bool)) and value is not None:
            # A code fault, but never one that breaks a student's request: only the tests and the workflow stack
            # (STRICT) raise. Anywhere else the field is kept as a digest of its text and the fault is logged.
            if STRICT:
                raise TypeError(f"slot field {name!r} must be a string, number, bool or None, not {type(value).__name__}")
            logger.warning("event=llm_slot_bad_field task=%s field=%s type=%s", task, name, type(value).__name__)
            value = digest(value)
        stated[name] = value
    stated["task"] = task
    token = _slot.set(stated)
    try:
        yield stated
    finally:
        try:
            _slot.reset(token)
        except ValueError:  # an abandoned stream closed from another task: its context is gone with it
            pass


def require_slot(what: str) -> Optional[Slot]:
    """The slot of the call being made. Without one the call is logged as unslotted, and raises when STRICT."""
    found = _slot.get()
    if found is None or not found.get("task"):
        logger.warning("event=llm_unslotted call=%s", what)
        if STRICT:
            raise MissingSlotError(f"Model call {what} has no slot: wrap it in llm_slot(task, ...)")
        return None
    return found


_SPACE = re.compile(r"\s+")


def digest(*parts: Any) -> str:
    """A short stable digest of text (the student's words, a title list). Case and spacing do not change it, and
    neither do the ids, emails and dates in it (the rule replay keys requests by, volatile.py): a database id that
    reaches a digest by mistake cannot make a slot differ from one run to the next."""
    text, _ = normalise("\x1f".join(str(part) for part in parts))
    text = "\x1f".join(_SPACE.sub(" ", part).strip().lower() for part in text.split("\x1f"))
    return hashlib.sha256(text.encode()).hexdigest()[:12]


def set_digest(names: Iterable[Any]) -> str:
    """The identity of a set by its members' names, whatever order they arrive in."""
    return digest(*sorted(str(name) for name in names))


def source_digest(chunks: Iterable[Any]) -> str:
    """The identity of the files whose excerpts went into a prompt: the set of their byte hashes (`file_id` of each
    chunk row, see file_order.FILE_ID), not the excerpt text and not the order the files arrived in. A fixed text
    extraction changes the excerpts and not this; another file, a replaced file or another course changes it."""
    return set_digest({str(chunk.get("file_id") or chunk.get("filename") or "") for chunk in chunks})


def slot_key(found: Slot) -> str:
    """The canonical text of a slot: what replay indexes recordings by."""
    return json.dumps(found, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
