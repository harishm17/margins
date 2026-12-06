"""What a reference in a model's answer points at, in terms that survive a changed request.

A recorded answer points at things by position: `⟨id3⟩` is the third id to appear in the request, `2` is the second
excerpt, `S4` the fourth outline section, `0` the first objective. When replay finds a recording by slot, the new
request may list the same things in another order, so the answer is mapped onto it: each reference is turned into an
anchor (what the reference labels, written in the recorded request), the anchor is looked up in the new request, and
the reference is replaced by the new request's own. A reference resolves by content only: its anchor must name exactly
one thing in the recorded request and exactly one in the new one, and no two references of an answer may land on the same
new thing. Anything else (an anchor that is gone, shared, or found twice) cannot be mapped and the recording is an invalid
fixture. Position never stands in for content: three rounds of review found a wrong replay in each place a reference was
mapped by where it sat. (The one list that is read by place, the grader's concepts listed by bare id, is a list whose
ordered names the call's slot states, so its places are its content.)

Anchors are read from the text of a request (the `request` a recording stores with the values it replaced, and the text of
a new request with its own), in the request's real dates and emails: a file called `notes 2026-09-01.pdf` is that name,
not "the first date". Ids stay placeholders (they are what the answer says), and anchors never contain one. The hash is
plain (no slot gate), since a mapping must work whatever the slot setting.
"""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any, Dict, Iterator, List, Optional, Tuple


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


_SPACE = re.compile(r"\s+")


def digest(text: Any) -> str:
    """A short hash of text for an anchor: case and spacing do not change it, and neither does the numbering of ids."""
    flat = _SPACE.sub(" ", _ID.sub("⟨id⟩", str(text))).strip().lower()
    return hashlib.sha256(flat.encode()).hexdigest()[:12]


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

    def resolve(self, kind: str, ref: str, new: "Anchors") -> str:
        """The new request's reference for this recorded one, by its anchor alone. Raises Unmappable."""
        anchor = self.by_ref.get(kind, {}).get(ref)
        if anchor is None:
            raise Unmappable(f"it points at {kind} {ref}, which the recorded request does not describe")
        if len(self.by_anchor[kind][anchor]) > 1:
            raise Unmappable(f"it points at {kind} {ref}, which the recorded request cannot tell from another")
        found = new.by_anchor.get(kind, {}).get(anchor, [])
        if not found:
            raise Unmappable(f"it points at {kind} {ref}, which this request no longer has")
        if len(found) > 1:
            raise Unmappable(f"it points at {kind} {ref}, which this request cannot tell from another")
        return found[0]


def _result_identity(text: str) -> str:
    """A tool result's digest with its ids taken out; for JSON, with its lists in a fixed order too, so the same things
    listed the other way round are the same result."""
    try:
        parsed = json.loads(text)
    except ValueError:
        return digest(text)
    return digest(json.dumps(_canonical(parsed), sort_keys=True, ensure_ascii=False))


def _canonical(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: _canonical(item) for key, item in value.items()}
    if isinstance(value, list):
        return sorted((_canonical(item) for item in value), key=lambda item: json.dumps(item, sort_keys=True, ensure_ascii=False))
    return _ID.sub("⟨id⟩", value) if isinstance(value, str) else value


def _ids_in_result(text: str) -> Iterator[Tuple[str, str]]:
    """(id, where it sits) for each id in a tool result. A result is JSON (the voice tools'): an id sits at its key path
    with no list places, beside the plain values of its object (a concept's name), so a list of ids in another order maps
    by what each one is, and ids in a bare list are alike. Other text: the 40 characters before the id, read with ids
    folded, so the numbering of the ids before it does not move them."""
    try:
        parsed = json.loads(text)
    except ValueError:
        for match in _ID.finditer(text):
            yield match.group(0), _ID.sub("⟨id⟩", text[: match.start()])[-40:]
        return
    yield from _json_ids(parsed, "")


def _plain(item: Any) -> bool:
    """A value that says what its object is: a number, a flag, or text without an id."""
    return isinstance(item, (int, float, bool)) or (isinstance(item, str) and not _ID.search(item))


