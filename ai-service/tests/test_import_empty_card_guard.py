"""Empty-card guard on every URL import path + TikTok caption import; social links never invent."""

from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest

from bubbly_chef.models.recipe import Ingredient, RecipeCard
from bubbly_chef.services.recipe_import_errors import RecipeImportError
from bubbly_chef.services.recipe_url_ingestor import ingest_recipe_from_url

MOD = "bubbly_chef.services.recipe_url_ingestor"
TIKTOK = "https://www.tiktok.com/@chef/video/123"
LANDING = RecipeCard(
    title="Recipe Extraction",
    description="The provided HTML content is a TikTok landing page.",
)
FULL = RecipeCard(
    title="Garlic Noodles",
    ingredients=[Ingredient(name="noodles"), Ingredient(name="garlic")],
    instructions=["Boil noodles", "Toss with garlic butter"],
)
CAPTION = "How to make Mac N cheese for this Holiday season, the annual Mac n cheese video"
TRANSCRIPT = "One pound of cavatelli pasta. Boil for about eight minutes. Add cheese."
INFO = {"caption": CAPTION, "cover": "https://p16.example/t.jpg", "transcript": TRANSCRIPT}


def _manager(card: RecipeCard) -> MagicMock:
    m = MagicMock()
    m.complete = AsyncMock(return_value=card.model_copy(deep=True))
    return m


def _no_scrapers():
    return patch(f"{MOD}.scrape_me", side_effect=Exception("unsupported")), patch(
        f"{MOD}.scrape_html", side_effect=Exception("no schema")
    )


async def _run(url: str, manager: MagicMock, html: str | Exception = "<html></html>", info=None):
    s1, s2 = _no_scrapers()
    get = AsyncMock(side_effect=html) if isinstance(html, Exception) else AsyncMock(return_value=html)
    vid = AsyncMock(side_effect=info) if isinstance(info, Exception) else AsyncMock(return_value=info)
    with (
        s1,
        s2,
        patch(f"{MOD}.httpx_get", get),
        patch(f"{MOD}.fetch_tiktok_video", vid),
        patch(f"{MOD}.get_ai_manager", return_value=manager),
    ):
        return await ingest_recipe_from_url(url)


@pytest.mark.asyncio
async def test_empty_ai_card_from_html_is_not_a_recipe() -> None:
    with pytest.raises(RecipeImportError) as e:
        await _run("https://example.com/page", _manager(LANDING))
    assert e.value.reason == "not_a_recipe"
    assert e.value.status_code == 422


@pytest.mark.asyncio
async def test_empty_ai_card_without_fetch_is_not_a_recipe() -> None:
    with pytest.raises(RecipeImportError) as e:
        await _run("https://example.com/page", _manager(LANDING), html=Exception("blocked"))
    assert e.value.reason == "not_a_recipe"


@pytest.mark.asyncio
async def test_empty_scraper_card_falls_through_to_ai() -> None:
    scraper = MagicMock()
    scraper.title.return_value = "Landing"
    scraper.ingredients.return_value = []
    scraper.instructions_list.return_value = []
    with (
        patch(f"{MOD}.scrape_me", return_value=scraper),
        patch(f"{MOD}.httpx_get", AsyncMock(return_value="<html/>")),
        patch(f"{MOD}.scrape_html", side_effect=Exception("no schema")),
        patch(f"{MOD}.get_ai_manager", return_value=_manager(FULL)),
    ):
        card = await ingest_recipe_from_url("https://example.com/r")
    assert card.title == "Garlic Noodles"


@pytest.mark.asyncio
async def test_tiktok_caption_with_recipe_yields_card_with_thumbnail() -> None:
    manager = _manager(FULL)
    card = await _run(TIKTOK, manager, info=INFO)
    assert card.title == "Garlic Noodles"
    assert card.thumbnail_url == "https://p16.example/t.jpg"
    assert card.source_url == TIKTOK
    assert card.source_type == "url"
    prompt = manager.complete.await_args.kwargs["prompt"]
    assert CAPTION in prompt and "Transcript:" in prompt and "cavatelli" in prompt


@pytest.mark.asyncio
async def test_tiktok_caption_without_recipe_is_not_a_recipe() -> None:
    info = {
        **INFO,
        "caption": "pov: you found the best dumpling spot in town #fyp",
        "transcript": "",
    }
    with pytest.raises(RecipeImportError) as e:
        await _run(TIKTOK, _manager(LANDING), info=info)
    assert e.value.reason == "not_a_recipe"


@pytest.mark.asyncio
async def test_tiktok_page_failure_is_video_unavailable_without_ai() -> None:
    manager = _manager(FULL)
    with pytest.raises(RecipeImportError) as e:
        await _run(TIKTOK, manager, info=Exception("boom"))
    assert e.value.reason == "video_unavailable"
    assert e.value.status_code == 422
    manager.complete.assert_not_awaited()


@pytest.mark.asyncio
async def test_tiktok_short_link_uses_page() -> None:
    card = await _run("https://vm.tiktok.com/ZMabc/", _manager(FULL), info=INFO)
    assert card.thumbnail_url == "https://p16.example/t.jpg"




@pytest.mark.asyncio
async def test_tiktok_t_short_link_is_read() -> None:
    card = await _run("https://www.tiktok.com/t/ZPNp5xUE9/", _manager(FULL), info=INFO)
    assert card.source_url == "https://www.tiktok.com/t/ZPNp5xUE9/"
    assert card.thumbnail_url == "https://p16.example/t.jpg"


