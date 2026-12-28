"""Which lines of a page are headings.

A page is markdown, where a line that starts with "# " is a heading. The files say otherwise: "# of buckets" is a
sentence and "# add one" is a comment. So a reader marks the headings it writes (`heading`), from a Word style, a slide
title, a font size or a heading block of the image reader, and `settle_headings` runs once over the finished page:

- a marked line is a heading, also where a code block is still open above it (pymupdf4llm writes the heading first and
  the end of the block after it): the block ends before the heading;
- any other line outside a code block that starts with "# " is text and is escaped ("\\# of buckets"), which markdown
  shows as "# of buckets".

This module has no parser imports: the app and the limited child process both use it.
"""
from __future__ import annotations

import re
from typing import List

# Goes before the "#" of a heading a reader wrote. No reader's text holds it: XML cannot, and `pdf_headings` removes it.
_MARK = "\x00"
_FENCE = re.compile(r"^\s*(`{3,}|~{3,})(.*)$")
# "# " where markdown reads a heading: at the start of a line or of a list item.
_HASHES = re.compile(r"^( {0,3}|[ \t]*(?:[-*+]|\d{1,3}[.)])[ \t]+)(?=#{1,6}(?:[ \t]|$))")

# pymupdf4llm keeps only the length of the heading mark it is given, so its headings are marked with a run of "#" that
# no text has.
_PDF_EXTRA = 200
_PDF_HEADING = re.compile(rf"^#{{{_PDF_EXTRA}}}(?=#{{1,6}} )", re.MULTILINE)


def heading(level: int, text: str) -> str:
    """A heading line, for a reader to put in its page."""
    return f"{_MARK}{'#' * min(max(level, 1), 6)} {text}"


def is_heading(text: str) -> bool:
    return text.startswith(_MARK)


class PdfHeaders:
    """The font sizes that are headings (`pymupdf4llm.IdentifyHeaders`), marked so `pdf_headings` finds the lines."""

    def __init__(self, sizes):
        self.sizes = sizes

    def get_header_id(self, span: dict, page=None) -> str:
        mark = self.sizes.get_header_id(span, page=page)
        return "#" * _PDF_EXTRA + mark if mark else ""


def pdf_headings(markdown: str) -> str:
    """Text pymupdf4llm wrote with `PdfHeaders`, with its headings settled."""
    return settle_headings(_PDF_HEADING.sub(_MARK, markdown.replace(_MARK, "")))


def settle_headings(text: str) -> str:
    out: List[str] = []
    fence = ""  # the fence of the code block that is open
    cut = False  # a heading ended that block before its own end came
    for line in text.split("\n"):
        if is_heading(line):
            if fence and not cut:
                out.append(fence)
                cut = True
            out.append(line[len(_MARK):])
            continue
        found = _FENCE.match(line)
        closes = bool(fence and found and found.group(1).startswith(fence) and not found.group(2).strip())
        if cut:
            if not line.strip():
                out.append(line)
                continue
            cut = False
            if closes:  # the end of the block, already written before the heading
                fence = ""
                continue
            out.append(fence)  # more code after the heading
        if closes:
            fence = ""
        elif found and not fence:
            fence = found.group(1)
        elif not fence:
            line = _HASHES.sub(r"\1\\", line)
        out.append(line)
    if fence and not cut:  # a page does not leave a block open for the next one
        out.append(fence)
    return "\n".join(out)