def _json_ids(value: Any, path: str) -> Iterator[Tuple[str, str]]:
    if isinstance(value, dict):
        beside = json.dumps({key: item for key, item in value.items() if _plain(item)}, sort_keys=True, ensure_ascii=False)
        items: List[Tuple[str, Any]] = [(f"{path}.{key}", item) for key, item in value.items()]
    elif isinstance(value, list):
        beside, items = "", [(f"{path}[]", item) for item in value]
    else:
        return
    for where, item in items:
        if isinstance(item, str):
            for match in _ID.finditer(item):
                yield match.group(0), f"{where}|{beside}|{_ID.sub('⟨id⟩', item)}"
        else:
            yield from _json_ids(item, where)


def _tool_results(value: Any) -> List[str]:
    """The text of every tool result in a request's messages (a voice turn's earlier tool calls)."""
    if isinstance(value, dict):
        if value.get("type") == "tool_result":
            return ["\n".join(strings_of(value.get("content")))]
        return [text for item in value.values() for text in _tool_results(item)]
    if isinstance(value, list):
        return [text for item in value for text in _tool_results(item)]
    return []


_VALUE = re.compile(r"⟨(?:date|email)\d+⟩")


def anchors_of(request_text: str, values: Optional[Dict[str, str]] = None) -> Anchors:
    """The anchors of a request, given its normalised JSON text (`_Request.text`, or a recording's `request`) and the
    values it replaced. The dates and emails go back in before anything is read (they are real names and headings, and
    their numbers mean "the first one of this request", which another request does not share); ids stay."""
    found = Anchors()
    if values:
        request_text = _VALUE.sub(lambda m: json.dumps(values.get(m.group(0), m.group(0)), ensure_ascii=False)[1:-1], request_text)
    try:
        body = json.loads(request_text)
    except ValueError:
        return found
    prose = "\n".join(strings_of(body))

    # concept ids and claim ids and chunk ids: the placeholders of the request
    for attrs, inner in tags_of(prose, "concept"):
        if "id" in attrs and _ID.fullmatch(attrs["id"]):
            found.add("id", attrs["id"], f"concept:{_first_name(inner)}|{digest(attrs.get('topic', ''))}")
    # An excerpt is what it says: its file, pages, section and text.
    for attrs, inner in tags_of(prose, "excerpt"):
        if "source" in attrs:
            anchor = f"excerpt:{digest(attrs['source'])}|{digest(attrs.get('location', ''))}|{digest(attrs.get('section', ''))}|{digest(inner)}"
        else:
            anchor = f"excerpt-text:{digest(inner)}"
        if "chunk_id" in attrs and _ID.fullmatch(attrs["chunk_id"]):
            found.add("id", attrs["chunk_id"], anchor)
        if "index" in attrs:
            found.add("excerpt", attrs["index"], anchor)
    shown = body.get("excerpts") if isinstance(body, dict) else None
    if isinstance(shown, list):  # a cited answer's excerpts: JSON, one `ref` each
        for item in shown:
            if isinstance(item, dict) and isinstance(item.get("ref"), str):
                for token in _ID.findall(item["ref"]):
                    found.add("id", token, f"chunk:{digest(item.get('title', ''))}|{digest(item.get('text', ''))}")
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

    # the planner's outline (a section is its file, pages and heading), the course it is added to, the exam topics and
    # files, the units to order
    for match in re.finditer(r"(?m)^(S\d+) \| ([^|\n]*) \| ([^|\n,]*), \d+ tokens \| ([^|\n]*) \|", prose):
        found.add("section", match.group(1), f"section:{digest(match.group(2))}|{digest(match.group(3))}|{digest(match.group(4))}")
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

    # an id that only a tool result names (a voice turn's `get_concept_to_explain`): the result (`_result_identity`), and
    # where the id sits in it (`_ids_in_result`); two ids that sit alike share an anchor and map nothing
    for text in _tool_results(body):
        base = f"tool:{_result_identity(text)}"
        for ref, where in _ids_in_result(text):
            if ref not in found.by_ref.get("id", {}):
                found.add("id", ref, f"{base}|{digest(where)}")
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

    landed: Dict[Tuple[str, str], str] = {}

    def move(kind: str, ref: Any) -> Any:
        key = str(ref).strip()
        if kind in ("topic_key", "section", "unit_key"):
            key = key.upper()
        target = recorded.resolve(kind, key, new)
        if landed.setdefault((kind, target), key) != key:
            raise Unmappable(f"it points at {kind} {landed[(kind, target)]} and {kind} {key}, which land on the same thing in this request")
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
