"""The app's own page reader as an A1 arm (`run_a1.py --arms app`): the same prompt, schema, model settings and
blocks-to-Markdown step the chunk job uses (`app.services.page_reader`), so a run measures what students get.

It goes through the app's provider live, not through the Batch API, because that is the code path under test, so it costs
twice what the batch arms do. The model is the app's: `VISION_PAGE_MODEL` for a typed page (picture plus text layer) and
`VISION_SCAN_MODEL` for a scan or a handwritten page. Set those (and ANTHROPIC_API_KEY) in the environment to measure a
different model. Calls run outside any billing scope (`unbilled("eval")`), so nothing is written to a ledger.
"""
from typing import Any, Dict, Optional, Tuple


def _llm():
    from app.services.llm.factory import LLMFactory

    return LLMFactory.get_provider()


def model_for(typed: bool) -> str:
    """The model the app uses for this kind of page."""
    from app.services.page_reader.reader import PURPOSE_SCAN, PURPOSE_TYPED

    return _llm().model_for(PURPOSE_TYPED if typed else PURPOSE_SCAN) or "unknown"


async def read(png: bytes, text: Optional[str], label: str) -> Tuple[Optional[Dict[str, Any]], str, str]:
    """(the blocks as a dict or None, outcome "ok" or the error's name, Markdown). `text` is the typed page's layer."""
    from app.services.billing import unbilled
    from app.services.llm.base import ImagePart
    from app.services.page_reader.reader import read_image

    width, height = int.from_bytes(png[16:20], "big"), int.from_bytes(png[20:24], "big")  # a PNG's IHDR
    image = ImagePart(data=png, media_type="image/png", width=width, height=height)
    with unbilled("eval"):
        try:
            page_read = await read_image(_llm(), image, label, text)
        except Exception as exc:  # a failed call is an empty read, as in the app
            return None, f"error: {type(exc).__name__}"[:120], ""
    return page_read.model_dump(), "ok", markdown_of(page_read.model_dump())


def markdown_of(blocks: Dict[str, Any]) -> str:
    """A stored read's blocks as the app's page text (no stored figures, as in `read`)."""
    from app.services.page_reader.markdown import blocks_to_markdown
    from app.services.page_reader.schema import PageRead

    return blocks_to_markdown(PageRead.model_validate(blocks), [])[0]

