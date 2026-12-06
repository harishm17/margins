"""Practice and reader tutor endpoints.

The Next.js server picks the move and the rung and sends them with the problem, the authored
answers and the student's working; the browser never calls these routes. Every sentence of a reply
has been through the leak check before it comes back (see app/services/tutor).
"""
import logging
from contextlib import aclosing
from typing import Any, AsyncGenerator, Dict, Literal, Union

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel

from app.api.disconnect import run_unless_disconnected
from app.api.ndjson import ndjson
from app.errors import describe_exception, error_body, public_message
from app.services import ai_status
from app.services.billing import billed
from app.services.budget import DailyBudgetExceeded, allowance_today
from app.services.llm.base import LLMError
from app.services.ownership import assert_owns
from app.services.llm.schemas import PracticeTutorReply, PracticeTutorRequest, ReaderCheckReply, ReaderTutorRequest
from app.services.tutor.practice import TutorFinal, TutorSentence, authored_fallback, stream_tutor_reply, tutor_reply
from app.services.tutor.reader import reader_reply

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/tutor")

# Sent only by evals/tutoring: adds `claimed_rung` (the model's own rung before it is clamped) and `rejected_drafts`.
EVAL_HEADER = "x-margins-eval"


@router.post("/practice", response_model=PracticeTutorReply)
async def practice(payload: PracticeTutorRequest, request: Request) -> Union[PracticeTutorReply, JSONResponse]:
    """One tutor reply for the move and rung given: at most 80 words, checked for leaks.

    `leaked` says a generation was held back as a leak; `from_authored_hint` says the reply is the
    authored hint of the rung because the second generation leaked too. Model failures and an AI
    marked unavailable are typed errors (main.py); a user over the daily allowance gets a 429 LLM_DAILY_BUDGET (the billing scope refuses the first call; main.py)
    with the same body shape.
    """
    unavailable = (await ai_status.get_status()).as_error()
    if unavailable is not None:
        raise unavailable  # typed 502/503 by the LLMError handler in main.py
    await assert_owns(payload.user_id, project_id=payload.project_id)
    async with billed(payload.user_id, payload.project_id, "tutor", payload.session_id):
        reply = await run_unless_disconnected(request, tutor_reply(payload))
    if request.headers.get(EVAL_HEADER) == "1":
        # The tutoring eval reads the rung the model claimed, which the reply clamps, and the drafts held back.
        return JSONResponse(
            {
                **reply.model_dump(),
                "claimed_rung": reply.claimed_rung,
                "rejected_drafts": [d.model_dump() for d in reply.rejected_drafts],
                "first_text_ms": reply.first_text_ms,
                "closed_early": reply.closed_early,
                "closed_by": reply.closed_by,
            }
        )
    return reply


async def _practice_events(payload: PracticeTutorRequest) -> AsyncGenerator[Dict[str, Any], None]:
    """The events of one streamed turn, with every model call billed to the student. The scope is opened here, not in the
    route: Starlette iterates this in another task, after the route has returned. A failure is an `error` event, because the
    status line has already been sent. The first event is `start`, before any sentence: it tells the caller which rung the reply
    counts as if the stream is cut after sentences were shown (the rung of the authored hint it would fall back to, which is
    the service's own rule for a reply stopped part way), so the caller records the same rung as the service does."""
    try:
        async with billed(payload.user_id, payload.project_id, "tutor", payload.session_id):
            yield {"type": "start", "rung_if_cut": max(0, min(authored_fallback(payload)[1], payload.rung_allowed))}
            async with aclosing(stream_tutor_reply(payload)) as events:
                async for event in events:
                    if isinstance(event, TutorSentence):
                        yield {"type": "sentence", "text": event.text}
                    elif isinstance(event, TutorFinal):
                        yield {"type": "done", "reply": event.reply.model_dump()}
    except LLMError as exc:
        logger.warning("Tutor stream failed: %s", describe_exception(exc))
        yield {"type": "error", "code": exc.code, "message": public_message(exc.code), "retryable": exc.retryable}
    except DailyBudgetExceeded as exc:  # the allowance ran out between the route's check and a model call
        logger.info("Tutor stream refused: %s", exc.code)
        yield {"type": "error", "code": exc.code, "message": public_message(exc.code), "retryable": False}
    except Exception:
        logger.exception("Tutor stream crashed")
        yield {"type": "error", "code": "TUTOR_FAILED", "message": public_message("TUTOR_FAILED"), "retryable": True}


