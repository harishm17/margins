"""Where a reader puts the figures it finds. Runs only inside the limited child process.

A figure's image never goes through the child's JSON result: `FigureSink.add` writes it as a file in the work
directory the parent gave the child, and the figure carries the file's path. The parent reads the files back
(`sandbox.parse_document`) under the same limits. The sink enforces them while writing: a cap on figures per
file, on the size of one image and on all images together. A figure over a cap is left out, not the file.

Images are kept as PNG or JPEG. A PNG or JPEG that is small enough is stored as it is; other formats (GIF, BMP,
TIFF) are converted, and an image that is too large in bytes is shrunk and stored as JPEG. Formats pymupdf
cannot read (EMF, WMF, SVG) leave no figure. An image too small to be a figure (a bullet, a rule) leaves none.
"""
from __future__ import annotations

import logging
import os
import struct
from typing import Optional

from app.services.document_processor.figures import figure_key
from app.services.document_processor.parse_types import ExtractedFigure, ParseLimits

logger = logging.getLogger(__name__)

MIN_SIDE_PX = 32
MIN_AREA_PX = 4096
MAX_PIXELS = 48_000_000  # a stored image this large would still decode in a browser; more is a decompression bomb
SHRINK_LONG_SIDE_PX = 2400

_PNG = b"\x89PNG\r\n\x1a\n"


def _png_size(data: bytes) -> Optional[tuple[int, int]]:
    if data[:8] == _PNG and data[12:16] == b"IHDR":
        width, height = struct.unpack(">II", data[16:24])
        return width, height
    return None


def _jpeg_size(data: bytes) -> Optional[tuple[int, int]]:
    if data[:2] != b"\xff\xd8":
        return None
    position = 2
    while position + 9 < len(data):
        if data[position] != 0xFF:
            position += 1
            continue
        marker = data[position + 1]
        if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
            position += 2
            continue
        length = struct.unpack(">H", data[position + 2 : position + 4])[0]
        if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
            height, width = struct.unpack(">HH", data[position + 5 : position + 9])
            return width, height
        position += 2 + length
    return None


def _convert(data: bytes, max_bytes: int) -> Optional[tuple[bytes, str, int, int]]:
    """Read any image pymupdf can open and return it as PNG, or as a shrunk JPEG when the PNG is too large."""
    import pymupdf

    pixmap = pymupdf.Pixmap(data)
    if pixmap.width * pixmap.height > MAX_PIXELS:
        return None
    if pixmap.colorspace is not None and pixmap.colorspace.n not in (1, 3):  # CMYK and the like
        pixmap = pymupdf.Pixmap(pymupdf.csRGB, pixmap)
    png = pixmap.tobytes("png")
    if len(png) <= max_bytes:
        return png, "image/png", pixmap.width, pixmap.height
    if pixmap.alpha:
        pixmap = pymupdf.Pixmap(pixmap, 0)
    while max(pixmap.width, pixmap.height) > SHRINK_LONG_SIDE_PX:
        pixmap.shrink(1)
    jpeg = pixmap.tobytes("jpg", jpg_quality=80)
    if len(jpeg) <= max_bytes:
        return jpeg, "image/jpeg", pixmap.width, pixmap.height
    return None


def normalise_image(data: bytes, max_bytes: int) -> Optional[tuple[bytes, str, int, int]]:
    """(bytes, mime, width, height) of an image as it is stored, or None when it cannot be kept."""
    size = _png_size(data)
    if size and size[0] * size[1] <= MAX_PIXELS and len(data) <= max_bytes:
        return data, "image/png", size[0], size[1]
    size = size or _jpeg_size(data)
    if size and data[:2] == b"\xff\xd8" and size[0] * size[1] <= MAX_PIXELS and len(data) <= max_bytes:
        return data, "image/jpeg", size[0], size[1]
    try:
        return _convert(data, max_bytes)
    except (Exception, MemoryError):
        return None


class FigureSink:
    """Collects the figures of one file. With no directory it is off: `add` keeps nothing."""

    def __init__(self, directory: Optional[str], limits: ParseLimits):
        self.directory = directory
        self.limits = limits
        self.count = 0
        self.total_bytes = 0
        self.left_out = 0  # figures that passed the size rules but met a cap
        self._per_page: dict[Optional[int], int] = {}
        if directory:
            os.makedirs(directory, exist_ok=True)

    @property
    def enabled(self) -> bool:
        return bool(self.directory)

    def add(self, data: bytes, page: Optional[int], caption: str = "") -> Optional[ExtractedFigure]:
        """Store one image as a figure of `page`; None when it is off, too small, unreadable or over a cap."""
        if not self.directory or not data:
            return None
        image = normalise_image(data, self.limits.max_figure_bytes)
        if image is None:
            return None
        stored, mime, width, height = image
        if min(width, height) < MIN_SIDE_PX or width * height < MIN_AREA_PX:
            return None
        if (
            self.count >= self.limits.max_figures
            or self.total_bytes + len(stored) > self.limits.max_figures_total_mb * 1024 * 1024
        ):
            self.left_out += 1
            return None
        self.count += 1
        self.total_bytes += len(stored)
        number = self._per_page.get(page, 0) + 1
        self._per_page[page] = number
        key = figure_key(page, number)
        path = os.path.join(self.directory, f"{self.count:05d}.{'png' if mime == 'image/png' else 'jpg'}")
        with open(path, "wb") as handle:
            handle.write(stored)
        return ExtractedFigure(
            key=key, page=page, width=width, height=height, mime=mime, caption=caption, file=path
        )
