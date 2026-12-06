"""Limits on model calls inside this process.

`call_limit()` wraps every model call (all providers, jobs and chat alike): at most
LLM_MAX_CONCURRENCY calls run at once, the rest wait their turn. This keeps a burst of jobs
(for example "Prepare all topics now") under the account's rate limit instead of failing
part of it with 429s.

Two lanes share the slots. A call is `interactive` (a student is waiting: chat, tutor, voice,
grading) unless it runs inside `background_lane()` (job handlers). Background work holds at most
LLM_MAX_CONCURRENCY - 1 slots, so one is always free for a student, and a freed slot goes to a
waiting interactive call first. An interactive call that has waited LLM_INTERACTIVE_WAIT_SECONDS
for a slot gives up with `LLMBusyError` rather than hanging the student's request; background
calls wait for as long as it takes.

A `SlotGroup` is one piece of student-facing work that makes several calls, some at once: a tutor turn writes its reply
while the leak judge reads what is written so far, then judges the rest, and may write a closing and judge that. The
group keeps the slot its first call took until the group is closed, so its later calls never queue again behind other
work (a turn whose second judge call waited out the interactive limit ended with the authored closing). While one of its
calls holds that slot, one more takes a companion slot without waiting, even when every slot is busy; without it the
judge queued behind its own stream and the first sentence waited for the end of the whole reply. Further calls at the
same time wait for a slot like any other. The owner closes the group when the work ends.

Topic locks (which used to live here) are Postgres advisory locks now: app/services/locks.py.
"""
import asyncio
import logging
from collections import deque
from contextlib import asynccontextmanager, contextmanager
from contextvars import ContextVar
from typing import AsyncIterator, Awaitable, Deque, Iterator, Optional, Tuple, TypeVar

from app.config import settings
from app.services.llm.base import LLMBusyError
from app.services.llm.usage import note_request_sent

logger = logging.getLogger(__name__)

T = TypeVar("T")

INTERACTIVE = "interactive"
BACKGROUND = "background"

_lane: ContextVar[str] = ContextVar("llm_lane", default=INTERACTIVE)


@contextmanager
def background_lane() -> Iterator[None]:
    """Model calls made inside this block (and in tasks started from it) count as background work."""
    token = _lane.set(BACKGROUND)
    try:
        yield
    finally:
        _lane.reset(token)


class SlotGroup:
    """The slots one piece of student-facing work holds (see the module note). Calls join the group when they run in a
    task started inside `entered()`, or through `run()`. `close()` gives the kept slot back."""

    def __init__(self) -> None:
        self.holding = 0  # pool slots its calls hold now
        self.companion = False
        self.kept: Optional["_Slots"] = None  # the slot kept between calls, and the slots it belongs to
        self.kept_in_use = False
        self.closed = False

    @contextmanager
    def entered(self) -> Iterator[None]:
        """Model calls made in tasks started inside this block belong to the group. Start the tasks inside the block;
        the block itself can end right after."""
        token = _group.set(self)
        try:
            yield
        finally:
            _group.reset(token)

    async def run(self, work: Awaitable[T]) -> T:
        """`work`, in a task of its own that belongs to the group."""
        with self.entered():
            task = asyncio.ensure_future(work)
        return await task

    def close(self) -> None:
        """The work is over: give back the kept slot (at once, or when the call using it ends)."""
        self.closed = True
        if self.kept is not None and not self.kept_in_use:
            kept, self.kept = self.kept, None
            kept.release(INTERACTIVE)


_group: ContextVar[Optional[SlotGroup]] = ContextVar("llm_call_group", default=None)