@pytest.mark.asyncio
async def test_tiktok_transcript_alone_is_enough_when_caption_short() -> None:
    info = {**INFO, "caption": "mac n cheese"}
    card = await _run(TIKTOK, _manager(FULL), info=info)
    assert card.title == "Garlic Noodles"


@pytest.mark.asyncio
async def test_tiktok_short_caption_and_no_transcript_is_not_a_recipe_without_ai() -> None:
    info = {**INFO, "caption": "yum", "transcript": ""}
    manager = _manager(FULL)
    with pytest.raises(RecipeImportError) as e:
        await _run(TIKTOK, manager, info=info)
    assert e.value.reason == "not_a_recipe"
    assert e.value.status_code == 422
    manager.complete.assert_not_awaited()


@pytest.mark.parametrize(
    "url",
    [
        "https://www.instagram.com/reel/C1a2b3c4d5/",
        "https://instagr.am/p/C1a2b3/",
    ],
)
@pytest.mark.parametrize(
    "failure",
    [
        Exception("blocked"),
        httpx.HTTPStatusError(
            "403",
            request=httpx.Request("GET", "https://www.instagram.com/"),
            response=httpx.Response(403),
        ),
    ],
    ids=["network", "http-403"],
)
@pytest.mark.asyncio
async def test_unfetchable_instagram_is_fetch_failed_without_ai(
    url: str, failure: Exception
) -> None:
    manager = _manager(FULL)
    with pytest.raises(RecipeImportError) as e:
        await _run(url, manager, html=failure)
    assert e.value.reason == "fetch_failed"
    assert e.value.status_code == 422
    manager.complete.assert_not_awaited()


@pytest.mark.asyncio
async def test_fetched_instagram_page_still_goes_to_ai() -> None:
    manager = _manager(FULL)
    card = await _run("https://www.instagram.com/p/C1a2b3/", manager, html="<html>post</html>")
    assert card.title == "Garlic Noodles"
    assert "<html>post</html>" in manager.complete.await_args.kwargs["prompt"]


@pytest.mark.asyncio
async def test_unfetchable_ordinary_site_keeps_no_fetch_fallback() -> None:
    manager = _manager(FULL)
    card = await _run("https://example.com/page", manager, html=Exception("blocked"))
    assert card.title == "Garlic Noodles"
    assert "training knowledge" in manager.complete.await_args.kwargs["prompt"]


@pytest.mark.parametrize(
    "url,expected",
    [
        ("https://www.tiktok.com/@a/video/1", True),
        ("https://vt.tiktok.com/abc", True),
        ("https://www.tiktok.com/t/ZPNp5xUE9/", True),
        ("https://nottiktok.com/x", False),
        ("https://tiktok.com.evil.example/x", False),
    ],
)
def test_is_tiktok_url(url: str, expected: bool) -> None:
    from bubbly_chef.services.recipe_url_ingestor import is_tiktok_url

    assert is_tiktok_url(url) is expected


def test_parse_webvtt_strips_headers_and_timings() -> None:
    from bubbly_chef.services.recipe_url_ingestor import parse_webvtt

    vtt = ("WEBVTT\n\n1\n00:00:00.000 --> 00:00:02.000\nOne pound of pasta.\n\n2\n00:00:02.000 --> 00:00:04.000\nBoil it.\n")
    assert parse_webvtt(vtt) == "One pound of pasta. Boil it."


@pytest.mark.asyncio
async def test_fetch_tiktok_video_parses_page_json_and_subtitles() -> None:
    import json

    from bubbly_chef.services.recipe_url_ingestor import fetch_tiktok_video

    canonical = "https://www.tiktok.com/@chef/video/123"
    payload = {
        "__DEFAULT_SCOPE__": {
            "webapp.video-detail": {
                "itemInfo": {
                    "itemStruct": {
                        "desc": CAPTION,
                        "video": {
                            "cover": "https://p16.example/c.jpg",
                            "subtitleInfos": [
                                {"LanguageCodeName": "fra-FR", "Url": "https://cdn.example/fr.vtt"},
                                {"LanguageCodeName": "eng-US", "Url": "https://cdn.example/en.vtt"},
                            ],
                        },
                    }
                }
            }
        }
    }
    html = (
        '<html><script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">'
        + json.dumps(payload)
        + "</script></html>"
    )

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path.startswith("/t/"):
            return httpx.Response(301, headers={"location": canonical})
        if request.url.host == "cdn.example":
            assert request.url.path == "/en.vtt"
            assert request.headers["referer"] == "https://www.tiktok.com/"
            return httpx.Response(
                200, text="WEBVTT\n\n1\n00:00:00.000 --> 00:00:02.000\nBoil the pasta.\n"
            )
        return httpx.Response(200, text=html)

    real = httpx.AsyncClient
    transport = httpx.MockTransport(handler)
    with patch(f"{MOD}.httpx.AsyncClient", lambda **kw: real(transport=transport, **kw)):
        data = await fetch_tiktok_video("https://www.tiktok.com/t/ZPNp5xUE9/")
    assert data == {
        "caption": CAPTION,
        "cover": "https://p16.example/c.jpg",
        "transcript": "Boil the pasta.",
    }


@pytest.mark.asyncio
async def test_fetch_tiktok_video_without_page_data_raises() -> None:
    from bubbly_chef.services.recipe_url_ingestor import fetch_tiktok_video

    real = httpx.AsyncClient
    transport = httpx.MockTransport(lambda r: httpx.Response(200, text="<html>blocked</html>"))
    with patch(f"{MOD}.httpx.AsyncClient", lambda **kw: real(transport=transport, **kw)):
        with pytest.raises(ValueError):
            await fetch_tiktok_video(TIKTOK)
