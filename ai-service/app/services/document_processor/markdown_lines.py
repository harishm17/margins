"""Code fences and list markers, defined once for every step that reads a page line by line: the heading step
(`headings`), the list step (`lists`), the captions of a PDF page (`pdf_figures`) and the chunker. No parser imports."""
from __future__ import annotations

import re

# Glyphs that are only ever bullets at the start of a line. `lists.tidy_lists` writes them as "- ".
GLYPH_BULLETS = "•●○◦▪▫■□‣⁃·"
# An en dash also starts sentences, so `tidy_lists` takes it for a bullet only inside a run of list items (the second
# level of a bullet list). An em dash is never one: it opens a sentence far more often.
DASH_BULLET = "–"
MARKDOWN_MARKER = r"(?:[-*+]|\d{1,3}[.)])"
LIST_MARKER = rf"(?:{MARKDOWN_MARKER}|[{GLYPH_BULLETS}{DASH_BULLET}])"  # every form that is a list item or becomes one

_FENCE = re.compile(r"^\s*(`{3,}(?=[^`]*$)|~{3,})(.*)$")


class CodeFences:
    """Which lines of a page are code, read from the top. A block ends at a fence of the same character that is at least
    as long as the one that opened it, so a longer fence can hold a shorter one."""

    def __init__(self) -> None:
        self.open = ""  # the fence of the block that is open

    def reads_code(self, line: str) -> bool:
        """Move past `line`. True when it is part of a code block, its fences included."""
        found = _FENCE.match(line)
        if not self.open:
            self.open = found.group(1) if found else ""
            return bool(found)
        if found and found.group(1).startswith(self.open) and not found.group(2).strip():
            self.open = ""
        return True
