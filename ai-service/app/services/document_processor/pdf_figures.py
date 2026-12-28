"""Figures of a PDF page, written in place by pymupdf4llm and filtered here. Runs only inside the limited child.

pymupdf4llm can render the picture and vector-graphic regions of a page to image files and put a `![](path)` line
where each one sits in the text. This module asks it to, then keeps what is a figure:

- an image or drawing smaller than `MIN_FIGURE_SHARE` of the page in either direction is not (pymupdf4llm's own
  `image_size_limit`);
- an image that repeats on many pages (same bytes on at least `REPEAT_MIN_PAGES` pages and on `REPEAT_MIN_SHARE` of
  them) is a logo or a background, and is dropped by matching the rendered region to the image's place on the page;
- an image that covers nearly the whole page is a scan or a background: a page with only such images is read as it
  is today (its text is what A2b's image reader will replace), and where such an image sits with real figures its
  region is dropped;
- a region that comes out smaller than the sink's minimum is dropped by the sink.

A page with nothing left is read exactly as before (`ignore_images=True`), so text-only pages are unchanged.
A caption is the paragraph that starts "Figure N" right after the figure line (or two paragraphs before it);
it becomes the figure's caption and leaves the text. The caption ends where the next block begins (`_paragraphs`).
"""
from __future__ import annotations

import hashlib
import os
import re
import shutil

import pymupdf
import pymupdf4llm

from app.services.document_processor.figure_sink import FigureSink
from app.services.document_processor.figures import (
    CAPTION_START,
    MAX_CAPTION_CHARS,
    clean_caption,
    figure_line,
)
from app.services.document_processor.headings import pdf_headings
from app.services.document_processor.markdown_lines import GLYPH_BULLETS, MARKDOWN_MARKER, CodeFences
from app.services.document_processor.parse_types import ExtractedFigure

FIGURE_DPI = 110
MIN_FIGURE_SHARE = 0.07  # of the page width and height
WHOLE_PAGE_SHARE = 0.85
MAX_FIGURES_PER_PAGE = 8
CAPTION_LOOKAHEAD = 6  # paragraphs after the figure line searched for a caption
CAPTION_LOOKBEHIND = 2
REPEAT_MIN_PAGES = 3
REPEAT_MIN_SHARE = 0.2
GRAPHIC_MIN_PATHS = 3  # a drawing needs at least this many strokes before a page counts as having one

_MARKER = re.compile(r"^!\[\]\((?P<path>[^)\n]+)\)[ \t]*$", re.MULTILINE)
_SPACING_SLACK_PX = 3
_HEADING = re.compile(r"^#{1,6}[ \t]+\S")
# The first line of a block that is not running text: a heading, a list item, a table row, a quote or a code fence.
_BLOCK_START = re.compile(rf"^(?:#{{1,6}}[ \t]+\S|(?:{MARKDOWN_MARKER}|[{GLYPH_BULLETS}])[ \t]+\S|\||>|```|~~~)")


def _png_dimensions(data: bytes) -> tuple[int, int] | None:
    if data[:8] == b"\x89PNG\r\n\x1a\n" and data[12:16] == b"IHDR":
        return int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
    return None


class PdfFigureReader:
    def __init__(self, doc: pymupdf.Document, sink: FigureSink, work_dir: str):
        self.doc = doc
        self.sink = sink
        self.work_dir = work_dir
        self.repeated = self._repeated_images()

    # Which images repeat

    def _digest(self, xref: int) -> str | None:
        try:
            raw = self.doc.xref_stream_raw(xref)
        except Exception:
            return None
        return hashlib.sha1(raw).hexdigest() if raw else None

    def _repeated_images(self) -> set[str]:
        pages_with: dict[str, int] = {}
        for page in self.doc:
            seen = set()
            for entry in page.get_images(full=False):
                digest = self._digest(entry[0])
                if digest:
                    seen.add(digest)
            for digest in seen:
                pages_with[digest] = pages_with.get(digest, 0) + 1
        total = max(1, self.doc.page_count)
        return {d for d, n in pages_with.items() if n >= REPEAT_MIN_PAGES and n >= REPEAT_MIN_SHARE * total}

    # One page

    def _has_candidates(self, page: pymupdf.Page) -> bool:
        """Cheap test: could this page hold a figure? Pages that cannot are read as before."""
        if page.get_images(full=False):
            return True
        rect = page.rect
        paths = page.get_drawings()
        if len(paths) < GRAPHIC_MIN_PATHS:
            return False
        for cluster in page.cluster_drawings(drawings=paths):
            if cluster.width >= MIN_FIGURE_SHARE * rect.width and cluster.height >= MIN_FIGURE_SHARE * rect.height:
                return True
        return False

    def _dropped_sizes(self, page: pymupdf.Page) -> list[tuple[int, int]]:
        """Pixel sizes of the regions pymupdf4llm renders for images that are not figures here."""
        sizes = []
        scale = FIGURE_DPI / 72
        page_area = page.rect.width * page.rect.height
        for entry in page.get_images(full=False):
            digest = self._digest(entry[0])
            repeated = digest in self.repeated
            for rect in page.get_image_rects(entry[0]):
                if repeated or rect.width * rect.height >= WHOLE_PAGE_SHARE * page_area:
                    sizes.append((round(rect.width * scale), round(rect.height * scale)))
        return sizes

    def read_page(self, index: int, headers, margins=(0, 0, 0, 0)) -> tuple[str, list[ExtractedFigure]] | None:
        """(markdown with figure lines in place, the figures), or None when the page keeps no figure."""
        if not self.sink.enabled:
            return None
        page = self.doc[index]
        if not self._has_candidates(page):
            return None
        directory = os.path.join(self.work_dir, f"pdf-page-{index + 1}")
        os.makedirs(directory, exist_ok=True)
        try:
            raw = pymupdf4llm.to_markdown(
                self.doc,
                pages=[index],
                hdr_info=headers,
                margins=margins,
                write_images=True,
                image_path=directory,
                image_format="png",
                dpi=FIGURE_DPI,
                image_size_limit=MIN_FIGURE_SHARE,
            )
            return self._place_figures(pdf_headings(raw), page, index + 1)
        finally:
            shutil.rmtree(directory, ignore_errors=True)

    def _place_figures(self, raw: str, page: pymupdf.Page, number: int) -> tuple[str, list[ExtractedFigure]] | None:
        dropped = self._dropped_sizes(page)
        scale = FIGURE_DPI / 72
        page_px = (page.rect.width * scale, page.rect.height * scale)
        figures: list[ExtractedFigure] = []

        def replace(match: re.Match[str]) -> str:
            path = match.group("path")
            if path.rsplit(".", 1)[0].endswith("-full") or len(figures) >= MAX_FIGURES_PER_PAGE:
                return ""
            try:
                with open(path, "rb") as handle:
                    data = handle.read()
            except OSError:
                return ""
            size = _png_dimensions(data)
            if size is None:
                return ""
            if size[0] >= WHOLE_PAGE_SHARE * page_px[0] and size[1] >= WHOLE_PAGE_SHARE * page_px[1]:
                return ""
            if any(abs(size[0] - w) <= _SPACING_SLACK_PX and abs(size[1] - h) <= _SPACING_SLACK_PX for w, h in dropped):
                return ""
            figure = self.sink.add(data, number)
            if figure is None:
                return ""
            figures.append(figure)
            return "\n" + figure_line(figure.key) + "\n"

        text = _MARKER.sub(replace, raw)
        if not figures:
            return None
        return _place_with_captions(text, figures), figures


