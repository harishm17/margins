"""Running headers, running footers and printed page numbers of a PDF. Runs only inside the limited child.

A textbook page carries its chapter title, a section title, a page number or "Access for free at ..." in a strip along
the top or bottom edge. None of it is course content, and it lands in the middle of paragraphs once pages are joined
into chunks. `RunningText` finds those lines from the page geometry plus what the document repeats, and gives for each
page the clip that leaves them out. Every read of the page's text (markdown, text layer, routing facts, figure reader)
uses that one clip.

A printed page number is set apart from anything beside it: its own element with a wide gap to the title next to it
("188" at the left edge, "7 - Cellular Respiration" further in), or a phrase that says so ("page 3", "p. 3", "3 of 10",
"- 3 -"). Only such a number counts as one below. A number inside a run of words ("Problem 3", "1 Introduction",
"Question 4") is part of a heading, and a document with one numbered heading per page would otherwise look exactly like
a paginated book (found in review of the batch run, 2026-12-03: such headings were cut from the text).

A line is running text when it lies wholly in the top or bottom band of its page and one of these holds:

- it is only a number (a page number), or "page 3" / "3 of 10";
- its text, with its page numbers replaced by "#", appears at about the same height in the same band on at least a
  quarter of the pages (and at least two) of a document of three or more pages;
- it holds a page number that fits the document's page numbering: printed number minus page position is the same on a
  quarter of the pages (at least two). This finds a section title on one page only.

Kept as content: a line that is closer to the body than its own height, a line much larger than the page's body text
(a slide title, a heading high on the page) when it only matches by repetition, and a line that starts like a figure
or table caption. A page side is not clipped when content lies above (or below) the running text found there.
"""
from __future__ import annotations

import math
import re
from collections import Counter, defaultdict
from dataclasses import dataclass
from itertools import pairwise
from typing import Optional

import pymupdf

BAND_SHARE = 0.12  # of the page height, at the top and at the bottom
MIN_PAGES_TO_COMPARE = 3
REPEAT_MIN_SHARE = 0.25
REPEAT_MIN_PAGES = 2
HEIGHT_SLACK_SHARE = 0.02  # of the page height: the same line on two pages may sit this far apart
LARGE_TEXT_RATIO = 1.25  # a repeated line this much larger than the page's body text is a title, not boilerplate
CLIP_SLACK_PT = 0.5
ROW_SLACK_PT = 3.0  # lines whose tops are this close are on one row
MIN_GAP_LINES = 1.0  # empty space between running text and the body, in heights of the running line
MAX_TITLE_CHARS = 60  # a longer line beside a number is a sentence, not a header
APART_EM = 1.5  # a gap this many font sizes wide between two pieces of a row sets them apart (a word space is about 0.3)
JOIN_EM = 0.15  # pieces closer than this are one word

_PAGE_NUMBER = re.compile(r"^(?:page\s+)?\d{1,4}(?:\s*(?:of|/)\s*\d{1,4})?$", re.IGNORECASE)
# A group of a row that is only a page number: "188", "- 3 -", "3 of 10", "3/10".
_NUMBER_GROUP = re.compile(r"^[-–—]?\s*(\d{1,4})(?:\s*(?:of|/)\s*\d{1,4})?\s*[-–—]?$")
# A page number named as one inside a run of words: "page 3", "p. 3".
_NAMED_NUMBER = re.compile(r"\b(?:page|p\.)\s*(\d{1,4})\b", re.IGNORECASE)
_CAPTION_START = re.compile(r"^(?:figure|fig\.|table|chart|exhibit)\s*\d", re.IGNORECASE)


@dataclass(frozen=True)
class _Line:
    top: bool
    y0: float
    y1: float
    text: str
    size: float
    # The page numbers the line holds (set apart, or named as one), and its text with them replaced by "#".
    numbers: tuple[int, ...] = ()
    key: str = ""


