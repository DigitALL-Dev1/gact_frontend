"""One place for calls to Claude (Anthropic), shared by the BRD writer and the screen designer.

Configure with ANTHROPIC_API_KEY (required) and ANTHROPIC_MODEL (optional, default claude-opus-5-5).
"""
import logging
import os
from typing import Any, AsyncIterator, Optional, Union

import anthropic
from fastapi import HTTPException, status

logger = logging.getLogger(__name__)

DEFAULT_MODEL = "claude-opus-5-5"
MODEL_TIMEOUT_SECONDS = 300
# If Claude declines a request, the API re-runs it on a fallback model it picks by refusal category.
FALLBACK_BETA = "server-side-fallback-2026-07-01"

# Errors that would fail every other request too, so there is no point carrying on with a batch.
FATAL_ERRORS = (anthropic.PaymentRequiredError, anthropic.AuthenticationError, anthropic.PermissionDeniedError, anthropic.NotFoundError)

_client: Optional[anthropic.AsyncAnthropic] = None

System = Union[str, list[dict[str, Any]]]


def default_model() -> str:
    return os.getenv("ANTHROPIC_MODEL") or DEFAULT_MODEL


def get_client(who: str) -> anthropic.AsyncAnthropic:
    global _client
    if _client is None:
        if not os.getenv("ANTHROPIC_API_KEY"):
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, f"{who} is not configured. Ask your administrator to set ANTHROPIC_API_KEY.")
        # The SDK retries rate limits, overloads and server errors itself (max_retries).
        _client = anthropic.AsyncAnthropic(timeout=MODEL_TIMEOUT_SECONDS, max_retries=2)
    return _client


def model_error(exc: anthropic.APIError, who: str) -> HTTPException:
    """A message the person can act on, without exposing provider details."""
    if isinstance(exc, anthropic.APIConnectionError):  # also covers timeouts
        message = f"{who} could not be reached. Please try again."
    elif isinstance(exc, anthropic.PaymentRequiredError):
        message = "The AI account has no credits left. Ask your administrator to add credits, then try again."
    elif isinstance(exc, anthropic.AuthenticationError):
        message = "The AI key is not valid. Ask your administrator to check ANTHROPIC_API_KEY."
    elif isinstance(exc, anthropic.PermissionDeniedError):
        message = "The AI key is not allowed to use this model. Ask your administrator to check ANTHROPIC_API_KEY."
    elif isinstance(exc, anthropic.NotFoundError):
        message = "The AI model is not available. Ask your administrator to check the model name in the settings."
    elif isinstance(exc, anthropic.RateLimitError):
        message = "The AI is busy right now. Wait a minute and try again."
    elif isinstance(exc, anthropic.OverloadedError):
        message = "The AI service is overloaded right now. Please try again in a few minutes."
    elif isinstance(exc, anthropic.InternalServerError):
        message = "The AI service is having problems. Please try again in a few minutes."
    else:
        message = f"{who} returned an error. Please try again."
    logger.error("gact.ai.model_error: %s status=%s type=%s request_id=%s", type(exc).__name__, getattr(exc, "status_code", None),
                 getattr(exc, "type", None), getattr(exc, "request_id", None))
    return HTTPException(status.HTTP_502_BAD_GATEWAY, message)


async def stream_json(
    system: System, user_text: str, schema: dict, *, who: str, model: str, effort: str = "medium", max_tokens: int = 16000,
) -> AsyncIterator[tuple[str, str]]:
    """Streams Claude's JSON answer as ("delta", piece) items, then one ("final", whole text) item.

    The pieces are for showing progress only; use the final text, which is checked for refusals and cut-offs.
    Raises anthropic.APIError when the call fails, and HTTPException when the answer cannot be used.
    """
    client = get_client(who)
    async with client.beta.messages.stream(
        model=model,
        max_tokens=max_tokens,
        system=system,
        messages=[{"role": "user", "content": user_text}],
        output_config={"effort": effort, "format": {"type": "json_schema", "schema": schema}},
        betas=[FALLBACK_BETA],
        fallbacks="default",
    ) as stream:
        async for piece in stream.text_stream:
            yield "delta", piece
        message = await stream.get_final_message()

    usage = message.usage
    logger.info("gact.ai.usage: who=%s model=%s input=%s cache_write=%s cache_read=%s output=%s", who, message.model,
                usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens, usage.output_tokens)
    if message.stop_reason == "refusal":
        category = getattr(getattr(message, "stop_details", None), "category", None)
        logger.warning("gact.ai.model_refused: who=%s category=%s", who, category)
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"{who} declined this request. Check the text and try again.")
    if message.stop_reason == "max_tokens":
        logger.error("gact.ai.model_truncated: who=%s max_tokens=%s", who, max_tokens)
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "The answer was too long to finish in one go. Try asking for less at once.")
    text = "".join(block.text for block in message.content if block.type == "text")
    if not text.strip():
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"{who} returned an empty answer. Please try again.")
    yield "final", text


async def ask_json(system: System, user_text: str, schema: dict, *, who: str, model: str, effort: str = "medium", max_tokens: int = 16000) -> str:
    """Asks Claude for a JSON answer in the given shape and returns its whole text."""
    answer = ""
    try:
        async for kind, text in stream_json(system, user_text, schema, who=who, model=model, effort=effort, max_tokens=max_tokens):
            if kind == "final":
                answer = text
    except anthropic.APIError as exc:
        raise model_error(exc, who) from exc
    return answer
