"""Turn uploaded study materials into markdown pages.

Every format ends up as a list of pages of markdown text: headings as `#` lines, tables as
markdown tables. PDFs come out of pymupdf4llm one page at a time, so each chunk can later be
traced to its pages. PPTX is one page per slide. DOCX has no page breaks to read, so it is a
single page with no page number.

This module runs only inside the limited child process (`sandbox_child.py`); the app reads
files through `sandbox.parse_document`. It is blocking and single-threaded.
"""
from __future__ import annotations

import hashlib
import logging
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import zipfile
from collections import Counter
from itertools import groupby
from pathlib import Path
from typing import Iterator, List, Optional

# pymupdf loads an ONNX layout model when `pymupdf.layout` can be imported, which costs seconds and
# about 3 GB of address space. Layout mode is off (see below), so keep that import from working.
sys.modules["pymupdf.layout"] = None  # type: ignore[assignment]

import pymupdf
import pymupdf4llm
from docx import Document
from docx.oxml import parse_xml
from docx.oxml.ns import qn
from docx.table import Table
from docx.text.hyperlink import Hyperlink
from docx.text.paragraph import Paragraph
from docx.text.run import Run
from pptx import Presentation
from pptx.enum.shapes import MSO_SHAPE_TYPE
from pptx.shapes.group import GroupShape

from app.services.document_processor.figure_sink import FigureSink
from app.services.document_processor.figures import (
    CAPTION_START,
    MAX_CAPTION_CHARS,
    clean_caption,
    figure_line,
    without_figures,
)
from app.services.document_processor.omml import M_NS, omml_to_latex
from app.services.document_processor.page_images import (
    PageImageSink,
    PdfPageFacts,
    draw_pages,
    render_pdf_page,
    render_picture,
)
from app.services.document_processor.pdf_figures import PdfFigureReader
from app.services.document_processor.pdf_running_text import RunningText
from app.services.document_processor.headings import PdfHeaders, heading, is_heading, pdf_headings, settle_headings
from app.services.document_processor.vision_routing import (
    PICTURE_PAGE,
    PICTURE_PAGE_MAX_CHARS,
    PICTURE_PAGE_SHARE,
    SCAN_REASONS,
    PageFacts,
    route_page,
)
from app.services.document_processor.parse_types import (
    EMPTY_PAGE_ALNUM_CHARS,
    MAX_HEADING_CHARS,
    SUPPORTED_EXTENSIONS,
    ExtractedDocument,
    ExtractedFigure,
    ExtractedPage,
    ParseLimits,
    ParseRefused,
    UnreadableDocumentError,
    _alnum_count,
    infer_extension,
)

logger = logging.getLogger(__name__)

CORRUPT_NOTE = "This file could not be read. It may be corrupt."
DOCX_CHARS_PER_PAGE = 2400  # page-count estimate only; DOCX has no real pages to count

# The plain heading detection (font sizes across the whole document) is the one that stays
# consistent between pages. Layout mode decides each page on its own and would give "2.2" a
# different level on page 2 than "2.1" had on page 1.
pymupdf4llm.use_layout(False)

class _TextBudget:
    """Counts extracted characters and stops the read once the cap is passed."""

    def __init__(self, max_chars: int):
        self.max_chars = max_chars
        self.used = 0

    def add(self, text: str) -> None:
        self.used += len(text)
        if self.used > self.max_chars:
            raise ParseRefused("too_much_text")


def _normalize_text(text: str) -> str:
    text = text.replace("\x00", "").replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"[ \t]+\n", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _clean_table_cell(text: str) -> str:
    return " ".join(text.split()).replace("|", "\\|")


def _markdown_table(rows: List[List[str]]) -> str:
    """Markdown table from rows of cell text; the first row is the header."""
    rows = [row for row in rows if any(cell for cell in row)]
    if not rows:
        return ""
    width = max(len(row) for row in rows)
    rows = [row + [""] * (width - len(row)) for row in rows]
    lines = ["| " + " | ".join(rows[0]) + " |", "|" + "---|" * width]
    lines.extend("| " + " | ".join(row) + " |" for row in rows[1:])
    return "\n".join(lines)


# PDF

# Finding 104: pymupdf4llm sometimes returns almost nothing for a typed page (an OpenStax maths page came back as its
# footer, though the page's own text layer held 972 characters). A page whose markdown has fewer than this share of
# the letters and digits of its text layer is read from the text layer instead. The validator reads every page from
# the text layer (`markdown=False`), so a page is empty for the chunker exactly when it is empty for the validator.
TEXT_LAYER_SHARE = 0.5


def _is_level(line: dict) -> bool:
    return line["dir"][0] >= 0.99  # turned text is a watermark or an axis label


def _heading_mark(line: dict, headers) -> str:
    """The "## " of a text-layer line, or "": the level most of its letters have by font size. `headers` is the size
    table of the whole document that the markdown read uses, so a heading has the same level on every page."""
    if not _is_level(line):
        return ""
    letters: Counter = Counter()
    for span in line["spans"]:
        letters[headers.get_header_id(span)] += _alnum_count(span["text"])
    mark, count = letters.most_common(1)[0] if letters else ("", 0)
    return mark if count else ""


def _is_monospaced(line: dict) -> bool:
    return all(span["flags"] & pymupdf.TEXT_FONT_MONOSPACED for span in line["spans"] if span["text"].strip())


def _drawn_late(line: dict, above: List[tuple]) -> bool:
    """Whether a line sits above the text before it in its column: the label of a box, drawn after the page's text. The
    text layer is in drawing order, so such a line is not where a reader meets it."""
    left, top, right, bottom = line["bbox"]
    before = next((box for box in reversed(above) if box[0] < right and left < box[2]), None)
    return before is not None and (top + bottom) / 2 < before[1]


