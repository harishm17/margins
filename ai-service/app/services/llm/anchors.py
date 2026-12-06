"""What a reference in a model's answer points at, in terms that survive a changed request.

A recorded answer points at things by position: `⟨id3⟩` is the third id to appear in the request, `2` is the second
excerpt, `S4` the fourth outline section, `0` the first objective. When replay finds a recording by slot, the new
request may list the same things in another order, so the answer is mapped onto it: each reference is turned into an
anchor (what the reference labels, written in the recorded request), the anchor is looked up in the new request, and
the reference is replaced by the new request's own. A reference whose anchor is missing, or is shared by two things,
cannot be mapped: the recording is an invalid fixture. An excerpt or section is found by what it says (its file, pages,
heading and text); only when that is gone does its place among those of the same file and pages stand in, and only while
that place holds as many in both requests.

Anchors are read from the normalised text of a request (the `request` a recording stores, and the text of a new
request), so recordings made before this module need no re-record. The classes, in the order the replay provider's
module docstring lists them, are the whole set of references any response schema holds; tests/test_prompt_contract.py
fails when a request builder or response schema has a reference this module does not know.
"""
from __future__ import annotations

import json
import re
from typing import Any, Dict, List, Optional, Tuple

from app.services.llm.slot import digest

_ID = re.compile(r"⟨id\d+⟩")
_ATTR = re.compile(r'([A-Za-z_]+)="([^"]*)"')


class Unmappable(Exception):
    """A reference that cannot be moved onto the new request. The message says which and why."""


def strings_of(value: Any) -> List[str]:
    if isinstance(value, str):
        return [value]
    if isinstance(value, dict):
        return [s for item in value.values() for s in strings_of(item)]
    if isinstance(value, list):
        return [s for item in value for s in strings_of(item)]
    return []


def tags_of(prose: str, name: str) -> List[Tuple[Dict[str, str], str]]:
    """Every `<name a="v">inner</name>` of the text: its attributes and its inner text."""
    found = []
    for match in re.finditer(rf"<{name}((?:\s+[A-Za-z_]+=\"[^\"]*\")*)\s*>((?:(?!<{name}[\s>]).)*?)</{name}>", prose, re.DOTALL):
        found.append((dict(_ATTR.findall(match.group(1))), match.group(2).strip()))
    return found


def _first_name(inner: str) -> str:
    """The name in `Name: summary` (a concept line)."""
    return digest(inner.split(": ", 1)[0]) if ": " in inner else digest(inner.splitlines()[0] if inner else "")


class Anchors:
    """The references of one request: {class: {reference: anchor}}, which references share an anchor, and for a
    reference with a place (an excerpt of a page, a section of a file's pages) the others of that place in order.

    A reference is found in a new request by its anchor (what it says it is: for an excerpt, its place and a digest of
    its text). Only when the anchor is gone or shared does the place decide, by position among the references of that
    place, and only when the place holds as many in both requests; any other change is an unresolvable reference."""

    def __init__(self) -> None:
        self.by_ref: Dict[str, Dict[str, str]] = {}
        self.by_anchor: Dict[str, Dict[str, List[str]]] = {}
        self.base_of: Dict[str, Dict[str, str]] = {}
        self.by_base: Dict[str, Dict[str, List[str]]] = {}

    def add(self, kind: str, ref: str, anchor: str, base: Optional[str] = None) -> None:
        refs = self.by_anchor.setdefault(kind, {}).setdefault(anchor, [])
        if ref not in refs:
            refs.append(ref)
        if ref not in self.by_ref.setdefault(kind, {}):
            self.by_ref[kind][ref] = anchor
            if base is not None:
                self.base_of.setdefault(kind, {})[ref] = base
                self.by_base.setdefault(kind, {}).setdefault(base, []).append(ref)

    def resolve(self, kind: str, ref: str, new: "Anchors") -> str:
        """The new request's reference for this recorded one. Raises Unmappable."""
        anchor = self.by_ref.get(kind, {}).get(ref)
        if anchor is None:
            raise Unmappable(f"it points at {kind} {ref}, which the recorded request does not describe")
        if len(self.by_anchor[kind][anchor]) == 1:
            found = new.by_anchor.get(kind, {}).get(anchor, [])
            if len(found) == 1:
                return found[0]
        base = self.base_of.get(kind, {}).get(ref)
        if base is None:
            if len(self.by_anchor[kind][anchor]) > 1:
                raise Unmappable(f"it points at {kind} {ref}, which the recorded request cannot tell from another")
            if new.by_anchor.get(kind, {}).get(anchor):
                raise Unmappable(f"it points at {kind} {ref}, which this request cannot tell from another")
            raise Unmappable(f"it points at {kind} {ref}, which this request no longer has")
        before, now = self.by_base[kind][base], new.by_base.get(kind, {}).get(base, [])
        if len(before) != len(now):
            raise Unmappable(
                f"it points at {kind} {ref}, which this request cannot place: its page held {len(before)} here and holds {len(now)} now"
            )
        return now[before.index(ref)]


