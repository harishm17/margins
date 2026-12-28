"""Code fences and list markers, defined once for every step that reads markdown line by line: the heading step
(`headings`), the list step (`lists`), the captions of a PDF page (`pdf_figures`), the chunker, the notes generator and the
evals. No parser imports."""
from __future__ import annotations

import re
from itertools import groupby
from typing import Callable, List, Optional, Tuple

# Glyphs that are only ever bullets at the start of a line. `lists.tidy_lists` writes them as "- ".
GLYPH_BULLETS = "•●○◦▪▫■□‣⁃·"
# An en dash also starts sentences, so `tidy_lists` takes it for a bullet only inside a run of list items (the second
# level of a bullet list). An em dash is never one: it opens a sentence far more often.
DASH_BULLET = "–"
MARKDOWN_MARKER = r"(?:[-*+]|[0-9]{1,3}[.)])"
LIST_MARKER = rf"(?:{MARKDOWN_MARKER}|[{GLYPH_BULLETS}{DASH_BULLET}])"  # every form that is a list item or becomes one

# frontend/src/lib/markdown/code-fences.ts has the same rule: change both together. A block can be the first thing in a
# list item ("1. ```python").
_PREFIX = rf"^((?:[ \t]|{MARKDOWN_MARKER}[ \t])*)"
_FENCE = r"`{3,}(?=[^`]*$)|~{3,}"
_OPENING = re.compile(rf"{_PREFIX}({_FENCE})")
# Also a `$$` line. One that holds a second `$$` ("$$x^2$$") closes itself: it opens nothing.
_OPENING_OR_DISPLAY = re.compile(rf"{_PREFIX}({_FENCE}|\$\$(?![^\n]*\$\$))")
# Also a `$$` that is alone on its line or in its list item, the only form the readers write.
FENCE_OR_MATHS = re.compile(rf"{_PREFIX}({_FENCE}|\$\$(?=[ \t\r\n]*$))")
_CLOSING = re.compile(r"^[ \t]*(`{3,}|~{3,}|\$\$)[ \t\r\n]*$")
_SPACE = " \t\r\n"


def _indent(line: str) -> int:
    return len(line) - len(line.lstrip(" \t"))


class CodeFences:
    """Which lines of a page are code, read from the top; with `FENCE_OR_MATHS`, which are code or display maths. A block
    ends at a fence of the same character that is at least as long as the one that opened it, so a longer fence can hold a
    shorter one. A block that opens on the line of a list item also ends with the item: before the first line of text that
    is not indented into it."""

    def __init__(self, opening: "re.Pattern[str]" = _OPENING) -> None:
        self._opening = opening
        self.open = ""  # the fence of the block that is open
        self.column = 0  # where that fence stands when it is on the line of a list item, 0 elsewhere
        self.inside = False  # the last line read was in a block that was already open (its closing fence too)

    def end_item(self, line: str) -> None:
        """End the block of a list item when `line` is not part of the item."""
        if line.strip(_SPACE) and _indent(line) < self.column:
            self.open, self.column = "", 0

    def reads_code(self, line: str) -> bool:
        """Move past `line`. True when it is part of a block, its fences included."""
        self.end_item(line)
        self.inside = bool(self.open)
        if not self.inside:
            found = self._opening.match(line)
            if found:
                prefix, self.open = found.groups()
                self.column = len(prefix) if prefix.strip(" \t") else 0
            return bool(found)
        if _closes(line, self.open):
            self.open, self.column = "", 0
        return True


def _closes(line: str, mark: str) -> bool:
    closing = _CLOSING.match(line)
    return bool(closing and closing.group(1).startswith(mark))


def _item_block_end(lines: List[str], start: int, mark: str, is_heading: Callable[[str], bool]) -> Optional[int]:
    """The line that closes the block opened on the list item's line `start`. None when no line does: the item only names a
    fence ("- ``` opens a block"), or its block was never closed. The bare fences up to the next line that can only open a
    block tell which: blocks after the item use them in pairs, so an odd number means the first one closes the item's."""
    end, bare = None, 0
    for index in range(start + 1, len(lines)):
        if _closes(lines[index], mark):
            end = index if end is None else end
            bare += 1
            continue
        opening = _OPENING_OR_DISPLAY.match(lines[index])
        if is_heading(lines[index]) or (opening and opening.group(2).startswith(mark)):
            break
    return end if bare % 2 else None


def indent_item_blocks(text: str, is_heading: Callable[[str], bool] = lambda line: False) -> str:
    """The text with each code or `$$` block that opens on the line of a list item, but goes on left of the item's text,
    moved into the item. As written the item holds an empty block, and the closing fence opens one that takes in the rest of
    the page. `is_heading` knows the lines that are headings whatever stands above them: no block goes past one.

    `indentItemBlocks` in frontend/src/lib/markdown/join-broken-lists.ts does the same to what the page shows. Change both
    together: tests/fixtures/item_blocks.json is read by the tests of both."""
    lines = text.split("\n")
    blocks = CodeFences(_OPENING_OR_DISPLAY)
    for start in range(len(lines)):
        blocks.reads_code(lines[start])
        if blocks.inside or not blocks.column:
            continue
        end = _item_block_end(lines, start, blocks.open, is_heading)
        if end is None:
            continue
        written = [index for index in range(start + 1, end) if lines[index].strip(_SPACE)]
        shift = max([0] + [blocks.column - _indent(lines[index]) for index in written])
        for index in written:
            lines[index] = " " * shift + lines[index]
        lines[end] = " " * (blocks.column - _indent(lines[end])) + lines[end]
    return "\n".join(lines)


def code_runs(text: str) -> List[Tuple[bool, str]]:
    """The text in runs of whole lines, each with True when it is code. The runs joined by line ends are the text."""
    fences = CodeFences()
    return [(code, "\n".join(lines)) for code, lines in groupby(text.split("\n"), key=fences.reads_code)]