def _layer_markdown(pdf_page, clip, headers) -> str:
    """The text layer of a page as markdown: the words of `get_text()` in the same order, with what the fonts say.
    A line in a heading size gets its heading mark (lines of one level in a row are one heading, as in the markdown
    read), unless it is out of reading order (`_drawn_late`) or the heading would be longer than a heading can be: a page
    set in large type keeps its lines. Monospaced lines are fenced as code, so a "# comment" is not a heading and code
    set large is not one long heading; one such line alone in a block or beside other text keeps to the size rule or
    stays as it is."""
    runs: List[tuple[str, List[str]]] = []  # (heading mark or "", lines)
    placed: List[tuple] = []  # the boxes of the lines so far, without turned text and late labels
    for block in pdf_page.get_text("dict", clip=clip, flags=pymupdf.TEXTFLAGS_TEXT)["blocks"]:
        lines = [line for line in block.get("lines", []) if any(span["text"].strip() for span in line["spans"])]
        for monospaced, group_lines in groupby(lines, key=_is_monospaced):
            group = list(group_lines)
            alone = len(lines) == 1
            marks = []
            for line in group:
                mark = _heading_mark(line, headers) if not monospaced or alone else ""
                late = bool(mark) and _drawn_late(line, placed)
                marks.append("" if late else mark)
                if not late and _is_level(line):
                    placed.append(line["bbox"])
            code = monospaced and not any(marks) and (alone or len(group) > 1)
            texts = ["".join(span["text"] for span in line["spans"]) for line in group]
            if code:
                runs.append(("", ["```", *texts, "```"]))
                continue
            for mark, text in zip(marks, texts):
                if runs and mark and runs[-1][0] == mark:
                    runs[-1][1].append(text)
                else:
                    runs.append((mark, [text]))
    out: List[str] = []
    for mark, texts in runs:
        title = " ".join(text.strip() for text in texts)
        out += [mark + title] if mark and len(title) <= MAX_HEADING_CHARS else texts
    return "\n".join(out)


def _read_pdf_page(
    doc, index: int, headers, markdown: bool, figures: Optional[PdfFigureReader] = None,
    running: Optional[RunningText] = None,
) -> tuple[str, bool, List[ExtractedFigure]]:
    """(normalised text of one PDF page, whether it came from the text layer in place of the markdown read, figures).

    A page that keeps a figure is read with its figure lines in place; every other page is read as it always was.
    Running headers, running footers and page numbers (`RunningText`) are left out of every read.
    """
    margins = running.margins(index) if running is not None else (0, 0, 0, 0)
    layer = _normalize_text(running.page_text(index) if running is not None else doc[index].get_text())
    if not markdown:
        return layer, False, []
    found = figures.read_page(index, headers, margins) if figures is not None else None
    if found is not None:
        raw, page_figures = found
    else:
        raw = pdf_headings(
            pymupdf4llm.to_markdown(doc, pages=[index], hdr_info=headers, ignore_images=True, margins=margins)
        )
        page_figures = []
    # "mc <sup>2</sup>" -> "mc<sup>2</sup>"
    text = _normalize_text(re.sub(r"[ \t]+(<su[bp]>)", r"\1", raw))
    layer_chars = _alnum_count(layer)
    if layer_chars >= EMPTY_PAGE_ALNUM_CHARS and _alnum_count(without_figures(text)) < TEXT_LAYER_SHARE * layer_chars:
        # The text layer in place of the markdown, with the figures after it.
        clip = running.clip(index) if running is not None else None
        lines = [figure_line(figure.key, figure.caption) for figure in page_figures]
        layer_text = _normalize_text(pdf_headings(_layer_markdown(doc[index], clip, headers)))
        return "\n\n".join([layer_text] + lines), True, page_figures
    return text, False, page_figures


def _route_pdf_page(
    facts: PdfPageFacts, pdf_page, page: ExtractedPage, markdown: bool, running: Optional[RunningText] = None
) -> None:
    """Decide whether a PDF page is read from its image (`vision_routing.route_page`) and keep the text layer that a typed
    page's read is checked against. A validation read (`markdown=False`) has only the text layer, which is all the scan
    reasons need."""
    layer = _normalize_text(pdf_page.get_text(clip=running.clip(pdf_page.number) if running is not None else None))
    layer_chars = _alnum_count(layer)
    reason = route_page(
        PageFacts(
            kind="pdf",
            layer_chars=layer_chars,
            text_chars=_alnum_count(without_figures(page.text)),
            area_pt2=pdf_page.rect.width * pdf_page.rect.height,
            picture_share=facts.picture_share(pdf_page),
            math_marks=facts.math_marks(pdf_page, layer) if markdown else 0,
            has_table=facts.has_table(page.text) if markdown else False,
            from_text_layer=page.from_text_layer,
            blank=facts.blank(pdf_page, layer_chars),
        )
    )
    page.image_reason = reason
    # A page with no text of its own has no layer to check a read against; a typed page keeps its layer for the check.
    if reason is not None and reason not in SCAN_REASONS:
        page.layer_text = layer


