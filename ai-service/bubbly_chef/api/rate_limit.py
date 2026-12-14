"""Per-user limits on the routes that spend AI money.

Kitchen Answers PRD, "Production before friends": one person, or one stuck retry
loop, must not be able to burn the Gemini budget everyone shares.

How it counts: a sliding window. Each user has the times of their recent calls; a
call is allowed while fewer than the limit fall in the last minute and the last day.

Where the counts live: this process's memory. The service runs as one uvicorn
worker on Railway, so that is the whole picture, and a deploy simply starts
everyone afresh. With a second worker or replica each would count on its own, and
this needs a shared store (Redis or a table) instead.

What is not limited: cooking (`/cook`, `/cook/confirm`, `/steps/ensure`), so a
limit can never stop someone mid-recipe, and reads that make no AI call.

Home's daily tip (`/v1/dashboard/daily`) never answers 429: over the limit it serves
its built-in tip instead, through `ai_call_allowed`.
"""

import logging
import math
import time
from collections import deque
from collections.abc import Awaitable, Callable

from fastapi import Depends, HTTPException

from bubbly_chef.api.auth import get_current_user_id
from bubbly_chef.config import settings

logger = logging.getLogger(__name__)

MINUTE = 60.0
DAY = 86_400.0

# Above this many tracked users, forget the ones with no call in the last day.
_PRUNE_AT = 5_000


class RateLimiter:
    """Sliding-window call counts, by key."""

    def __init__(self, clock: Callable[[], float] = time.monotonic) -> None:
        self._clock = clock
        self._calls: dict[str, deque[float]] = {}

    def check(self, key: str, per_minute: int, per_day: int) -> float:
        """Count one call. Returns 0 when allowed, else the seconds until the next one is.

        A refused call is not counted, so retrying never pushes the wait further out.
        A limit of 0 is off, and with both off nothing is recorded.
        """
        if not per_minute and not per_day:
            return 0.0
        now = self._clock()
        if len(self._calls) > _PRUNE_AT:
            self._calls = {k: c for k, c in self._calls.items() if c and now - c[-1] < DAY}
        calls = self._calls.setdefault(key, deque())
        while calls and now - calls[0] >= DAY:
            calls.popleft()

        wait = 0.0
        for limit, window in ((per_minute, MINUTE), (per_day, DAY)):
            # The call `limit` back must have left the window before another fits.
            if limit and len(calls) >= limit:
                wait = max(wait, calls[-limit] + window - now)
        if wait > 0:
            return wait
        calls.append(now)
        return 0.0

    def reset(self) -> None:
        """Forget every count (tests)."""
        self._calls.clear()


limiter = RateLimiter()


def _message(wait: float) -> str:
    if wait <= MINUTE:
        return "That was a lot at once. Give Bubbly a minute, then try again."
    return "You've reached today's limit for AI requests. Try again later."


def _check(bucket: str, user_id: str) -> float:
    wait = limiter.check(
        f"{bucket}:{user_id}",
        per_minute=settings.ai_rate_limit_per_minute,
        per_day=settings.ai_rate_limit_per_day,
    )
    if wait > 0:
        logger.warning("AI rate limit: user=%s bucket=%s wait=%.0fs", user_id, bucket, wait)
    return wait


def ai_call_allowed(bucket: str, user_id: str) -> bool:
    """Count one AI call; False when over. For routes that can answer without AI."""
    return _check(bucket, user_id) <= 0


def ai_rate_limit(bucket: str = "ai") -> Callable[..., Awaitable[None]]:
    """A route dependency that answers 429 with `Retry-After` once the user is over.

    `bucket` keeps budgets apart: home's picks load by themselves, so they must not
    use up the calls the user makes on purpose.

    `detail` is a plain string because the Next.js proxies show it as it is.
    """

    async def enforce(user_id: str = Depends(get_current_user_id)) -> None:
        wait = _check(bucket, user_id)
        if wait > 0:
            raise HTTPException(
                status_code=429,
                detail=_message(wait),
                headers={"Retry-After": str(math.ceil(wait))},
            )

    return enforce
