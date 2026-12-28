"""The blocks of an image read as the page form A2a's readers return: markdown, maths as `$..$` and `$$..$$`, markdown
tables, fenced code, and a figure line (`![caption](figure:key)`) where a stored figure sits.

Figures: the reader does not cut a figure out of the page image (a crop by the model's own box is not reliable enough to
show a student as the file's picture). A figure the file itself holds (a picture the text read already stored) keeps its
stored image: the k-th figure block of the read takes the k-th stored figure of the page, and any stored figure left over
is appended at the end of the page, so no stored figure is lost. A figure block with no stored picture is written as a
`[Figure: description]` line of plain text, the form a model reads a figure line as, with its printed caption after it
as a paragraph of the page (the description is the reader's words, the caption is the file's).
"""
from __future__ import annotations

import re
from typing import List, Tuple

from app.services.document_processor.figures import clean_caption, figure_line
from app.services.document_processor.headings import heading, settle_headings
from app.services.document_processor.parse_types import ExtractedFigure
from app.services.page_reader.schema import PageBlock, PageCell, PageRead


def _runs(block: PageBlock) -> str:
    return "".join(f"${run.value.strip()}$" if run.kind == "math" else run.value for run in block.runs).strip()


def _cell(cell: PageCell) -> str:
    value = f"${cell.latex.strip()}$" if cell.latex.strip() else cell.text
    return " ".join(value.replace("|", "\\|").split())


def _table(block: PageBlock) -> str:
    rows: List[List[str]] = []
    for row in block.rows:
        cells: List[str] = []
        for cell in row.cells:
            cells.append(_cell(cell))
            cells += [""] * (max(cell.col_span, 1) - 1)
        rows.append(cells)
    if not rows:
        return ""
    width = max(len(row) for row in rows)
    rows = [row + [""] * (width - len(row)) for row in rows]
    lines = ["| " + " | ".join(rows[0]) + " |", "| " + " | ".join(["---"] * width) + " |"]
    lines += ["| " + " | ".join(row) + " |" for row in rows[1:]]
    return "\n".join(lines)


def _fence(block: PageBlock) -> str:
    longest = max((len(run) for run in re.findall(r"`+", block.code)), default=0)
    ticks = "`" * max(3, longest + 1)
    language = re.sub(r"[^A-Za-z0-9_+#.-]", "", block.language)[:20]
    return f"{ticks}{language}\n{block.code.strip(chr(10))}\n{ticks}"


def _unstored_figure(block: PageBlock) -> str:
    """The figure line, then the printed caption as a paragraph of the page. The caption is the file's text; the
    description is the reader's words, so only the description goes in the bracketed line."""
    description = clean_caption(block.description)
    line = f"[Figure: {description}]" if description else "[Figure]"
    caption = " ".join(block.caption.split())
    return f"{line}\n\n{caption}" if caption else line


_NUMBER_MARKER = re.compile(r"^\(?(\d{1,3})[.)]?$")


def _list_item(block: PageBlock, parent_level: int) -> str:
    """One list line in markdown. The reader returns the marker as printed ("•", "–", "(a)", "2)"), which markdown does
    not read as a list unless it is "-" or a number with a full stop, so the marker is mapped: a number keeps its number,
    any bullet becomes "-", and a letter marker stays in the text after a "-". Nesting is four spaces a level, which both
    a "-" and a "1." parent hold, and a level never jumps more than one below its parent (a first line indented four
    spaces would be a code block)."""
    level = min(max(block.level, 1), 3, parent_level + 1)
    marker = block.marker.strip()
    number = _NUMBER_MARKER.match(marker)
    text = _runs(block)
    if number and not marker.startswith("("):
        line = f"{int(number.group(1))}. {text}"
    elif marker and any(char.isalnum() for char in marker):
        line = f"- {marker} {text}"
    else:
        line = f"- {text}"
    return "    " * (level - 1) + line


def blocks_to_markdown(read: PageRead, stored: List[ExtractedFigure]) -> Tuple[str, List[ExtractedFigure]]:
    """(the page's markdown, the stored figures it keeps as figure lines). `stored` are the page's figures in page order
    (not the one that is the whole page)."""
    parts: List[str] = []
    kept: List[ExtractedFigure] = []
    # The items of one list are consecutive lines (a blank line between them would make a paragraph gap), and the
    # level of the item before one bounds its nesting.
    list_level = 0
    for block in read.blocks:
        if block.kind != "list_item":
            list_level = 0
        if block.kind == "heading":
            text = _runs(block)
            if text:
                parts.append(heading(block.level, text))
        elif block.kind == "paragraph":
            parts.append(_runs(block))
        elif block.kind == "list_item":
            after_item = list_level > 0
            line = _list_item(block, list_level)
            list_level = (len(line) - len(line.lstrip())) // 4 + 1
            # Joined to the item before it by one newline, so the list stays tight.
            if after_item:
                parts[-1] += "\n" + line
            else:
                parts.append(line)
        elif block.kind == "equation":
            latex = block.latex.strip()
            if latex:
                label = f"\\qquad\\text{{{block.label.strip()}}}" if block.label.strip() else ""
                parts.append(f"$$\n{latex}{label}\n$$")
        elif block.kind == "code":
            if block.code.strip():
                parts.append(_fence(block))
        elif block.kind == "table":
            if block.caption.strip():
                parts.append(block.caption.strip())
            parts.append(_table(block))
        elif block.kind == "figure":
            if len(kept) < len(stored):
                figure = stored[len(kept)]
                kept.append(figure)
                parts.append(figure_line(figure.key, figure.caption or block.caption))
            else:
                parts.append(_unstored_figure(block))
    for figure in stored[len(kept):]:
        kept.append(figure)
        parts.append(figure_line(figure.key, figure.caption))
    return settle_headings("\n\n".join(part for part in parts if part).strip()), kept