def _extract_pdf(
    file_path: str, markdown: bool, limits: ParseLimits, sink: FigureSink, images: PageImageSink
) -> ExtractedDocument:
    doc = pymupdf.open(file_path)
    try:
        if doc.needs_pass:
            raise UnreadableDocumentError("The PDF is password-protected.")
        # Refused before any page is converted.
        if doc.page_count > limits.max_pdf_pages:
            raise ParseRefused("too_many_pages", max_pages=limits.max_pdf_pages)
        budget = _TextBudget(limits.max_chars)
        pages: List[ExtractedPage] = []
        # Heading levels come from font sizes over the whole document, computed once.
        headers = PdfHeaders(pymupdf4llm.IdentifyHeaders(doc, body_limit=10)) if markdown else None
        figures = PdfFigureReader(doc, sink, sink.directory) if markdown and sink.enabled else None
        routing = PdfPageFacts(doc)
        running = RunningText(doc)
        for index in range(doc.page_count):
            text, from_layer, page_figures = _read_pdf_page(doc, index, headers, markdown, figures, running)
            budget.add(text)
            page = ExtractedPage(number=index + 1, text=text, from_text_layer=from_layer, figures=page_figures)
            _route_pdf_page(routing, doc[index], page, markdown, running)
            pages.append(page)
        if markdown:
            draw_pages(
                pages,
                images,
                lambda page: render_pdf_page(doc[page.number - 1], limits.vision_dpi, limits.vision_max_edge),
            )
        return ExtractedDocument(pages=pages, extension=".pdf", page_count=doc.page_count)
    finally:
        doc.close()


# DOCX and PPTX are zip files of XML parts. The declared sizes in a zip's directory are what the
# reader honours, so they bound the work: check them before any XML is parsed.

_XML_PART_SUFFIXES = (".xml", ".rels")
_SMALL_PART_BYTES = 1024 * 1024  # a part this small cannot hurt, whatever its ratio


def _check_zip_package(file_path: str, limits: ParseLimits) -> None:
    """Refuse a package with too many members, too much XML, or an absurdly packed XML part.
    Media parts are ignored, so a deck full of pictures passes."""
    try:
        archive = zipfile.ZipFile(file_path)
    except (zipfile.BadZipFile, OSError) as exc:
        raise UnreadableDocumentError(CORRUPT_NOTE) from exc
    with archive:
        members = archive.infolist()
        if len(members) > limits.max_zip_members:
            raise ParseRefused("unsafe")
        total_xml = 0
        for member in members:
            if not member.filename.lower().endswith(_XML_PART_SUFFIXES):
                continue
            total_xml += member.file_size
            if total_xml > limits.max_xml_mb * 1024 * 1024:
                raise ParseRefused("unsafe")
            if (
                member.file_size > _SMALL_PART_BYTES
                and member.file_size > limits.max_xml_ratio * max(member.compress_size, 1)
            ):
                raise ParseRefused("unsafe")


# DOCX

_HEADING_STYLE = re.compile(r"^heading (\d)$", re.IGNORECASE)

_W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
_WP = "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
_V = "urn:schemas-microsoft-com:vml"
_MC = "http://schemas.openxmlformats.org/markup-compatibility/2006"
_EMU_PER_INCH = 914400
# A picture shown smaller than this on both sides is a bullet or an icon, not a figure.
_MIN_SHOWN_INCH = 0.25


def _w(name: str) -> str:
    return f"{{{_W}}}{name}"


def _iter_docx_blocks(parent) -> Iterator[object]:
    """Paragraphs and tables of a body element in document order, through content controls."""
    for child in parent.iterchildren():
        if child.tag == qn("w:p"):
            yield child
        elif child.tag == qn("w:tbl"):
            yield child
        elif child.tag == qn("w:sdt"):
            content = child.find(qn("w:sdtContent"))
            if content is not None:
                yield from _iter_docx_blocks(content)


def _docx_run_text(run: Run) -> str:
    text = run.text
    if not text.strip():
        return text
    if run.font.subscript:
        return f"<sub>{text}</sub>"
    if run.font.superscript:
        return f"<sup>{text}</sup>"
    return text


def _docx_pictures(element) -> List[tuple[str, Optional[tuple[int, int]]]]:
    """(relationship id, shown size in EMU) of each picture under a paragraph or run element, in order.
    The fallback copy of a picture (`mc:Fallback`) and anything inside a text box are left out: the first is a
    second copy of the same picture and the second is read as text."""
    found: List[tuple[str, Optional[tuple[int, int]]]] = []
    skipped = (f"{{{_MC}}}Fallback", _w("txbxContent"))

    def walk(node, extent) -> None:
        for child in node.iterchildren():
            tag = child.tag
            if not isinstance(tag, str) or tag in skipped:
                continue
            if tag in (f"{{{_WP}}}inline", f"{{{_WP}}}anchor"):
                size = child.find(f"{{{_WP}}}extent")
                extent_here = (int(size.get("cx", 0)), int(size.get("cy", 0))) if size is not None else None
                walk(child, extent_here)
            elif tag == f"{{{_A}}}blip":
                relationship = child.get(f"{{{_R}}}embed")
                if relationship:
                    found.append((relationship, extent))
            elif tag == f"{{{_V}}}imagedata":
                relationship = child.get(f"{{{_R}}}id")
                if relationship:
                    found.append((relationship, extent))
            else:
                walk(child, extent)

    walk(element, None)
    return found


def _docx_text_boxes(element) -> List[object]:
    """The `w:txbxContent` elements of a paragraph's text boxes. A text box is stored twice, in the DrawingML
    form and in the VML fallback; only the first is read."""
    boxes: List[object] = []

    def walk(node) -> None:
        for child in node.iterchildren():
            tag = child.tag
            if not isinstance(tag, str) or tag == f"{{{_MC}}}Fallback":
                continue
            if tag == _w("txbxContent"):
                boxes.append(child)
            else:
                walk(child)

    walk(element)
    return boxes


class _DocxBlock:
    """One block of a Word body before it is joined into the page text."""

    __slots__ = ("kind", "text", "caption_style", "figure")

    def __init__(self, kind: str, text: str = "", caption_style: bool = False, figure=None):
        self.kind = kind  # "text" | "figure" | "table"
        self.text = text
        self.caption_style = caption_style
        self.figure = figure


def _join_pieces(parts: list) -> str:
    return "".join(part if isinstance(part, str) else f"${part[1]}$" for part in parts).strip()


