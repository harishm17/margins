"""What a Claude reply is billed for: read from a finished message or, event by event, from a stream."""
from typing import Any, Dict, List, Optional

from app.services.llm.base import LLMUsage

_COUNTS = ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")

# A refusal before any output is not billed in these categories (None: no named category). One not listed here counts as
# billed. https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/pricing (checked 2026-12-28)
_UNBILLED_BEFORE_OUTPUT = frozenset({None, "cyber", "cryptanalysis", "general_harms"})


def message_usage(message: Any, model: str, purpose: str) -> LLMUsage:
    """The billed usage of a whole message, with the attempts that declined before it (`LLMUsage.declined`)."""
    reply = ReplyUsage(model, purpose)
    reply.read_message(message)
    return reply.usage()


class ReplyUsage:
    """What a reply has said about its usage so far. A stream says it in pieces, each replacing the one before:
    message_start has the first counts, a `fallback` block says why a model handed over, and message_delta has the output
    count, how the reply ended and, once a model has declined, `usage.iterations`.

    `usage.iterations` has one entry per attempt, in order, the one that ended the reply last (the app sends no server
    tools, which would add more). When it is there it alone is priced: after a refusal part way through a stream the
    top-level counts can still be the declined model's, because the last event may repeat only the output count."""

    def __init__(self, model: str, purpose: str) -> None:
        self._requested = self._model = model
        self._purpose = purpose
        self._counts: Dict[str, int] = dict.fromkeys(_COUNTS, 0)
        self._iterations: List[Any] = []
        # The refusal category each model that handed over gave, in order.
        self._handovers: List[Optional[str]] = []
        self._refused = False
        self._category: Optional[str] = None
        self.reported = False
        # message_stop came: anything less is a reply that was cut off.
        self.complete = False

    def read_event(self, event: Any) -> bool:
        """Take in one stream event; True when it said something about usage."""
        kind = getattr(event, "type", None)
        if kind == "message_start":
            self.read_message(event.message)
        elif kind == "content_block_start":
            return self._read_block(event.content_block)
        elif kind == "message_delta":
            self._read_ending(event.delta)
            self._read_counts(event.usage)
        elif kind == "message_stop":
            self.complete = True
            return False
        else:
            return False
        return True

    def read_message(self, message: Any) -> None:
        self._model = message.model or self._model
        for block in getattr(message, "content", None) or []:
            self._read_block(block)
        self._read_ending(message)
        self._read_counts(message.usage)

    def _read_block(self, block: Any) -> bool:
        if getattr(block, "type", None) != "fallback":
            return False
        self._handovers.append(getattr(getattr(block, "trigger", None), "category", "unknown"))
        return True

    def _read_ending(self, ending: Any) -> None:
        self._refused = getattr(ending, "stop_reason", None) == "refusal"
        self._category = getattr(getattr(ending, "stop_details", None), "category", None)

    def _read_counts(self, usage: Any) -> None:
        self.reported = True
        # A count left out keeps its earlier value; a zero replaces it.
        self._counts.update({name: value for name in _COUNTS if (value := getattr(usage, name, None)) is not None})
        iterations = getattr(usage, "iterations", None)
        if iterations is not None:
            self._iterations = list(iterations)

    def usage(self) -> LLMUsage:
        """What the reply is billed for, as far as it has said."""
        if not self._iterations:
            return self._attempt(self._counts, self._model, self._refused, self._category)
        *declined, last = self._iterations
        categories = self._handovers + ["unknown"] * len(declined)
        return self._attempt(_counts_of(last), last.model or self._model, self._refused, self._category).model_copy(
            update={
                "declined": [
                    self._attempt(_counts_of(attempt), attempt.model or self._requested, True, category)
                    for attempt, category in zip(declined, categories)
                ]
            }
        )

    def _attempt(self, counts: Dict[str, int], model: str, refused: bool, category: Optional[str]) -> LLMUsage:
        """One attempt. A refusal reports its tokens whether or not it is billed."""
        if refused and not counts["output_tokens"] and category in _UNBILLED_BEFORE_OUTPUT:
            counts = {}
        return LLMUsage(model=model, purpose=self._purpose, **counts)


def _counts_of(attempt: Any) -> Dict[str, int]:
    return {name: getattr(attempt, name, None) or 0 for name in _COUNTS}
