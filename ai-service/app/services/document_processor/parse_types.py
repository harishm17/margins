"""What a parse returns or refuses with. Light on purpose: the app imports this, never the parsers.

The parsers (pymupdf, python-docx, python-pptx, catdoc) run only in the limited child process
(`sandbox_child.py`, started through `sandbox.parse_document`). Everything the app and the
child both need to agree on lives here.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import List, Optional

from app.services.document_processor.figures import without_figures

SUPPORTED_EXTENSIONS = {".pdf", ".docx", ".pptx", ".doc"}

# The hard ceiling for any file the AI service reads. The web app refuses uploads over the same
# number (frontend/src/lib/storage/upload-limits.ts); no setting raises either.
MAX_FILE_BYTES = 50 * 1024 * 1024

# A page with fewer letters and digits than this counts as having no text (scans, pure images).
EMPTY_PAGE_ALNUM_CHARS = 20


class UnreadableDocumentError(ValueError):
    """The file's content cannot be read: corrupt, protected, or a format we cannot convert.

    The message is always a fixed sentence written for the student, never parser output.
    """


# reason code -> note shown to the student next to the file. `{pages}` is filled from the limits.
_REFUSAL_NOTES = {
    "too_large": "This file is too large to read.",
    "too_many_pages": "This file has more pages than Margins can read (limit {pages}).",
    "too_much_text": "This file has more text than Margins can read.",
    "too_many_chunks": "This file has more text than Margins can read.",
    "timeout": "This file took too long to read.",
    "unsafe": "This file could not be read safely.",
}


class ParseRefused(Exception):
    """A parse was refused or cut off by a limit. Permanent: retrying the same file cannot help."""

    def __init__(self, reason_code: str, *, max_pages: Optional[int] = None):
        if reason_code not in _REFUSAL_NOTES:
            reason_code = "unsafe"
        super().__init__(reason_code)
        self.reason_code = reason_code
        self.max_pages = max_pages

    @property
    def note(self) -> str:
        return _REFUSAL_NOTES[self.reason_code].format(pages=self.max_pages or "")


def refusal_note(exc: BaseException) -> Optional[str]:
    """The fixed student-facing note for a refused or unreadable file, else None."""
    if isinstance(exc, ParseRefused):
        return exc.note
    if isinstance(exc, UnreadableDocumentError):
        return str(exc)
    return None


@dataclass
class ParseLimits:
    """Caps the child enforces while reading. The app builds this from settings."""

    memory_mb: int = 1536
    cpu_seconds: int = 120
    max_output_mb: int = 64
    max_pdf_pages: int = 600
    max_chars: int = 4_000_000
    max_zip_members: int = 2000
    max_xml_mb: int = 300
    # A single XML part this many times larger than its compressed size is refused.
    max_xml_ratio: int = 200
    doc_timeout_seconds: int = 120
    # Pictures and diagrams kept as figures: how many per file, the size of one, and all of them together.
    max_figures: int = 200
    max_figure_bytes: int = 6 * 1024 * 1024
    max_figures_total_mb: int = 48
    # Reading pages from an image (VISION_READ): the child decides which pages are read that way and draws them.
    # Off, none of it runs and the result is what it was before. `max_page_images` pages per file at most, all
    # images together under `max_page_images_total_mb`, drawn at `vision_dpi` and shrunk to `vision_max_edge` pixels.
    vision_read: bool = False
    vision_dpi: int = 200
    vision_max_edge: int = 2576
    max_page_images: int = 120
    max_page_images_total_mb: int = 96


@dataclass
class ExtractedFigure:
    """A picture or diagram that sits in a page's text as a figure line (see `figures.py`)."""

    key: str  # names the figure inside its file: `p4-2`, or `d-1` for a format without pages
    page: Optional[int]
    width: int  # pixels of the stored image
    height: int
    mime: str  # image/png or image/jpeg
    caption: str = ""
    # The image bytes: filled in by the parent from the file the child wrote (`sandbox.parse_document`).
    data: bytes = b""
    # In the child: where the image file was written. Not part of the result the parent builds.
    file: Optional[str] = None
    # The share of its slide or page the picture covers (0 to 1), known for slides and Word pictures only.
    page_share: float = 0.0


@dataclass
class PageImage:
    """A page drawn as a picture for the image reader (`page_reader`), with the facts that sent it there."""

    mime: str  # image/png or image/jpeg
    width: int
    height: int
    # Bytes held in memory: only when the image was made in this process (tests). An image the child drew stays a file.
    data: bytes = b""
    # Where the child wrote the image. The parent reads it when the page's call starts (`load`), inside the
    # `sandbox.open_document` block that keeps the folder, so a file's page images are never all in memory at once.
    file: Optional[str] = None

    def load(self) -> bytes:
        if self.data:
            return self.data
        if not self.file:
            raise FileNotFoundError("the page image has no file")
        with open(self.file, "rb") as handle:
            return handle.read()


@dataclass
class ExtractedPage:
    """One page or slide: markdown text (maths as `$...$` and `$$...$$`, tables as markdown tables, code fenced,
    each figure as a figure line at its place) and the figures that sit in it."""

    number: Optional[int]  # 1-indexed page or slide; None when the format has no pages
    text: str
    # A PDF page read from its own text layer because the markdown read of it came back much shorter (finding 104).
    from_text_layer: bool = False
    figures: List[ExtractedFigure] = field(default_factory=list)
    # Why this page is read from an image (`vision_routing.REASONS`); None when the text read stands. Set only with
    # VISION_READ on. A page with a reason and no `image` met a cap (it keeps its text read).
    image_reason: Optional[str] = None
    image: Optional[PageImage] = None
    # The key of the figure that is the whole page (a slide or Word page that is one picture): the image read
    # replaces it, so it is dropped when the read is used and kept (as a figure) when it is not.
    page_picture_key: Optional[str] = None
    # The text of the page as the file's own text layer gives it (what the image read is checked against). None when the
    # page has no text layer to check against (a scan).
    layer_text: Optional[str] = None


def _alnum_count(text: str) -> int:
    return sum(1 for char in text if char.isalnum())


@dataclass
class ExtractedDocument:
    pages: List[ExtractedPage]
    extension: str
    page_count: int
    figures_left_out: int = 0  # figures that met a cap and were not kept
    page_images_left_out: int = 0  # pages with a reason to be read from an image that met a cap and were not drawn

    @property
    def text(self) -> str:
        return "\n\n".join(page.text for page in self.pages if page.text)

    @property
    def empty_pages(self) -> List[int]:
        """Page numbers that carry no text. Empty for formats without pages."""
        return [
            page.number
            for page in self.pages
            if page.number is not None and _alnum_count(without_figures(page.text)) < EMPTY_PAGE_ALNUM_CHARS
        ]

    @property
    def image_pages(self) -> List[ExtractedPage]:
        """Pages to read from an image, in file order."""
        return [page for page in self.pages if page.image_reason and page.image is not None]

    @property
    def scan_pages(self) -> List[ExtractedPage]:
        """Pages that have no text of their own (a scan, a picture-only slide): only the image read can give them text.
        Decided by `vision_routing`, set with VISION_READ on in a validation read too."""
        from app.services.document_processor.vision_routing import SCAN_REASONS

        return [page for page in self.pages if page.image_reason in SCAN_REASONS]

    @property
    def figures(self) -> List[ExtractedFigure]:
        return [figure for page in self.pages for figure in page.figures]


def infer_extension(filename: str) -> str:
    return Path(filename).suffix.lower()