class _DocxReader:
    """Reads the body of a Word file into markdown blocks: text, equations, tables, pictures, text boxes, notes."""

    def __init__(self, document, sink: FigureSink):
        self.document = document
        self.sink = sink
        self.notes: dict[str, dict[str, str]] = {"footnote": {}, "endnote": {}}
        self.cited: dict[str, List[str]] = {"footnote": [], "endnote": []}
        self.blocks: List[_DocxBlock] = []
        # Pictures that cover most of a page's text area: (the figure kept for it or None, the image bytes).
        # These decide whether the file is a picture of pages (`_extract_docx`).
        self.page_pictures: List[tuple[Optional[ExtractedFigure], bytes]] = []
        self.text_area = self._text_area()
        self._load_notes()

    def _text_area(self) -> int:
        """Width times height of the first section's text area, in EMU squared (0 when the page size is not stated)."""
        try:
            section = self.document.sections[0]
            width = section.page_width - section.left_margin - section.right_margin
            height = section.page_height - section.top_margin - section.bottom_margin
            return int(width) * int(height) if width > 0 and height > 0 else 0
        except (AttributeError, IndexError, TypeError):
            return 0

    # Footnotes and endnotes live in their own parts. A reference in the text becomes a superscript number and the
    # notes follow the body, so they are read and never lost.

    def _load_notes(self) -> None:
        for kind in ("footnote", "endnote"):
            part = next(
                (p for p in self.document.part.package.iter_parts() if str(p.partname) == f"/word/{kind}s.xml"),
                None,
            )
            if part is None:
                continue
            try:
                root = parse_xml(part.blob)
            except Exception:
                continue
            for note in root.iter(_w(kind)):
                if note.get(_w("type")) in ("separator", "continuationSeparator", "continuationNotice"):
                    continue
                texts = [
                    _join_pieces(self.read_paragraph(Paragraph(p, self.document), notes=False)[0])
                    for p in note.iter(_w("p"))
                ]
                text = " ".join(text for text in texts if text)
                if text:
                    self.notes[kind][note.get(_w("id"))] = text

    def note_reference(self, run_element) -> str:
        out = ""
        for kind in ("footnote", "endnote"):
            for reference in run_element.iter(_w(f"{kind}Reference")):
                note_id = reference.get(_w("id"))
                if note_id in self.notes[kind] and note_id not in self.cited[kind]:
                    self.cited[kind].append(note_id)
                    out += f"<sup>{len(self.cited[kind])}</sup>"
        return out

    def note_blocks(self) -> List[str]:
        blocks = []
        for kind, title in (("footnote", "Footnotes"), ("endnote", "Endnotes")):
            lines = [f"<sup>{n}</sup> {self.notes[kind][note_id]}" for n, note_id in enumerate(self.cited[kind], 1)]
            if lines:
                blocks.append(f"{title}:\n" + "\n".join(lines))
        return blocks

    # Paragraphs

    def _inline(self, paragraph: Paragraph, container, notes: bool, in_cell: bool, parts: list, pictures: list) -> None:
        """Append the pieces of a paragraph (or of a tracked insertion, smart tag, ...) to `parts`: a string for
        text and inline equations, `("display", latex)` for an equation on its own line."""
        for child in container.iterchildren():
            tag = child.tag
            if tag == _w("r"):
                parts.append(_docx_run_text(Run(child, paragraph)))
                if notes:
                    parts.append(self.note_reference(child))
                pictures.extend(_docx_pictures(child))
            elif tag == _w("hyperlink"):
                parts.append(Hyperlink(child, paragraph).text)
                pictures.extend(_docx_pictures(child))
            elif tag in (_w("ins"), _w("smartTag"), _w("fldSimple")):
                self._inline(paragraph, child, notes, in_cell, parts, pictures)
            elif tag == _w("sdt"):
                content = child.find(_w("sdtContent"))
                if content is not None:
                    self._inline(paragraph, content, notes, in_cell, parts, pictures)
            elif tag == f"{{{M_NS}}}oMath":
                parts.append(f"${omml_to_latex(child, in_cell)}$")
            elif tag == f"{{{M_NS}}}oMathPara":
                for math in child.iterchildren(f"{{{M_NS}}}oMath"):
                    latex = omml_to_latex(math, in_cell)
                    parts.append(f"${latex}$" if in_cell else ("display", latex))

    def read_paragraph(self, paragraph: Paragraph, notes: bool = True, in_cell: bool = False):
        """(pieces, pictures) of a paragraph."""
        parts: list = []
        pictures: list = []
        self._inline(paragraph, paragraph._p, notes, in_cell, parts, pictures)
        return parts, pictures

    def _prefix(self, paragraph: Paragraph, text: str) -> str:
        style_name = (paragraph.style.name if paragraph.style is not None else "") or ""
        if style_name.lower() == "title":
            return heading(1, text)
        match = _HEADING_STYLE.match(style_name)
        if match:
            return heading(int(match.group(1)), text)
        properties = paragraph._p.pPr
        numbering = properties.numPr if properties is not None else None
        if numbering is not None or style_name.lower().startswith("list"):
            level = 0
            if numbering is not None and numbering.ilvl is not None:
                level = numbering.ilvl.val or 0
            return f"{'  ' * level}- {text}"
        return text

    def add_figures(self, pictures) -> None:
        for relationship, extent in pictures:
            if extent is not None and max(extent) < _MIN_SHOWN_INCH * _EMU_PER_INCH:
                continue
            try:
                data = self.document.part.related_parts[relationship].blob
            except (KeyError, AttributeError):
                continue
            figure = self.sink.add(data, None)
            if figure is not None:
                self.blocks.append(_DocxBlock("figure", figure=figure))
            if extent is not None and self.text_area > 0:
                share = min(1.0, extent[0] * extent[1] / self.text_area)
                if share >= PICTURE_PAGE_SHARE:
                    if figure is not None:
                        figure.page_share = share
                    self.page_pictures.append((figure, data))

    def add_paragraph(self, element) -> None:
        paragraph = Paragraph(element, self.document)
        parts, pictures = self.read_paragraph(paragraph)
        style_name = ((paragraph.style.name if paragraph.style is not None else "") or "").lower()

        run: List[str] = []

        def flush_text() -> None:
            text = "".join(run).strip()
            run.clear()
            if text:
                self.blocks.append(_DocxBlock("text", self._prefix(paragraph, text), style_name == "caption"))

        for part in parts:
            if isinstance(part, str):
                run.append(part)
            else:
                flush_text()
                self.blocks.append(_DocxBlock("text", f"$$\n{part[1]}\n$$"))
        flush_text()
        self.add_figures(pictures)
        for box in _docx_text_boxes(element):
            for inner in box.iterchildren(_w("p")):
                self.add_paragraph(inner)

    # Tables

    def cell_text(self, cell) -> str:
        texts = []
        for paragraph in cell.paragraphs:
            if any(True for _ in paragraph._p.iter(f"{{{M_NS}}}oMath")):
                texts.append(_join_pieces(self.read_paragraph(paragraph, notes=False, in_cell=True)[0]))
            else:
                texts.append(paragraph.text)
        return _clean_table_cell("\n".join(texts))

    def add_table(self, element) -> None:
        table = Table(element, self.document)
        rows, pictures = [], []
        for row in table.rows:
            cells, previous = [], None
            for cell in row.cells:
                if cell._tc is previous:  # horizontally merged cells repeat the same cell
                    continue
                previous = cell._tc
                cells.append(self.cell_text(cell))
                for paragraph in cell.paragraphs:
                    pictures.extend(_docx_pictures(paragraph._p))
            rows.append(cells)
        markdown = _markdown_table(rows)
        if markdown:
            self.blocks.append(_DocxBlock("table", markdown))
        self.add_figures(pictures)  # a table row cannot hold a figure line: pictures follow the table

    # Captions

    def attach_captions(self) -> None:
        """A caption paragraph right after a figure ("Figure 3.2: ...", or Word's Caption style), or right before
        it when it starts "Figure N", becomes the figure's caption and leaves the text."""
        blocks = self.blocks
        index = 0
        while index < len(blocks):
            block = blocks[index]
            if block.kind != "figure":
                index += 1
                continue
            after = blocks[index + 1] if index + 1 < len(blocks) else None
            before = blocks[index - 1] if index > 0 else None
            if after is not None and after.kind == "text" and _is_caption(after.text, after.caption_style):
                block.figure.caption = clean_caption(after.text)
                del blocks[index + 1]
            elif before is not None and before.kind == "text" and _is_caption(before.text, False):
                block.figure.caption = clean_caption(before.text)
                del blocks[index - 1]
                index -= 1
            index += 1

    def markdown(self) -> str:
        parts = []
        for block in self.blocks:
            if block.kind == "figure":
                parts.append(figure_line(block.figure.key, block.figure.caption))
            else:
                parts.append(block.text)
        return "\n\n".join(parts + self.note_blocks())


