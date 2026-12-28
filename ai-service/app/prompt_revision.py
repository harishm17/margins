"""Which areas still switch between v1 and the audited (v2) prompts of the 2026-11-09 prompt audit: `ingest` and `voice`.

`PROMPTS_V2` is a comma-separated list of those areas, or "all". Empty (the default) keeps both on their v1 prompts,
so a deploy changes nothing until an area's eval has passed and it is listed.
A name that is not an area stops the service at start (config.py), so a misspelt area is not silently left on v1.
The other areas are settled and have one prompt each: generation, support, tutor and ask run the v2 text, grading the v1
text. A setting that still names one is accepted, with a warning at start, and changes nothing.
Once an area has run on v2 in production, its v1 text and this check are deleted.

Rule from the audit (PR 1.7): any change of model, or of a model's effort (llm/models.py), re-runs the prompt audit
for the calls it touches, and their evals, before it ships. Prompts are written for one model's behaviour; a new
model or effort can turn a fine prompt into a refusal, a cut-off reply or a different grade.
"""
from app.config import PROMPT_AREAS, RETIRED_PROMPT_AREAS, settings

__all__ = ["PROMPT_AREAS", "prompts_v2", "retired_areas_listed"]


def _listed() -> set[str]:
    return {part.strip().lower() for part in (settings.PROMPTS_V2 or "").split(",") if part.strip()}


def prompts_v2(area: str) -> bool:
    if area not in PROMPT_AREAS:
        raise ValueError(f"Unknown prompt area {area!r}: add it to PROMPT_AREAS in app/config.py")
    listed = _listed()
    return "all" in listed or area in listed


def retired_areas_listed() -> list[str]:
    """The names in the setting that no longer switch anything."""
    return sorted(_listed() & set(RETIRED_PROMPT_AREAS))
