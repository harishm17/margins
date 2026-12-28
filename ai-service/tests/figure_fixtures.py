"""Files with equations, charts and pictures, built at test time (no binary fixtures are kept)."""
from pathlib import Path

import pymupdf
from docx import Document
from lxml import etree
from pptx import Presentation
from pptx.chart.data import CategoryChartData
from pptx.enum.chart import XL_CHART_TYPE
from pptx.util import Inches

OMML_NS = "http://schemas.openxmlformats.org/officeDocument/2006/math"
_DECLARATIONS = (
    f'xmlns:m="{OMML_NS}" xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main" '
    'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" '
    'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" '
    'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
)


def math_run(text: str) -> str:
    return f"<m:r><m:t>{text}</m:t></m:r>"


def superscript(base: str, power: str) -> str:
    return f"<m:sSup><m:e>{math_run(base)}</m:e><m:sup>{math_run(power)}</m:sup></m:sSup>"


# E = mc^2, and a fraction holding a square root: the two equations the tests read back.
EMC2 = math_run("E=m") + superscript("c", "2")
QUADRATIC = (
    "<m:f><m:fPr><m:ctrlPr/></m:fPr><m:num>"
    + math_run("−b±")
    + '<m:rad><m:radPr><m:degHide m:val="1"/></m:radPr><m:deg/><m:e>'
    + superscript("b", "2")
    + math_run("−4ac")
    + "</m:e></m:rad></m:num><m:den>"
    + math_run("2a")
    + "</m:den></m:f>"
)
QUADRATIC_LATEX = r"\frac{-b\pm \sqrt{b^{2}-4ac}}{2a}"


def omml(xml: str, tag: str = "m:oMath") -> etree._Element:
    return etree.fromstring(f"<{tag} {_DECLARATIONS}>{xml}</{tag}>")


def picture_png(path: Path, width: int = 240, height: int = 160, color=(40, 90, 200)) -> str:
    """A plain coloured PNG, big enough to count as a figure."""
    pixmap = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, width, height), False)
    pixmap.set_rect(pixmap.irect, color)
    pixmap.save(str(path))
    return str(path)


def build_docx_with_figures(path: Path) -> str:
    """A heading, a sentence with an inline equation, a display equation, a table, and a picture with its caption."""
    document = Document()
    document.add_heading("Energy", level=1)
    paragraph = document.add_paragraph("The energy is ")
    paragraph._p.append(omml(EMC2))
    paragraph.add_run(" for a body at rest.")
    document.add_paragraph()._p.append(omml(f"<m:oMath>{QUADRATIC}</m:oMath>", "m:oMathPara"))
    table = document.add_table(rows=2, cols=2)
    for r, (left, right) in enumerate([("Body", "Energy"), ("Mass m", "E=mc2")]):
        table.cell(r, 0).text = left
        table.cell(r, 1).text = right
    document.add_picture(picture_png(path.with_name("figure-source.png")))
    document.add_paragraph("Figure 3.2: The energy levels of hydrogen", style="Caption")
    document.add_paragraph("Closing paragraph.")
    document.save(str(path))
    return str(path)


def build_pptx_with_figures(path: Path) -> str:
    """One slide: a title, an equation in a text frame, a chart, and a picture with a caption box right under it."""
    presentation = Presentation()
    slide = presentation.slides.add_slide(presentation.slide_layouts[5])  # title only
    slide.shapes.title.text = "Energy and growth"
    box = slide.shapes.add_textbox(Inches(0.5), Inches(1.5), Inches(5), Inches(0.6))
    box.text_frame.text = "Intro line"
    paragraph = box.text_frame.add_paragraph()
    paragraph._p.append(
        etree.fromstring(
            f'<mc:AlternateContent {_DECLARATIONS}><mc:Choice Requires="a14"><a14:m>'
            f"<m:oMathPara><m:oMath>{EMC2}</m:oMath></m:oMathPara></a14:m></mc:Choice>"
            "<mc:Fallback><a:r><a:t>fallback</a:t></a:r></mc:Fallback></mc:AlternateContent>"
        )
    )
    data = CategoryChartData()
    data.categories = ["Q1", "Q2", "Q3"]
    data.add_series("Revenue", (10, 20.5, 30))
    data.add_series("Cost", (5, 8, 13))
    chart_shape = slide.shapes.add_chart(
        XL_CHART_TYPE.COLUMN_CLUSTERED, Inches(0.5), Inches(2.4), Inches(4), Inches(2.5), data
    )
    chart_shape.chart.has_title = True
    chart_shape.chart.chart_title.text_frame.text = "Revenue by quarter"
    slide.shapes.add_picture(
        picture_png(path.with_name("slide-source.png")), Inches(5.2), Inches(1.5), Inches(3), Inches(2)
    )
    caption = slide.shapes.add_textbox(Inches(5.2), Inches(3.6), Inches(3), Inches(0.4))
    caption.text_frame.text = "# of levels in hydrogen"
    presentation.save(str(path))
    return str(path)


PDF_BODY = (
    "Binary search halves the range each step, so the search needs about log n comparisons for n sorted items. "
    "The loop keeps a low and a high index and compares the middle item with the key on every pass."
)


def build_pdf_with_figures(path: Path) -> str:
    """Four pages with the same logo on each. Page 2 adds a captioned picture and a vector diagram; pages 3 and 4
    are plain text, as page 1 is."""
    logo = picture_png(path.with_name("logo.png"), 60, 30, (200, 30, 30))
    picture = picture_png(path.with_name("pdf-source.png"), 300, 180, (20, 120, 60))
    document = pymupdf.open()
    for number in range(1, 5):
        page = document.new_page(width=612, height=792)
        page.insert_image(pymupdf.Rect(500, 20, 560, 50), filename=logo)
        page.insert_text((72, 100), f"Lecture {number}: searching", fontsize=18)
        page.insert_textbox(pymupdf.Rect(72, 120, 540, 200), PDF_BODY, fontsize=11)
        if number == 2:
            page.insert_image(pymupdf.Rect(72, 220, 372, 400), filename=picture)
            page.insert_text((72, 415), ["Figure 1: A sorted array.", "1. The low half", "2. The high half"], fontsize=10)
            for x in range(0, 5):
                page.draw_rect(pymupdf.Rect(72 + x * 70, 470, 132 + x * 70, 520), width=1.5)
            page.draw_line((72, 560), (420, 560), width=1.5)
            page.draw_line((250, 520), (250, 560), width=1.5)
            page.draw_circle((140, 540), 14, width=1.5)
            page.draw_line((72, 470), (420, 520), width=1.5)
            page.insert_textbox(pymupdf.Rect(72, 575, 540, 600), "Figure 2: Halving the range.", fontsize=10)
            page.insert_text((72, 594), "mid = low + high", fontsize=10, fontname="cour")
            page.insert_text((72, 618), "Halving in code", fontsize=18)
            page.insert_textbox(pymupdf.Rect(72, 620, 540, 700), PDF_BODY, fontsize=11)
    document.save(str(path))
    document.close()
    return str(path)
