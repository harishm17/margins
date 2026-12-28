"""Reading pages from images: which pages go to the image reader, the check against the text layer, the
reader's allowance behaviour, and the chunk job end to end with the mock provider."""
import io
import json

import pymupdf
import pytest
from pptx import Presentation

from app.api.routes import jobs
from app.config import settings
from app.services.budget import DailyBudgetExceeded
from app.services.document_processor import extractors
from app.services.document_processor.parse_types import ExtractedDocument, ExtractedFigure, ExtractedPage, PageImage, ParseLimits
from app.services.llm import LLMFactory
from app.services.llm.base import LLMUsage
from app.services.llm.mock_provider import MockProvider
from app.services.llm.usage import record_usage
from app.services.page_reader.check import check_read
from app.services.page_reader.markdown import blocks_to_markdown
from app.services.page_reader.reader import read_pages
from app.services.page_reader.schema import PageRead, PageRun, block, paragraph_block
from tests.billing_helpers import install_billed
from tests.db_helpers import seed_usage
from tests.document_fixtures import PdfBuilder
from tests.test_material_ingestion import Setup, put_upload

PNG = b"\x89PNG\r\n\x1a\n"


def picture_png() -> bytes:
    pixmap = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 200, 100), False)
    pixmap.set_rect(pixmap.irect, (200, 10, 10))
    return pixmap.tobytes("png")


# Which pages are read from an image


def test_routing_sends_scans_and_maths_pages_to_the_image_reader_and_leaves_typed_pages(tmp_path):
    doc = pymupdf.open()
    doc.new_page().insert_textbox(
        pymupdf.Rect(50, 50, 500, 300), "A typed page about how a sample mean is found from a list of values.", fontsize=12
    )
    doc.new_page().insert_image(pymupdf.Rect(72, 72, 272, 172), stream=picture_png())  # a scan: a picture, no text
    doc.new_page().insert_textbox(
        pymupdf.Rect(50, 50, 500, 300), "The estimate x ± y × z ÷ w holds for every sample in the data.", fontsize=12
    )
    doc.new_page()  # blank
    path = tmp_path / "mixed.pdf"
    doc.save(str(path))
    doc.close()

    read = extractors.extract_document(
        str(path), "mixed.pdf", True, ParseLimits(), page_image_dir=str(tmp_path / "pages")
    )

    assert [page.image_reason for page in read.pages] == [None, "no_text_layer", "math", None]
    scan, maths = read.pages[1], read.pages[2]
    assert scan.layer_text is None  # a scan has no text layer to check a read against
    assert "x ± y" in maths.layer_text
    assert [page.image is not None for page in read.pages] == [False, True, True, False]
    assert scan.image.mime == "image/png" and open(scan.image.file, "rb").read(8) == PNG


def test_routing_sends_a_page_the_text_read_dropped_to_the_image_reader(tmp_path, monkeypatch):
    """Finding 104: the markdown read of a typed page came back much shorter than the page's text layer."""
    doc = pymupdf.open()
    for text in ("The first page explains how a sample mean is found from a list of values.",
                 "The second page explains how spread is measured around that mean value."):
        doc.new_page().insert_textbox(pymupdf.Rect(50, 50, 500, 300), text, fontsize=12)
    path = tmp_path / "typed.pdf"
    doc.save(str(path))
    doc.close()
    real = extractors.pymupdf4llm.to_markdown
    monkeypatch.setattr(
        extractors.pymupdf4llm, "to_markdown",
        lambda doc, pages, **kwargs: "Page footer" if pages == [1] else real(doc, pages=pages, **kwargs),
    )

    read = extractors.extract_document(
        str(path), "typed.pdf", True, ParseLimits(), page_image_dir=str(tmp_path / "pages")
    )

    assert [page.image_reason for page in read.pages] == [None, "text_read_short"]
    assert "spread is measured" in read.pages[1].layer_text


