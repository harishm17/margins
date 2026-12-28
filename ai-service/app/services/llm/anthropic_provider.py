"""Claude (Anthropic API) provider."""
import asyncio
import base64
import logging
import random
import re
from collections import deque
from contextlib import asynccontextmanager
from typing import Any, AsyncGenerator, AsyncIterator, Deque, Dict, List, Optional, Type

import anthropic
import httpx2
from anthropic import AsyncAnthropic
from pydantic import ValidationError

from app.services.llm.base import (
    AnswerCitation,
    AnswerDone,
    AnswerEvent,
    AnswerText,
    Excerpt,
    ImagePart,
    LLMAuthError,
    LLMCreditError,
    LLMError,
    LLMMessage,
    LLMNotConfiguredError,
    LLMOutputError,
    LLMProvider,
    LLMRateLimitError,
    LLMRefusalError,
    LLMRequestError,
    LLMResponse,
    LLMUnavailableError,
    LLMUsage,
    SchemaT,
    TurnDone,
    TurnEvent,
    TurnText,
    TurnToolUse,
)
from app.prompt_revision import prompts_v2
from app.services.document_processor.figures import FIGURE_NOTE, has_figure_marker
from app.services.llm.anthropic_usage import ReplyUsage, message_usage
from app.services.llm.caps import STREAM_ABOVE
from app.services.llm.held import is_reply_held
from app.services.llm.limiter import call_limit
from app.services.llm.models import resolve_model
from app.services.llm.usage import estimate_cost_usd, note_partial_usage, record_usage
from app.validation_errors import describe_validation_error

logger = logging.getLogger(__name__)

# Models that accept the server-side refusal fallback. On a safety decline the API
# re-runs the request on Anthropic's recommended fallback model inside the same call.
_SERVER_FALLBACK_PREFIXES = ("claude-opus-5", "claude-sonnet-5-5", "claude-fable-5")
_SERVER_FALLBACK_BETA = "server-side-fallback-2026-07-01"


def _supports_server_fallback(model: str) -> bool:
    return model.startswith(_SERVER_FALLBACK_PREFIXES)


def _text_block(text: str, cache: bool) -> Dict[str, Any]:
    block: Dict[str, Any] = {"type": "text", "text": text}
    if cache:
        block["cache_control"] = {"type": "ephemeral"}
    return block


def _image_block(image: ImagePart) -> Dict[str, Any]:
    """An image block. Images go before the text of their turn, which the vision guide says reads best."""
    return {
        "type": "image",
        "source": {"type": "base64", "media_type": image.media_type, "data": base64.b64encode(image.data).decode("ascii")},
    }


def _to_request_messages(
    messages: List[LLMMessage],
) -> tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """Split into (system blocks, conversation), merging consecutive turns of the same role."""
    system: List[Dict[str, Any]] = []
    conversation: List[Dict[str, Any]] = []
    for message in messages:
        if not message.content:
            continue
        if message.role == "system":
            system.append(_text_block(message.content, message.cache))
            continue
        role = "assistant" if message.role == "assistant" else "user"
        blocks = [_image_block(image) for image in message.images] + [_text_block(message.content, message.cache)]
        if conversation and conversation[-1]["role"] == role:
            conversation[-1]["content"].extend(blocks)
        else:
            conversation.append({"role": role, "content": blocks})

    # Only what a message marks with `cache` is cached (the breakpoint covers the system prompt
    # before it): a first generation writes nothing, a regeneration caches its excerpts.
    return system, conversation


def _final_text(content: List[Any]) -> str:
    """The text of a reply. Text before a `fallback` block counts: when a model declines part way through a stream, the
    fallback model goes on from the text already written (docs/design/DECISIONS.md, "When a model declines part way")."""
    return "".join(block.text for block in content if getattr(block, "type", None) == "text").strip()


# Excerpts are sent as several text blocks, one paragraph each, because Claude cites whole
# blocks: one block per chunk would make every citation quote the entire chunk.
_BLOCK_TARGET_CHARS = 450
# A paragraph longer than this is split at sentence boundaries into blocks near the target.
_BLOCK_MAX_CHARS = 600
_PARAGRAPH_BREAK = re.compile(r"\n[ \t]*\n")
_SENTENCE_BREAK = re.compile(r"(?<=[.!?])\s+")
_HEADING_LINE = re.compile(r"^#{1,6}[ \t]+\S[^\n]*$")


