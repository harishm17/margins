"""The both-ways check of an image read of a typed page against the page's own text layer.

A typed page has a text layer, so the read can be compared with it:

- Invented: a sentence of the read's prose (maths and code left out) whose word pairs mostly do not occur in the text
  layer. Prose that the file does not hold is the failure that matters most, since a student studies from it.
- Left out: text-layer words the read does not have, as a share of the layer's words, and any stretch of the layer
  (a paragraph or more) that the read hardly covers.

A page that fails keeps its text read. A scan or a picture-only slide has no text layer, so there is nothing to compare
it with: `check_read` is never called for it, and its protection against invented text is the stronger model
(`VISION_SCAN_MODEL`) and the prompt's never-guess rules.

The layer is the file's own text, which holds formula characters and symbols as the PDF stores them, often garbled; they
are not compared (only words of three letters or more are counted as left out).
"""
from __future__ import annotations

import re
import unicodedata
from collections import Counter
from dataclasses import dataclass
from typing import List

from app.services.page_reader.schema import PageRead

# A sentence of at least this many words is checked for invented text.
INVENTED_MIN_WORDS = 6
# It is invented when this share of its word pairs (or more) does not occur in the text layer.
INVENTED_UNSEEN_SHARE = 0.6
# The read fails when it leaves out more than this share of the text layer's words.
LEFT_OUT_MAX_SHARE = 0.15
# A stretch of this many layer words that the read covers less than LEFT_OUT_WINDOW_COVERAGE of is a left-out paragraph.
LEFT_OUT_WINDOW_WORDS = 25
LEFT_OUT_WINDOW_COVERAGE = 0.4
# Pages with fewer layer words than this have too little to compare (a title page, a divider slide).
MIN_LAYER_WORDS = 10

_WORD = re.compile(r"[^\W_]+", re.UNICODE)
_SENTENCE_END = re.compile(r"(?<=[.!?])\s+|\n+")


@dataclass
class CheckResult:
    ok: bool
    reason: str = ""  # "invented" or "left_out" when not ok
    detail: str = ""  # a measure for the log, never page text


def _words(text: str) -> List[str]:
    return _WORD.findall(unicodedata.normalize("NFKC", text).lower())


def _prose(read: PageRead) -> str:
    """The read's words as prose: headings, paragraphs, list items, captions and table cells, not maths or code."""
    parts: List[str] = []
    for block in read.blocks:
        if block.kind in ("heading", "paragraph", "list_item"):
            parts.append(" ".join(run.value for run in block.runs if run.kind == "text"))
        elif block.kind == "table":
            parts.append(block.caption)
            parts.extend(cell.text for row in block.rows for cell in row.cells)
        elif block.kind == "figure":
            parts.append(block.caption)  # a figure's description is the reader's own words, not the file's
    return "\n".join(parts)


def _everything(read: PageRead) -> str:
    parts: List[str] = []
    for block in read.blocks:
        parts.append(" ".join(run.value for run in block.runs))
        parts += [block.latex, block.label, block.code, block.caption]
        parts.extend(f"{cell.text} {cell.latex}" for row in block.rows for cell in row.cells)
    return "\n".join(parts)


def invented_sentences(read: PageRead, layer_words: List[str]) -> int:
    pairs = set(zip(layer_words, layer_words[1:]))
    count = 0
    for sentence in _SENTENCE_END.split(_prose(read)):
        words = _words(sentence)
        if len(words) < INVENTED_MIN_WORDS:
            continue
        sentence_pairs = list(zip(words, words[1:]))
        unseen = sum(1 for pair in sentence_pairs if pair not in pairs)
        if unseen / len(sentence_pairs) >= INVENTED_UNSEEN_SHARE:
            count += 1
    return count


def left_out(read: PageRead, layer_words: List[str]) -> tuple[float, int]:
    """(share of the layer's words the read leaves out, number of left-out stretches)."""
    have = Counter(_words(_everything(read)))
    vocabulary = set(have)
    counted = [word for word in layer_words if len(word) >= 3 and word.isalpha()]
    missing = 0
    remaining = Counter(have)
    for word in counted:
        if remaining[word] > 0:
            remaining[word] -= 1
        else:
            missing += 1
    share = missing / len(counted) if counted else 0.0
    stretches = 0
    if len(layer_words) >= LEFT_OUT_WINDOW_WORDS:
        step = LEFT_OUT_WINDOW_WORDS // 2
        for start in range(0, len(layer_words) - LEFT_OUT_WINDOW_WORDS + 1, step):
            window = layer_words[start : start + LEFT_OUT_WINDOW_WORDS]
            covered = sum(1 for word in window if word in vocabulary)
            if covered / len(window) < LEFT_OUT_WINDOW_COVERAGE:
                stretches += 1
    return share, stretches


def check_read(read: PageRead, layer_text: str) -> CheckResult:
    """Compare the read of a typed page with its text layer. Fails on invented prose first, then on left-out text."""
    layer_words = _words(layer_text)
    if len(layer_words) < MIN_LAYER_WORDS:
        return CheckResult(True)
    invented = invented_sentences(read, layer_words)
    if invented:
        return CheckResult(False, "invented", f"{invented} sentence(s) with word pairs the text layer lacks")
    share, stretches = left_out(read, layer_words)
    if share > LEFT_OUT_MAX_SHARE or stretches:
        return CheckResult(
            False, "left_out", f"{share:.0%} of the text layer's words missing, {stretches} stretch(es)"
        )
    return CheckResult(True)
