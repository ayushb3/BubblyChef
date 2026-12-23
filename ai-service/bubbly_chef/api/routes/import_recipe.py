"""POST /v1/import: import a recipe from a link, without the chat router.

Kitchen Answers PRD ("Import", "Backend changes"). This wraps the existing link
pipeline (``ingest_recipe_from_url``: recipe-scrapers, then AI over the HTML,
YouTube via Gemini video) and adds the canonical ``source_platform``. It does
not save: saving stays on the Next.js CRUD route (``POST /api/recipes``), which
already de-duplicates by ``source_url``, proxies the thumbnail and awards
bubbles.

POST /v1/import/preview names TikTok videos by id, with no AI call, so a list of
saved videos can be picked from.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, HTTPException

from bubbly_chef.api.auth import get_current_user_id
from bubbly_chef.api.rate_limit import ai_rate_limit
from bubbly_chef.domain.source_platform import classify_source_platform
from bubbly_chef.models.recipe_import import (
    ImportPreviewRequest,
    ImportPreviewResponse,
    ImportRequest,
    ImportResponse,
)
from bubbly_chef.services import recipe_url_ingestor, tiktok_preview
from bubbly_chef.services.recipe_import_errors import RecipeImportError

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1", tags=["import"])


@router.post(
    "/import",
    dependencies=[Depends(ai_rate_limit())],
    response_model=ImportResponse,
    summary="Extract a recipe from a link (share target, Shortcut, paste)",
    responses={
        200: {"description": "The extracted recipe (not saved) and its source platform"},
        401: {"description": "Missing or invalid JWT"},
        422: {"description": "Not an http(s) link, or no recipe found (detail.reason)"},
        500: {"description": "Import failed"},
    },
)
async def import_recipe(
    body: ImportRequest,
    user_id: str = Depends(get_current_user_id),
) -> ImportResponse:
    platform = classify_source_platform(body.url)
    logger.info("Import: user=%s platform=%s", user_id, platform)
    try:
        recipe = await recipe_url_ingestor.ingest_recipe_from_url(body.url)
    except RecipeImportError as e:
        # Already sanitized (issue #528); the client switches on `reason`.
        raise HTTPException(
            status_code=e.status_code,
            detail={"message": e.message, "reason": e.reason},
        ) from e
    except Exception as e:
        # Raw exception text can carry provider names or keys: log it, never send it.
        logger.error("Import failed for platform=%s: %s", platform, e, exc_info=True)
        raise HTTPException(
            status_code=500,
            detail={
                "message": "We couldn't import that link. Try again in a moment.",
                "reason": "fetch_failed",
            },
        ) from e

    # The link the user shared is what POST /api/recipes de-duplicates on.
    recipe.source_url = body.url
    return ImportResponse(recipe=recipe, source_url=body.url, source_platform=platform)


@router.post(
    "/import/preview",
    dependencies=[Depends(ai_rate_limit("import_preview"))],
    response_model=ImportPreviewResponse,
    summary="Name TikTok videos by id (caption and author, no AI)",
    responses={
        200: {"description": "One preview per id; nulls for a video that can't be read"},
        401: {"description": "Missing or invalid JWT"},
        422: {"description": "Not 1 to 10 numeric video ids"},
        429: {"description": "Too many previews"},
    },
)
async def preview_import(
    body: ImportPreviewRequest,
    user_id: str = Depends(get_current_user_id),
) -> ImportPreviewResponse:
    logger.info("Import preview: user=%s videos=%d", user_id, len(body.video_ids))
    return ImportPreviewResponse(previews=await tiktok_preview.preview_videos(body.video_ids))
