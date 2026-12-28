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
from typing import Any, Awaitable, Callable, Dict, List, Sequence, Tuple


def question_key(question: Dict[str, Any]) -> str:
    """A question's text for telling whether two are the same one: case and spacing do not count."""
    return " ".join(str(question.get("question_text") or "").lower().split())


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
