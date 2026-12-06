"""Output caps (max_tokens) of the audited model calls, in one place (prompt audit R7, 2026-11-10).

On the 5.5 models thinking counts against max_tokens, so a cap set for the answer alone cuts the answer off once the
model thinks first. Each cap below is the cap the call had before, plus room for thinking. A cap only bounds a reply
(output is billed as used), so the headroom costs nothing unless it is used.

`output_cap(call, v1)` returns the cap below. A call in `ingest` or `voice` (the areas still switched by `PROMPTS_V2`)
returns `v1`, the cap the call always had, until its area is on v2; the other calls have one cap and take no `v1`.
A call whose cap is over STREAM_ABOVE is streamed by the provider: a
non-streamed request that long can run past the HTTP timeout. Each call's log line carries its cap and the share of it
the reply used, which the 1.9a watchdog reads.
"""
from typing import Dict, NamedTuple, Optional

from app.prompt_revision import prompts_v2

# Calls with a cap above this are streamed (anthropic_provider._create).
STREAM_ABOVE = 16000


class Cap(NamedTuple):
    area: Optional[str]  # the PROMPTS_V2 area whose flag switches the call to its v2 cap; None: always the cap below
    tokens: int


OUTPUT_CAPS: Dict[str, Cap] = {
    # Generation: question sets and examples write long JSON; the support check reads them all at once.
    "quiz": Cap(None, 24000),
    "review_items": Cap(None, 24000),
    "warmup": Cap(None, 12000),
    "solved_examples": Cap(None, 24000),
    "interactive_examples": Cap(None, 24000),
    "exam_questions": Cap(None, 24000),
    "gap_explainer": Cap(None, 12000),
    "exam_relevance": Cap(None, 12000),
    "exam_style": Cap(None, 8000),
    "support_check": Cap(None, 16000),
    # Tutors and graders: short replies, room to think before them.
    "practice_tutor": Cap(None, 4000),
    "practice_tutor_closing": Cap(None, 2000),  # one sentence and the report
    "reader_tutor": Cap(None, 4000),
    "recall_grader": Cap(None, 8000),
    "leak_judge": Cap(None, 3000),  # Ask's leak judge too
    # Ask's own cap is CHAT_MAX_TOKENS (a setting); its router is here.
    "ask_router": Cap(None, 2000),
    # Ingest.
    "course_plan": Cap("ingest", 32000),
    "unit_order": Cap("ingest", 4000),
    "concept_extraction": Cap("ingest", 24000),
    "concept_links": Cap("ingest", 16000),
    "upload_check": Cap("ingest", 4000),
    # A page read from its image: a dense page with maths and tables is 2-4k tokens of markdown.
    "read_page": Cap("ingest", 12000),
    # Voice: the drill set (the turn takes the AI service's own VOICE_MAX_TOKENS in routes/voice.py).
    "voice_drill": Cap("voice", 12000),
}


def output_cap(call: str, v1: Optional[int] = None) -> int:
    """The max_tokens for `call`: its cap, or for an ingest or voice call `v1` (the cap it always had) until its area is on v2."""
    cap = OUTPUT_CAPS[call]
    if cap.area is None or prompts_v2(cap.area):
        return cap.tokens
    if v1 is None:
        raise ValueError(f"{call} is in the {cap.area} area, which is still switched by PROMPTS_V2: pass its v1 cap")
    return v1