class _Slots:
    """The slots of one event loop and one limit. Waiters are granted in priority order
    (interactive first, each lane first come first served)."""

    def __init__(self, limit: int) -> None:
        self.limit = limit
        self.background_cap = max(1, limit - 1)
        self.active = 0
        self.background_active = 0
        self._waiters: Deque[Tuple[str, "asyncio.Future[None]"]] = deque()

    def _may_take(self, lane: str) -> bool:
        if self.active >= self.limit:
            return False
        return lane == INTERACTIVE or self.background_active < self.background_cap

    def _next(self) -> Optional[Tuple[str, "asyncio.Future[None]"]]:
        for lane in (INTERACTIVE, BACKGROUND):
            for entry in self._waiters:
                if entry[0] == lane and not entry[1].done():
                    if self._may_take(lane):
                        return entry
                    break
        return None

    def _grant(self) -> None:
        while (entry := self._next()) is not None:
            self._waiters.remove(entry)
            self.active += 1
            if entry[0] == BACKGROUND:
                self.background_active += 1
            entry[1].set_result(None)

    def release(self, lane: str) -> None:
        self.active -= 1
        if lane == BACKGROUND:
            self.background_active -= 1
        self._grant()

    def borrow(self) -> None:
        """A companion slot: taken at once, over the limit if need be, and given back by `release`."""
        self.active += 1

    async def acquire(self, lane: str, wait: Optional[float]) -> None:
        future: "asyncio.Future[None]" = asyncio.get_running_loop().create_future()
        entry = (lane, future)
        self._waiters.append(entry)
        self._grant()
        try:
            if wait is None:
                await future
            else:
                async with asyncio.timeout(wait):
                    await future
        except BaseException as exc:
            if future.done() and not future.cancelled():
                self.release(lane)  # granted at the moment we left: give it back
            else:
                future.cancel()
                if entry in self._waiters:
                    self._waiters.remove(entry)
                self._grant()
            if isinstance(exc, TimeoutError):
                raise LLMBusyError(f"All {self.limit} model slots stayed busy for {wait:g} seconds") from exc
            raise


_slots: Optional[Tuple[asyncio.AbstractEventLoop, int, _Slots]] = None


def _current_slots() -> _Slots:
    """The process-wide slots. They belong to one event loop and one limit; a different loop
    (tests start a new one each) or a changed LLM_MAX_CONCURRENCY gets fresh ones."""
    global _slots
    loop = asyncio.get_running_loop()
    limit = max(1, settings.LLM_MAX_CONCURRENCY)
    if _slots is None or _slots[0] is not loop or _slots[1] != limit:
        _slots = (loop, limit, _Slots(limit))
    return _slots[2]


@asynccontextmanager
async def call_limit() -> AsyncIterator[None]:
    """Hold one of the LLM_MAX_CONCURRENCY slots for the length of a model call."""
    lane = _lane.get()
    slots = _current_slots()
    group = _group.get() if lane == INTERACTIVE else None
    if group is not None and (group.closed or (group.kept is not None and group.kept is not slots)):
        group = None  # a group that is over, or one from another event loop or limit, keeps nothing here
    if group is not None and group.kept is not None and not group.kept_in_use:
        mode = "kept"
        group.kept_in_use = True
    elif group is not None and (group.holding > 0 or group.kept_in_use) and not group.companion:
        mode = "companion"
        slots.borrow()
        group.companion = True
    else:
        mode = "pool"
        await slots.acquire(lane, settings.LLM_INTERACTIVE_WAIT_SECONDS if lane == INTERACTIVE else None)
        if group is not None:
            group.holding += 1
    try:
        note_request_sent()  # past the wait: the request goes out now, so a cancel from here on is billed
        yield
    finally:
        if mode == "kept":
            assert group is not None
            group.kept_in_use = False
            if group.closed:
                group.kept = None
                slots.release(lane)
        elif mode == "companion":
            assert group is not None
            group.companion = False
            slots.release(lane)
        elif group is not None and group.kept is None and not group.closed:
            group.holding -= 1
            group.kept = slots  # the group keeps this slot for its next call
        else:
            if group is not None:
                group.holding -= 1
            slots.release(lane)