def _read_row(spans: list[tuple[float, float, str, float]]) -> tuple[str, tuple[int, ...], str]:
    """(text, page numbers, key) of one row of the band, from its spans as (x0, x1, text, size)."""
    groups: list[list[tuple[float, float, str, float]]] = []
    for span in sorted(spans, key=lambda s: s[0]):
        if groups:
            last = groups[-1][-1]
            if span[0] - last[1] < APART_EM * max(span[3], last[3]):
                groups[-1].append(span)
                continue
        groups.append([span])
    texts = []
    for group in groups:
        text = group[0][2]
        for before, span in pairwise(group):
            text += ("" if span[0] - before[1] < JOIN_EM * span[3] else " ") + span[2]
        texts.append(" ".join(text.split()))
    numbers: list[int] = []
    keys: list[str] = []
    for text in texts:
        whole = _NUMBER_GROUP.match(text)
        if whole:
            numbers.append(int(whole.group(1)))
            keys.append("#")
            continue
        named = [int(m.group(1)) for m in _NAMED_NUMBER.finditer(text)] if len(text) <= MAX_TITLE_CHARS else []
        numbers.extend(named)
        keys.append(_NAMED_NUMBER.sub(lambda m: m.group(0)[: m.start(1) - m.start(0)] + "#", text).lower())
    return " ".join(texts), tuple(numbers), " ".join(" ".join(keys).split())


def _page_lines(page: pymupdf.Page) -> tuple[list[_Line], list[tuple[float, float]], float]:
    """(lines in the top or bottom band, (y0, y1) of every other line, the page's body text size)."""
    height = page.rect.height
    top_edge = page.rect.y0 + BAND_SHARE * height
    bottom_edge = page.rect.y1 - BAND_SHARE * height
    in_band: list[_Line] = []
    elsewhere: list[tuple[float, float]] = []
    pieces: list[tuple] = []
    sizes: Counter = Counter()
    for block in page.get_text("dict").get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            spans = [s for s in line.get("spans", []) if s.get("text", "").strip()]
            if not spans:
                continue
            size = max(s["size"] for s in spans)
            for span in spans:
                sizes[round(span["size"], 1)] += len(span["text"].strip())
            x0, y0, x1, y1 = line["bbox"]
            parts = [(s["bbox"][0], s["bbox"][2], s["text"], s["size"]) for s in spans]
            if y1 <= top_edge:
                pieces.append((True, x0, y0, y1, parts, size))
            elif y0 >= bottom_edge:
                pieces.append((False, x0, y0, y1, parts, size))
            else:
                elsewhere.append((y0, y1))
    body = sizes.most_common(1)[0][0] if sizes else 0.0
    # Pieces that share a row ("188" at the left, a title in the middle) are one line of running text.
    pieces.sort(key=lambda p: (not p[0], p[2], p[1]))
    rows: list[list[tuple]] = []
    for piece in pieces:
        if rows and rows[-1][0][0] == piece[0] and abs(rows[-1][0][2] - piece[2]) <= ROW_SLACK_PT:
            rows[-1].append(piece)
        else:
            rows.append([piece])
    for row in rows:
        text, numbers, key = _read_row([part for piece in row for part in piece[4]])
        in_band.append(
            _Line(
                row[0][0],
                min(p[2] for p in row),
                max(p[3] for p in row),
                text,
                max(p[5] for p in row),
                numbers,
                key,
            )
        )
    return in_band, elsewhere, body


