"""What a reference in a model's answer points at, in terms that survive a changed request.

A recorded answer points at things by position: `⟨id3⟩` is the third id to appear in the request, `2` is the second
excerpt, `S4` the fourth outline section, `0` the first objective. When replay finds a recording by slot, the new
request may list the same things in another order, so the answer is mapped onto it: each reference is turned into an
anchor (what the reference labels, written in the recorded request), the anchor is looked up in the new request, and
the reference is replaced by the new request's own. A reference whose anchor is missing, or is shared by two things,
cannot be mapped: the recording is an invalid fixture.

Anchors are read from the normalised text of a request (the `request` a recording stores, and the text of a new
request), so recordings made before this module need no re-record. The classes, in the order the replay provider's
module docstring lists them, are the whole set of references any response schema holds; tests/test_prompt_contract.py
fails when a request builder or response schema has a reference this module does not know.
"""
from __future__ import annotations

import json
import re
from typing import Any, Callable, Dict, List, Optional, Tuple

from app.services.llm.slot import digest

_ID = re.compile(r"⟨id\d+⟩")
_ATTR = re.compile(r'([A-Za-z_]+)="([^"]*)"')


class Unmappable(Exception):
    """A reference that cannot be moved onto the new request. The message says which and why."""


def _strings(value: Any) -> List[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        return [s for item in value.values() for s in _strings(item)]
    if isinstance(value, list):
        return [s for item in value for s in _strings(item)]
    return []


def _tags(prose: str, name: str) -> List[Tuple[Dict[str, str], str]]:
    """Every `<name a="v">inner</name>` of the text: its attributes and its inner text."""
    found = []
    for match in re.finditer(rf"<{name}((?:\s+[A-Za-z_]+=\"[^\"]*\")*)\s*>((?:(?!<{name}[\s>]).)*?)</{name}>", prose, re.DOTALL):
        found.append((dict(_ATTR.findall(match.group(1))), match.group(2).strip()))
    return found


def _first_name(inner: str) -> str:
    """The name in `Name: summary` (a concept line)."""
    return digest(inner.split(": ", 1)[0]) if ": " in inner else digest(inner.splitlines()[0] if inner else "")


class Anchors:
    """The references of one request: {class: {reference: anchor}}, and which references share an anchor."""

    def __init__(self) -> None:
        self.by_ref: Dict[str, Dict[str, str]] = {}
        self.by_anchor: Dict[str, Dict[str, List[str]]] = {}

    def add(self, kind: str, ref: str, anchor: str) -> None:
        refs = self.by_anchor.setdefault(kind, {}).setdefault(anchor, [])
        if ref not in refs:
            refs.append(ref)
        self.by_ref.setdefault(kind, {}).setdefault(ref, anchor)

    def anchor_of(self, kind: str, ref: str) -> str:
        anchor = self.by_ref.get(kind, {}).get(ref)
        if anchor is None:
            raise Unmappable(f"it points at {kind} {ref}, which the recorded request does not describe")
        if len(self.by_anchor[kind][anchor]) > 1:
            raise Unmappable(f"it points at {kind} {ref}, which the recorded request cannot tell from another")
        return anchor

    def ref_of(self, kind: str, anchor: str, ref: str) -> str:
        refs = self.by_anchor.get(kind, {}).get(anchor)
        if not refs:
            raise Unmappable(f"it points at {kind} {ref}, which this request no longer has")
        if len(refs) > 1:
            raise Unmappable(f"it points at {kind} {ref}, which this request cannot tell from another")
        return refs[0]


def _counted() -> Callable[[str], int]:
    """Numbers repeats of one base anchor in order of appearance: the same page twice is `…#1`, `…#2`."""
    seen: Dict[str, int] = {}

    def number(base: str) -> int:
        seen[base] = seen.get(base, 0) + 1
        return seen[base]

    return number


def anchors_of(request_text: str) -> Anchors:
    """The anchors of a request, given its normalised JSON text (`_Request.text`, or a recording's `request`)."""
    found = Anchors()
    try:
        body = json.loads(request_text)
    except ValueError:
        return found
    prose = "\n".join(_strings(body))

    # concept ids and claim ids and chunk ids: the placeholders of the request
    for attrs, inner in _tags(prose, "concept"):
        if "id" in attrs and _ID.fullmatch(attrs["id"]):
            found.add("id", attrs["id"], f"concept:{_first_name(inner)}|{digest(attrs.get('topic', ''))}")
    number = _counted()
    for attrs, inner in _tags(prose, "excerpt"):
        where = f"{digest(attrs.get('source', ''))}|{digest(attrs.get('location', ''))}|{digest(attrs.get('section', ''))}"
        if "source" in attrs:
            anchor = f"excerpt:{where}#{number(where)}"
        else:
            anchor = f"excerpt-text:{digest(inner)}"
        if "chunk_id" in attrs and _ID.fullmatch(attrs["chunk_id"]):
            found.add("id", attrs["chunk_id"], anchor)
        if "index" in attrs:
            found.add("excerpt", attrs["index"], anchor)
    shown = body.get("excerpts") if isinstance(body, dict) else None
    if isinstance(shown, list):  # a cited answer's excerpts: JSON, one `ref` each
        number = _counted()
        for item in shown:
            if isinstance(item, dict) and isinstance(item.get("ref"), str):
                title = digest(item.get("title", ""))
                for token in _ID.findall(item["ref"]):
                    found.add("id", token, f"chunk:{title}#{number(title)}")
    for attrs, inner in _tags(prose, "gap"):
        claim = next((text for _, text in _tags(inner, "claim")), inner)
        if "claim_id" in attrs:
            found.add("id", attrs["claim_id"], f"claim:{digest(attrs.get('concept', ''))}|{digest(claim)}")
    for attrs, inner in _tags(prose, "claim"):
        if "id" in attrs and _ID.fullmatch(attrs["id"]):
            found.add("id", attrs["id"], f"claim:{digest(attrs.get('concept', ''))}|{digest(inner)}")

    # a concept listed by its id alone (the grader's `<concepts>`): its place in the list, which the call's slot fixes
    for _, inner in _tags(prose, "concepts"):
        for place, token in enumerate(re.findall(r"(?m)^- (⟨id\d+⟩)$", inner)):
            found.add("id", token, f"listed:{place}")

    # objectives (0-based index), support items (1-based id)
    for attrs, inner in _tags(prose, "objective"):
        if "index" in attrs:
            found.add("objective", attrs["index"], f"objective:{digest(inner)}")
    for attrs, inner in _tags(prose, "item"):
        if "id" in attrs:
            question = next((text for _, text in _tags(inner, "question")), inner)
            found.add("item", attrs["id"], f"item:{digest(question)}")

    # the planner's outline, the course it is added to, the exam topics and files, the units to order
    number = _counted()
    for match in re.finditer(r"(?m)^(S\d+) \| ([^|\n]*) \| ([^|\n,]*), \d+ tokens \|", prose):
        base = f"{digest(match.group(2))}|{digest(match.group(3))}"
        found.add("section", match.group(1), f"section:{base}#{number(base)}")
    for match in re.finditer(r"(?m)^(U\d+) \| ([^|\n]*) \| topics ", prose):
        found.add("unit_key", match.group(1), f"unit:{digest(match.group(2))}")
    for match in re.finditer(r"(?m)^(E\d+) \| ([^|\n]*) \|", prose):
        found.add("topic_key", match.group(1), f"topic:{digest(match.group(2))}")
    for match in re.finditer(r"(?m)^(T\d+) \| ([^|\n]*) \|", prose):
        found.add("topic_key", match.group(1), f"topic:{digest(match.group(2))}")
    for attrs, _ in _tags(prose, "exam"):
        if "n" in attrs:
            found.add("exam", attrs["n"], f"exam:{digest(attrs.get('file', ''))}")
    for match in re.finditer(r"(?m)^(\d+)\. (.+?) \(topics: ", prose):
        found.add("unit_number", match.group(1), f"unit:{digest(match.group(2))}")
    return found


# What a key in an answer holds, for the keys of the schemas in llm/schemas.py. A list is a list of references.
_INT_KEYS = {
    "objective_indexes": "objective", "objective_index": "objective", "order": "unit_number", "exam": "exam",
}
_STR_KEYS = {
    "section_ids": "section", "existing_unit_key": "unit_key", "topic_key": "topic_key", "topic_keys": "topic_key",
}
# `prerequisite_keys` mixes references to the topics the course already has (`E3`) with the plan's own new keys: only the
# first kind is moved, the other kind is the answer's own and stays.
_MIXED_KEYS = {"prerequisite_keys": "topic_key"}

# Every field of a response schema (llm/schemas.py) that points at something in the request, and the class it points
# into; tests/test_prompt_contract.py fails for a field that looks like a reference and is in neither this table nor
# OWN_FIELDS, so a new kind of reference cannot be added without an anchor for it.
REFERENCE_FIELDS: Dict[str, str] = {
    **_INT_KEYS, **_STR_KEYS, **_MIXED_KEYS,
    "source_excerpts": "excerpt", "index": "excerpt", "id": "item",
    "chunk_id": "id", "claim_id": "id", "concept_id": "id", "concept_ids": "id", "blamed_concept_id": "id",
    "confusable_concept_id": "id",
}
# Fields that look like references and are not: the model's own labels for things it writes, the caller's own ids.
OWN_FIELDS = {"key", "concept_key", "step_number", "step_index", "user_id", "project_id", "session_id"}


def remap(answer: Any, recorded: Anchors, new: Anchors) -> Any:
    """The answer with every reference moved from the recorded request's terms to the new request's. Raises Unmappable
    for a reference that cannot be moved. The answer's `⟨idN⟩` tokens come out numbered as in the new request."""

    def move(kind: str, ref: Any, as_int: bool) -> Any:
        key = str(ref).strip()
        if kind in ("topic_key", "section") or kind == "unit_key":
            key = key.upper()
        target = new.ref_of(kind, recorded.anchor_of(kind, key), key)
        return int(target) if as_int else target

    def walk(value: Any, key: str, parent: Dict[str, Any]) -> Any:
        if isinstance(value, dict):
            return {k: walk(v, k, value) for k, v in value.items()}
        if isinstance(value, list):
            return [walk(v, key, parent) for v in value]
        if isinstance(value, bool):
            return value
        if isinstance(value, str) and key in _MIXED_KEYS:
            if value.strip().upper() in recorded.by_ref.get(_MIXED_KEYS[key], {}):
                return move(_MIXED_KEYS[key], value, False)
            return value
        if isinstance(value, int):
            if "excerpt" in key or (key == "index" and "quote" in parent):
                return move("excerpt", value, True)
            if key == "id" and "supported" in parent:
                return move("item", value, True)
            kind = _INT_KEYS.get(key)
            if kind and (key != "exam" or "topic_keys" in parent):
                return move(kind, value, True)
            return value
        if isinstance(value, str):
            kind = _STR_KEYS.get(key)
            if kind and value.strip():
                value = move(kind, value, False)
            return _ID.sub(lambda m: move("id", m.group(0), False), value)
        return value

    return walk(answer, "", {})