def _split_long_paragraph(paragraph: str, target_chars: int) -> List[str]:
    pieces: List[str] = []
    current = ""
    for sentence in _SENTENCE_BREAK.split(paragraph):
        if current and len(current) + 1 + len(sentence) > target_chars:
            pieces.append(current)
            current = sentence
        else:
            current = f"{current} {sentence}" if current else sentence
    if current:
        pieces.append(current)
    return pieces


def split_excerpt_blocks(
    text: str, target_chars: int = _BLOCK_TARGET_CHARS, max_chars: int = _BLOCK_MAX_CHARS
) -> List[str]:
    """Split text into citable blocks, one paragraph each; never returns an empty list.

    A heading line is kept with the paragraph that follows it. A paragraph longer than
    `max_chars` is split at sentence boundaries into blocks of about `target_chars` (a single
    sentence is never cut). Short paragraphs are not merged: a citation should quote the
    paragraph that supports the claim, not its neighbours.
    """
    cleaned = text.strip()
    if not cleaned:
        return [text or " "]

    blocks: List[str] = []
    heading = ""
    for paragraph in _PARAGRAPH_BREAK.split(cleaned):
        paragraph = paragraph.strip()
        if not paragraph:
            continue
        if _HEADING_LINE.match(paragraph):
            # Two headings in a row stay together, then go with the next paragraph.
            heading = f"{heading}\n\n{paragraph}" if heading else paragraph
            continue
        if heading:
            paragraph = f"{heading}\n\n{paragraph}"
            heading = ""
        if len(paragraph) > max_chars:
            blocks.extend(_split_long_paragraph(paragraph, target_chars))
        else:
            blocks.append(paragraph)
    if heading:  # a heading with nothing after it
        blocks.append(heading)
    return blocks


def _search_result_block(excerpt: Excerpt) -> Dict[str, Any]:
    return {
        "type": "search_result",
        "source": excerpt.ref,
        "title": excerpt.title,
        "content": [{"type": "text", "text": block} for block in split_excerpt_blocks(excerpt.text)],
        "citations": {"enabled": True},
    }


def _answer_conversation(
    history: List[LLMMessage], question: str, excerpts: List[Excerpt]
) -> List[Dict[str, Any]]:
    """Earlier turns as plain text, then one user turn: the excerpts, then the question.

    Search results may only appear in user messages. The conversation must start with a
    user turn and alternate, so a leading assistant turn is dropped and neighbours with the
    same role are merged.
    """
    conversation: List[Dict[str, Any]] = []
    for message in history:
        if not message.content.strip() or message.role == "system":
            continue
        role = "assistant" if message.role == "assistant" else "user"
        if not conversation and role == "assistant":
            continue
        block = {"type": "text", "text": message.content}
        if conversation and conversation[-1]["role"] == role:
            conversation[-1]["content"].append(block)
        else:
            conversation.append({"role": role, "content": [block]})

    final = [_search_result_block(excerpt) for excerpt in excerpts]
    if any(has_figure_marker(excerpt.text) for excerpt in excerpts):
        final.append({"type": "text", "text": FIGURE_NOTE})
    final.append({"type": "text", "text": question})
    if conversation and conversation[-1]["role"] == "user":
        conversation[-1]["content"].extend(final)
    else:
        conversation.append({"role": "user", "content": final})
    return conversation