@router.post("/practice/stream", response_model=None)
async def practice_stream(payload: PracticeTutorRequest) -> Union[StreamingResponse, JSONResponse]:
    """The same reply as POST /tutor/practice, sent sentence by sentence as newline-delimited JSON.

    Events, one JSON object per line:
        {"type": "start", "rung_if_cut": n}        first, before any sentence: the rung to count if the stream breaks part way
        {"type": "sentence", "text": "..."}        a sentence that passed every leak check, in order
        {"type": "done", "reply": {...}}           the whole reply with its fields (the shown sentences, plus the authored
                                                    closing when the tutor was stopped, or the authored hint alone)
        {"type": "error", "code": "...", "message": "...", "retryable": bool}

    A sentence is never sent before the checks on everything sent so far plus that sentence have passed. Problems found
    before the model runs (AI marked unavailable, unknown project, daily allowance) are ordinary HTTP errors with an
    `error_code`, like POST /tutor/practice.
    """
    unavailable = (await ai_status.get_status()).as_error()
    if unavailable is not None:
        raise unavailable  # typed 502/503 by the LLMError handler in main.py
    await assert_owns(payload.user_id, project_id=payload.project_id)
    # Refuse before the first byte when the allowance is spent (the scope checks again on every model call).
    allowance = await allowance_today(payload.user_id)
    if allowance.refused:
        return JSONResponse(status_code=429, content=error_body("LLM_DAILY_BUDGET", False, budget_reason=allowance.refused))
    return StreamingResponse(
        ndjson(_practice_events(payload)),
        media_type="application/x-ndjson",
        # No proxy may hold the stream back.
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
    )


class ReaderReply(BaseModel):
    """What the route returns for a passage (an explanation or a restatement): the statements and the one check question that ends them."""

    reply: str
    check_question: str


class ReaderCheckAnswer(BaseModel):
    """What the route returns for the student's answer to a check question: a verdict, one line, and one more question when the answer is not right."""

    verdict: Literal["right", "partly", "not_yet"]
    reply: str
    follow_up_question: str
    # The reply is the fixed fallback because two generations leaked: the verdict was not made from the answer.
    from_fallback: bool = False


@router.post("/reader", response_model=Union[ReaderCheckAnswer, ReaderReply])
async def reader(payload: ReaderTutorRequest, request: Request) -> Union[ReaderCheckAnswer, ReaderReply, JSONResponse]:
    """One reply about one passage after the student's own take, with one check question.

    A question the passage's source claims answer is held to the leak check (see app/services/tutor/reader.py).
    Model failures and an AI marked unavailable are typed errors (main.py); a user over the daily budget
    gets a 429 with the same body shape as the practice tutor.
    """
    unavailable = (await ai_status.get_status()).as_error()
    if unavailable is not None:
        raise unavailable
    await assert_owns(payload.user_id, project_id=payload.project_id)
    async with billed(payload.user_id, payload.project_id, "tutor", payload.session_id):
        out = await run_unless_disconnected(request, reader_reply(payload))
    if isinstance(out, ReaderCheckReply):
        return ReaderCheckAnswer(verdict=out.verdict, reply=out.reply, follow_up_question=out.follow_up_question, from_fallback=out.from_fallback)
    return ReaderReply(reply=out.reply, check_question=out.check_question)
