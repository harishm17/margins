"""The volatile parts of a request: ids, emails and dates, and the numbered placeholders that stand for them.

Replay (replay_provider.py) keys a request by its text with these taken out, and a slot's digests (slot.py) are made
from text with these taken out too, so no field of a slot can carry a raw id. One module, so both use the same rule.
"""
from __future__ import annotations

import re
from typing import Dict, Optional, Tuple

# A request is hashed as JSON, where a newline is the two characters `\n`: an id or date at the start of a line
# follows the letter `n` (or `t`, `r`), which a plain word boundary does not allow. The lookarounds allow exactly that.
_AFTER_ESCAPE = r"(?<=\\[ntr])"
_VOLATILE = re.compile(
    r"(?P<id>(?:(?<![0-9A-Za-z_])|" + _AFTER_ESCAPE + r")[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![0-9A-Za-z_]))"
    r"|(?P<email>\b[\w.+-]+@[\w-]+(?:\.[\w-]+)+\b)"
    r"|(?P<date>(?:(?<![0-9A-Za-z_])|" + _AFTER_ESCAPE + r")\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?)"
)
PLACEHOLDER = re.compile(r"⟨(?:id|email|date)\d+⟩")


def normalise(text: str, found: Optional[Dict[str, str]] = None) -> Tuple[str, Dict[str, str]]:
    """Replace ids, emails and dates with numbered placeholders.

    Returns the text and the placeholders it used ({placeholder: original}). Pass `found` to continue
    numbering across several texts of one request. Ids compare case-insensitively.
    """
    found = {} if found is None else found
    by_value = {value.lower(): placeholder for placeholder, value in found.items()}
    counts: Dict[str, int] = {}
    for placeholder in found:
        kind = placeholder[1:].rstrip("⟩").rstrip("0123456789")
        counts[kind] = counts.get(kind, 0) + 1

    def swap(match: re.Match) -> str:
        kind = match.lastgroup or "id"
        value = match.group(0)
        key = value.lower()
        if key not in by_value:
            counts[kind] = counts.get(kind, 0) + 1
            placeholder = f"⟨{kind}{counts[kind]}⟩"
            by_value[key] = placeholder
            found[placeholder] = value
        return by_value[key]

    return _VOLATILE.sub(swap, text), found


def with_placeholders(text: str, found: Dict[str, str]) -> str:
    """An answer's text with the request's values put back as placeholders (other values are kept)."""
    by_value = {value.lower(): placeholder for placeholder, value in found.items()}
    return _VOLATILE.sub(lambda m: by_value.get(m.group(0).lower(), m.group(0)), text)


def filled(text: str, values: Dict[str, str], fallback: Dict[str, str]) -> str:
    """A recorded answer's placeholders filled with this request's values (the recorded ones if it has none)."""
    return PLACEHOLDER.sub(lambda m: values.get(m.group(0), fallback.get(m.group(0), m.group(0))), text)


def renumbered(text: str, recorded: Dict[str, str]) -> Tuple[str, Dict[str, str], Dict[str, str]]:
    """A stored request (or answer) normalised again by the rule above.

    A recording made under an older rule has some ids and dates raw in its text (the ones the old rule missed) and the
    rest as placeholders numbered without them. Putting every recorded value back and normalising the result gives
    the text the original request would give now, so the recording still matches by exact key. Returns the text, its
    placeholders, and {old placeholder: new placeholder} for the answer stored with it."""
    original = filled(text, {}, recorded)
    again, values = normalise(original)
    by_value = {value.lower(): placeholder for placeholder, value in values.items()}
    moved = {old: by_value[value.lower()] for old, value in recorded.items() if value.lower() in by_value}
    return again, values, moved
