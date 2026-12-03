"""POST /chat/answer: a cited answer to a question about a project's materials.

Called by the Next.js server only. Everything that can fail before the model runs (unknown
project, budget, retrieval) is an ordinary HTTP error with an `error_code`. Once the answer
starts it is newline-delimited JSON (see services/chat.py for the events; the first is the route of
the turn), and a failure after that point is an `error` event, because the status line has already
been sent.
"""
import asyncio
import json
import logging
from typing import AsyncIterator, Dict, List, Literal, Optional, Union

from fastapi import APIRouter
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field, field_validator

from app.config import settings
from app.errors import error_body
from app.services import chat as chat_service
from app.services import ai_status, exam_guard
from app.services.billing import billed
from app.services.ownership import NotOwnedError, assert_owns
from app.services.budget import allowance_today
from app.services.llm.base import LLMNotConfiguredError
from app.services.llm.factory import LLMFactory

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/chat")


class ChatTurn(BaseModel):
    role: Literal["user", "assistant"]
    content: str


class ChatAnswerRequest(BaseModel):
    project_id: str = Field(min_length=1)
    user_id: str = Field(min_length=1)
    question: str
    history: List[ChatTurn] = Field(default_factory=list, max_length=50)
    topic_id: Optional[str] = None
    # The conversation, named on the ledger rows of this answer.
    thread_id: Optional[str] = None
    # The thread's tutor state, read by the app: the rung allowed, whether the student has their own
    # correct answer, and whether to ask which part of the last hint is unclear. Absent: rung 0.
    tutor: chat_service.TutorParams = Field(default_factory=chat_service.TutorParams)
    # A graded quiz or exam question the student has been shown the answer to, read by the app from their own finished attempt. Its
    # presence says the app checked it; the router says whether this message is about it.
    reviewed_item: Optional[chat_service.ReviewedItem] = None

    @field_validator("question")
    @classmethod
    def _question_fits(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("question is empty")
        if len(value) > settings.CHAT_MAX_QUESTION_CHARS:
            raise ValueError(f"question is longer than {settings.CHAT_MAX_QUESTION_CHARS} characters")
        return value


def _fail(status: int, code: str, retryable: bool = False, **extra: str) -> JSONResponse:
    """The same body shape as the LLMError handler in main.py: the code and its public message."""
    return JSONResponse(status_code=status, content=error_body(code, retryable, **extra))


async def _ndjson(events: AsyncIterator[Dict]) -> AsyncIterator[bytes]:
    async for event in events:
        yield (json.dumps(event, ensure_ascii=False) + "\n").encode()


async def _billed_stream(payload: ChatAnswerRequest, events: AsyncIterator[Dict]) -> AsyncIterator[Dict]:
    async with billed(payload.user_id, payload.project_id, "chat", payload.thread_id):
        async for event in events:
            yield event


@router.post("/answer", response_model=None)
async def answer(payload: ChatAnswerRequest) -> Union[StreamingResponse, JSONResponse]:
    if not settings.llm_configured:
        return _fail(503, LLMNotConfiguredError.code)

    try:
        await assert_owns(payload.user_id, project_id=payload.project_id, topic_id=payload.topic_id)
    except NotOwnedError:
        return _fail(404, "PROJECT_NOT_FOUND")

    # Known to be down (out of credit, say): refuse before anything is stored or streamed.
    unavailable = (await ai_status.get_status()).as_error()
    if unavailable is not None:
        return _fail(503, unavailable.code, unavailable.retryable)

    # Refuse before the first byte when the allowance is spent (the scope below checks again on every model call).
    allowance = await allowance_today(payload.user_id)
    if allowance.refused:
        return _fail(429, "LLM_DAILY_BUDGET", budget_reason=allowance.refused)

    # The router call and the answer are billed to the student, however the stream ends. The scope is opened again inside
    # the stream's own generator: Starlette iterates that in another task, after this function has returned.
    async with billed(payload.user_id, payload.project_id, "chat", payload.thread_id):
        history = chat_service.clean_history([turn.model_dump() for turn in payload.history])
        # Routing never raises (a router that fails leaves a lookup); retrieval failing is the 503 it
        # always was. With a topic, the concepts to route against are known up front and routing runs
        # beside retrieval (and is cancelled if retrieval fails). Without one, the project's concepts
        # are ordered by the topics of the retrieved chunks, so routing follows retrieval.
        routing = None
        worked = payload.tutor.show_worked
        if payload.topic_id and not worked:
            routing = asyncio.create_task(
                chat_service.route_question(
                    payload.project_id, payload.topic_id, payload.question, history, reviewed=payload.reviewed_item
                )
            )
        # A follow-up is also searched after the student's earlier messages (retrieve). The worked-example button is one
        # fixed sentence that says nothing about the problem, so its passages are found from those messages alone.
        try:
            if worked:
                search = chat_service.student_context(history) or payload.question
                chunks = await chat_service.retrieve(payload.project_id, search, payload.topic_id)
            else:
                chunks = await chat_service.retrieve(payload.project_id, payload.question, payload.topic_id, history)
        except Exception as exc:
            if routing is not None:
                routing.cancel()
            logger.exception("Retrieval failed for project %s", payload.project_id)
            return _fail(503, "RETRIEVAL_FAILED", True)
        if worked:
            route = chat_service.RouteResult.worked_example()
        else:
            if routing is None:
                routing = chat_service.route_question(
                    payload.project_id, None, payload.question, history, [str(chunk["id"]) for chunk in chunks], payload.reviewed_item
                )
            route = await routing

    events = chat_service.stream_answer(
        LLMFactory.get_provider(), chunks, payload.question, history, route=route, tutor=payload.tutor, reviewed=payload.reviewed_item
    )
    return StreamingResponse(
        _ndjson(_billed_stream(payload, events)),
        media_type="application/x-ndjson",
        # No proxy may hold the stream back.
        headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"},
    )


class ExamGuardRequest(BaseModel):
    message: str = Field(min_length=1, max_length=settings.CHAT_MAX_QUESTION_CHARS * 2)
    # The student's earlier messages in the conversation, newest last, not including this one.
    recent: List[str] = Field(default_factory=list, max_length=6)
    # The texts of the questions of the mock exam in progress (each stem, and the stem with its options).
    exam_texts: List[str] = Field(default_factory=list, max_length=exam_guard.MAX_EXAM_TEXTS)


@router.post("/exam-guard")
async def exam_guard_check(payload: ExamGuardRequest) -> Dict:
    """Whether the message is, in meaning, one of the exam's questions (reworded or in another language)."""
    similarity = await exam_guard.semantic_similarity(payload.message, payload.recent, payload.exam_texts)
    return {"match": similarity >= settings.EXAM_GUARD_SEMANTIC_THRESHOLD, "similarity": round(similarity, 4)}
