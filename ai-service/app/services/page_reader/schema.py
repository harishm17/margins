"""What the image reader returns for one page: blocks in reading order (the schema the model fills).

The shape is the one A1 measured (ReadableSTEM's page reader, MIT, `evals/extraction/reader.py`), with two fields added
for a listing (`code`, `language`) because a page of maths keeps its code only when the output has a form for it. The
blocks become the page form (markdown, maths as `$..$` and `$$..$$`, tables, fenced code, figure lines) in code
(`markdown.blocks_to_markdown`); the model never writes markdown or LaTeX delimiters itself.
"""
import re
from typing import List, Literal

from pydantic import BaseModel, ConfigDict, Field


class PageRun(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["text", "math"]
    value: str = Field(description="The words as written, or the formula as LaTeX.")


class PageCell(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: str = Field(description="The cell's text exactly as printed; empty for an empty cell.")
    latex: str = Field(description="Math-mode LaTeX for the whole cell when it holds mathematics; else empty.")
    header: Literal["col", "row", "none"] = Field(
        description="col: labels the cells below it; row: labels the cells to its right."
    )
    row_span: int = Field(description="Rows the cell covers (1 for an ordinary cell).")
    col_span: int = Field(description="Columns the cell covers (1 for an ordinary cell).")


class PageRow(BaseModel):
    model_config = ConfigDict(extra="forbid")

    cells: List[PageCell] = Field(description="The row's cells, left to right.")


class PageBlock(BaseModel):
    model_config = ConfigDict(extra="forbid")

    kind: Literal["heading", "paragraph", "list_item", "equation", "figure", "code", "table"]
    x0: int = Field(description="Left edge, thousandths of the page width from the left.")
    y0: int = Field(description="Top edge, thousandths of the page height from the top.")
    x1: int = Field(description="Right edge, thousandths of the page width from the left.")
    y1: int = Field(description="Bottom edge, thousandths of the page height from the top.")
    confidence: Literal["high", "medium", "low"]
    level: int = Field(description="Heading level 1-6, list nesting level 1-3, else 0.")
    marker: str = Field(description="A list item's marker as written; else empty.")
    runs: List[PageRun] = Field(description="Heading, paragraph and list item content in order.")
    latex: str = Field(description="An equation's LaTeX; else empty.")
    label: str = Field(description="An equation's printed number, such as (2.4); else empty.")
    description: str = Field(description="A figure's short description; else empty.")
    caption: str = Field(description="A figure's or table's printed caption; else empty.")
    code: str = Field(description="A code block's text exactly as written, with its indentation; else empty.")
    language: str = Field(description="A code block's language when you can tell, else empty.")
    rows: List[PageRow] = Field(description="A table's rows; else empty.")


class PageRead(BaseModel):
    model_config = ConfigDict(extra="forbid")

    blocks: List[PageBlock]

    @classmethod
    def example(cls) -> "PageRead":
        return cls(blocks=[paragraph_block("Page text (mock).")])

    @classmethod
    def example_for(cls, prompt: str) -> "PageRead":
        """The mock provider's answer. A typed page's prompt carries its text layer: the answer is that text as
        paragraphs, a faithful read. A scan's prompt has none: the answer is a short placeholder page."""
        layer = re.search(r"<text_layer>\n(.*?)\n</text_layer>", prompt, re.DOTALL)
        if layer:
            parts = [" ".join(part.split()) for part in re.split(r"\n\s*\n", layer.group(1)) if part.strip()]
            return cls(blocks=[paragraph_block(part) for part in parts])
        page = re.search(r"Page (\d+) of (\d+)", prompt)
        label = f" {page.group(1)}" if page else ""
        return cls(
            blocks=[
                block("heading", level=1, runs=[PageRun(kind="text", value=f"Scanned page{label}")]),
                paragraph_block(f"This text was read from the picture of scanned page{label} by the mock provider."),
            ]
        )


def block(kind: str, **fields) -> PageBlock:
    values = dict(
        x0=0, y0=0, x1=1000, y1=1000, confidence="high", level=0, marker="", runs=[], latex="", label="",
        description="", caption="", code="", language="", rows=[],
    )
    values.update(fields)
    return PageBlock(kind=kind, **values)


def paragraph_block(text: str) -> PageBlock:
    return block("paragraph", runs=[PageRun(kind="text", value=text)])