def _tool_results(value: Any) -> List[str]:
    """The text of every tool result in a request's messages (a voice turn's earlier tool calls)."""
    if isinstance(value, dict):
        if value.get("type") == "tool_result":
            return ["\n".join(strings_of(value.get("content")))]
        return [text for item in value.values() for text in _tool_results(item)]
    if isinstance(value, list):
        return [text for item in value for text in _tool_results(item)]
    return []


def anchors_of(request_text: str) -> Anchors:
    """The anchors of a request, given its normalised JSON text (`_Request.text`, or a recording's `request`)."""
    found = Anchors()
    try:
        body = json.loads(request_text)
    except ValueError:
        return found
    prose = "\n".join(strings_of(body))

    # concept ids and claim ids and chunk ids: the placeholders of the request
    for attrs, inner in tags_of(prose, "concept"):
        if "id" in attrs and _ID.fullmatch(attrs["id"]):
            found.add("id", attrs["id"], f"concept:{_first_name(inner)}|{digest(attrs.get('topic', ''))}")
    # An excerpt is what it says (its file, pages, section and text); where that is lost (a fixed extraction changed
    # the text, the same text twice), its place among the excerpts of the same file, pages and section stands in, but
    # only while that place holds as many excerpts as before.
    for attrs, inner in tags_of(prose, "excerpt"):
        if "source" in attrs:
            where = f"excerpt:{digest(attrs['source'])}|{digest(attrs.get('location', ''))}|{digest(attrs.get('section', ''))}"
            anchor, base = f"{where}|{digest(inner)}", where
        else:
            anchor, base = f"excerpt-text:{digest(inner)}", None
        if "chunk_id" in attrs and _ID.fullmatch(attrs["chunk_id"]):
            found.add("id", attrs["chunk_id"], anchor, base)
        if "index" in attrs:
            found.add("excerpt", attrs["index"], anchor, base)
    shown = body.get("excerpts") if isinstance(body, dict) else None
    if isinstance(shown, list):  # a cited answer's excerpts: JSON, one `ref` each
        for item in shown:
            if isinstance(item, dict) and isinstance(item.get("ref"), str):
                base = f"chunk:{digest(item.get('title', ''))}"
                for token in _ID.findall(item["ref"]):
                    found.add("id", token, f"{base}|{digest(item.get('text', ''))}", base)
    for attrs, inner in tags_of(prose, "gap"):
        claim = next((text for _, text in tags_of(inner, "claim")), inner)
        if "claim_id" in attrs:
            found.add("id", attrs["claim_id"], f"claim:{digest(attrs.get('concept', ''))}|{digest(claim)}")
    for attrs, inner in tags_of(prose, "claim"):
        if "id" in attrs and _ID.fullmatch(attrs["id"]):
            found.add("id", attrs["id"], f"claim:{digest(attrs.get('concept', ''))}|{digest(inner)}")

    # a concept listed by its id alone (the grader's `<concepts>`): its place in the list, which the call's slot fixes
    for _, inner in tags_of(prose, "concepts"):
        for place, token in enumerate(re.findall(r"(?m)^- (⟨id\d+⟩)$", inner)):
            found.add("id", token, f"listed:{place}")

    # objectives (0-based index), support items (1-based id)
    for attrs, inner in tags_of(prose, "objective"):
        if "index" in attrs:
            found.add("objective", attrs["index"], f"objective:{digest(inner)}")
    for attrs, inner in tags_of(prose, "item"):
        if "id" in attrs:
            question = next((text for _, text in tags_of(inner, "question")), inner)
            found.add("item", attrs["id"], f"item:{digest(question)}")

    # the planner's outline (a section is its file, pages and heading; the same file and pages stand in by place), the
    # course it is added to, the exam topics and files, the units to order
    for match in re.finditer(r"(?m)^(S\d+) \| ([^|\n]*) \| ([^|\n,]*), \d+ tokens \| ([^|\n]*) \|", prose):
        base = f"section:{digest(match.group(2))}|{digest(match.group(3))}"
        found.add("section", match.group(1), f"{base}|{digest(match.group(4))}", base)
    for match in re.finditer(r"(?m)^(U\d+) \| ([^|\n]*) \| topics ", prose):
        found.add("unit_key", match.group(1), f"unit:{digest(match.group(2))}")
    for match in re.finditer(r"(?m)^(E\d+) \| ([^|\n]*) \|", prose):
        found.add("topic_key", match.group(1), f"topic:{digest(match.group(2))}")
    for match in re.finditer(r"(?m)^(T\d+) \| ([^|\n]*) \|", prose):
        found.add("topic_key", match.group(1), f"topic:{digest(match.group(2))}")
    for attrs, _ in tags_of(prose, "exam"):
        if "n" in attrs:
            found.add("exam", attrs["n"], f"exam:{digest(attrs.get('file', ''))}")
    for match in re.finditer(r"(?m)^(\d+)\. (.+?) \(topics: ", prose):
        found.add("unit_number", match.group(1), f"unit:{digest(match.group(2))}")

    # an id that only a tool result names (a voice turn's `get_concept_to_explain`): the result with its ids taken out,
    # and the id's place among the ids of that result
    for text in _tool_results(body):
        base = f"tool:{digest(_ID.sub('⟨id⟩', text))}"
        for place, token in enumerate(dict.fromkeys(_ID.findall(text))):
            if token not in found.by_ref.get("id", {}):
                found.add("id", token, f"{base}#{place}")
    return found


