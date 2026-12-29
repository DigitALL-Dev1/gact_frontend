"""Server-sent events: one event format and one streaming response for the AI routes."""
import asyncio
import json
from typing import Any, AsyncIterator

from fastapi.responses import StreamingResponse

KEEP_ALIVE_SECONDS = 15


def event(name: str, data: dict[str, Any]) -> str:
    return f"event: {name}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


async def _with_keep_alive(source: AsyncIterator[tuple[str, dict[str, Any]]]) -> AsyncIterator[str]:
    queue: asyncio.Queue[Any] = asyncio.Queue()

    async def pump() -> None:
        try:
            async for item in source:
                queue.put_nowait(item)
        finally:
            queue.put_nowait(None)

    task = asyncio.create_task(pump())
    try:
        while True:
            try:
                item = await asyncio.wait_for(queue.get(), KEEP_ALIVE_SECONDS)
            except asyncio.TimeoutError:
                yield ": keep-alive\n\n"  # stops proxies closing a quiet connection
                continue
            if item is None:
                break
            yield event(*item)
    finally:
        task.cancel()  # the person stopped or left: stop paying for the answer


def stream(source: AsyncIterator[tuple[str, dict[str, Any]]]) -> StreamingResponse:
    """Sends (name, data) items as server-sent events. The source must turn its own errors into events."""
    return StreamingResponse(_with_keep_alive(source), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})
