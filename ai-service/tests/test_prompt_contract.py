"""Each prompt builder's request, for one frozen input, pinned by hash.

This is not a test of wording. The replay recordings of the workflow suite are keyed by the request text, so a prompt
that changes by one character misses every recording of its call, and a re-record costs real money. A prompt change
is welcome when it is meant; this test makes it a visible, deliberate step: it fails, and the failure says which
prompt moved. Then update the hash here, and re-seed or re-record the recordings of that call (docs: see the
module docstring of app/services/llm/replay_provider.py). No model is called.

"""
from __future__ import annotations

import hashlib
import json
from typing import Any, Callable, Dict, List

import pytest

from app.services.concepts.extractor import extraction_messages
from app.services.concepts.linker import link_messages
from app.services.content_generator.context import content_messages
from app.services.content_generator.gap_explainer import _messages as gap_messages
from app.services.content_generator.support_check import _messages as support_messages
from app.services.course_planner import Section, plan_messages
from app.services.exam_relevance import _messages as relevance_messages
from app.services.exam_style import _messages as style_messages
from app.services.llm.base import ImagePart, LLMMessage
from app.services.llm.replay_provider import normalise
from app.services.page_reader.reader import build_messages as page_messages

CHUNKS: List[Dict[str, Any]] = [
    {
        "id": f"00000000-0000-4000-8000-00000000000{n}",
        "material_id": "00000000-0000-4000-8000-0000000000aa",
        "filename": "lecture-2.pdf",
        "chunk_text": f"Merge sort splits the list in half (part {n}).",
        "section_hierarchy": "Chapter 2 > Sorting",
        "page_start": n,
        "page_end": n,
    }
    for n in (1, 2, 3)
]
TOPIC = {"name": "Sorting", "description": "How lists are put in order."}
CONCEPTS = {
    "c1": {"topic_id": "t1", "name": "Merge sort", "summary": "Split, sort, merge."},
    "c2": {"topic_id": "t2", "name": "Hash table", "summary": "Keys map to buckets."},
}


def _digest(messages: List[LLMMessage]) -> str:
    """The request as replay keys it: roles, text and cache flag, with ids numbered by first appearance."""
    body = [[m.role, m.content if isinstance(m.content, str) else str(m.content), bool(getattr(m, "cache", False))] for m in messages]
    text, _ = normalise(json.dumps(body, ensure_ascii=False))
    return hashlib.sha256(text.encode()).hexdigest()[:16]


def _sections() -> List[Section]:
    return [Section(id="S1", material_id="m1", filename="lecture-2.pdf", chunk_start=0, chunk_end=2, page_start=1, page_end=3, tokens=900, heading="Sorting", snippet="Merge sort splits")]


BUILDERS: Dict[str, Callable[[], List[LLMMessage]]] = {
    "link_concepts": lambda: link_messages(CONCEPTS, {"t1": "Sorting", "t2": "Hashing"}, {"c1": ["splits"], "c2": []}, [("c1", "c2")]),
    "content v2": lambda: content_messages("Sorting", "How lists are put in order.", CHUNKS, "Write the notes.", course_map="Sorting; Hashing"),
    "content v1": lambda: content_messages("Sorting", "How lists are put in order.", CHUNKS, "Write the notes.", v2=False),
    "concept extraction": lambda: extraction_messages(TOPIC, CHUNKS, "Sorting; Hashing", ["Explain merge sort"], {}),
    "course plan": lambda: plan_messages("Algorithms", _sections(), syllabus_text="Week 1: sorting", exam_names=["midterm.pdf"]),
    "exam relevance": lambda: relevance_messages(
        [{"key": "T1", "name": "Sorting", "objectives": ["Explain merge sort"]}], [{"filename": "midterm.pdf", "body": "1. Sort [3,1,2]."}]
    ),
    "exam style": lambda: style_messages("1. Sort [3,1,2]. Show your steps.", "midterm.pdf"),
    "gap explainer": lambda: gap_messages(
        "Sorting",
        [{"id": "g1", "text": "Merge sort halves the list.", "misconception": "", "concept_name": "Merge sort"}],
        CHUNKS[:1],
        {"g1": 1},
    ),
    "support check": lambda: support_messages([{"question": "What does merge sort do?", "answer": "Splits"}], [[1]], CHUNKS, [1]),
    "page read": lambda: page_messages(ImagePart(data=b"png", media_type="image/png"), "Page 3", None),
}

# The pinned requests. Update one on purpose when its prompt is changed on purpose (see the docstring).
EXPECTED: Dict[str, str] = {
    "concept extraction": "e5b785a4d1c5a466",
    "content v1": "1f6f37729e3c14fd",
    "content v2": "2635002ca2348906",
    "course plan": "824a530a4e1960c3",
    "exam relevance": "b4f08b5b68badff3",
    "exam style": "0ab961171578a8bd",
    "gap explainer": "2d0f2dd6fba76038",
    "link_concepts": "d3ecd221c1bf66f2",
    "page read": "fc1b7f92bdb2c5ab",
    "support check": "c6350008fff27c35",
}


@pytest.mark.parametrize("name", sorted(BUILDERS))
def test_a_prompt_builder_gives_the_request_the_recordings_were_made_for(name):
    assert name in EXPECTED, f"{name}: {_digest(BUILDERS[name]())}"
    assert _digest(BUILDERS[name]()) == EXPECTED[name], f"the {name} prompt changed: its recordings no longer match"

