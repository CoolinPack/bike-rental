from __future__ import annotations

import asyncio
import time
from collections import defaultdict, deque

from fastapi import Request
from fastapi.responses import JSONResponse


class InMemoryRateLimiter:
    """Small per-process limiter for a single API worker; no external service required."""

    def __init__(self) -> None:
        self._events: dict[tuple[str, str], deque[float]] = defaultdict(deque)
        self._lock = asyncio.Lock()

    async def __call__(self, request: Request):
        path = request.url.path
        if path == "/health" or path.startswith("/tg/webhook"):
            return None

        forwarded = request.headers.get("x-forwarded-for", "")
        client_ip = (
            forwarded.split(",", 1)[0].strip()
            if forwarded
            else (request.client.host if request.client else "unknown")
        )
        if path.startswith("/auth/"):
            limit, window, bucket = 30, 60, "auth"
        elif request.method in {"POST", "PUT", "PATCH"} and (
            "photos" in path or "videos" in path or "bikes" in path
        ):
            limit, window, bucket = 20, 60, "upload"
        else:
            limit, window, bucket = 180, 60, "api"

        key = (client_ip, bucket)
        now = time.monotonic()
        async with self._lock:
            events = self._events[key]
            while events and now - events[0] >= window:
                events.popleft()
            if len(events) >= limit:
                retry = max(1, int(window - (now - events[0])))
                return JSONResponse(
                    status_code=429,
                    content={"detail": "Слишком много запросов. Повторите позже."},
                    headers={"Retry-After": str(retry)},
                )
            events.append(now)

            # Bound memory use on long-running processes.
            if len(self._events) > 10000:
                stale_before = now - window
                for old_key in list(self._events)[:2000]:
                    old_events = self._events[old_key]
                    while old_events and old_events[0] < stale_before:
                        old_events.popleft()
                    if not old_events:
                        self._events.pop(old_key, None)
        return None
