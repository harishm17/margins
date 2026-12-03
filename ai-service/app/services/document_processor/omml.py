"""Office Math (OMML, `m:oMath`) to LaTeX.

Word stores an equation as OMML in the document body; PowerPoint stores it as the same elements inside
`a14:m` in a text frame. `omml_to_latex` turns one `m:oMath` element into LaTeX text without the `$` signs.

Why this is written here and not taken from a package: `dwml` (the one converter on PyPI) was last released
in 2018 and fails on common input: a fraction or a delimiter without its property element raises KeyError, the
first element of a delimiter with a `[`/`]` pair is dropped, and an equation array becomes a one-column
`array`. The structures Word writes are few, so they are converted here and checked in
tests/test_document_processor.py (`test_omml_becomes_latex`). An element this does not know is read as the concatenation of its children, so nothing
inside it is lost.

The input is an element of a tree the caller already parsed (lxml), so nothing here touches XML parsing.
"""
from __future__ import annotations

import re
import unicodedata
from typing import List, Optional

from lxml import etree

M_NS = "http://schemas.openxmlformats.org/officeDocument/2006/math"
W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"

MAX_DEPTH = 48


def _m(name: str) -> str:
    return f"{{{M_NS}}}{name}"


_GREEK = {
    "α": "alpha", "β": "beta", "γ": "gamma", "δ": "delta", "ε": "varepsilon", "ϵ": "epsilon", "ζ": "zeta",
    "η": "eta", "θ": "theta", "ϑ": "vartheta", "ι": "iota", "κ": "kappa", "λ": "lambda", "μ": "mu", "ν": "nu",
    "ξ": "xi", "π": "pi", "ϖ": "varpi", "ρ": "rho", "ϱ": "varrho", "σ": "sigma", "ς": "varsigma", "τ": "tau",
    "υ": "upsilon", "φ": "varphi", "ϕ": "phi", "χ": "chi", "ψ": "psi", "ω": "omega",
    "Γ": "Gamma", "Δ": "Delta", "Θ": "Theta", "Λ": "Lambda", "Ξ": "Xi", "Π": "Pi", "Σ": "Sigma",
    "Υ": "Upsilon", "Φ": "Phi", "Ψ": "Psi", "Ω": "Omega",
}
_SYMBOLS = {
    "×": "times", "÷": "div", "±": "pm", "∓": "mp", "·": "cdot", "⋅": "cdot", "∙": "cdot", "∘": "circ",
    "∗": "ast", "⋆": "star", "•": "bullet", "≤": "leq", "≥": "geq", "≠": "neq", "≈": "approx", "≡": "equiv",
    "∼": "sim", "≃": "simeq", "≅": "cong", "∝": "propto", "≪": "ll", "≫": "gg", "≺": "prec", "≻": "succ",
    "→": "to", "←": "leftarrow", "↔": "leftrightarrow", "⇒": "Rightarrow", "⇐": "Leftarrow",
    "⇔": "Leftrightarrow", "↦": "mapsto", "↑": "uparrow", "↓": "downarrow", "⟶": "longrightarrow",
    "∞": "infty", "∂": "partial", "∇": "nabla", "∈": "in", "∉": "notin", "∋": "ni", "⊂": "subset",
    "⊆": "subseteq", "⊃": "supset", "⊇": "supseteq", "∪": "cup", "∩": "cap",
    "∅": "emptyset", "∀": "forall", "∃": "exists", "¬": "neg", "∧": "land", "∨": "lor", "⊕": "oplus",
    "⊗": "otimes", "⊙": "odot", "∑": "sum", "∏": "prod", "∫": "int", "∬": "iint", "∭": "iiint", "∮": "oint",
    "∐": "coprod", "√": "surd", "ℏ": "hbar", "ℓ": "ell", "ℵ": "aleph", "…": "ldots", "⋯": "cdots",
    "⋮": "vdots", "⋱": "ddots", "⟨": "langle", "⟩": "rangle", "〈": "langle", "〉": "rangle",
    "⌈": "lceil", "⌉": "rceil", "⌊": "lfloor", "⌋": "rfloor", "∠": "angle", "⊥": "perp", "∥": "parallel",
    "△": "triangle", "∴": "therefore", "∵": "because", "†": "dagger", "‡": "ddagger", "℘": "wp",
    "ℜ": "Re", "ℑ": "Im", "⊢": "vdash", "⊨": "models", "⇌": "rightleftharpoons",
    "∖": "setminus", "≜": "triangleq", "⟂": "perp",
}
_LITERAL = {"‖": "\\|", "≔": ":=", "⊄": "\\not\\subset ", "℃": "^{\\circ}\\mathrm{C}", "′": "'", "″": "''", "°": "^{\\circ}", "\u2212": "-"}
_DOUBLE_STRUCK = {"ℝ": "R", "ℂ": "C", "ℕ": "N", "ℤ": "Z", "ℚ": "Q", "ℙ": "P", "ℍ": "H"}
_ESCAPES = {
    "%": "\\%", "&": "\\&", "$": "\\$", "#": "\\#", "_": "\\_", "{": "\\{", "}": "\\}",
    "\\": "\\backslash ", "~": "\\sim ", "^": "\\hat{}",
}
_SPECIAL_SPACES = {"\u00a0": " ", "\u2009": " ", "\u200a": " ", "\u2002": " ", "\u2003": " ", "\u200b": ""}