def _with_message_breakpoint(messages: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """`messages` with a cache breakpoint on the last content block of the last message (prompt audit M6).

    The system block already carries one, so a request has two of the four allowed. Everything up to the
    last block is then read from the cache by the next call, which is the next call of the same turn's
    tool loop or the next turn. The caller's list is not edited. A last block that cannot carry a
    breakpoint (thinking) leaves the messages as they were.
    """
    if not messages:
        return messages
    last = messages[-1]
    content = last.get("content")
    if isinstance(content, str):
        if not content:
            return messages
        blocks: List[Dict[str, Any]] = [{"type": "text", "text": content}]
    elif isinstance(content, list) and content and isinstance(content[-1], dict):
        blocks = [dict(block) for block in content]
    else:
        return messages
    if blocks[-1].get("type") in ("thinking", "redacted_thinking"):
        return messages
    blocks[-1]["cache_control"] = {"type": "ephemeral"}
    return [*messages[:-1], {**last, "content": blocks}]


def _content_block_param(block: Any) -> Optional[Dict[str, Any]]:
    """An assistant content block as the request format wants it back, or None to leave it out.

    Only the fields the API accepts on input are kept (a response block can carry more).
    Thinking blocks stay: a tool-use turn must be sent back whole.
    """
    kind = getattr(block, "type", None)
    if kind == "text":
        return {"type": "text", "text": block.text}
    if kind == "tool_use":
        return {"type": "tool_use", "id": block.id, "name": block.name, "input": block.input}
    if kind == "thinking":
        return {"type": "thinking", "thinking": block.thinking, "signature": block.signature}
    if kind == "redacted_thinking":
        return {"type": "redacted_thinking", "data": block.data}
    if kind == "fallback":
        return {"type": "fallback", "from": {"model": block.from_.model}, "to": {"model": block.to.model}}
    dump = getattr(block, "model_dump", None)
    return dump(exclude_none=True) if dump else None


def _turn_content(content: List[Any]) -> List[Dict[str, Any]]:
    """A reply's blocks to append to the conversation. Of what a model wrote before it declined only the text stays:
    the fallback model read nothing else, so a tool that model called is not run and its thinking is not sent back.
    Every `fallback` block keeps its place: the API reads the thinking after it against that place.
    https://platform.claude.com/docs/en/build-with-claude/refusals-and-fallback/server-side-fallback/responses"""
    handover = max((i for i, block in enumerate(content) if getattr(block, "type", None) == "fallback"), default=-1)
    kept = [block for i, block in enumerate(content) if i > handover or getattr(block, "type", None) in ("text", "fallback")]
    return [param for param in map(_content_block_param, kept) if param is not None]


def _has_fallback_block(messages: List[Dict[str, Any]]) -> bool:
    contents = [message.get("content") for message in messages]
    return any(isinstance(block, dict) and block.get("type") == "fallback" for content in contents if isinstance(content, list) for block in content)


# The longest wait we pass on to the dispatcher, whatever the API asked for.
_MAX_RETRY_AFTER_SECONDS = 120.0


def _retry_after(exc: anthropic.APIStatusError) -> Optional[float]:
    """Seconds the API asked us to wait (retry-after-ms, then retry-after), if it said."""
    headers = getattr(getattr(exc, "response", None), "headers", None)
    if not headers:
        return None
    for name, scale in (("retry-after-ms", 0.001), ("retry-after", 1.0)):
        try:
            seconds = float(headers.get(name)) * scale
        except (TypeError, ValueError):
            continue
        if seconds > 0:
            return min(seconds, _MAX_RETRY_AFTER_SECONDS)
    return None


# An error sent inside a stream comes with the stream's own status, 200; its type says what went wrong. These are the
# server's trouble, like a 5xx.
_UNAVAILABLE_TYPES = frozenset({"overloaded_error", "api_error", "timeout_error"})

# The wait before a request is sent again after an error inside its stream: the SDK's own, for errors before a stream.
_RETRY_FIRST_SECONDS = 0.5
_RETRY_MOST_SECONDS = 8.0


def _retry_wait(exc: anthropic.APIStatusError, retries: int) -> float:
    backoff = min(_RETRY_FIRST_SECONDS * 2**retries, _RETRY_MOST_SECONDS) * (1 - 0.25 * random.random())
    return _retry_after(exc) or backoff


def _cost_text(cost: Optional[float]) -> str:
    return "?" if cost is None else "%.5f" % cost


def _translate_api_error(exc: anthropic.APIError | httpx2.TransportError) -> LLMError:
    """Map SDK exceptions to the provider-neutral errors the job handlers classify.

    A rate limit (429) or overload (529, 5xx) that survived the SDK's own retries is transient:
    the job fails as retryable and the dispatcher tries again, after `retry_after` if the API
    gave one.
    """
    # The SDK's text can echo the request (an answer key, a student's words): it goes in `detail`, which no log prints.
    detail = f"{type(exc).__name__}: {exc}"
    if isinstance(exc, (anthropic.AuthenticationError, anthropic.PermissionDeniedError)):
        return LLMAuthError(detail=detail)
    kind = getattr(exc, "type", None)
    if isinstance(exc, anthropic.RateLimitError) or kind == "rate_limit_error":
        error: LLMError = LLMRateLimitError(detail=detail)
        error.retry_after = _retry_after(exc)
        return error
    if isinstance(exc, anthropic.BadRequestError):
        if "credit balance" in str(exc).lower():
            return LLMCreditError(detail=detail)
        return LLMRequestError(detail=detail)
    if isinstance(exc, anthropic.APIConnectionError):  # includes APITimeoutError
        return LLMUnavailableError(detail=detail)
    if isinstance(exc, anthropic.APIStatusError):
        if exc.status_code >= 500 or kind in _UNAVAILABLE_TYPES:  # includes 529 overloaded
            error = LLMUnavailableError(detail=detail)
            error.retry_after = _retry_after(exc)
            return error
        return LLMRequestError(detail=detail)
    return LLMUnavailableError(detail=detail)


class AnthropicProvider(LLMProvider):
    """Claude via the Messages API, with structured outputs for every JSON call."""

    def __init__(self, api_key: str, timeout: float = 180.0, max_retries: int = 4):
        if not api_key or not api_key.strip():
            raise LLMNotConfiguredError("ANTHROPIC_API_KEY is not configured")
        # The SDK retries connection errors, 408, 409, 429 and 5xx with backoff (honouring
        # retry-after) before it raises.
        self.client = AsyncAnthropic(api_key=api_key, timeout=timeout, max_retries=max_retries)

    def model_for(self, purpose: str) -> Optional[str]:
        return resolve_model(purpose).model

    @asynccontextmanager
    async def _stream(self, params: Dict[str, Any], purpose: str, *, held: bool) -> AsyncIterator["_MeteredStream"]:
        """Every streamed call. However it ends (finished, failed, cut off, cancelled or closed by its reader), what the
        reply said it used is recorded once, on the way out. `held`: nobody sees any of the reply before it has ended."""
        stream = _MeteredStream(self.client, params, purpose, held=held)
        try:
            async with call_limit():
                try:
                    await stream.open()
                    yield stream
                finally:
                    await stream.close()
        except (anthropic.APIError, httpx2.TransportError, LLMUnavailableError) as exc:
            # The SDK passes on a connection lost while the reply is read as the HTTP client's own error.
            error = exc if isinstance(exc, LLMError) else _translate_api_error(exc)
            error.usage = stream.usage() if stream.reported else None
            if error is exc:
                raise
            raise error from exc
        finally:
            if stream.reported:
                record_usage(stream.usage())

    async def _create(
        self,
        messages: List[LLMMessage],
        *,
        max_tokens: int,
        purpose: str,
        output_format: Optional[Dict[str, Any]] = None,
    ) -> tuple[str, LLMUsage, str]:
        """Make one call; return (text, usage, stop reason)."""
        choice = resolve_model(purpose)
        model = choice.model
        system, conversation = _to_request_messages(messages)
        if not conversation:
            raise LLMRequestError("An LLM request needs at least one user message")

        output_config: Dict[str, Any] = {}
        if choice.effort:
            output_config["effort"] = choice.effort
        if output_format is not None:
            output_config["format"] = output_format

        params: Dict[str, Any] = {
            "model": model,
            "max_tokens": max_tokens,
            "messages": conversation,
        }
        if system:
            params["system"] = system
        if output_config:
            params["output_config"] = output_config
        if _supports_server_fallback(model):
            params["betas"] = [_SERVER_FALLBACK_BETA]
            params["fallbacks"] = "default"

        if max_tokens > STREAM_ABOVE:
            # A non-streamed request this long can outlast the HTTP timeout (only v2 caps are this high).
            async with self._stream(params, purpose, held=True) as stream:
                async for _ in stream:
                    pass
                response = await stream.final_message()
            usage, request_id = stream.usage(), stream.request_id
        else:
            try:
                async with call_limit():
                    response = await self.client.beta.messages.create(**params)
            except anthropic.APIError as exc:
                raise _translate_api_error(exc) from exc
            usage, request_id = message_usage(response, model, purpose), getattr(response, "_request_id", None)
            record_usage(usage)
        logger.info(
            "llm call purpose=%s model=%s stop=%s in=%s out=%s cap=%s share=%.2f cache_read=%s cache_write=%s cost_usd=%s "
            "request_id=%s",
            purpose or "-",
            usage.model,
            response.stop_reason,
            usage.input_tokens,
            usage.output_tokens,
            max_tokens,
            usage.output_tokens / max_tokens,  # the share of the cap used: near 1.0 means the cap is too tight
            usage.cache_read_input_tokens,
            usage.cache_creation_input_tokens,
            _cost_text(estimate_cost_usd(usage)),
            request_id,
        )

        stop_reason = response.stop_reason or ""
        if stop_reason == "refusal":
            details = response.stop_details
            category = getattr(details, "category", None) if details else None
            raise LLMRefusalError(f"Claude declined the request (category: {category or 'unspecified'})")
        if stop_reason == "max_tokens":
            raise LLMOutputError(
                f"Output was cut off at max_tokens={max_tokens} ({purpose or 'llm call'})"
            )

        text = _final_text(response.content)
        if not text:
            raise LLMOutputError(f"Claude returned no text ({purpose or 'llm call'})")
        return text, usage, stop_reason

    async def generate_text(
        self,
        messages: List[LLMMessage],
        *,
        purpose: str,
        max_tokens: int = 16000,
    ) -> LLMResponse:
        text, usage, stop_reason = await self._create(messages, max_tokens=max_tokens, purpose=purpose)
        return LLMResponse(content=text, model=usage.model, stop_reason=stop_reason, usage=usage)

    async def generate_structured(
        self,
        messages: List[LLMMessage],
        schema: Type[SchemaT],
        *,
        purpose: str,
        max_tokens: int = 16000,
    ) -> SchemaT:
        output_format = {"type": "json_schema", "schema": anthropic.transform_schema(schema)}
        text, _, _ = await self._create(
            messages,
            max_tokens=max_tokens,
            purpose=purpose,
            output_format=output_format,
        )
        try:
            return schema.model_validate_json(text)
        except ValidationError as exc:
            raise LLMOutputError(
                f"Output did not match {schema.__name__} ({purpose or 'llm call'}): "
                f"{describe_validation_error(exc)}"
            ) from exc

    async def stream_cited_answer(
        self,
        *,
        system: str,
        history: List[LLMMessage],
        question: str,
        excerpts: List[Excerpt],
        max_tokens: int = 4000,
        purpose: str = "chat",
        cache_system: bool = False,
    ) -> AsyncGenerator[AnswerEvent, None]:
        if not excerpts:
            raise LLMRequestError("A cited answer needs at least one excerpt")
        choice = resolve_model(purpose)
        model = choice.model

        params: Dict[str, Any] = {
            "model": model,
            "max_tokens": max_tokens,
            "messages": _answer_conversation(history, question, excerpts),
        }
        if system:
            params["system"] = [_text_block(system, cache_system)]
        if choice.effort:
            params["output_config"] = {"effort": choice.effort}
        if _supports_server_fallback(model):
            params["betas"] = [_SERVER_FALLBACK_BETA]
            params["fallbacks"] = "default"

        refs = [excerpt.ref for excerpt in excerpts]
        text_parts: List[str] = []
        written = 0
        citations: List[AnswerCitation] = []
        # A citation arrives before the text of the block it quotes, so its marker belongs at the end
        # of that block. Citations wait here until the block ends.
        pending: List[Any] = []

        def settle() -> List[AnswerCitation]:
            settled = []
            for raw in pending:
                citation = _to_answer_citation(raw, refs, written)
                if citation is not None:
                    citations.append(citation)
                    settled.append(citation)
            pending.clear()
            return settled

        async with self._stream(params, purpose, held=is_reply_held()) as stream:
            async for event in stream:
                kind = getattr(event, "type", None)
                if kind == "content_block_start":
                    for citation in settle():
                        yield citation
                elif kind == "content_block_stop":
                    for citation in settle():
                        yield citation
                elif kind == "content_block_delta":
                    delta = event.delta
                    if delta.type == "text_delta" and delta.text:
                        text_parts.append(delta.text)
                        written += len(delta.text)
                        yield AnswerText(text=delta.text)
                    elif delta.type == "citations_delta":
                        pending.append(delta.citation)
            for citation in settle():
                yield citation
            final = await stream.final_message()

        usage = stream.usage()
        logger.info(
            "llm stream purpose=%s model=%s stop=%s in=%s out=%s cap=%s share=%.2f cache_read=%s cache_write=%s "
            "excerpts=%s citations=%s cost_usd=%s request_id=%s",
            purpose or "-",
            usage.model,
            final.stop_reason,
            usage.input_tokens,
            usage.output_tokens,
            max_tokens,
            usage.output_tokens / max_tokens,
            usage.cache_read_input_tokens,
            usage.cache_creation_input_tokens,
            len(excerpts),
            len(citations),
            _cost_text(estimate_cost_usd(usage)),
            stream.request_id,
        )

        stop_reason = final.stop_reason or ""
        if stop_reason == "refusal":
            details = final.stop_details
            category = getattr(details, "category", None) if details else None
            error: LLMError = LLMRefusalError(
                f"Claude declined the request (category: {category or 'unspecified'})"
            )
        elif stop_reason == "max_tokens":
            error = LLMOutputError(f"The answer was cut off at max_tokens={max_tokens} ({purpose})")
        elif not "".join(text_parts).strip():
            error = LLMOutputError(f"Claude returned no text ({purpose})")
        else:
            yield AnswerDone(
                text="".join(text_parts),
                citations=citations,
                stop_reason=stop_reason,
                usage=usage,
            )
            return
        error.usage = usage
        raise error

    async def stream_turn(
        self,
        *,
        system: str,
        messages: List[Dict[str, Any]],
        tools: List[Dict[str, Any]],
        max_tokens: int = 800,
        purpose: str = "voice",
    ) -> AsyncGenerator[TurnEvent, None]:
        if not messages:
            raise LLMRequestError("A turn needs at least one message")
        choice = resolve_model(purpose)
        model = choice.model

        params: Dict[str, Any] = {
            "model": model,
            "max_tokens": max_tokens,
            "messages": _with_message_breakpoint(messages) if prompts_v2("voice") else messages,
        }
        if system:
            # Tools render before the system prompt, so this one breakpoint caches both.
            params["system"] = [{"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}]
        if tools:
            # tool_choice stays auto: forced tool use is not supported on these models.
            params["tools"] = tools
            params["tool_choice"] = {"type": "auto"}
        if choice.effort:
            params["output_config"] = {"effort": choice.effort}
        if _supports_server_fallback(model):
            params["betas"] = [_SERVER_FALLBACK_BETA]
            params["fallbacks"] = "default"
        elif _has_fallback_block(messages):
            # The conversation began on another model. The API takes its `fallback` blocks only with the beta.
            params["betas"] = [_SERVER_FALLBACK_BETA]

        async with self._stream(params, purpose, held=is_reply_held()) as stream:
            async for event in stream:
                if getattr(event, "type", None) != "content_block_delta":
                    continue
                delta = event.delta
                if delta.type == "text_delta" and delta.text:
                    yield TurnText(text=delta.text)
            final = await stream.final_message()

        usage = stream.usage()
        logger.info(
            "llm turn purpose=%s model=%s stop=%s in=%s out=%s cap=%s share=%.2f cache_read=%s cache_write=%s "
            "tools=%s cost_usd=%s request_id=%s",
            purpose or "-",
            usage.model,
            final.stop_reason,
            usage.input_tokens,
            usage.output_tokens,
            max_tokens,
            usage.output_tokens / max_tokens,
            usage.cache_read_input_tokens,
            usage.cache_creation_input_tokens,
            len(tools),
            _cost_text(estimate_cost_usd(usage)),
            stream.request_id,
        )

        stop_reason = final.stop_reason or ""
        if stop_reason == "max_tokens":
            # Counts the replies (or tool calls) the budget cut off, to judge whether max_tokens is too small.
            logger.warning(
                "llm turn cut by max_tokens purpose=%s model=%s max_tokens=%s out=%s tools=%s",
                purpose or "-",
                usage.model,
                max_tokens,
                usage.output_tokens,
                len(tools),
            )
        if stop_reason == "refusal":
            details = final.stop_details
            category = getattr(details, "category", None) if details else None
            error: LLMError = LLMRefusalError(
                f"Claude declined the request (category: {category or 'unspecified'})"
            )
            error.usage = usage
            raise error

        content = _turn_content(final.content)
        tool_uses = [block for block in content if block["type"] == "tool_use"]
        has_text = any(block["type"] == "text" and block["text"].strip() for block in content)
        if not tool_uses and not has_text:
            error = LLMOutputError(f"Claude returned no text or tool call ({purpose})")
            error.usage = usage
            raise error
        for block in tool_uses:
            yield TurnToolUse(id=block["id"], name=block["name"], input=block["input"] or {})
        yield TurnDone(stop_reason=stop_reason, content=content, usage=usage)


class _MeteredStream:
    """The events of one streamed reply, and what the reply is billed for.

    An overload, a rate limit or a server error that arrives inside the stream is met as the SDK meets one that arrives
    before it: the request is sent again after a wait, up to the client's `max_retries`. That stops once any of the reply
    has been shown, because a second reply would not go on from the first. So events are kept back until the first text
    (until the end, when the reply is `held`), and a request sent again drops the ones kept from the request before it.

    A stream that ends without message_stop is taken as cut off: the SDK's own final message is then only what had arrived."""

    def __init__(self, client: Any, params: Dict[str, Any], purpose: str, *, held: bool) -> None:
        self._client = client
        self._params = params
        self._purpose = purpose
        self._held = held
        self._retries = 0
        self._shown = False
        self._waiting: Deque[Any] = deque()
        self._reply = ReplyUsage(params["model"], purpose)
        # The attempts of the requests that broke off before this one.
        self._broken_off: List[LLMUsage] = []
        self._request: Any = None

    async def open(self) -> None:
        # The SDK's retries and ours share one limit.
        client = self._client.with_options(max_retries=self._client.max_retries - self._retries) if self._retries else self._client
        request = client.beta.messages.stream(**self._params)
        self._sdk = await request.__aenter__()
        self._request = request
        self._events = self._sdk.__aiter__()

    async def close(self) -> None:
        request, self._request = self._request, None
        if request is not None:
            await request.__aexit__(None, None, None)

    def __aiter__(self) -> "_MeteredStream":
        return self

    async def __anext__(self) -> Any:
        while not self._shown:
            event = await self._read()
            self._waiting.append(event)
            self._shown = self._reply.complete or (not self._held and _is_text(event))
        return self._waiting.popleft() if self._waiting else await self._read()

    async def _read(self) -> Any:
        while True:
            try:
                event = await self._events.__anext__()
                break
            except StopAsyncIteration:
                if self._reply.complete:
                    raise
                raise LLMUnavailableError(detail="The stream ended without message_stop") from None
            except anthropic.APIStatusError as exc:
                transient = isinstance(_translate_api_error(exc), (LLMUnavailableError, LLMRateLimitError))
                if self._shown or not transient or self._retries >= self._client.max_retries:
                    raise
                await self._send_again(exc)
        if self._reply.read_event(event) and self._reply.reported:
            note_partial_usage(self.usage())
        return event

    async def _send_again(self, exc: anthropic.APIStatusError) -> None:
        if self._reply.reported:
            self._broken_off += self._reply.usage().attempts()
        self._reply = ReplyUsage(self._params["model"], self._purpose)
        self._waiting.clear()
        await self.close()
        wait = _retry_wait(exc, self._retries)
        self._retries += 1
        logger.warning("event=llm_stream_retry purpose=%s error=%s retry=%s wait_s=%.1f", self._purpose or "-", exc.type, self._retries, wait)
        await asyncio.sleep(wait)
        await self.open()

    async def final_message(self) -> Any:
        """The whole reply, once the events have all been read."""
        return await self._sdk.get_final_message()

    @property
    def reported(self) -> bool:
        return self._reply.reported or bool(self._broken_off)

    def usage(self) -> LLMUsage:
        """What the call is billed for so far: every attempt of every request it sent."""
        current = [] if self._broken_off and not self._reply.reported else self._reply.usage().attempts()
        *earlier, last = self._broken_off + current
        return last.model_copy(update={"earlier": earlier})

    @property
    def request_id(self) -> Optional[str]:
        return getattr(self._sdk, "request_id", None)


def _is_text(event: Any) -> bool:
    return getattr(event, "type", None) == "content_block_delta" and event.delta.type == "text_delta" and bool(event.delta.text)


def _to_answer_citation(citation: Any, refs: List[str], offset: int) -> Optional[AnswerCitation]:
    """Map a search_result_location citation back to the excerpt it quotes.

    The `source` we sent identifies the excerpt; `search_result_index` (position among the
    search results in the request) is the fallback. Other citation kinds are ignored.
    """
    if getattr(citation, "type", None) != "search_result_location":
        return None
    ref = citation.source if citation.source in refs else None
    if ref is None and 0 <= citation.search_result_index < len(refs):
        ref = refs[citation.search_result_index]
    if ref is None:
        logger.warning("Citation points at an unknown source: %s", citation.source)
        return None
    return AnswerCitation(
        ref=ref,
        cited_text=citation.cited_text,
        start_block_index=citation.start_block_index,
        end_block_index=citation.end_block_index,
        offset=offset,
    )