def _is_caption(text: str, caption_style: bool) -> bool:
    """A short paragraph that reads as a figure caption: it starts "Figure N", or it has Word's Caption style
    and does not caption a table."""
    if "\n" in text or len(text) > MAX_CAPTION_CHARS or is_heading(text) or text.startswith(("- ", "$$")):
        return False
    plain = re.sub(r"[*_]", "", text)
    if CAPTION_START.match(plain):
        return True
    return caption_style and not re.match(r"^table\b", plain, re.IGNORECASE)


def _picture_pages(reader: _DocxReader, page: ExtractedPage, images: PageImageSink, limits: ParseLimits) -> List[ExtractedPage]:
    """A Word file whose pictures each cover most of a page and that has little text besides them is pictures of pages (a
    scan saved as Word): one page for each, to be read from its image. Word has no pages to read from, so the picture
    is the page. Any other Word file is the one page it always was."""
    word_text = _alnum_count(without_figures(page.text))
    pictures = reader.page_pictures
    if not pictures or word_text >= PICTURE_PAGE_MAX_CHARS * len(pictures):
        return [page]
    pages: List[ExtractedPage] = []
    taken = {figure.key for figure, _ in pictures if figure is not None}
    spare = [figure for figure in page.figures if figure.key not in taken]
    for position, (figure, blob) in enumerate(pictures):
        lead = without_figures(page.text).strip() if position == 0 else ""
        parts = [part for part in (lead, figure_line(figure.key, figure.caption) if figure is not None else "") if part]
        entry = ExtractedPage(
            number=None,
            text="\n\n".join(parts),
            figures=[figure] if figure is not None else [],
            image_reason=PICTURE_PAGE,
            page_picture_key=figure.key if figure is not None else None,
        )
        if images.enabled:
            drawn = render_picture(blob, limits.vision_max_edge)
            entry.image = images.add(drawn) if drawn is not None else None
        pages.append(entry)
    for figure in spare:  # the other pictures of the file follow the last page
        pages[-1].figures.append(figure)
        pages[-1].text = (pages[-1].text + "\n\n" + figure_line(figure.key, figure.caption)).strip()
    return pages


