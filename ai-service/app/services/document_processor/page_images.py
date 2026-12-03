"""Pages drawn as pictures for the image reader (VISION_READ). Runs only inside the limited child process.

A page image is a PNG (a JPEG when the PNG is large) written as a file in the work directory the parent gave the child,
like a figure (`figure_sink.py`): the result names the file and never carries image bytes, and the parent reads it back
under the same size limits. The sink adds a cap on pages per file and on all page images together.

Size: a PDF page is drawn at `vision_dpi` (200) and shrunk so that the models read it without resizing it. The vision docs
give the high-resolution tier (Claude 4.7 and later) a longest side of 2576 px and 4784 visual tokens of 28 x 28 px; a
page that goes over either is scaled down here, so the text the model reads is the text this module drew. A picture that
is a slide or Word page is scaled the same way.

Where the facts that route a page come from (`vision_routing.PageFacts`) is also here for PDF: the largest picture's share
of the page, whether the page is set in maths fonts or carries maths symbols, whether it has anything on it at all.
"""
from __future__ import annotations

import os
import re
from typing import Optional

import pymupdf

from app.services.document_processor.parse_types import ExtractedPage, PageImage, ParseLimits
from app.services.document_processor.vision_routing import MATH_MARKS_MIN, SCAN_REASONS

PATCH_PX = 28
MAX_VISUAL_TOKENS = 4784
# A PNG larger than this is sent as a JPEG instead: page scans are photographs and a PNG of one runs to megabytes.
MAX_PNG_BYTES = 3 * 1024 * 1024
JPEG_QUALITY = 85

# Fonts the maths of a typeset page is set in (TeX's math italic, symbol and extension fonts, AMS symbols, Office's and
# STIX's maths fonts). Plain text fonts are not: Computer Modern Roman, `Symbol` (Word's bullets), and the text faces of
# families that also have a maths face (STIX Two Text sets many journals' body text, Euclid Circular is a sans), so
# those families match only by their maths names (STIXTwoMath, XITSMath and Euclid Math by "Math").
_MATH_FONT = re.compile(
    r"(CMMI|CMSY|CMEX|CMBSY|MSAM|MSBM|MTMI|MTSY|MTEX|MT-?Extra|MathematicalPi|Math|"
    r"STIXSize|STIXIntegrals|STIXNonUnicode|STIXVariants|Euclid-?(?:Symbol|Extra|Fraktur)|Asana)",
    re.IGNORECASE,
)
# Characters from the maths blocks: operators, supplemental operators, miscellaneous maths symbols, plus ± × ÷.
_MATH_SYMBOLS = re.compile("[∀-⋿⨀-⫿⟀-⟯±×÷]")
_TABLE_ROW = re.compile(r"^\|(?:\s*:?-{3,}:?\s*\|)+\s*$", re.MULTILINE)


def fit_size(width: float, height: float, max_edge: int) -> tuple[int, int]:
    """The size an image of this size is drawn at: the longest side at most `max_edge` and at most MAX_VISUAL_TOKENS patches
    of 28 x 28 px, so the model takes it without resizing."""
    scale = min(1.0, max_edge / max(width, height))
    while True:
        w, h = max(1, int(width * scale)), max(1, int(height * scale))
        if -(-w // PATCH_PX) * -(-h // PATCH_PX) <= MAX_VISUAL_TOKENS:
            return w, h
        scale *= 0.98


def _encode(pixmap: "pymupdf.Pixmap") -> tuple[bytes, str]:
    if pixmap.colorspace is not None and pixmap.colorspace.n not in (1, 3):
        pixmap = pymupdf.Pixmap(pymupdf.csRGB, pixmap)
    if pixmap.alpha:
        pixmap = pymupdf.Pixmap(pixmap, 0)
    png = pixmap.tobytes("png")
    if len(png) <= MAX_PNG_BYTES:
        return png, "image/png"
    return pixmap.tobytes("jpg", jpg_quality=JPEG_QUALITY), "image/jpeg"


def render_pdf_page(page: "pymupdf.Page", dpi: int, max_edge: int) -> tuple[bytes, str, int, int]:
    """(image bytes, mime, width, height) of a PDF page at `dpi`, fitted to what the model reads."""
    zoom = dpi / 72
    width, height = page.rect.width * zoom, page.rect.height * zoom
    w, _ = fit_size(width, height, max_edge)
    zoom *= w / width
    pixmap = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False)
    data, mime = _encode(pixmap)
    return data, mime, pixmap.width, pixmap.height


