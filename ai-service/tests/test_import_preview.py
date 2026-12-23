"""POST /v1/import/preview: captions for TikTok video ids, with no AI call (issue #959).

The network is faked with an ``httpx.MockTransport``; all page data is made up.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import AsyncIterator, Callable
from typing import Any

import httpx
import pytest
import pytest_asyncio

from bubbly_chef.api.auth import get_current_user_id
from bubbly_chef.api.rate_limit import limiter
from bubbly_chef.config import settings
from bubbly_chef.main import create_app
from bubbly_chef.services import recipe_url_ingestor

PREVIEW = "/v1/import/preview"
_REAL_CLIENT = httpx.AsyncClient


def _page(item: Any) -> str:
    data = {"__DEFAULT_SCOPE__": {"webapp.video-detail": {"itemInfo": {"itemStruct": item}}}}
    return (
        '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">'
        f"{json.dumps(data)}</script>"
    )


def _item(caption: Any = "Made-up noodles", author: Any = "test_chef") -> dict[str, Any]:
    return {
        "desc": caption,
        "author": {"uniqueId": author},
        "video": {
            "subtitleInfos": [
                {"LanguageCodeName": "eng-US", "Url": "https://subs.example.com/a.vtt"}
            ]
        },
    }


class FakeTikTok:
    """Answers each video id with its page; unknown ids get a page with no data."""

    def __init__(self) -> None:
        self.pages: dict[str, str | int | Exception] = {}
        self.requested: list[str] = []
        self.active = 0
        self.peak = 0

    async def handle(self, request: httpx.Request) -> httpx.Response:
        self.requested.append(str(request.url))
        self.active += 1
        self.peak = max(self.peak, self.active)
        await asyncio.sleep(0.01)
        self.active -= 1
        page = self.pages.get(request.url.path.rsplit("/", 1)[-1], "<html>gone</html>")
        if isinstance(page, Exception):
            raise page
        if isinstance(page, int):
            return httpx.Response(page)
        return httpx.Response(200, text=page)


@pytest.fixture
def tiktok(monkeypatch: pytest.MonkeyPatch) -> FakeTikTok:
    fake = FakeTikTok()
    make: Callable[[], httpx.AsyncClient] = lambda: _REAL_CLIENT(  # noqa: E731
        transport=httpx.MockTransport(fake.handle), follow_redirects=True
    )
    monkeypatch.setattr(recipe_url_ingestor, "tiktok_client", make)

    def no_ai() -> Any:
        raise AssertionError("a preview must not use the AI manager")

    monkeypatch.setattr(recipe_url_ingestor, "get_ai_manager", no_ai)
    monkeypatch.setattr("bubbly_chef.api.deps.get_ai_manager", no_ai)
    return fake


@pytest_asyncio.fixture
async def client() -> AsyncIterator[httpx.AsyncClient]:
    limiter.reset()
    app = create_app()

    async def _user() -> str:
        return "user-preview"

    app.dependency_overrides[get_current_user_id] = _user
    async with _REAL_CLIENT(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as ac:
        yield ac
    limiter.reset()


async def _previews(client: httpx.AsyncClient, ids: list[str]) -> list[dict[str, Any]]:
    resp = await client.post(PREVIEW, json={"video_ids": ids})
    assert resp.status_code == 200, resp.text
    return resp.json()["previews"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "payload",
    [
        {},
        {"video_ids": []},
        {"video_ids": [str(10000 + i) for i in range(11)]},
        {"video_ids": ["1234"]},
        {"video_ids": ["1" * 26]},
        {"video_ids": ["12345a"]},
        {"video_ids": ["12345\n"]},
        {"video_ids": [" 12345"]},
        {"video_ids": ["١٢٣٤٥"]},  # Arabic-Indic digits
        {"video_ids": [1234567]},
        {"video_ids": ["https://evil.example/v/1"]},
        {"video_ids": "12345"},
        {"video_ids": ["12345"], "url": "https://evil.example"},
    ],
)
async def test_bad_payload_is_422_and_never_fetches(client, tiktok, payload) -> None:
    resp = await client.post(PREVIEW, json=payload)
    assert resp.status_code == 422
    assert tiktok.requested == []


@pytest.mark.asyncio
async def test_length_and_count_bounds_are_accepted(client, tiktok) -> None:
    ids = ["1" * 5, "2" * 25, *[str(30000 + i) for i in range(8)]]
    assert [p["video_id"] for p in await _previews(client, ids)] == ids


@pytest.mark.asyncio
async def test_order_kept_duplicates_collapsed_and_url_built_here(client, tiktok) -> None:
    tiktok.pages = {
        "222222": _page(_item("  Second  ", "b")),
        "111111": _page(_item("First", "a")),
    }
    previews = await _previews(client, ["222222", "111111", "222222"])
    assert previews == [
        {"video_id": "222222", "caption": "Second", "author": "b"},
        {"video_id": "111111", "caption": "First", "author": "a"},
    ]
    # One page each, no subtitle download.
    assert sorted(tiktok.requested) == [
        "https://www.tiktok.com/@/video/111111",
        "https://www.tiktok.com/@/video/222222",
    ]


@pytest.mark.asyncio
async def test_unreadable_videos_are_nulls_and_logged_quietly(client, tiktok, caplog) -> None:
    secret = "a caption nobody should log"
    tiktok.pages = {
        "100001": _page(_item(secret)),
        "100002": 404,
        "100003": httpx.ConnectTimeout("slow"),
        "100004": '<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">{not json</script>',
        "100005": _page("not an object"),
        # 100006 is a deleted video: a page with no itemStruct.
    }
    ids = [f"10000{i}" for i in range(1, 7)]
    with caplog.at_level(logging.INFO, logger="bubbly_chef"):
        previews = await _previews(client, ids)

    assert previews[0]["caption"] == secret
    assert previews[1:] == [{"video_id": i, "caption": None, "author": None} for i in ids[1:]]
    assert secret not in caplog.text
    assert "TikTok preview unreadable" in caplog.text
    ours = [r.getMessage() for r in caplog.records if r.name.startswith("bubbly_chef")]
    assert not [m for m in ours if any(i in m for i in ids)]
    assert "Traceback" not in caplog.text
    assert not [r for r in caplog.records if r.exc_info]


@pytest.mark.asyncio
async def test_missing_and_odd_fields(client, tiktok) -> None:
    tiktok.pages = {
        "200001": _page({}),
        "200002": _page({"desc": 7, "author": "a string"}),
        "200003": _page({"desc": "   ", "author": {"uniqueId": ["x"]}}),
        "200004": _page({"desc": "Soup", "author": None}),
        "200005": _page(_item("broken \ud800 emoji", "c")),
    }
    previews = await _previews(client, list(tiktok.pages))
    assert [(p["caption"], p["author"]) for p in previews] == [
        (None, None),
        (None, None),
        (None, None),
        ("Soup", None),
        ("broken ? emoji", "c"),
    ]


@pytest.mark.asyncio
async def test_caption_is_stripped_then_cut_to_200(client, tiktok) -> None:
    tiktok.pages = {"300001": _page(_item("   " + "x" * 500))}
    assert (await _previews(client, ["300001"]))[0]["caption"] == "x" * 200


@pytest.mark.asyncio
async def test_at_most_four_fetches_at_a_time(client, tiktok) -> None:
    await _previews(client, [str(40000 + i) for i in range(10)])
    assert len(tiktok.requested) == 10
    assert tiktok.peak == 4


@pytest.mark.asyncio
async def test_has_its_own_rate_limit_bucket(client, tiktok, monkeypatch) -> None:
    monkeypatch.setattr(settings, "ai_rate_limit_per_minute", 1)
    await _previews(client, ["12345"])
    refused = await client.post(PREVIEW, json={"video_ids": ["12345"]})
    assert refused.status_code == 429
    # The calls that import are untouched.
    assert limiter.check("ai:user-preview", 1, 0) == 0


@pytest.mark.asyncio
async def test_requires_auth() -> None:
    app = create_app()
    async with _REAL_CLIENT(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as ac:
        resp = await ac.post(PREVIEW, json={"video_ids": ["12345"]})
    assert resp.status_code == 401