class RunningText:
    """Which lines of each page are running text, as the margins that cut them off."""

    def __init__(self, doc: pymupdf.Document):
        self.doc = doc
        self._margins: dict[int, tuple[float, float, float, float]] = {}
        pages = doc.page_count
        found: dict[int, tuple[list[_Line], list[tuple[float, float]], float]] = {}
        for index in range(pages):
            page = doc[index]
            if page.rotation != 0 or page.rect.height <= 0:
                continue
            try:
                found[index] = _page_lines(page)
            except Exception:
                continue
        removed = self._decide(found, pages)
        for index, lines in removed.items():
            margins = self._margins_for(doc[index], found[index], lines)
            if margins != (0.0, 0.0, 0.0, 0.0):
                self._margins[index] = margins

    @staticmethod
    def _needed(pages: int) -> int:
        return max(REPEAT_MIN_PAGES, math.ceil(REPEAT_MIN_SHARE * pages))

    def _decide(self, found, pages: int) -> dict[int, list[_Line]]:
        compare = pages >= MIN_PAGES_TO_COMPARE
        needed = self._needed(pages)
        repeated: set[tuple[bool, str]] = set()
        offset_pages: dict[int, set[int]] = defaultdict(set)
        if compare:
            # (band, key) -> page -> heights of the line on that page
            seen: dict[tuple[bool, str], dict[int, list[float]]] = defaultdict(lambda: defaultdict(list))
            for index, (lines, _, _) in found.items():
                for line in lines:
                    seen[(line.top, line.key)][index].append(line.y0 / max(1.0, self.doc[index].rect.height))
                    for token in line.numbers:
                        offset_pages[token - (index + 1)].add(index)
            for key, by_page in seen.items():
                if not key[1] or not (re.search(r"[a-z]", key[1]) or key[1] == "#" or _PAGE_NUMBER.match(key[1])):
                    continue
                heights = sorted(h for hs in by_page.values() for h in hs)
                best = max(sum(1 for h in heights if abs(h - mid) <= HEIGHT_SLACK_SHARE) for mid in heights)
                if len(by_page) >= needed and best >= needed:
                    repeated.add(key)
        offset = None
        if compare and offset_pages:
            candidate, supporting = max(offset_pages.items(), key=lambda item: len(item[1]))
            if len(supporting) >= needed:
                offset = candidate
        removed: dict[int, list[_Line]] = {}
        for index, (lines, _, body) in found.items():
            for line in lines:
                if _CAPTION_START.match(line.text):
                    continue
                drop = bool(_PAGE_NUMBER.match(line.text))
                if not drop and offset is not None:
                    drop = any(n - (index + 1) == offset for n in line.numbers)
                if not drop and (line.top, line.key) in repeated:
                    drop = not (body > 0 and line.size > LARGE_TEXT_RATIO * body)
                if drop:
                    removed.setdefault(index, []).append(line)
        # A header or footer stands apart from the body: keep a candidate that touches the content next to it.
        for index in list(removed):
            lines, elsewhere, _ = found[index]
            chosen = {id(line) for line in removed[index]}
            others = [(l.y0, l.y1) for l in lines if id(l) not in chosen] + elsewhere
            removed[index] = [line for line in removed[index] if self._apart(line, others)]
            if not removed[index]:
                del removed[index]
        return removed

    @staticmethod
    def _apart(line: _Line, others: list[tuple[float, float]]) -> bool:
        height = max(1.0, line.y1 - line.y0)
        if line.top:
            gaps = [y0 - line.y1 for y0, y1 in others if y0 >= line.y1 - 1]
        else:
            gaps = [line.y0 - y1 for y0, y1 in others if y1 <= line.y0 + 1]
        return not gaps or min(gaps) >= MIN_GAP_LINES * height

    @staticmethod
    def _margins_for(page, found, lines: list[_Line]) -> tuple[float, float, float, float]:
        in_band, elsewhere, _ = found
        gone = {id(line) for line in lines}
        kept = [(l.y0, l.y1) for l in in_band if id(l) not in gone] + elsewhere
        top = 0.0
        bottom = 0.0
        tops = [l for l in lines if l.top]
        if tops:
            edge = max(l.y1 for l in tops) + CLIP_SLACK_PT
            if all((y0 + y1) / 2 >= edge for y0, y1 in kept):
                top = edge - page.rect.y0
        bottoms = [l for l in lines if not l.top]
        if bottoms:
            edge = min(l.y0 for l in bottoms) - CLIP_SLACK_PT
            if all((y0 + y1) / 2 <= edge for y0, y1 in kept):
                bottom = page.rect.y1 - edge
        return (0.0, top, 0.0, bottom)

    def margins(self, index: int) -> tuple[float, float, float, float]:
        """(left, top, right, bottom) distances to leave out of page `index`, for pymupdf4llm.to_markdown."""
        return self._margins.get(index, (0.0, 0.0, 0.0, 0.0))

    def clip(self, index: int) -> Optional[pymupdf.Rect]:
        """The part of page `index` that is content, or None when the whole page is."""
        margins = self._margins.get(index)
        if margins is None:
            return None
        left, top, right, bottom = margins
        return self.doc[index].rect + (left, top, -right, -bottom)

    def page_text(self, index: int) -> str:
        """The text layer of page `index` without running text."""
        return self.doc[index].get_text(clip=self.clip(index))