def test_routing_sends_a_slide_that_is_one_picture_to_the_image_reader(tmp_path):
    deck = Presentation()
    blank = deck.slide_layouts[6]
    picture_slide = deck.slides.add_slide(blank)
    picture_slide.shapes.add_picture(io.BytesIO(picture_png()), 0, 0, deck.slide_width, deck.slide_height)
    text_slide = deck.slides.add_slide(blank)
    box = text_slide.shapes.add_textbox(0, 0, deck.slide_width, deck.slide_height // 2)
    box.text_frame.text = "Hash functions map keys to buckets, and collisions need a strategy. " * 4
    text_slide.shapes.add_picture(io.BytesIO(picture_png()), 0, deck.slide_height // 2, deck.slide_width // 4, deck.slide_height // 8)
    path = tmp_path / "deck.pptx"
    deck.save(str(path))

    read = extractors.extract_document(
        str(path), "deck.pptx", True, ParseLimits(),
        figure_dir=str(tmp_path / "figures"), page_image_dir=str(tmp_path / "pages"),
    )

    assert [page.image_reason for page in read.pages] == ["picture_page", None]
    assert read.pages[0].image is not None and read.pages[0].page_picture_key
    assert read.pages[1].image is None


# The check against the text layer

LAYER = (
    "The sample mean of a list of values is their sum divided by their count. It is the usual first summary of a data set "
    "and it moves toward the true mean as the sample grows larger.\n\n"
    "Spread is measured around the mean. The variance averages the squared distances of the values from the mean, and the "
    "standard deviation is its square root, which has the same units as the data.\n\n"
    "def mean(values): return sum(values) / len(values)"
)


def prose(*paragraphs: str) -> list:
    return [paragraph_block(text) for text in paragraphs]


FAITHFUL = PageRead(
    blocks=[
        *prose(
            "The sample mean of a list of values is their sum divided by their count. It is the usual first summary of a "
            "data set and it moves toward the true mean as the sample grows larger.",
        ),
        block("equation", latex=r"\bar{x} = \frac{1}{n}\sum_{i=1}^{n} x_i"),
        *prose(
            "Spread is measured around the mean. The variance averages the squared distances of the values from the mean, "
            "and the standard deviation is its square root, which has the same units as the data.",
        ),
        block("code", code="def mean(values): return sum(values) / len(values)", language="python"),
        block("paragraph", runs=[PageRun(kind="text", value="Here "), PageRun(kind="math", value=r"\sigma^2")]),
    ]
)


def test_a_faithful_read_with_latex_and_code_passes_the_check():
    assert check_read(FAITHFUL, LAYER).ok


def test_a_read_with_an_invented_sentence_fails_the_check():
    invented = PageRead(blocks=FAITHFUL.blocks + prose("Professor Alvarez proved this surprising theorem in nineteen ninety."))
    result = check_read(invented, LAYER)
    assert (result.ok, result.reason) == (False, "invented")


def test_a_read_that_leaves_out_a_paragraph_fails_the_check():
    without_spread = PageRead(blocks=FAITHFUL.blocks[:2] + FAITHFUL.blocks[3:])
    result = check_read(without_spread, LAYER)
    assert (result.ok, result.reason) == (False, "left_out")


# The read as page text


def test_a_figure_keeps_its_whole_printed_caption():
    """Bug (A2b's image-read check, 2026-12-03): a figure's caption and description were joined and cut at 300
    characters, so a long textbook caption lost its end from the page text."""
    caption = "Figure 7.6 " + " ".join(f"part{n} of the printed caption" for n in range(20)) + " ends here."
    figure = block("figure", caption=caption, description="A cutaway diagram of a mitochondrion.")
    markdown, _ = blocks_to_markdown(PageRead(blocks=[figure]), [])
    assert markdown == f"[Figure: A cutaway diagram of a mitochondrion.]\n\n{caption}"
    stored = ExtractedFigure(key="p1-1", page=1, width=10, height=10, mime="image/png")
    markdown, _ = blocks_to_markdown(PageRead(blocks=[figure]), [stored])
    assert f"![{caption}](figure:p1-1)" in markdown


def test_list_items_from_an_image_read_are_markdown_lists_with_their_nesting():
    """Production walk 2026-12-03: lecture-1.pdf, read from page images, showed each bullet as a paragraph that began with a
    typed bullet or dash, with a paragraph gap between items and no nesting. The reader returns the marker as printed."""

    def item(marker, level, text):
        return block("list_item", marker=marker, level=level, runs=[PageRun(kind="text", value=text)])

    page = PageRead(
        blocks=[
            paragraph_block("Induction"),
            item("•", 1, "For small inputs, use case analysis"),
            item("–", 2, "Induct on k"),
            item("–", 3, "Assume it holds for k"),
            item("•", 1, "Done"),
            paragraph_block("# of steps"),
            item("1.", 1, "First"),
            item("(a)", 2, "Part a"),
            item("2)", 1, "Second"),
        ]
    )
    markdown, _ = blocks_to_markdown(page, [])
    assert markdown == (
        "Induction\n\n- For small inputs, use case analysis\n    - Induct on k\n        - Assume it holds for k\n- Done\n\n"
        "\\# of steps\n\n1. First\n    - (a) Part a\n2. Second"
    )


# The reader and the allowance


class FakeModel:
    """Answers like the mock provider; `refuse_after` calls are answered, then the allowance is used up."""

    def __init__(self, refuse_after=None):
        self.calls = []
        self.refuse_after = refuse_after

    def model_for(self, purpose):
        return f"model-for-{purpose}"

    async def generate_structured(self, messages, schema, *, purpose, max_tokens):
        if self.refuse_after is not None and len(self.calls) >= self.refuse_after:
            raise DailyBudgetExceeded("used up")
        self.calls.append(purpose)
        return schema.example_for("\n".join(message.content for message in messages))


def image() -> PageImage:
    return PageImage(mime="image/png", width=200, height=100, data=PNG + b"1")


def maths_page(number: int) -> ExtractedPage:
    layer = f"Page {number} sets out the sample mean and how spread is measured around it in plain words."
    return ExtractedPage(number=number, text="old text read", image_reason="math", layer_text=layer, image=image())


def scan_page(number: int) -> ExtractedPage:
    picture = PageImage(mime="image/png", width=200, height=100, data=PNG + bytes([number]))
    return ExtractedPage(number=number, text="", image_reason="no_text_layer", image=picture)


async def test_typed_pages_keep_their_text_read_when_the_allowance_is_refused_and_later_pages_are_not_tried():
    document = ExtractedDocument(pages=[maths_page(1), maths_page(2), maths_page(3)], extension=".pdf", page_count=3)
    model = FakeModel(refuse_after=0)

    summary = await read_pages(document, llm=model)

    assert summary.not_read == [1, 2, 3] and summary.read == 0
    assert [page.text for page in document.pages] == ["old text read"] * 3
    assert len(model.calls) <= settings.VISION_CONCURRENCY  # the pages already under way; the rest were not tried


async def test_a_scan_page_waits_for_the_allowance_and_the_reads_paid_for_are_kept():
    pages = [scan_page(1), scan_page(2), scan_page(3)]
    document = ExtractedDocument(pages=pages, extension=".pdf", page_count=3)
    kept = {}

    async def keep(index, sha, model, read):
        kept[(index, sha)] = read

    with pytest.raises(DailyBudgetExceeded):
        await read_pages(document, llm=FakeModel(refuse_after=1), on_read=keep)
    assert len(kept) == 1

    # The job runs again once the allowance is back: the answer it already has is not bought a second time.
    retry = FakeModel()
    again = ExtractedDocument(pages=[scan_page(1), scan_page(2), scan_page(3)], extension=".pdf", page_count=3)
    summary = await read_pages(again, llm=retry, cached=kept, on_read=keep)

    assert summary.read == 3 and summary.not_read == []
    assert len(retry.calls) == 2
    assert all("scanned page" in page.text for page in again.pages)


async def test_a_typed_page_is_read_with_the_stronger_check_and_a_scan_with_the_scan_purpose():
    model = FakeModel()
    document = ExtractedDocument(pages=[scan_page(1), maths_page(2)], extension=".pdf", page_count=2)

    summary = await read_pages(document, llm=model)

    assert sorted(model.calls) == ["read_page", "read_scan"]
    assert summary.read == 2
    assert "Page 2 sets out the sample mean" in document.pages[1].text  # replaced by the (faithful) read


# The chunk job, with the mock provider


class TokenMock(MockProvider):
    """The mock provider, reporting the tokens a real page read uses (the plain mock reports none, so bills nothing)."""

    async def generate_structured(self, messages, schema, *, purpose, max_tokens=16000):
        result = await super().generate_structured(messages, schema, purpose=purpose, max_tokens=max_tokens)
        record_usage(LLMUsage(model="claude-haiku-5-5", purpose=purpose, input_tokens=1500, output_tokens=400))
        return result


@pytest.fixture
def vision_job(monkeypatch, tmp_path):
    uploads = tmp_path / "uploads"
    uploads.mkdir()
    monkeypatch.setattr(settings, "ENVIRONMENT", "development")  # the mock provider is refused in production
    monkeypatch.setattr(settings, "ENABLE_PROCESSING", True)
    monkeypatch.setattr(settings, "LOCAL_UPLOADS_DIR", str(uploads))
    monkeypatch.setattr(settings, "AUTO_EXTRACT_TOPICS_ON_CHUNK", False)
    monkeypatch.setattr(settings, "LLM_PROVIDER", "mock")
    monkeypatch.setattr(settings, "FIRST_DAY_LLM_BUDGET_USD", 0)

    async def embed(texts):
        return [[0.5] * 384 for _ in texts]

    monkeypatch.setattr(jobs, "generate_embeddings", embed)
    install_billed(monkeypatch, TokenMock())
    yield uploads
    LLMFactory.reset()


def scanned_pdf(pages: int = 3) -> PdfBuilder:
    pdf = PdfBuilder().image_page()
    for _ in range(pages - 1):
        pdf.new_page().image_page()
    return pdf


def maths_pdf(pages: int = 2) -> PdfBuilder:
    pdf = PdfBuilder()
    for index in range(pages):
        if index:
            pdf.new_page()
        pdf.paragraph(f"Sheet {index + 1}: the estimate x ± y × z ÷ w holds for every sample in the data set.")
    return pdf


async def chunk_text(db, material_id: str) -> str:
    rows = await db.fetch("SELECT chunk_text FROM material_chunks WHERE material_id = $1 ORDER BY chunk_index", material_id)
    return "\n".join(row["chunk_text"] for row in rows)


async def test_a_scanned_pdf_is_chunked_from_its_image_reads_and_the_calls_are_billed_to_the_student(db, vision_job):
    s = await Setup.create(db, "chunk_material", put_upload(vision_job, "scan.pdf", scanned_pdf(3)), "scan.pdf", "valid")

    result = await jobs.chunk_material_job(s.payload)

    assert result["status"] == "success"
    text = await chunk_text(db, s.material_id)
    assert all(f"scanned page {n}" in text for n in (1, 2, 3))
    ledger = await db.fetch("SELECT source, source_id FROM llm_usage_events WHERE user_id = $1", s.user_id)
    assert [(row["source"], row["source_id"]) for row in ledger] == [("job", s.job_id)] * 3
    assert (await s.material())["metadata"] is None  # nothing was left unread
    assert await db.fetchval("SELECT count(*) FROM material_page_reads WHERE material_id = $1", s.material_id) == 0


async def test_typed_pages_keep_their_text_read_and_the_material_is_marked_when_the_allowance_is_used(
    db, vision_job, monkeypatch
):
    monkeypatch.setattr(settings, "DAILY_LLM_BUDGET_USD", 1.0)
    s = await Setup.create(db, "chunk_material", put_upload(vision_job, "maths.pdf", maths_pdf(2)), "maths.pdf", "valid")
    seeded = await seed_usage(db, s.user_id, 1.5)

    result = await jobs.chunk_material_job(s.payload)

    assert result["status"] == "success"  # the file is usable on its text read
    assert "Sheet 1" in await chunk_text(db, s.material_id)
    assert json.loads((await s.material())["metadata"]) == {"pagesNotRead": [1, 2]}
    assert await db.fetchval("SELECT count(*) FROM llm_usage_events WHERE id <> $1", seeded) == 0


async def test_a_scan_waits_for_the_allowance_instead_of_failing_the_file(db, vision_job, monkeypatch):
    monkeypatch.setattr(settings, "DAILY_LLM_BUDGET_USD", 1.0)
    s = await Setup.create(db, "chunk_material", put_upload(vision_job, "scan.pdf", scanned_pdf(2)), "scan.pdf", "valid")
    await seed_usage(db, s.user_id, 1.5)

    result = await jobs.chunk_material_job(s.payload)

    assert result["status"] == "deferred"
    job = await s.job()
    assert (job["status"], job["stage"]) == ("pending", "waiting_for_ai")
    assert await chunk_text(db, s.material_id) == ""
    assert (await s.material())["validation_status"] == "valid"
