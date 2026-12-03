"""Which pages are read from an image instead of from the file's own text (VISION_READ).

One rule, written once: `route_page` takes facts the parse already has about a page and returns the reason the page is
read from its image, or None when the text read stands. The parsers fill in the facts (`PageFacts`); nothing here
imports a parser, so the app and the limited child process both use it.

The reasons, in the order they are tried:

- `picture_page`: a slide or a Word page whose content is one picture that covers most of it, with little text. That
  picture is the page. (A scanned deck, a screenshot pasted into Word.) The text read has nothing to give.
- `no_text_layer`: a PDF page with no text of its own: a scan, or a page that is one image (a page with nothing at
  all on it is blank and stays as it is).
- `sparse_text_layer`: a PDF page with a text layer far shorter than its area suggests while one picture covers much
  of it: a scan that carries a thin or failed OCR layer. The words that are there are not the page.
- `text_read_short`: a PDF page whose markdown read came back much shorter than its own text layer (finding 104,
  `extractors.TEXT_LAYER_SHARE`): the text read lost the page, the layer is read in its place.
- `math`: a PDF page set in maths fonts or carrying maths symbols. The text read loses formulas (0% exact in A1).
- `table`: a PDF page whose text read holds a table. The text read gets 37% of cells right in A1.

`SCAN_REASONS` are the reasons for a page that has no text of its own to speak of. Only the image read can give such a
page text, and there is no text layer to check the read against; the other reasons have a text layer, which
`page_reader.check` compares the read with.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Optional

EMPTY_PAGE_ALNUM_CHARS = 20  # a page with fewer letters and digits has no text (parse_types.EMPTY_PAGE_ALNUM_CHARS)

PICTURE_PAGE = "picture_page"
NO_TEXT_LAYER = "no_text_layer"
SPARSE_TEXT_LAYER = "sparse_text_layer"
TEXT_READ_SHORT = "text_read_short"
MATH = "math"
TABLE = "table"

REASONS = (PICTURE_PAGE, NO_TEXT_LAYER, SPARSE_TEXT_LAYER, TEXT_READ_SHORT, MATH, TABLE)
SCAN_REASONS = frozenset({PICTURE_PAGE, NO_TEXT_LAYER, SPARSE_TEXT_LAYER})

# One picture covering at least this share of a slide (or of a Word page's text area) is the page.
PICTURE_PAGE_SHARE = 0.7
# ... when the page has fewer letters and digits than this besides it (a title, a page number, a few words).
PICTURE_PAGE_MAX_CHARS = 120
# A PDF page with one picture over at least this share of it and fewer than this many letters and digits per 1000 square
# points has a thin text layer. An A4 page of text holds about 3000 letters over 500,000 square points (6 per 1000).
SPARSE_PICTURE_SHARE = 0.5
SPARSE_CHARS_PER_1000_PT2 = 1.0
# A page with at least this many characters in maths fonts or from the maths symbol blocks reads as a maths page.
MATH_MARKS_MIN = 3


@dataclass(frozen=True)
class PageFacts:
    kind: str  # "pdf" | "slide" | "word"
    # Letters and digits in the file's own text for the page: a PDF's text layer, the text of a slide or Word page.
    layer_chars: int
    # Letters and digits of the text read, figure lines left out.
    text_chars: int = 0
    area_pt2: float = 0.0  # PDF page area in square points
    picture_share: float = 0.0  # the largest share of the page one picture (not a repeated logo) covers, 0 to 1
    math_marks: int = 0  # characters in maths fonts plus characters from the maths symbol blocks
    has_table: bool = False  # the text read holds a markdown table
    from_text_layer: bool = False  # the text read was replaced by the text layer (finding 104)
    blank: bool = False  # a PDF page with no text, no picture and no drawing: nothing to read


def route_page(facts: PageFacts) -> Optional[str]:
    """The reason this page is read from its image, or None when the text read stands."""
    if facts.kind in ("slide", "word"):
        if facts.picture_share >= PICTURE_PAGE_SHARE and facts.layer_chars < PICTURE_PAGE_MAX_CHARS:
            return PICTURE_PAGE
        return None
    if facts.layer_chars < EMPTY_PAGE_ALNUM_CHARS:
        return None if facts.blank else NO_TEXT_LAYER
    if (
        facts.picture_share >= SPARSE_PICTURE_SHARE
        and facts.area_pt2 > 0
        and facts.layer_chars * 1000.0 / facts.area_pt2 < SPARSE_CHARS_PER_1000_PT2
    ):
        return SPARSE_TEXT_LAYER
    if facts.from_text_layer:
        return TEXT_READ_SHORT
    if facts.math_marks >= MATH_MARKS_MIN:
        return MATH
    if facts.has_table:
        return TABLE
    return None
