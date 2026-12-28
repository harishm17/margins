"""pgvector text literals."""
from typing import List, Sequence


def vector_literal(values: Sequence[float]) -> str:
    return "[" + ",".join(repr(float(v)) for v in values) + "]"


def parse_vector(text: str) -> List[float]:
    return [float(v) for v in text.strip("[]").split(",") if v]