def render_picture(blob: bytes, max_edge: int) -> Optional[tuple[bytes, str, int, int]]:
    """(image bytes, mime, width, height) of a picture that is a whole slide or page, fitted like a drawn page; None when
    pymupdf cannot read it."""
    try:
        pixmap = pymupdf.Pixmap(blob)
        w, h = fit_size(pixmap.width, pixmap.height, max_edge)
        if (w, h) != (pixmap.width, pixmap.height):
            pixmap = pymupdf.Pixmap(pixmap, w, h, None)
        data, mime = _encode(pixmap)
        return data, mime, pixmap.width, pixmap.height
    except (Exception, MemoryError):
        return None


class PageImageSink:
    """Writes the images of one file. With no directory it is off and every `add` returns None."""

    def __init__(self, directory: Optional[str], limits: ParseLimits):
        self.directory = directory
        self.limits = limits
        self.count = 0
        self.total_bytes = 0
        self.left_out = 0
        if directory:
            os.makedirs(directory, exist_ok=True)

    @property
    def enabled(self) -> bool:
        return bool(self.directory)

    def add(self, drawn: tuple[bytes, str, int, int]) -> Optional[PageImage]:
        """Keep one drawn page; None (and counted as left out) when it is over a cap."""
        data, mime, width, height = drawn
        if (
            not self.directory
            or self.count >= self.limits.max_page_images
            or len(data) > self.limits.max_figure_bytes
            or self.total_bytes + len(data) > self.limits.max_page_images_total_mb * 1024 * 1024
        ):
            self.left_out += 1
            return None
        self.count += 1
        self.total_bytes += len(data)
        path = os.path.join(self.directory, f"page-{self.count:05d}.{'png' if mime == 'image/png' else 'jpg'}")
        with open(path, "wb") as handle:
            handle.write(data)
        return PageImage(mime=mime, width=width, height=height, file=path)


def draw_pages(pages: list[ExtractedPage], sink: PageImageSink, draw) -> None:
    """Draw the images of the pages that have a reason, scans first (they have nothing else to be read from), then the
    rest in page order, until a cap. `draw(page)` returns what `PageImageSink.add` takes, or None. A page that is not
    drawn keeps its reason and has no image."""
    if not sink.enabled:
        return
    due = [page for page in pages if page.image_reason]
    due.sort(key=lambda page: page.image_reason not in SCAN_REASONS)  # stable: page order inside each group
    for page in due:
        drawn = draw(page)
        if drawn is None:
            continue
        page.image = sink.add(drawn)


# Facts of a PDF page


class PdfPageFacts:
    """The facts that route PDF pages, read from the open document."""

    def __init__(self, doc: "pymupdf.Document"):
        self.doc = doc
        # An image object that sits on many pages is a logo or a background (the same rule as `pdf_figures`, by object).
        pages_with: dict[int, int] = {}
        for page in doc:
            for xref in {entry[0] for entry in page.get_images(full=False)}:
                pages_with[xref] = pages_with.get(xref, 0) + 1
        total = max(1, doc.page_count)
        self.repeated = {x for x, n in pages_with.items() if n >= 3 and n >= 0.2 * total}

    def picture_share(self, page: "pymupdf.Page") -> float:
        area = page.rect.width * page.rect.height
        if area <= 0:
            return 0.0
        best = 0.0
        for entry in page.get_images(full=False):
            if entry[0] in self.repeated:
                continue
            for rect in page.get_image_rects(entry[0]):
                visible = rect & page.rect
                best = max(best, visible.width * visible.height / area)
        return min(best, 1.0)

    @staticmethod
    def blank(page: "pymupdf.Page", layer_chars: int) -> bool:
        """No text, no picture and no drawing."""
        return layer_chars == 0 and not page.get_images(full=False) and not page.get_drawings()

    @staticmethod
    def math_marks(page: "pymupdf.Page", layer: str) -> int:
        """Characters from the maths symbol blocks, and a page set in a maths font counts for the least that routes it."""
        marks = len(_MATH_SYMBOLS.findall(layer))
        if any(_MATH_FONT.search(str(font[3]) + " " + str(font[4])) for font in page.get_fonts(full=False)):
            marks = max(marks, MATH_MARKS_MIN)
        return marks

    @staticmethod
    def has_table(markdown: str) -> bool:
        return _TABLE_ROW.search(markdown) is not None
