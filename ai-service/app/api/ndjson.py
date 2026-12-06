"""One NDJSON body for the streamed routes (chat answer, voice turn, practice tutor)."""
import json
from contextlib import aclosing
from typing import Any, AsyncGenerator, AsyncIterator, Dict


async def ndjson(events: AsyncGenerator[Dict[str, Any], None]) -> AsyncIterator[bytes]:
    """Each event as one line of JSON. The events are closed here, in the task that reads them, however the response
    ends: a stream left to the collector is closed from another task, where its context variables cannot be reset."""
    async with aclosing(events) as stream:
        async for event in stream:
            yield (json.dumps(event, ensure_ascii=False) + "\n").encode()
