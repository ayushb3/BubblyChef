"""Empty-card guard on every URL import path + TikTok oEmbed caption import."""

from unittest.mock import AsyncMock, MagicMock, patch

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
CAPTION = "Garlic noodles: 200g noodles, 4 cloves garlic, 2 tbsp butter. Boil, toss, eat."
OEMBED = {"title": CAPTION, "author_name": "chef", "thumbnail_url": "https://p16.example/t.jpg"}


def _manager(card: RecipeCard) -> MagicMock:
    m = MagicMock()
    m.complete = AsyncMock(return_value=card.model_copy(deep=True))
    return m


def _no_scrapers():
    return patch(f"{MOD}.scrape_me", side_effect=Exception("unsupported")), patch(
        f"{MOD}.scrape_html", side_effect=Exception("no schema")
    )


async def _run(url: str, manager: MagicMock, html: str | Exception = "<html></html>", oembed=None):
    s1, s2 = _no_scrapers()
    get = AsyncMock(side_effect=html) if isinstance(html, Exception) else AsyncMock(return_value=html)
    oe = AsyncMock(side_effect=oembed) if isinstance(oembed, Exception) else AsyncMock(return_value=oembed)
    with (
        s1,
        s2,
        patch(f"{MOD}.httpx_get", get),
        patch(f"{MOD}.fetch_tiktok_oembed", oe),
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
    card = await _run(TIKTOK, manager, oembed=OEMBED)
    assert card.title == "Garlic Noodles"
    assert card.thumbnail_url == "https://p16.example/t.jpg"
    assert card.source_url == TIKTOK
    assert card.source_type == "url"
    assert CAPTION in manager.complete.await_args.kwargs["prompt"]


@pytest.mark.asyncio
async def test_tiktok_caption_without_recipe_is_not_a_recipe() -> None:
    oembed = {**OEMBED, "title": "pov: you finally found the best dumpling spot in town #fyp"}
    with pytest.raises(RecipeImportError) as e:
        await _run(TIKTOK, _manager(LANDING), oembed=oembed)
    assert e.value.reason == "not_a_recipe"


@pytest.mark.asyncio
async def test_tiktok_oembed_failure_falls_through_and_guard_applies() -> None:
    with pytest.raises(RecipeImportError) as e:
        await _run(TIKTOK, _manager(LANDING), oembed=Exception("boom"))
    assert e.value.reason == "not_a_recipe"


@pytest.mark.asyncio
async def test_tiktok_short_link_uses_oembed() -> None:
    card = await _run("https://vm.tiktok.com/ZMabc/", _manager(FULL), oembed=OEMBED)
    assert card.thumbnail_url == "https://p16.example/t.jpg"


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


@pytest.mark.asyncio
async def test_tiktok_t_short_link_uses_oembed() -> None:
    card = await _run("https://www.tiktok.com/t/ZPNp5xUE9/", _manager(FULL), oembed=OEMBED)
    assert card.source_url == "https://www.tiktok.com/t/ZPNp5xUE9/"
    assert card.thumbnail_url == "https://p16.example/t.jpg"


@pytest.mark.asyncio
async def test_oembed_retries_on_redirect_resolved_url() -> None:
    """oEmbed rejects the /t/ form -> follow the redirect, retry on /@user/video/<id>."""
    import httpx

    from bubbly_chef.services.recipe_url_ingestor import fetch_tiktok_oembed

    short = "https://www.tiktok.com/t/ZPNp5xUE9/"
    canonical = "https://www.tiktok.com/@chef/video/123"

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/oembed":
            if request.url.params["url"] == canonical:
                return httpx.Response(200, json=OEMBED)
            return httpx.Response(400)
        if request.url.path.startswith("/t/"):
            return httpx.Response(301, headers={"location": canonical + "?is_from_webapp=1"})
        return httpx.Response(200, text="shell")

    real = httpx.AsyncClient
    transport = httpx.MockTransport(handler)
    with patch(
        f"{MOD}.httpx.AsyncClient",
        lambda **kw: real(transport=transport, **kw),
    ):
        data = await fetch_tiktok_oembed(short)
    assert data["title"] == CAPTION