FUNCTIONS = {
    "sin", "cos", "tan", "cot", "sec", "csc", "sinh", "cosh", "tanh", "coth", "arcsin", "arccos", "arctan",
    "log", "ln", "lg", "exp", "lim", "liminf", "limsup", "max", "min", "sup", "inf", "det", "dim", "ker",
    "gcd", "arg", "deg", "hom", "Pr", "mod",
}
_FUNCTION_LATEX = {"liminf": "liminf", "limsup": "limsup", "mod": "bmod"}

_ACCENTS = {
    "\u0302": "hat", "^": "hat", "ˆ": "hat", "\u030c": "check", "ˇ": "check", "\u0303": "tilde", "~": "tilde",
    "˜": "tilde", "\u0304": "bar", "¯": "bar", "ˉ": "bar", "\u0307": "dot", "˙": "dot", "\u0308": "ddot",
    "¨": "ddot", "\u20db": "dddot", "\u20d7": "vec", "\u20d1": "vec", "→": "vec", "\u0301": "acute",
    "´": "acute", "\u0300": "grave", "`": "grave", "\u0306": "breve", "˘": "breve",
}
_WIDE_ACCENTS = {"hat": "widehat", "tilde": "widetilde"}

_NARY = {
    "∑": "sum", "∏": "prod", "∫": "int", "∬": "iint", "∭": "iiint", "∮": "oint", "∯": "oiint", "∰": "oiiint",
    "∐": "coprod", "⋃": "bigcup", "⋂": "bigcap", "⋁": "bigvee", "⋀": "bigwedge", "⨁": "bigoplus",
    "⨂": "bigotimes",
}
_INTEGRALS = {"∫", "∬", "∭", "∮", "∯", "∰"}

_DELIMS = {
    "": ".", "(": "(", ")": ")", "[": "[", "]": "]", "{": "\\{", "}": "\\}", "|": "|", "‖": "\\|",
    "⟨": "\\langle ", "⟩": "\\rangle ", "〈": "\\langle ", "〉": "\\rangle ", "⌈": "\\lceil ", "⌉": "\\rceil ",
    "⌊": "\\lfloor ", "⌋": "\\rfloor ", "<": "\\langle ", ">": "\\rangle ", "/": "/", "\\": "\\backslash ",
}
_MATRIX_ENV = {("(", ")"): "pmatrix", ("[", "]"): "bmatrix", ("|", "|"): "vmatrix", ("‖", "‖"): "Vmatrix",
               ("{", "}"): "Bmatrix"}

_STYLE_COMMAND = {"b": "mathbf", "bi": "boldsymbol", "p": "mathrm"}
_SCRIPT_COMMAND = {
    "script": "mathcal", "fraktur": "mathfrak", "double-struck": "mathbb", "sans-serif": "mathsf",
    "monospace": "mathtt",
}

_SIMPLE_BASE = re.compile(r"^(?:[A-Za-z0-9]|\\[A-Za-z]+ ?)$")


class OmmlError(ValueError):
    """The equation is nested too deeply or malformed beyond reading."""


def _local(element: etree._Element) -> str:
    tag = element.tag
    return tag.rsplit("}", 1)[-1] if isinstance(tag, str) else ""


def _is_math(element: etree._Element) -> bool:
    return isinstance(element.tag, str) and element.tag.startswith("{" + M_NS + "}")


