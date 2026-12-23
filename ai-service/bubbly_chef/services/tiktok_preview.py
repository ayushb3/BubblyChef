"""Caption and author for TikTok video ids, read from each video's page. No AI."""

from __future__ import annotations

import asyncio
import logging

import httpx

from bubbly_chef.models.recipe_import import ImportPreview
from bubbly_chef.services import recipe_url_ingestor

logger = logging.getLogger(__name__)

_MAX_CONCURRENT_FETCHES = 4
_MAX_CAPTION_CHARS = 200


def _text(value: object) -> str | None:
    """``value`` as stripped, encodable text, or None when it isn't any."""
    if not isinstance(value, str):
        return None
    # A lone surrogate in the page JSON would fail the whole response.
    return value.encode("utf-8", "replace").decode("utf-8").strip() or None


async def _preview(
    client: httpx.AsyncClient, slots: asyncio.Semaphore, video_id: str
) -> ImportPreview:
    try:
        async with slots:
            item = await recipe_url_ingestor.fetch_tiktok_item(
                client, f"https://www.tiktok.com/@/video/{video_id}"
            )
        caption = _text(item.get("desc"))
        author = item.get("author")
        return ImportPreview(
            video_id=video_id,
            caption=caption[:_MAX_CAPTION_CHARS] if caption else None,
            author=_text(author.get("uniqueId")) if isinstance(author, dict) else None,
        )
    except Exception as e:
        # Deleted or private videos are ordinary: type only, no page text.
        logger.info("TikTok preview unreadable: video=%s (%s)", video_id, type(e).__name__)
        return ImportPreview(video_id=video_id)


async def preview_videos(video_ids: list[str]) -> list[ImportPreview]:
    """One preview per distinct id, in first-seen order; never raises for a video."""
    slots = asyncio.Semaphore(_MAX_CONCURRENT_FETCHES)
    async with recipe_url_ingestor.tiktok_client() as client:
        return await asyncio.gather(
            *(_preview(client, slots, video_id) for video_id in dict.fromkeys(video_ids))
        )
