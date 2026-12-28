"""Whether anyone sees a streamed reply while it is written.

The provider may ask again after an overload only while nothing of the reply has been shown. It takes the first text it
hands over as shown, unless the caller reads the reply inside `reply_held()`: a caller that checks the whole reply before
any of it goes out."""
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Iterator

_held: ContextVar[bool] = ContextVar("reply_held", default=False)


@contextmanager
def reply_held() -> Iterator[None]:
    """Nothing read from a stream inside this block is shown before the stream has ended."""
    token = _held.set(True)
    try:
        yield
    finally:
        _held.reset(token)


def is_reply_held() -> bool:
    return _held.get()