def _extract_docx(file_path: str, limits: ParseLimits, sink: FigureSink, images: PageImageSink) -> ExtractedDocument:
    _check_zip_package(file_path, limits)
    document = Document(file_path)
    budget = _TextBudget(limits.max_chars)
    reader = _DocxReader(document, sink)
    for element in _iter_docx_blocks(document.element.body):
        before = len(reader.blocks)
        if element.tag == qn("w:p"):
            reader.add_paragraph(element)
        else:
            reader.add_table(element)
        for block in reader.blocks[before:]:
            budget.add(block.text)
    reader.attach_captions()

    page = ExtractedPage(number=None, text=_normalize_text(settle_headings(reader.markdown())))
    page.figures = [block.figure for block in reader.blocks if block.kind == "figure"]
    page_count = max(1, len(without_figures(page.text)) // DOCX_CHARS_PER_PAGE)
    pages = _picture_pages(reader, page, images, limits)
    if not (len(pages) == 1 and pages[0] is page):
        page_count = len(pages)
    return ExtractedDocument(pages=pages, extension=".docx", page_count=page_count)


# PPTX

def _iter_pptx_shapes(shapes) -> Iterator[object]:
    """Shapes in reading order (top to bottom, left to right), descending into groups."""
    for shape in sorted(shapes, key=lambda s: (s.top or 0, s.left or 0)):
        if isinstance(shape, GroupShape):
            yield from _iter_pptx_shapes(shape.shapes)
        else:
            yield shape


_A14 = "http://schemas.microsoft.com/office/drawing/2010/main"


def _pptx_paragraph_pieces(paragraph) -> list:
    """The text of a slide paragraph as pieces: strings, and `("display", latex)` for an equation on its own.
    Equations are stored as OMML inside `a14:m`, in the `mc:Choice` of an `mc:AlternateContent` whose
    `mc:Fallback` is only a picture of the equation; python-pptx reads neither."""
    parts: list = []
    for child in paragraph._p.iterchildren():
        tag = child.tag
        if tag in (f"{{{_A}}}r", f"{{{_A}}}fld"):
            text = child.find(f"{{{_A}}}t")
            parts.append((text.text or "") if text is not None else "")
        elif tag == f"{{{_A}}}br":
            parts.append(" ")
        elif tag in (f"{{{_MC}}}AlternateContent", f"{{{_A14}}}m"):
            fallback = f"{{{_MC}}}Fallback"
            for node in child.iter(f"{{{M_NS}}}oMathPara", f"{{{M_NS}}}oMath"):
                if any(ancestor.tag == fallback for ancestor in node.iterancestors()):
                    continue
                if node.tag == f"{{{M_NS}}}oMathPara":
                    parts.extend(("display", omml_to_latex(m)) for m in node.iterchildren(f"{{{M_NS}}}oMath"))
                elif node.getparent().tag != f"{{{M_NS}}}oMathPara":
                    parts.append(f"${omml_to_latex(node)}$")
    return parts


def _pptx_text_frame_markdown(text_frame) -> str:
    paragraphs: List[tuple] = []  # (level, text) or ("display", latex)
    for paragraph in text_frame.paragraphs:
        if not any(True for _ in paragraph._p.iter(f"{{{M_NS}}}oMath")):
            text = " ".join(paragraph.text.replace("\x0b", " ").split())
            if text:
                paragraphs.append((paragraph.level or 0, text))
            continue
        level = paragraph.level or 0
        run: List[str] = []

        def flush() -> None:
            text = " ".join("".join(run).replace("\x0b", " ").split())
            run.clear()
            if text:
                paragraphs.append((level, text))

        for part in _pptx_paragraph_pieces(paragraph):
            if isinstance(part, str):
                run.append(part)
            else:
                flush()
                paragraphs.append(("display", part[1]))
        flush()

    blocks: List[str] = []
    group: List[tuple] = []

    def flush_group() -> None:
        if not group:
            return
        if len(group) == 1 and group[0][0] == 0:
            blocks.append(group[0][1])
        else:
            blocks.append("\n".join(f"{'  ' * level}- {text}" for level, text in group))
        group.clear()

    for item in paragraphs:
        if item[0] == "display":
            flush_group()
            blocks.append(f"$$\n{item[1]}\n$$")
        else:
            group.append(item)
    flush_group()
    return "\n\n".join(blocks)


def _number_text(value) -> str:
    if value is None:
        return ""
    if isinstance(value, float):
        if value != value:  # NaN
            return ""
        return str(int(value)) if value.is_integer() else repr(value)
    return str(value)


CHART_MAX_ROWS = 100
CHART_MAX_SERIES = 24


def _pptx_chart_markdown(chart) -> str:
    """A chart as its title and a markdown table of its categories and series values, read from the chart part."""
    title = ""
    try:
        if chart.has_title and chart.chart_title.has_text_frame:
            title = " ".join(chart.chart_title.text_frame.text.split())
    except Exception:
        title = ""
    lines = [f"Chart: {title}" if title else "Chart"]
    for plot in chart.plots:
        series = list(plot.series)[:CHART_MAX_SERIES]
        if not series:
            continue
        columns = [list(s.values) for s in series]
        if plot._element.tag.endswith(("}scatterChart", "}bubbleChart")):
            labels = [pt.text or "" for pt in series[0]._element.xpath("./c:xVal//c:pt/c:v")]
            header = ["x", *[_clean_table_cell(s.name or "y") for s in series]]
        else:
            labels = [_clean_table_cell(str(label)) for label in plot.categories]
            header = ["Category", *[_clean_table_cell(s.name or f"Series {n}") for n, s in enumerate(series, 1)]]
        total = max([len(labels), *(len(column) for column in columns)])
        rows = [header]
        for i in range(min(total, CHART_MAX_ROWS)):
            label = labels[i] if i < len(labels) else str(i + 1)
            rows.append([label, *[_number_text(column[i]) if i < len(column) else "" for column in columns]])
        table = _markdown_table(rows)
        if table:
            lines.append(table)
        if total > CHART_MAX_ROWS:
            lines.append(f"(first {CHART_MAX_ROWS} of {total} rows)")
    return "\n\n".join(lines)


def _pptx_picture_blob(shape) -> Optional[bytes]:
    """The image of a picture shape or a filled picture placeholder; None for anything else."""
    try:
        if shape.shape_type not in (MSO_SHAPE_TYPE.PICTURE, MSO_SHAPE_TYPE.PLACEHOLDER):
            return None
        return shape.image.blob
    except (AttributeError, KeyError, ValueError, NotImplementedError):
        return None


# A picture on at least this many slides, and on this share of them, is a logo or a background.
REPEAT_MIN_PAGES = 3
REPEAT_MIN_SHARE = 0.2


def _repeated_pictures(slides) -> frozenset:
    """Digests of the pictures that repeat across many slides."""
    pages_with: dict[str, int] = {}
    for slide in slides:
        seen = set()
        for shape in _iter_pptx_shapes(slide.shapes):
            blob = _pptx_picture_blob(shape)
            if blob:
                seen.add(hashlib.sha1(blob).hexdigest())
        for digest in seen:
            pages_with[digest] = pages_with.get(digest, 0) + 1
    total = max(1, len(slides))
    return frozenset(d for d, n in pages_with.items() if n >= REPEAT_MIN_PAGES and n >= REPEAT_MIN_SHARE * total)


class _SlideBlock:
    __slots__ = ("text", "figure", "left", "right", "top", "bottom", "plain")

    def __init__(self, text: str = "", figure=None, shape=None, plain: bool = False):
        self.text = text
        self.figure = figure
        self.plain = plain  # a single unbulleted paragraph: can be a caption
        self.left = shape.left or 0
        self.top = shape.top or 0
        self.right = self.left + (shape.width or 0)
        self.bottom = self.top + (shape.height or 0)


def _caption_index(blocks: List[_SlideBlock], picture_index: int) -> Optional[int]:
    """The text box that captions the picture at `picture_index`: the nearest short single-paragraph box right
    under it (reading order can put other shapes between the two), else the next box when it reads "Figure N: ..."."""
    picture = blocks[picture_index]
    best, best_gap = None, None
    for index, candidate in enumerate(blocks):
        if candidate.figure is not None or not candidate.plain or candidate.text.startswith(("#", "$$")):
            continue
        if len(candidate.text) > MAX_CAPTION_CHARS:
            continue
        gap = candidate.top - picture.bottom
        overlap = min(picture.right, candidate.right) - max(picture.left, candidate.left)
        if 0 <= gap <= 0.6 * _EMU_PER_INCH and overlap > 0 and len(candidate.text) <= 200:
            if best_gap is None or gap < best_gap:
                best, best_gap = index, gap
    if best is not None:
        return best
    following = picture_index + 1
    if following < len(blocks):
        candidate = blocks[following]
        if (
            candidate.figure is None
            and candidate.plain
            and len(candidate.text) <= MAX_CAPTION_CHARS
            and CAPTION_START.match(re.sub(r"[*_]", "", candidate.text))
        ):
            return following
    return None


def _pptx_slide_markdown(
    slide, number: int, sink: Optional[FigureSink] = None, repeated: frozenset = frozenset(), slide_area: int = 0
) -> tuple[str, List[ExtractedFigure]]:
    """(markdown of one slide, the figures in it). `slide_area` (EMU squared) lets each figure know how much of the slide it covers."""
    title_shape = slide.shapes.title
    title = ""
    if title_shape is not None and title_shape.has_text_frame:
        title = " ".join(title_shape.text_frame.text.split())
    blocks: List[_SlideBlock] = []

    for shape in _iter_pptx_shapes(slide.shapes):
        if title_shape is not None and shape.shape_id == title_shape.shape_id:
            continue
        if getattr(shape, "has_table", False) and shape.has_table:
            rows = [
                [_clean_table_cell(cell.text) for cell in row.cells] for row in shape.table.rows
            ]
            block = _SlideBlock(_markdown_table(rows), shape=shape)
        elif getattr(shape, "has_chart", False) and shape.has_chart:
            block = _SlideBlock(_pptx_chart_markdown(shape.chart), shape=shape)
        elif getattr(shape, "has_text_frame", False) and shape.has_text_frame:
            text = _pptx_text_frame_markdown(shape.text_frame)
            block = _SlideBlock(text, shape=shape, plain=bool(text) and "\n" not in text and not text.startswith("- "))
        else:
            blob = _pptx_picture_blob(shape)
            if not blob or sink is None or hashlib.sha1(blob).hexdigest() in repeated:
                continue
            figure = sink.add(blob, number)
            if figure is None:
                continue
            block = _SlideBlock(figure=figure, shape=shape)
            if slide_area > 0:
                figure.page_share = min(1.0, (shape.width or 0) * (shape.height or 0) / slide_area)
        if block.text or block.figure is not None:
            blocks.append(block)

    # A caption text box leaves the text and becomes the caption of the picture above it.
    index = 0
    while index < len(blocks):
        if blocks[index].figure is not None:
            caption = _caption_index(blocks, index)
            if caption is not None:
                blocks[index].figure.caption = clean_caption(blocks[caption].text)
                del blocks[caption]
                if caption < index:
                    index -= 1
        index += 1

    parts = [heading(1, title or f"Slide {number}")]
    figures: List[ExtractedFigure] = []
    for block in blocks:
        if block.figure is not None:
            figures.append(block.figure)
            parts.append(figure_line(block.figure.key, block.figure.caption))
        else:
            parts.append(block.text)

    if slide.has_notes_slide and slide.notes_slide.notes_text_frame is not None:
        notes = slide.notes_slide.notes_text_frame.text.strip()
        if notes:
            parts.append(f"Speaker notes:\n{notes}")
    return "\n\n".join(parts), figures


def _largest_slide_picture(slide, repeated: frozenset, slide_area: int) -> tuple[float, Optional[bytes]]:
    """(share of the slide the largest picture covers, its bytes). A picture that repeats across the deck is not counted."""
    best, best_blob = 0.0, None
    if slide_area <= 0:
        return best, best_blob
    for shape in _iter_pptx_shapes(slide.shapes):
        blob = _pptx_picture_blob(shape)
        if not blob or hashlib.sha1(blob).hexdigest() in repeated:
            continue
        share = min(1.0, (shape.width or 0) * (shape.height or 0) / slide_area)
        if share > best:
            best, best_blob = share, blob
    return best, best_blob


def _extract_pptx(file_path: str, limits: ParseLimits, sink: FigureSink, images: PageImageSink) -> ExtractedDocument:
    _check_zip_package(file_path, limits)
    presentation = Presentation(file_path)
    budget = _TextBudget(limits.max_chars)
    slides = list(presentation.slides)
    repeated = _repeated_pictures(slides)
    slide_area = (presentation.slide_width or 0) * (presentation.slide_height or 0)
    pages = []
    blobs: dict[int, bytes] = {}
    for number, slide in enumerate(slides, start=1):
        markdown, figures = _pptx_slide_markdown(slide, number, sink if sink.enabled else None, repeated, slide_area)
        text = _normalize_text(settle_headings(markdown))
        budget.add(text)
        page = ExtractedPage(number=number, text=text, figures=figures)
        share, blob = _largest_slide_picture(slide, repeated, slide_area)
        page.image_reason = route_page(
            PageFacts(
                kind="slide",
                layer_chars=_alnum_count(without_figures(text)),
                text_chars=_alnum_count(without_figures(text)),
                picture_share=share,
            )
        )
        if page.image_reason and blob is not None:
            blobs[number] = blob
            big = max(figures, key=lambda figure: figure.page_share, default=None)
            if big is not None and big.page_share >= PICTURE_PAGE_SHARE:
                    page.page_picture_key = big.key
        pages.append(page)
    if sink.enabled:
        draw_pages(
            pages,
            images,
            lambda page: render_picture(blobs[page.number], limits.vision_max_edge) if page.number in blobs else None,
        )
    return ExtractedDocument(pages=pages, extension=".pptx", page_count=len(pages))


# Legacy DOC

def _extract_doc(file_path: str, limits: ParseLimits) -> ExtractedDocument:
    """Plain text of a legacy Word file through catdoc (no headings or tables). catdoc is what
    the Docker image ships. It runs as a child of the limited process, so it inherits the
    limits, and writes to a file so its output is never buffered in memory."""
    catdoc = shutil.which("catdoc")
    if not catdoc:
        raise UnreadableDocumentError(
            "Legacy .doc files cannot be read on this server. "
            "Please save the file as .docx or PDF and upload it again."
        )
    work_dir = tempfile.mkdtemp(prefix="margins-doc-")
    try:
        out_path = Path(work_dir) / "text.txt"
        with open(out_path, "wb") as out:
            try:
                completed = subprocess.run(
                    [catdoc, "-w", "-d", "utf-8", file_path],
                    stdout=out,
                    stderr=subprocess.DEVNULL,
                    stdin=subprocess.DEVNULL,
                    timeout=limits.doc_timeout_seconds,
                    check=False,
                )
            except subprocess.TimeoutExpired as exc:
                raise ParseRefused("timeout") from exc
        if completed.returncode == -signal.SIGXFSZ:
            raise ParseRefused("too_much_text")
        if completed.returncode in (-signal.SIGXCPU, -signal.SIGKILL):
            raise ParseRefused("unsafe")
        if out_path.stat().st_size > limits.max_chars * 4:
            raise ParseRefused("too_much_text")
        text = settle_headings(_normalize_text(out_path.read_bytes().decode("utf-8", errors="replace")))
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)
    if len(text) > limits.max_chars:
        raise ParseRefused("too_much_text")
    if completed.returncode != 0 or not text.strip():
        raise UnreadableDocumentError(
            "The .doc file could not be read. Please save it as .docx or PDF and upload it again."
        )
    return ExtractedDocument(pages=[ExtractedPage(number=None, text=text)], extension=".doc", page_count=1)


