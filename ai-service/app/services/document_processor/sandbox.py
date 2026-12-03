"""Read an untrusted upload in a limited child process.

`open_document` (and `parse_document`, its text-only form) is the one way the app turns a PDF, DOCX, PPTX or DOC
into text. The parsers
run in a separate process (`sandbox_child.py`) with memory, CPU and output-size limits, a
wall-clock timeout that kills it, a clean environment (no database URL or API keys), and a cap
on how many parses run at once in this process. A file that goes over any limit raises
`ParseRefused`, which the jobs turn into an invalid material with a fixed note.

The child writes its result to a temp file whose size the OS caps; the parent never buffers a
pipe. catdoc runs under the child, so it inherits the limits.
"""
import asyncio
import dataclasses
import json
import logging
import os
import shutil
import signal
import sys
import tempfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator, Optional

from app.config import settings
from app.services.document_processor.figures import FIGURE_LINE
from app.services.document_processor.parse_types import (
    MAX_FILE_BYTES,
    SUPPORTED_EXTENSIONS,
    ExtractedDocument,
    ExtractedFigure,
    ExtractedPage,
    PageImage,
    ParseLimits,
    ParseRefused,
    UnreadableDocumentError,
    infer_extension,
)

logger = logging.getLogger(__name__)

# The folder that holds the `app` package: the child starts from here so `-m app...` resolves.
_SERVICE_DIR = str(Path(__file__).resolve().parents[3])
_CHILD_MODULE = "app.services.document_processor.sandbox_child"

_semaphore: Optional[asyncio.Semaphore] = None
_semaphore_loop: Optional[asyncio.AbstractEventLoop] = None


def parse_limits() -> ParseLimits:
    """The limits from settings, as the child receives them."""
    return ParseLimits(
        memory_mb=settings.PARSE_MEMORY_MB,
        cpu_seconds=settings.PARSE_CPU_SECONDS,
        max_output_mb=settings.PARSE_MAX_OUTPUT_MB,
        max_pdf_pages=settings.PARSE_MAX_PDF_PAGES,
        max_chars=settings.PARSE_MAX_CHARS,
        max_zip_members=settings.PARSE_MAX_ZIP_MEMBERS,
        max_xml_mb=settings.PARSE_MAX_XML_MB,
        max_xml_ratio=settings.PARSE_MAX_XML_RATIO,
        doc_timeout_seconds=max(1, min(120, settings.PARSE_WALL_SECONDS - 10)),
        max_figures=settings.PARSE_MAX_FIGURES,
        max_figure_bytes=settings.PARSE_MAX_FIGURE_BYTES,
        max_figures_total_mb=settings.PARSE_MAX_FIGURES_TOTAL_MB,
        vision_read=settings.VISION_READ,
        vision_dpi=settings.VISION_DPI,
        vision_max_edge=settings.VISION_MAX_EDGE_PX,
        max_page_images=settings.VISION_MAX_PAGES,
        max_page_images_total_mb=settings.PARSE_MAX_PAGE_IMAGES_TOTAL_MB,
    )


def _parse_slots() -> asyncio.Semaphore:
    """One semaphore per event loop (a semaphore belongs to the loop it is first used in)."""
    global _semaphore, _semaphore_loop
    loop = asyncio.get_running_loop()
    if _semaphore is None or _semaphore_loop is not loop:
        _semaphore = asyncio.Semaphore(max(1, settings.PARSE_MAX_CONCURRENCY))
        _semaphore_loop = loop
    return _semaphore


def _child_env() -> dict:
    """Only what the interpreter needs: no secrets from the service's environment."""
    env = {"PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"), "LANG": "C.UTF-8"}
    for name in ("VIRTUAL_ENV", "TMPDIR"):
        if name in os.environ:
            env[name] = os.environ[name]
    return env