def _val(element: Optional[etree._Element], child: str) -> Optional[str]:
    """`m:val` of a property child, e.g. `_val(pr, 'chr')`; None when the child or attribute is missing."""
    if element is None:
        return None
    found = element.find(_m(child))
    return None if found is None else found.get(_m("val"))


def _flag(element: Optional[etree._Element], child: str) -> bool:
    """A boolean property: present with no value, or with a value other than off/0/false."""
    if element is None:
        return False
    found = element.find(_m(child))
    if found is None:
        return False
    value = found.get(_m("val"))
    return value is None or value.lower() not in ("0", "off", "false")


def _escape_text(text: str) -> str:
    return "".join(_ESCAPES.get(char, char) for char in text)


def _chars_to_latex(text: str, keep_alignment: bool) -> str:
    out: List[str] = []
    for char in text:
        if char in _SPECIAL_SPACES:
            out.append(_SPECIAL_SPACES[char])
        elif char == "&" and keep_alignment:
            out.append("&")
        elif char in _ESCAPES:
            out.append(_ESCAPES[char])
        elif char in _GREEK:
            out.append(f"\\{_GREEK[char]} ")
        elif char in _DOUBLE_STRUCK:
            out.append(f"\\mathbb{{{_DOUBLE_STRUCK[char]}}}")
        elif char in _SYMBOLS:
            out.append(f"\\{_SYMBOLS[char]} ")
        elif char in _LITERAL:
            out.append(_LITERAL[char])
        elif 0x1D400 <= ord(char) <= 0x1D7FF:  # mathematical alphanumerics (italic or bold letters)
            out.append(unicodedata.normalize("NFKC", char))
        else:
            out.append(char)
    return "".join(out)