def extract_document(
    file_path: str,
    filename: str,
    markdown: bool = True,
    limits: Optional[ParseLimits] = None,
    figure_dir: Optional[str] = None,
    page_image_dir: Optional[str] = None,
) -> ExtractedDocument:
    """Read a supported file into pages. Runs only in the limited child process.

    `markdown=False` reads PDFs as plain text, which is much faster and enough for validation.
    A file whose content cannot be parsed raises `UnreadableDocumentError` with a fixed note;
    a limit raises `ParseRefused`.
    """
    limits = limits or ParseLimits()
    extension = infer_extension(filename)
    if extension not in SUPPORTED_EXTENSIONS:
        raise UnreadableDocumentError(
            "Unsupported file type. Supported formats: .pdf, .docx, .pptx, .doc"
        )

    sink = FigureSink(figure_dir if markdown else None, limits)
    # Page images exist only for a markdown read: a validation read needs the reasons, not the pictures.
    images = PageImageSink(page_image_dir if markdown else None, limits)
    try:
        if extension == ".pdf":
            result = _extract_pdf(file_path, markdown, limits, sink, images)
        elif extension == ".docx":
            result = _extract_docx(file_path, limits, sink, images)
        elif extension == ".pptx":
            result = _extract_pptx(file_path, limits, sink, images)
        else:
            result = _extract_doc(file_path, limits)
        result.figures_left_out = sink.left_out
        result.page_images_left_out = images.left_out
        return result
    except (UnreadableDocumentError, ParseRefused, MemoryError):
        raise
    except Exception as exc:
        logger.warning("Could not parse a %s file: %s", extension, type(exc).__name__)
        raise UnreadableDocumentError(CORRUPT_NOTE) from exc
