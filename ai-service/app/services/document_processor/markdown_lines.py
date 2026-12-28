"""Code fences and list markers, defined once for every step that reads markdown line by line: the heading step
(`headings`), the list step (`lists`), the captions of a PDF page (`pdf_figures`), the chunker, the notes generator and the
evals. No parser imports."""
from __future__ import annotations

import re
from itertools import groupby
from typing import List, Tuple

# Glyphs that are only ever bullets at the start of a line. `lists.tidy_lists` writes them as "- ".
GLYPH_BULLETS = "•●○◦▪▫■□‣⁃·"
# An en dash also starts sentences, so `tidy_lists` takes it for a bullet only inside a run of list items (the second
# level of a bullet list). An em dash is never one: it opens a sentence far more often.
DASH_BULLET = "–"
MARKDOWN_MARKER = r"(?:[-*+]|\d{1,3}[.)])"
LIST_MARKER = rf"(?:{MARKDOWN_MARKER}|[{GLYPH_BULLETS}{DASH_BULLET}])"  # every form that is a list item or becomes one

# frontend/src/lib/markdown/code-fences.ts has the same rule: change both together. A fence can be the first thing in
# a list item ("1. ```python").
_FENCE = re.compile(rf"^((?:[ \t]|{MARKDOWN_MARKER}[ \t])*)(`{{3,}}(?=[^`]*$)|~{{3,}})", re.ASCII)
_CLOSING = re.compile(r"^[ \t]*(`{3,}|~{3,})[ \t\r\n]*$")


class CodeFences:
    """Which lines of a page are code, read from the top. A block ends at a fence of the same character that is at least
    as long as the one that opened it, so a longer fence can hold a shorter one. A block that opens on the line of a list
    item also ends with the item: before the first line of text that is not indented into it."""

    def __init__(self) -> None:
        self.open = ""  # the fence of the block that is open
        self.column = 0  # where that fence stands when it is on the line of a list item, 0 elsewhere
        self.inside = False  # the last line read was in a block that was already open (its closing fence too)

    def end_item(self, line: str) -> None:
        """End the block of a list item when `line` is not part of the item."""
        if line.strip(" \t\r\n") and len(line) - len(line.lstrip(" \t")) < self.column:
            self.open, self.column = "", 0

    def reads_code(self, line: str) -> bool:
        """Move past `line`. True when it is part of a code block, its fences included."""
        self.end_item(line)
        self.inside = bool(self.open)
        if not self.inside:
            found = _FENCE.match(line)
            if found:
                prefix, self.open = found.groups()
                self.column = len(prefix) if prefix.strip(" \t") else 0
            return bool(found)
        closing = _CLOSING.match(line)
        if closing and closing.group(1).startswith(self.open):
            self.open, self.column = "", 0
        return True


def code_runs(text: str) -> List[Tuple[bool, str]]:
    """The text in runs of whole lines, each with True when it is code. The runs joined by line ends are the text."""
    fences = CodeFences()
    return [(code, "\n".join(lines)) for code, lines in groupby(text.split("\n"), key=fences.reads_code)]