def _plain(text: str) -> str:
    return re.sub(r"[*_]", "", text.strip())


def _paragraphs(text: str) -> list[str]:
    """The blocks of the page. A blank line ends one, but pymupdf4llm does not write one before every block: a heading
    comes on the line right after the paragraph above it. So a heading is always a block of its own, and a caption
    ends at the first line that starts another block. Lines inside a code fence are left as they are."""
    blocks: list[str] = []
    fences = CodeFences()
    for chunk in text.split("\n\n"):
        block: list[str] = []
        for line in chunk.strip("\n").split("\n"):
            fences.reads_code(line)
            if block and not fences.inside and (
                _HEADING.match(line)
                or _HEADING.match(block[-1])
                or (_BLOCK_START.match(line) and CAPTION_START.match(_plain(block[0])))
            ):
                blocks.append("\n".join(block))
                block = []
            block.append(line)
        blocks.append("\n".join(block))
    return blocks


def _caption_of(paragraph: str) -> str | None:
    plain = _plain(paragraph)
    if plain and "](figure:" not in plain and len(plain) <= MAX_CAPTION_CHARS and CAPTION_START.match(plain):
        return plain
    return None


def _place_with_captions(text: str, figures: list[ExtractedFigure]) -> str:
    """Pair each figure with its caption and write the figure lines with their captions.

    A caption is a short paragraph that starts "Figure N". It is paired with the figure line next to it (up to
    `CAPTION_LOOKAHEAD` paragraphs after, `CAPTION_LOOKBEHIND` before); the paragraph leaves the text and the caption
    goes on the figure line. When a figure has no caption beside it and the page has exactly as many unpaired
    captions as unpaired figures, they are paired in reading order, and the figure line moves to its caption's place
    (pymupdf4llm puts figures where the layout finds room for them, not always beside their caption).
    """
    paragraphs = _paragraphs(text)
    position = {figure.key: index for index, paragraph in enumerate(paragraphs)
                for figure in figures if f"(figure:{figure.key})" in paragraph}
    ordered = sorted((figure for figure in figures if figure.key in position), key=lambda f: position[f.key])
    captions = {index: caption for index, paragraph in enumerate(paragraphs) if (caption := _caption_of(paragraph))}
    paired: dict[str, int] = {}
    used: set[int] = set()
    for figure in ordered:
        here = position[figure.key]
        following = [p for p in position.values() if p > here]
        limit = min(following, default=len(paragraphs))
        near = list(range(here + 1, min(here + 1 + CAPTION_LOOKAHEAD, limit)))
        near += list(range(here - 1, max(here - 1 - CAPTION_LOOKBEHIND, -1), -1))
        for index in near:
            if index in captions and index not in used:
                paired[figure.key] = index
                used.add(index)
                break
    loose_figures = [figure for figure in ordered if figure.key not in paired]
    loose_captions = [index for index in sorted(captions) if index not in used]
    moved: dict[int, ExtractedFigure] = {}
    if loose_figures and len(loose_figures) == len(loose_captions):
        for figure, index in zip(loose_figures, loose_captions):
            paired[figure.key] = index
            moved[index] = figure
    by_key = {figure.key: figure for figure in figures}
    for key, index in paired.items():
        by_key[key].caption = clean_caption(captions[index])
    moved_keys = {figure.key for figure in moved.values()}
    kept_captions = {index for key, index in paired.items() if key not in moved_keys}
    out: list[str] = []
    for index, paragraph in enumerate(paragraphs):
        if index in moved:
            out.append(figure_line(moved[index].key, moved[index].caption))
        elif index in kept_captions:
            continue
        else:
            for key, figure in by_key.items():
                if f"(figure:{key})" in paragraph:
                    if key in moved_keys:
                        paragraph = ""
                    else:
                        paragraph = paragraph.replace(figure_line(key), figure_line(key, figure.caption))
            if paragraph.strip():
                out.append(paragraph)
    return "\n\n".join(out)