class _Converter:
    def __init__(self) -> None:
        self.depth = 0
        self.alignment = 0  # inside an equation array, `&` marks an alignment point

    # Entry points

    def children(self, element: etree._Element) -> str:
        parts: List[str] = []
        for child in element:
            if not _is_math(child):
                continue
            local = _local(child)
            if local.endswith("Pr") or local == "ctrlPr":
                continue
            parts.append(self.convert(child))
        return "".join(parts)

    def arg(self, element: etree._Element, name: str) -> str:
        found = element.find(_m(name))
        return self.children(found).strip() if found is not None else ""

    def convert(self, element: etree._Element) -> str:
        self.depth += 1
        if self.depth > MAX_DEPTH:
            raise OmmlError("equation nested too deeply")
        try:
            method = getattr(self, "do_" + _local(element), None)
            return method(element) if method else self.children(element)
        finally:
            self.depth -= 1

    # Runs

    def run_text(self, element: etree._Element) -> str:
        return "".join(t.text or "" for t in element.findall(_m("t")))

    def do_r(self, element: etree._Element) -> str:
        text = self.run_text(element)
        if not text:
            return ""
        properties = element.find(_m("rPr"))
        if _flag(properties, "nor"):
            return "\\text{" + _escape_text(text) + "}"
        latex = _chars_to_latex(text, keep_alignment=self.alignment > 0)
        style = _val(properties, "sty")
        script = _val(properties, "scr")
        stripped = text.strip()
        if stripped in FUNCTIONS and style == "p":
            return self.function_command(stripped) + " "
        if script in _SCRIPT_COMMAND and stripped and stripped.replace(" ", "").isalnum():
            return f"\\{_SCRIPT_COMMAND[script]}{{{latex.strip()}}}"
        if style in _STYLE_COMMAND and stripped and re.fullmatch(r"[A-Za-z0-9 ]+", stripped):
            return f"\\{_STYLE_COMMAND[style]}{{{latex.strip()}}}"
        return latex

    @staticmethod
    def function_command(name: str) -> str:
        return "\\" + _FUNCTION_LATEX.get(name, name)

    # Structures

    @staticmethod
    def group(latex: str) -> str:
        """A subscript, superscript or fraction argument: always braced."""
        return "{" + latex + "}"

    @staticmethod
    def base(latex: str) -> str:
        """A base that takes a script: braced unless it is one symbol or one delimited group."""
        if not latex:
            return "{}"
        if _SIMPLE_BASE.match(latex):
            return latex.rstrip()
        if latex.startswith("\\left") and latex.endswith("\\right)") or (
            latex.startswith("\\left") and re.search(r"\\right[^\s{}]*$", latex) and latex.count("\\left") == 1
        ):
            return latex
        return "{" + latex + "}"

    def do_f(self, element: etree._Element) -> str:
        numerator, denominator = self.arg(element, "num"), self.arg(element, "den")
        kind = _val(element.find(_m("fPr")), "type") or "bar"
        if kind == "noBar":
            return f"\\binom{self.group(numerator)}{self.group(denominator)}"
        if kind == "lin":
            return f"{numerator}/{denominator}"
        return f"\\frac{self.group(numerator)}{self.group(denominator)}"

    def do_sSup(self, element: etree._Element) -> str:
        return f"{self.base(self.arg(element, 'e'))}^{self.group(self.arg(element, 'sup'))}"

    def do_sSub(self, element: etree._Element) -> str:
        return f"{self.base(self.arg(element, 'e'))}_{self.group(self.arg(element, 'sub'))}"

    def do_sSubSup(self, element: etree._Element) -> str:
        return (
            f"{self.base(self.arg(element, 'e'))}_{self.group(self.arg(element, 'sub'))}"
            f"^{self.group(self.arg(element, 'sup'))}"
        )

    def do_sPre(self, element: etree._Element) -> str:
        return (
            f"{{}}_{self.group(self.arg(element, 'sub'))}^{self.group(self.arg(element, 'sup'))}"
            f"{self.base(self.arg(element, 'e'))}"
        )

    def do_rad(self, element: etree._Element) -> str:
        body = self.arg(element, "e")
        degree = self.arg(element, "deg")
        if _flag(element.find(_m("radPr")), "degHide") or not degree:
            return f"\\sqrt{self.group(body)}"
        return f"\\sqrt[{degree}]{self.group(body)}"

    def do_nary(self, element: etree._Element) -> str:
        properties = element.find(_m("naryPr"))
        char = _val(properties, "chr")
        char = "∫" if char is None else char
        command = "\\" + _NARY[char] if char in _NARY else _chars_to_latex(char, False)
        text = command
        if char in _INTEGRALS and _val(properties, "limLoc") == "undOvr":
            text += "\\limits"
        if not _flag(properties, "subHide"):
            lower = self.arg(element, "sub")
            if lower:
                text += f"_{self.group(lower)}"
        if not _flag(properties, "supHide"):
            upper = self.arg(element, "sup")
            if upper:
                text += f"^{self.group(upper)}"
        return f"{text} {self.arg(element, 'e')}"

    def do_func(self, element: etree._Element) -> str:
        name_element = element.find(_m("fName"))
        name = self.children(name_element).strip() if name_element is not None else ""
        plain = self.run_text_of(name_element).strip() if name_element is not None else ""
        if plain in FUNCTIONS:
            name = self.function_command(plain)
        elif plain and re.fullmatch(r"[A-Za-z]+", plain) and name == plain:
            name = f"\\operatorname{{{plain}}}"
        return f"{name} {self.arg(element, 'e')}"

    def run_text_of(self, element: etree._Element) -> str:
        """The text of the runs directly inside an argument, when that is all it holds."""
        if any(_is_math(child) and _local(child) != "r" and not _local(child).endswith("Pr") for child in element):
            return ""
        return "".join(self.run_text(run) for run in element.findall(_m("r")))

    @staticmethod
    def delimiter(char: Optional[str], default: str) -> str:
        char = default if char is None else char
        return _DELIMS.get(char, _chars_to_latex(char, False))

    def do_d(self, element: etree._Element) -> str:
        properties = element.find(_m("dPr"))
        begin = _val(properties, "begChr")
        end = _val(properties, "endChr")
        begin_char = "(" if begin is None else begin
        end_char = ")" if end is None else end
        separator = _val(properties, "sepChr")
        separator = "|" if separator is None else separator
        items = [self.children(item).strip() for item in element.findall(_m("e"))]
        if len(items) == 1:
            only = element.find(_m("e"))
            inner = [child for child in only if _is_math(child) and not _local(child).endswith("Pr")]
            if len(inner) == 1 and _local(inner[0]) == "eqArr" and begin_char == "{" and end_char == "":
                return self.eq_rows(inner[0], "cases")
            if len(inner) == 1 and _local(inner[0]) == "m" and (begin_char, end_char) in _MATRIX_ENV:
                return self.matrix(inner[0], _MATRIX_ENV[(begin_char, end_char)])
        divider = "\\mid " if separator == "|" else self.delimiter(separator, "|")
        joiner = f" {divider} "
        body = joiner.join(items)
        return f"\\left{self.delimiter(begin, '(')} {body} \\right{self.delimiter(end, ')')}"

    def eq_rows(self, element: etree._Element, environment: str) -> str:
        self.alignment += 1
        try:
            rows = [self.children(row).strip() for row in element.findall(_m("e"))]
        finally:
            self.alignment -= 1
        return f"\\begin{{{environment}}}" + " \\\\ ".join(rows) + f"\\end{{{environment}}}"

    def do_eqArr(self, element: etree._Element) -> str:
        return self.eq_rows(element, "aligned")

    def matrix(self, element: etree._Element, environment: str) -> str:
        rows = []
        for row in element.findall(_m("mr")):
            rows.append(" & ".join(self.children(cell).strip() for cell in row.findall(_m("e"))))
        return f"\\begin{{{environment}}}" + " \\\\ ".join(rows) + f"\\end{{{environment}}}"

    def do_m(self, element: etree._Element) -> str:
        return self.matrix(element, "matrix")

    def do_acc(self, element: etree._Element) -> str:
        char = _val(element.find(_m("accPr")), "chr")
        name = _ACCENTS.get("\u0302" if char is None else char, "hat")
        body = self.arg(element, "e")
        if len(body.replace("\\", "")) > 1 and name in _WIDE_ACCENTS:
            name = _WIDE_ACCENTS[name]
        return f"\\{name}{self.group(body)}"

    def do_bar(self, element: etree._Element) -> str:
        position = _val(element.find(_m("barPr")), "pos") or "bot"
        command = "overline" if position == "top" else "underline"
        return f"\\{command}{self.group(self.arg(element, 'e'))}"

    def do_groupChr(self, element: etree._Element) -> str:
        properties = element.find(_m("groupChrPr"))
        char = _val(properties, "chr")
        position = _val(properties, "pos") or "bot"
        body = self.arg(element, "e")
        if char in (None, "\u23df"):
            command = "underbrace" if position == "bot" else "overbrace"
            return f"\\{command}{self.group(body)}"
        if char == "\u23de":
            return f"\\overbrace{self.group(body)}"
        command = "overset" if position == "top" else "underset"
        return f"\\{command}{self.group(_chars_to_latex(char, False))}{self.group(body)}"

    def do_limLow(self, element: etree._Element) -> str:
        base_element = element.find(_m("e"))
        plain = self.run_text_of(base_element).strip() if base_element is not None else ""
        limit = self.arg(element, "lim")
        if plain in FUNCTIONS:
            return f"{self.function_command(plain)}_{self.group(limit)}"
        return f"\\underset{self.group(limit)}{self.group(self.arg(element, 'e'))}"

    def do_limUpp(self, element: etree._Element) -> str:
        return f"\\overset{self.group(self.arg(element, 'lim'))}{self.group(self.arg(element, 'e'))}"

    def do_borderBox(self, element: etree._Element) -> str:
        return f"\\boxed{self.group(self.arg(element, 'e'))}"

    def do_phant(self, element: etree._Element) -> str:
        body = self.arg(element, "e")
        if _val(element.find(_m("phantPr")), "show") in ("0", "off", "false"):
            return f"\\phantom{self.group(body)}"
        return body

    def do_box(self, element: etree._Element) -> str:
        return self.arg(element, "e")


def _tidy(latex: str) -> str:
    latex = re.sub(r"[ \t\r\n]+", " ", latex).strip()
    latex = re.sub(r" +([}_^])", r"\1", latex)
    latex = re.sub(r"[ ]*(?<!\\)&[ ]*", " & ", latex)
    return latex


def omml_text(element: etree._Element) -> str:
    """The plain text of an equation, for when it cannot be converted: its runs joined by spaces."""
    return " ".join(t.strip() for t in element.iter(_m("t")) if t.text and t.text.strip())


def omml_to_latex(element: etree._Element, in_table_cell: bool = False) -> str:
    """LaTeX for one `m:oMath` element (no `$` around it). Falls back to the equation's plain text when
    it cannot be converted. In a table cell a `|` becomes `\\vert`, which would end the cell otherwise."""
    try:
        latex = _tidy(_Converter().children(element))
    except (OmmlError, RecursionError):
        latex = omml_text(element)
    if in_table_cell:
        latex = latex.replace("|", "\\vert ")
    return latex
