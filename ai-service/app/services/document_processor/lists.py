"""Lists in page text, so the reader shows a list where the page has one.

A page reaches the chunker as markdown from several readers (pymupdf4llm for a PDF text layer, the image reader, the
Word and slide readers). A bullet set as a glyph ("•", "–", "▪") is not a markdown list marker, so a line that starts
with one renders as a paragraph, and a list whose items are split by blank lines renders with a paragraph gap between
items. `tidy_lists` runs on every page's text before it is cut into chunks, so every reader's output gets the same fix.
"""
from __future__ import annotations

import re
from typing import List

# Glyphs that are only ever bullets at the start of a line.
_GLYPH = "•●○◦▪▫■□‣⁃·"
# An en dash also starts sentences, so it is a bullet only inside a run of list items (the second level of a bullet list).
# An em dash is never one: it opens a sentence far more often.
_DASH = "–"

_MARKDOWN_ITEM = re.compile(r"^\s*(?:[-*+]|\d{1,3}[.)])\s+\S")
_GLYPH_ITEM = re.compile(rf"^(\s*)[{_GLYPH}]\s+(?=\S)")
_DASH_ITEM = re.compile(rf"^(\s*)[{_DASH}]\s+(?=\S)")
_FENCE = re.compile(r"^\s*(```|~~~)")


def tidy_lists(text: str) -> str:
    """The text with glyph bullets written as "- " and no blank lines between the items of a list. Code blocks and
    display maths are left as they are."""
    lines: List[str] = []
    in_code = in_math = False
    in_list = False  # the last non-blank line was a list item
    pending_blank = 0  # blank lines held back until we know whether the list goes on
    for line in text.split("\n"):
        if _FENCE.match(line):
            in_code = not in_code
        elif not in_code and line.strip() == "$$":
            in_math = not in_math
        if in_code or in_math or _FENCE.match(line) or line.strip() == "$$":
            lines += [""] * pending_blank + [line]
            pending_blank, in_list = 0, False
            continue
        if not line.strip():
            pending_blank += 1
            continue
        item = _GLYPH_ITEM.match(line) or (_DASH_ITEM.match(line) if in_list else None)
        if item:
            line = f"{item.group(1)}- {line[item.end():]}"
        is_item = bool(item) or bool(_MARKDOWN_ITEM.match(line))
        # Blank lines between two items are dropped (the list is tight); anywhere else they stay.
        lines += ([] if (is_item and in_list) else [""] * pending_blank) + [line]
        pending_blank = 0
        in_list = is_item
    lines += [""] * pending_blank
    return "\n".join(lines)
