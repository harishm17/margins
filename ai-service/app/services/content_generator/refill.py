"""Refill a generated set that checks left under its floor (finding 102).

The support check (support_check.py) and the item checks (a hint that gives the answer away, a distractor without its
misconception) drop items. When that leaves a set under the fewest items the generator accepts, the job used to fail
and the student got nothing. The generator asks once for the missing items, runs them through
the same checks and serves what it has: a set still short of the count asked for, but at or above the floor, is
stored, and its job result says how many items it lacks (`short_by`) and how many the refill added (`refilled`).
A set still under the floor after the refill fails as before. The refill's model calls run inside the job's billing
scope like every other call.

The second call is told not to repeat the questions already kept, but a model can still do it, and a repeat used to be
stored beside the original and to count toward the floor. So a refill's questions join the set through `new_questions`.
"""
import re
from typing import Any, Awaitable, Callable, Dict, List, Sequence, Tuple

# The comparison of two questions. frontend/src/lib/learning/question-key.ts has the same patterns: change both together.
# Both test suites read tests/fixtures/question_pairs.json.
# A longer text is compared as written, so that the patterns only ever run on a short one. Real questions are under 1,000.
_LONGEST_READ = 5_000
# Every line end becomes "\n" first: Python and JavaScript disagree on which characters end a line or are spaces.
_LINE_END = re.compile(r"\r\n?|[\x1c-\x1f\x85\u2028\u2029]")
_BYTE_ORDER_MARK = "\ufeff"
# The spans the web app sets apart. Kept as written: fenced code (to its closing fence, or to the end), inline code, and an
# escaped or leftover mark, which opens nothing. The third group is maths, by remark-math's rules: $ or $$ up to the next
# run of the same length, with no blank line inside. A $ before a digit is money (math-text.ts) unless the span is tight
# and on one line. \( and \[ are not maths there: a student reads them as text.
_SPAN = re.compile(
    r"^[ \t]*(`{3,}|~{3,})[^\n`]*\n[\s\S]*?(?:^[ \t]*\1[`~]*[ \t]*$|(?![\s\S]))"
    r"|(`+)(?!`)[\s\S]+?(?<!`)\2(?!`)"
    r"|(\$\$(?!\$)(?:[^$\n]|\$(?!\$)|\n(?![ \t]*\n))+\$\$(?!\$)"
    r"|\$(?=[0-9])(?:\\.|[^$\n\\])+(?<!\s)\$(?![$0-9])"
    r"|\$(?![0-9]|[ \t\n]*\$)(?:\\[^\n]|[^$\n\\]|\\?\n(?![ \t]*\n))+\$(?![$0-9]))"
    r"|\\[\\$`]|`+|\$+",
    re.MULTILINE,
)
_SPACE = re.compile(r"\s+")
# What KaTeX reads as one piece: \verb and a comment, both kept as written; the start of words, \text{; the space that
# ends a command before a letter (\sin x) or a row before a bracket (\\ [1]); a forced space or another escape; a brace;
# and plain spacing, which is a space, a tab or a line end and nothing else.
_MATHS_PIECE = re.compile(
    r"(\\verb\*([\s\S]).*?\2|\\verb([^*A-Za-z]).*?\3|%[^\n]*\n?)"
    r"|(\\(?:text(?:rm|sf|tt|normal|bf|md|it|up)?|emph|[fhm]box|tag\*?))[ \t\n]*\{"
    r"|(\\[A-Za-z]+[ \t\n]+(?=[A-Za-z])|\\\\[ \t\n]+(?=\[)|\\(?:[ \t\n]+|[\s\S]))"
    r"|[{}]|[ \t\n]+"
)
_MATHS_SPACE = re.compile(r"[ \t\n]+")


def _maths_as_seen(maths: str) -> str:
    """The maths without the spacing LaTeX ignores. Words inside it, such as \\text{if on}, keep theirs."""
    depth = 0  # How many braces deep in words. 0 is maths.

    def seen(piece: re.Match) -> str:
        nonlocal depth
        written, _, _, words, spaced = piece.groups()
        if written:
            return written
        if spaced:
            return _MATHS_SPACE.sub(" ", spaced)
        if words:
            depth += 1
            return words + "{"
        if piece.group() in "{}":
            if depth:
                depth += 1 if piece.group() == "{" else -1
            return piece.group()
        return " " if depth else ""

    return _MATHS_PIECE.sub(seen, maths)


def question_key(question: Dict[str, Any]) -> str:
    """A question's text for telling whether two are the same one. Case counts everywhere (`X` and `x` are two names) and
    code is compared as written (indentation is part of Python). Spacing in prose is evened out, and spacing in maths
    counts only where a student sees it."""
    raw = str(question.get("question_text") or "")
    if len(raw) > _LONGEST_READ:
        return raw
    text = _LINE_END.sub("\n", raw).replace(_BYTE_ORDER_MARK, "")
    parts: List[str] = []
    end = 0
    for span in _SPAN.finditer(text):
        parts += [_SPACE.sub(" ", text[end:span.start()]), _maths_as_seen(span.group()) if span.group(3) else span.group()]
        end = span.end()
    return "".join([*parts, _SPACE.sub(" ", text[end:])]).strip()


def new_questions(kept: Sequence[Dict[str, Any]], candidates: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """The candidates that ask something neither `kept` nor an earlier candidate asks."""
    seen = {question_key(question) for question in kept}
    fresh: List[Dict[str, Any]] = []
    for question in candidates:
        key = question_key(question)
        if key not in seen:
            seen.add(key)
            fresh.append(question)
    return fresh


async def refill_once(
    kept: List[Dict[str, Any]],
    wanted: int,
    floor: int,
    regenerate: Callable[[int], Awaitable[Sequence[Dict[str, Any]]]],
) -> Tuple[List[Dict[str, Any]], int]:
    """`kept` plus one regeneration of the questions missing from `wanted`, when `kept` is under `floor`.

    `regenerate(missing)` returns questions that already passed the generator's checks; repeats of kept ones are left
    out. Returns the questions (at most `wanted`) and how many the refill added. Never asks twice."""
    if len(kept) >= floor:
        return kept, 0
    extra = new_questions(kept, await regenerate(max(1, wanted - len(kept))))
    merged = (kept + extra)[:wanted]
    return merged, len(merged) - len(kept)


def short_by(wanted: int, have: int) -> int:
    return max(0, wanted - have)


def refill_figures(wanted: int, have: int, refilled: int) -> Dict[str, int]:
    """What a job result says about a refill: items added and items still missing from the count asked for."""
    return {"refilled": refilled, "short_by": short_by(wanted, have)}