# Every field of a response schema (llm/schemas.py) that points at something in the request, and the class it points
# into. This table is what the remap reads, so a field in it is always moved; tests/test_prompt_contract.py fails for a
# field that looks like a reference and is in neither this table nor OWN_FIELDS, so a new kind of reference cannot be
# added without an anchor for it.
REFERENCE_FIELDS: Dict[str, str] = {
    "objective_indexes": "objective", "objective_index": "objective", "order": "unit_number", "exam": "exam",
    "section_ids": "section", "existing_unit_key": "unit_key", "topic_key": "topic_key", "topic_keys": "topic_key",
    "prerequisite_keys": "topic_key",
    "source_excerpts": "excerpt", "index": "excerpt", "id": "item",
    "chunk_id": "id", "claim_id": "id", "concept_id": "id", "concept_ids": "id", "blamed_concept_id": "id",
    "confusable_concept_id": "id",
}
# A field name that other schemas use for something else is a reference only next to the field named here.
_ONLY_WITH = {"index": "quote", "id": "supported", "exam": "topic_keys"}
# `prerequisite_keys` mixes references to the topics the course already has (`E3`) with the plan's own new keys: only
# the first kind is moved, the other kind is the answer's own and stays.
_MIXED = {"prerequisite_keys"}
# The classes whose references are numbers (the rest are text).
_NUMBERED = {"excerpt", "item", "objective", "unit_number", "exam"}
# Fields that look like references and are not: the model's own labels for things it writes, the caller's own ids.
OWN_FIELDS = {"key", "concept_key", "step_number", "step_index", "user_id", "project_id", "session_id"}


def remap(answer: Any, recorded: Anchors, new: Anchors) -> Any:
    """The answer with every reference moved from the recorded request's terms to the new request's. Raises Unmappable
    for a reference that cannot be moved. The answer's `⟨idN⟩` tokens come out numbered as in the new request."""

    def move(kind: str, ref: Any) -> Any:
        key = str(ref).strip()
        if kind in ("topic_key", "section", "unit_key"):
            key = key.upper()
        target = recorded.resolve(kind, key, new)
        return int(target) if kind in _NUMBERED else target

    def walk(value: Any, key: str, parent: Dict[str, Any]) -> Any:
        if isinstance(value, dict):
            return {k: walk(v, k, value) for k, v in value.items()}
        if isinstance(value, list):
            return [walk(v, key, parent) for v in value]
        if isinstance(value, bool):
            return value
        kind = REFERENCE_FIELDS.get(key)
        if kind and key in _ONLY_WITH and _ONLY_WITH[key] not in parent:
            kind = None
        if isinstance(value, int):
            return move(kind, value) if kind in _NUMBERED else value
        if isinstance(value, str):
            if kind and kind not in _NUMBERED and kind != "id" and value.strip():
                if key not in _MIXED or value.strip().upper() in recorded.by_ref.get(kind, {}):
                    value = move(kind, value)
            return _ID.sub(lambda m: move("id", m.group(0)), value)
        return value

    return walk(answer, "", {})