def _kill_group(process: asyncio.subprocess.Process) -> None:
    """Kill the child and anything it started (catdoc)."""
    try:
        os.killpg(process.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        try:
            process.kill()
        except ProcessLookupError:
            pass


def _read_result(out_path: str, limits: ParseLimits) -> dict:
    if os.path.getsize(out_path) > limits.max_output_mb * 1024 * 1024:
        raise ParseRefused("too_much_text")
    with open(out_path, "rb") as handle:
        return json.loads(handle.read().decode("utf-8"))


def _refusal_from_exit(returncode: int) -> ParseRefused:
    """A child that left without a result was cut off: by time, output size, or memory."""
    if returncode == -signal.SIGXCPU:
        return ParseRefused("timeout")
    if returncode == -signal.SIGXFSZ:
        return ParseRefused("too_much_text")
    return ParseRefused("unsafe")


def _read_figures(raw_figures: list, figure_dir: str, limits: ParseLimits) -> list[ExtractedFigure]:
    """Read back the image files the child wrote. A file that is missing, outside the figure folder, not a PNG or
    JPEG, or over a limit is left out (the caller removes its line from the text)."""
    root = os.path.realpath(figure_dir)
    total, kept = 0, []
    for raw in raw_figures:
        try:
            path = os.path.realpath(str(raw.get("file")))
            if os.path.commonpath([root, path]) != root or not os.path.isfile(path):
                continue
            size = os.path.getsize(path)
            if size > limits.max_figure_bytes or total + size > limits.max_figures_total_mb * 1024 * 1024:
                continue
            with open(path, "rb") as handle:
                data = handle.read()
            mime = "image/png" if data[:8] == b"\x89PNG\r\n\x1a\n" else "image/jpeg" if data[:2] == b"\xff\xd8" else None
            if mime is None:
                continue
            total += size
            kept.append(
                ExtractedFigure(
                    key=str(raw["key"]),
                    page=raw.get("page"),
                    width=int(raw["width"]),
                    height=int(raw["height"]),
                    mime=mime,
                    caption=str(raw.get("caption") or ""),
                    data=data,
                )
            )
        except (OSError, ValueError, KeyError, TypeError):
            continue
    return kept


def _page_image(raw: object, image_dir: str, limits: ParseLimits) -> Optional[PageImage]:
    """The image file the child wrote for a page, left on disk: its bytes are read when the page's call starts
    (`PageImage.load`). A file that is missing, outside the folder, not a PNG or JPEG or over the size of one image
    leaves the page without an image (it keeps its text read)."""
    if not isinstance(raw, dict):
        return None
    root = os.path.realpath(image_dir)
    try:
        path = os.path.realpath(str(raw.get("file")))
        if os.path.commonpath([root, path]) != root or not os.path.isfile(path):
            return None
        if os.path.getsize(path) > limits.max_figure_bytes:
            return None
        with open(path, "rb") as handle:
            head = handle.read(8)
        mime = "image/png" if head == b"\x89PNG\r\n\x1a\n" else "image/jpeg" if head[:2] == b"\xff\xd8" else None
        if mime is None:
            return None
        return PageImage(mime=mime, width=int(raw["width"]), height=int(raw["height"]), file=path)
    except (OSError, ValueError, KeyError, TypeError):
        return None


def _document_from_result(result: dict, figure_dir: str, image_dir: str, limits: ParseLimits) -> ExtractedDocument:
    pages = []
    for raw in result["pages"]:
        figures = _read_figures(raw.get("figures") or [], figure_dir, limits)
        text = raw["text"]
        known = {figure.key for figure in figures}
        if "](figure:" in text:
            # A figure whose file could not be read leaves no line behind that points at nothing.
            text = FIGURE_LINE.sub(lambda match: match.group(0) if match.group("key") in known else "", text)
        pages.append(
            ExtractedPage(
                number=raw["number"],
                text=text,
                from_text_layer=bool(raw.get("from_text_layer", False)),
                figures=figures,
                image_reason=raw.get("image_reason"),
                image=_page_image(raw.get("image"), image_dir, limits),
                page_picture_key=raw.get("page_picture_key"),
                layer_text=raw.get("layer_text"),
            )
        )
    return ExtractedDocument(
        pages=pages,
        extension=result["extension"],
        page_count=result["page_count"],
        figures_left_out=int(result.get("figures_left_out", 0)),
        page_images_left_out=int(result.get("page_images_left_out", 0)),
    )


@asynccontextmanager
async def open_document(local_path: str, filename: str, *, markdown: bool) -> AsyncIterator[ExtractedDocument]:
    """Read a stored file into pages in a limited child process, for the length of the block.

    The pages' images (VISION_READ) stay files in the parse's work folder, which is removed when the block exits; read
    one with `PageImage.load` inside the block. Figures are read into memory (they are stored with the chunks).
    `markdown=False` reads PDFs as plain text (enough for validation). Raises `UnreadableDocumentError` (corrupt,
    protected, unsupported) or `ParseRefused` (a limit); both carry fixed student-facing notes (see
    `parse_types.refusal_note`). A parse slot is held only while the child runs.
    """
    limits = parse_limits()
    if infer_extension(filename) not in SUPPORTED_EXTENSIONS:
        raise UnreadableDocumentError(
            "Unsupported file type. Supported formats: .pdf, .docx, .pptx, .doc"
        )
    if os.path.getsize(local_path) > MAX_FILE_BYTES:
        raise ParseRefused("too_large")

    work_dir = tempfile.mkdtemp(prefix="margins-parse-")
    try:
        async with _parse_slots():
            document = await _run_child(local_path, filename, markdown, limits, work_dir)
        yield document
    finally:
        await asyncio.to_thread(shutil.rmtree, work_dir, True)


async def parse_document(local_path: str, filename: str, *, markdown: bool) -> ExtractedDocument:
    """`open_document` for a caller that needs only the text and figures: page images do not outlive the parse, so
    no page carries one."""
    async with open_document(local_path, filename, markdown=markdown) as document:
        for page in document.pages:
            page.image = None
        return document


async def _run_child(
    local_path: str, filename: str, markdown: bool, limits: ParseLimits, work_dir: str
) -> ExtractedDocument:
    out_path = os.path.join(work_dir, "result.json")
    figure_dir = os.path.join(work_dir, "figures")
    page_image_dir = os.path.join(work_dir, "pages")
    process = await asyncio.create_subprocess_exec(
        sys.executable,
        "-m",
        _CHILD_MODULE,
        local_path,
        filename,
        out_path,
        "1" if markdown else "0",
        json.dumps(dataclasses.asdict(limits)),
        figure_dir,
        page_image_dir,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.DEVNULL,
        cwd=_SERVICE_DIR,
        env=_child_env(),
        start_new_session=True,  # its own process group, so the whole tree can be killed
    )
    try:
        try:
            await asyncio.wait_for(process.wait(), timeout=settings.PARSE_WALL_SECONDS)
        except asyncio.TimeoutError:
            logger.warning("Parse of a %s file timed out; killed", infer_extension(filename))
            raise ParseRefused("timeout") from None
    finally:
        # Also runs when the job is cancelled: never leave a parser running.
        if process.returncode is None:
            _kill_group(process)
            await process.wait()

    if process.returncode != 0 or not os.path.exists(out_path):
        logger.warning(
            "Parse of a %s file ended with exit code %s",
            infer_extension(filename),
            process.returncode,
        )
        raise _refusal_from_exit(process.returncode)

    try:
        result = await asyncio.to_thread(_read_result, out_path, limits)
    except (OSError, ValueError):
        raise ParseRefused("unsafe") from None

    status = result.get("status")
    if status == "ok":
        return await asyncio.to_thread(_document_from_result, result, figure_dir, page_image_dir, limits)
    if status == "refused":
        raise ParseRefused(str(result.get("reason")), max_pages=limits.max_pdf_pages)
    if status == "unreadable":
        raise UnreadableDocumentError(str(result.get("message"))[:300])
    raise ParseRefused("unsafe")
