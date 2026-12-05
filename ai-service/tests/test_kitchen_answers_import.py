"""POST /v1/import and source_platform (Kitchen Answers PRD, "Import").

The link pipeline itself (``ingest_recipe_from_url``) has its own tests; here it
is faked so these check the endpoint's contract: it wraps that pipeline, names
the platform, passes typed errors through and never leaks raw exception text.
"""

from __future__ import annotations

from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient

from bubbly_chef.api.auth import get_current_user_id
from bubbly_chef.domain.source_platform import classify_source_platform
from bubbly_chef.main import create_app
from bubbly_chef.models.recipe import Ingredient, RecipeCard
from bubbly_chef.services.recipe_import_errors import not_a_recipe

INGEST = "bubbly_chef.services.recipe_url_ingestor.ingest_recipe_from_url"


# ── classify_source_platform ────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("url", "expected"),
    [
        ("https://www.tiktok.com/@chef/video/7312345678901234567", "tiktok"),
        ("https://vm.tiktok.com/ZMabc123/", "tiktok"),
        ("https://vt.tiktok.com/ZSxyz/", "tiktok"),
        ("https://www.instagram.com/reel/C1a2b3c4d5/?igsh=abc", "instagram"),
        ("https://instagram.com/p/C1a2b3c4d5/", "instagram"),
        ("https://instagr.am/p/C1a2b3/", "instagram"),
        ("https://youtube.com/shorts/dQw4w9WgXcQ", "youtube"),
        ("https://m.youtube.com/watch?v=dQw4w9WgXcQ", "youtube"),
        ("https://youtu.be/dQw4w9WgXcQ", "youtube"),
        ("https://WWW.TIKTOK.COM/@chef/video/1", "tiktok"),
        ("https://www.allrecipes.com/recipe/1/pasta/", "web"),
        ("https://cooking.nytimes.com/recipes/1", "web"),
        # Lookalikes are not the platform.
        ("https://nottiktok.com/video/1", "web"),
        ("https://tiktok.com.evil.example/video/1", "web"),
        ("https://myinstagram.com/p/1", "web"),
        # Not parseable as a link: web, never a crash.
        ("not a url", "web"),
        ("http://[::1", "web"),
    ],
)
def test_classify_source_platform(url: str, expected: str) -> None:
    assert classify_source_platform(url) == expected


# ── POST /v1/import ─────────────────────────────────────────────────────────


@pytest_asyncio.fixture
async def client():
    app = create_app()

    async def _user() -> str:
        return "user-import"

    app.dependency_overrides[get_current_user_id] = _user
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac


def _card(url: str | None = None) -> RecipeCard:
    return RecipeCard(
        title="Crispy Rice Salad",
        ingredients=[Ingredient(name="rice"), Ingredient(name="cucumber")],
        instructions=["Crisp the rice", "Toss"],
        source_type="url",
        source_url=url,
    )


@pytest.mark.asyncio
async def test_import_returns_recipe_and_platform(client, monkeypatch) -> None:
    link = "https://www.tiktok.com/@chef/video/7312345678901234567"
    fake = AsyncMock(return_value=_card())
    monkeypatch.setattr(INGEST, fake)

    resp = await client.post("/v1/import", json={"url": f"  {link}  "})

    assert resp.status_code == 200
    body = resp.json()
    assert body["source_platform"] == "tiktok"
    assert body["source_url"] == link
    assert body["recipe"]["title"] == "Crispy Rice Salad"
    # The shared link is the one saved, so the save route's de-duplication matches it.
    assert body["recipe"]["source_url"] == link
    # It wraps the existing pipeline, once, with the trimmed link.
    fake.assert_awaited_once_with(link)


@pytest.mark.asyncio
async def test_web_link_is_web(client, monkeypatch) -> None:
    monkeypatch.setattr(INGEST, AsyncMock(return_value=_card("https://example.com/r")))
    resp = await client.post("/v1/import", json={"url": "https://example.com/r"})
    assert resp.status_code == 200
    assert resp.json()["source_platform"] == "web"


@pytest.mark.asyncio
async def test_typed_import_error_passes_through(client, monkeypatch) -> None:
    monkeypatch.setattr(INGEST, AsyncMock(side_effect=not_a_recipe()))
    resp = await client.post("/v1/import", json={"url": "https://youtu.be/dQw4w9WgXcQ"})
    assert resp.status_code == 422
    assert resp.json()["detail"]["reason"] == "not_a_recipe"


@pytest.mark.asyncio
async def test_unexpected_error_is_sanitized(client, monkeypatch) -> None:
    secret = "gemini key=AIzaSECRET quota exceeded"
    monkeypatch.setattr(INGEST, AsyncMock(side_effect=RuntimeError(secret)))
    resp = await client.post("/v1/import", json={"url": "https://example.com/r"})
    assert resp.status_code == 500
    assert resp.json()["detail"]["reason"] == "fetch_failed"
    assert "SECRET" not in resp.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "payload",
    [
        {},
        {"url": ""},
        {"url": "ftp://example.com/r"},
        {"url": "javascript:alert(1)"},
        {"url": "just some words"},
        {"url": "https://example.com/r", "extra": 1},
    ],
)
async def test_bad_payload_is_422_and_never_fetches(client, monkeypatch, payload) -> None:
    fake = AsyncMock(return_value=_card())
    monkeypatch.setattr(INGEST, fake)
    resp = await client.post("/v1/import", json=payload)
    assert resp.status_code == 422
    fake.assert_not_awaited()


@pytest.mark.asyncio
async def test_requires_auth() -> None:
    app = create_app()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        resp = await ac.post("/v1/import", json={"url": "https://example.com/r"})
    assert resp.status_code == 401
