"""The figure line: how a picture, chart image or diagram sits in a page's markdown text.

A figure is one line on its own, at the place it sits in the file:

    ![Figure 3.2: The energy levels of hydrogen](figure:p4-2)

The text in the brackets is the figure's caption (empty when the file has none). The key after `figure:` names
the figure inside its file: `p<page>-<n>` for a page or slide, `d-<n>` for a format without pages. The key
is not a storage path; the web app looks the image up by material and key (table `material_figures`).

Anything that sends chunk text to a model or an embedder converts the line first (`model_text`,
`embedder_text`), so a storage key never reaches either. This module has no parser imports: the app and the
limited child process both use it.
"""
from __future__ import annotations

import re
from typing import Optional

from app.services.document_processor.headings import unescape_hashes

FIGURE_LINE = re.compile(r"^!\[(?P<alt>[^\]\n]*)\]\(figure:(?P<key>[A-Za-z0-9._-]{1,40})\)[ \t]*$", re.MULTILINE)
_KEY_PAGE = re.compile(r"^p(\d+)-\d+$")

# The longest paragraph a reader takes for a caption when it finds one by its look (a short line under a picture,
# "Figure N ..."): a longer one is body text. A caption once found is the file's text and is kept whole.
MAX_CAPTION_CHARS = 300

# "Figure 3.2: ...", "Fig. 2", "Figure 4 - ...". "Figure 3 shows ..." is body text, not a caption.
CAPTION_START = re.compile(
    r"^(?:Figure|Fig\.?)\s+[A-Z]?\d+(?:[.\-]\d+)*[a-z]?\s*(?:[:.–—\-]|$)", re.IGNORECASE
)


def clean_caption(text: str) -> str:
    """One line, no brackets (they would end the markdown alt text). Never shortened: a caption is the file's text, and
    the figure line is the only place it stays in the page."""
    text = re.sub(r"[*_`]{1,3}", "", text)
    return " ".join(text.replace("[", "(").replace("]", ")").split())


def figure_key(page: Optional[int], number: int) -> str:
    return f"p{page}-{number}" if page is not None else f"d-{number}"


def figure_line(key: str, caption: str = "") -> str:
    return f"![{clean_caption(caption)}](figure:{key})"


def key_page(key: str) -> Optional[int]:
    match = _KEY_PAGE.match(key)
    return int(match.group(1)) if match else None


def _model_line(match: "re.Match[str]") -> str:
    page = key_page(match.group("key"))
    label = f"Figure on page {page}" if page is not None else "Figure"
    caption = match.group("alt").strip()
    return f"[{label}: {caption}]" if caption else f"[{label}]"


def model_text(text: str) -> str:
    """The text as a model reads it: each figure line becomes `[Figure on page 4: The energy levels of hydrogen]`."""
    if "](figure:" not in text:
        return text
    return FIGURE_LINE.sub(_model_line, text)


FIGURE_NOTE = (
    "A bracketed [Figure ...] line in an excerpt marks a picture, chart or diagram of the source. The student sees it "
    "beside the text, so you may point to it by its caption, but you cannot see what it shows."
)


def has_figure_marker(text: str) -> bool:
    return "[Figure" in text and FIGURE_MARKER.search(text) is not None


def _caption_only(match: "re.Match[str]") -> str:
    return match.group("alt").strip()


def embedder_text(text: str) -> str:
    """The text as the embedder reads it: each figure line becomes its caption (nothing when it has none), and a "\\# " that
    is not a heading is "# " as in the file."""
    text = unescape_hashes(text)
    if "](figure:" not in text:
        return text
    return re.sub(r"\n{3,}", "\n\n", FIGURE_LINE.sub(_caption_only, text)).strip()


# `[Figure on page 4: caption]`, `[Figure: caption]` or `[Figure on page 4]`: the form `model_text` writes.
FIGURE_MARKER = re.compile(r"\[Figure(?: on page \d+)?(?::[^\]\n]*)?\]")


def strip_figure_text(text: str) -> str:
    """The text with every figure line and every model-facing figure marker removed. For comparing a quote with a
    chunk (`concepts.validate.normalize_for_match`): a quote that runs across a figure still matches the words around it."""
    if "](figure:" not in text and "[Figure" not in text:
        return text
    return FIGURE_MARKER.sub("", FIGURE_LINE.sub("", text))


def without_figures(text: str) -> str:
    """The text with every figure line removed: what is left is what the file says in words."""
    if "](figure:" not in text:
        return text
    return FIGURE_LINE.sub("", text)
