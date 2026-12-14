"""GET /v1/suggestions: the home answer card's picks (Kitchen Answers PRD, 2026-12-01).

A direct endpoint, so the home screen no longer round-trips through the chat
intent router. The route stays thin; everything lives in
`services/suggestions_service.py`. Contract: `docs/plans/2026-12-03-kitchen-answers-endpoints-api.md`.
"""

from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import APIRouter, Depends, HTTPException, Query

from bubbly_chef.api.auth import get_current_user_id
from bubbly_chef.api.deps import get_ai_manager
from bubbly_chef.api.rate_limit import ai_rate_limit
from bubbly_chef.models.suggestions import SuggestionsResponse
from bubbly_chef.repository.supabase_repo import get_repository
from bubbly_chef.services.suggestions_service import get_suggestions

router = APIRouter(prefix="/v1", tags=["suggestions"])


@router.get(
    "/suggestions",
    dependencies=[Depends(ai_rate_limit("suggestions"))],
    response_model=SuggestionsResponse,
    summary="Time-aware picks for the home answer card",
    responses={
        200: {"description": "Up to 3 picks, or state empty_pantry with none"},
        401: {"description": "Missing or invalid JWT"},
        422: {"description": "Unknown tz, or tz_offset_minutes / variant / use out of range"},
    },
)
async def suggestions(
    user_id: str = Depends(get_current_user_id),
    tz: str | None = Query(
        default=None,
        max_length=64,
        description=(
            "The client's IANA time zone (e.g. 'America/New_York', from "
            "`Intl.DateTimeFormat().resolvedOptions().timeZone`). Wins over "
            "tz_offset_minutes when both are sent."
        ),
    ),
    tz_offset_minutes: int = Query(
        default=0,
        ge=-720,
        le=840,
        description=(
            "Minutes to ADD to UTC to reach local time (UTC-5 -> -300): the "
            "NEGATION of JavaScript's getTimezoneOffset(). Used when tz is absent; "
            "defaults to UTC."
        ),
    ),
    variant: int = Query(
        default=0,
        ge=0,
        le=50,
        description="0 for the window's picks; 1, 2, ... for 'show me others'",
    ),
    use: str | None = Query(
        default=None,
        max_length=120,
        description=(
            "A pantry item's name (the rescue strip's 'Use this'): only picks that "
            "cook with it. An item no longer in usable stock gives no picks."
        ),
    ),
) -> SuggestionsResponse:
    zone = None
    if tz:
        try:
            zone = ZoneInfo(tz)
        except (ZoneInfoNotFoundError, ValueError) as e:
            raise HTTPException(status_code=422, detail=f"Unknown time zone: {tz}") from e
    repo = await get_repository()
    return await get_suggestions(
        user_id,
        repo=repo,
        ai_manager=get_ai_manager(),
        tz=zone,
        tz_offset_minutes=tz_offset_minutes,
        variant=variant,
        use=use,
    )
