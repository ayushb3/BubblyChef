"""The taste profile: signals, traits, similarity, edits and the ranking term (PRD week 3)."""

from __future__ import annotations

import uuid
from datetime import UTC, date, datetime
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient

from bubbly_chef.ai.gemini import GeminiProvider
from bubbly_chef.ai.manager import ACCOUNT_FAILURE_KINDS, AIManager, NoProviderAvailableError
from bubbly_chef.ai.provider import ProviderUnavailableError
from bubbly_chef.api.auth import get_current_user_id
from bubbly_chef.domain.taste import (
    build_taste_profile,
    newest_feedback,
    recipe_signal,
    recipe_traits,
    similarity_scores,
)
from bubbly_chef.main import create_app
from bubbly_chef.models.pantry import FoodCategory, PantryItem, StorageLocation
from bubbly_chef.repository.taste_repo import StoredEmbedding
from bubbly_chef.services import suggestions_service, taste_service
from bubbly_chef.services.food_exclusions import FoodExclusions
from bubbly_chef.services.suggestions_ranking import (
    focus_on_item,
    rank_saved_recipes,
    why_for,
)

USER = "user-taste"
TODAY = date(2026, 12, 14)


def _uid(label: str) -> str:
    return str(uuid.uuid5(uuid.NAMESPACE_DNS, label))


def _recipe(label: str, ingredients: list[str] | None = None, **fields: Any) -> dict[str, Any]:
    return {
        "id": _uid(label),
        "title": label,
        "ingredients": [{"name": n, "quantity": 1, "unit": "count"} for n in ingredients or []],
        "tags": [],
        "source_type": "chat",
        "created_at": "2026-11-01T00:00:00+00:00",
        **fields,
    }


def _profile(recipes, signals=None, *, overrides=None, embeddings=None):
    signals = signals or {r["id"]: recipe_signal(r, imported=False) for r in recipes}
    return build_taste_profile(
        recipes, signals, overrides=overrides or {}, embeddings=embeddings or {}, today=TODAY
    )


# --- signals ---------------------------------------------------------------


def test_each_action_strengthens_the_signal() -> None:
    saved = recipe_signal({}, imported=False)
    assert saved < recipe_signal({}, imported=True)
    assert saved < recipe_signal({"times_cooked": 1}, imported=False)
    assert saved < recipe_signal({"is_favorite": True}, imported=False)
    assert saved < recipe_signal({}, imported=False, thumb="up")


def test_thumbs_down_outweighs_an_imported_favourite() -> None:
    assert recipe_signal({"is_favorite": True}, imported=True, thumb="down") < 0


def test_newest_answer_wins_and_the_halves_are_independent() -> None:
    rows = [
        {"recipe_id": "r", "thumb": "down", "would_make_again": None},
        {"recipe_id": "r", "thumb": "up", "would_make_again": True},
    ]
    assert newest_feedback(rows, {}) == ({"r": "down"}, {"r": True})


def test_a_meals_answer_counts_for_each_dish() -> None:
    rows = [{"recipe_id": None, "meal_id": "m", "thumb": "up", "would_make_again": None}]
    thumbs, _ = newest_feedback(rows, {"m": ["main", "side"]})
    assert thumbs == {"main": "up", "side": "up"}


# --- traits ----------------------------------------------------------------


def test_traits_skip_staples_common_items_courses_and_repeated_ingredients() -> None:
    recipe = _recipe(
        "Orange chicken",
        ["chicken breast", "salt", "garlic"],
        cuisine="Chinese",
        tags=["Chicken", "Dinner", "Poultry", "One_pan", "chinese"],
    )
    kinds = recipe_traits(recipe)
    assert ("cuisine", "chinese") in kinds
    assert {key for kind, key in kinds if kind == "style"} == {"one pan"}
    ingredients = {key for kind, key in kinds if kind == "ingredient"}
    assert ingredients and not ingredients & {"salt", "garlic"}


def test_one_recipe_is_not_a_taste() -> None:
    one = _profile([_recipe("a", cuisine="Thai")])
    two = _profile([_recipe("a", cuisine="Thai"), _recipe("b", cuisine="thai")])
    assert one.shown == []
    assert [(t.label, t.recipe_count) for t in two.shown] == [("Thai", 2)]


def test_disliked_recipes_do_not_show_as_likes() -> None:
    recipes = [_recipe("a", cuisine="Thai"), _recipe("b", cuisine="Thai")]
    assert _profile(recipes, {r["id"]: -3.0 for r in recipes}).shown == []


def test_remove_hides_a_trait_and_boost_puts_it_first() -> None:
    recipes = [_recipe(f"i{n}", cuisine="Italian") for n in range(3)] + [
        _recipe(f"t{n}", cuisine="Thai") for n in range(2)
    ]
    assert [t.label for t in _profile(recipes).shown] == ["Italian", "Thai"]
    edited = _profile(
        recipes, overrides={("cuisine", "italian"): "remove", ("cuisine", "thai"): "boost"}
    )
    assert [(t.label, t.boosted) for t in edited.shown] == [("Thai", True)]
    italian, thai = edited.scores[_uid("i0")], edited.scores[_uid("t0")]
    assert thai.score > italian.score
    assert italian.match is None


# --- similarity ------------------------------------------------------------


def test_similarity_prefers_neighbours_of_what_was_liked() -> None:
    scores = similarity_scores(
        {"liked": 4.0, "near": 0.1, "far": 0.1},
        {"liked": [1.0, 0.0], "near": [0.9, 0.1], "far": [0.0, 1.0]},
    )
    assert scores["near"] > scores["far"]
    assert all(0 <= s <= 1 for s in scores.values())


def test_similarity_steps_aside_without_likes_or_contrast() -> None:
    assert similarity_scores({"a": -1.0}, {"a": [1.0, 0.0]}) == {}
    assert similarity_scores({"a": 1.0, "b": 1.0}, {"a": [1.0, 0.0], "b": [1.0, 0.0]}) == {}


def test_a_dish_cooked_recently_rests_then_recovers() -> None:
    def score(cooked: str | None) -> float:
        recipe = _recipe("a", times_cooked=1, last_cooked_at=cooked)
        return _profile([recipe]).scores[_uid("a")].score

    assert score("2026-12-14T02:00:00Z") < score("2026-12-12T02:00:00Z")
    assert score("2026-12-12T02:00:00Z") < score("2026-12-01T02:00:00Z")
    assert score("2026-12-01T02:00:00Z") == score(None)


# --- ranking ---------------------------------------------------------------


def _item(name: str) -> PantryItem:
    return PantryItem(
        id=uuid.uuid4(),
        name=name,
        category=FoodCategory.OTHER,
        storage_location=StorageLocation.PANTRY,
        quantity=1.0,
        unit="item",
        quantity_base=1.0,
        unit_base="count",
        expiry_date=None,
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
    )


def _rank(recipes, pantry, profile):
    return rank_saved_recipes(
        recipes,
        pantry,
        window="dinner",
        exclusions=FoodExclusions(),
        expiry_priority="gentle",
        weight_pantry=0.4,
        weight_expiry=0.2,
        weight_taste=0.4,
        taste=profile.scores,
        today=TODAY,
    )


def test_taste_decides_between_equal_pantry_fits_and_says_why() -> None:
    recipes = [
        _recipe("Plain rice bowl", ["rice"]),
        _recipe("Thai rice", ["rice"], cuisine="Thai"),
        _recipe("Thai curry", ["curry paste"], cuisine="Thai", is_favorite=True),
    ]
    ranked = _rank(recipes, [_item("rice")], _profile(recipes))
    assert [c.title for c in ranked] == ["Thai rice", "Plain rice bowl"]
    assert why_for(ranked[0]) == "you like Thai"


def test_a_voted_down_dish_never_claims_you_like_it() -> None:
    recipes = [_recipe(n, ["rice"], cuisine="Thai") for n in ("a", "b", "c")]
    signals = {_uid("a"): -3.5, _uid("b"): 3.0, _uid("c"): 3.0}
    ranked = _rank(recipes, [_item("rice")], _profile(recipes, signals))
    assert ranked[-1].title == "a"
    assert ranked[-1].taste_match is None


@pytest.mark.parametrize(
    ("extra", "why"),
    [([], "you have everything for it"), (["curry paste"], "uses your rice")],
)
def test_use_keeps_taste_order_but_words_the_reason_around_the_item(
    extra: list[str], why: str
) -> None:
    recipes = [
        _recipe("Plain rice bowl", ["rice", *extra]),
        _recipe("Thai rice", ["rice", *extra], cuisine="Thai"),
        _recipe("Thai soup", ["stock"], cuisine="Thai", is_favorite=True),
    ]
    rice = _item("rice")
    ranked = _rank(recipes, [rice], _profile(recipes))
    assert why_for(ranked[0]) == "you like Thai"

    focused = focus_on_item(ranked, recipes, [rice])
    assert [c.title for c in focused] == ["Thai rice", "Plain rice bowl"]
    assert why_for(focused[0]) == why


def test_several_removed_traits_halve_a_recipes_pull_only_once(monkeypatch) -> None:
    pulls: dict[str, float] = {}

    def capture(signals: dict[str, float], embeddings: object) -> dict[str, float]:
        pulls.update(signals)
        return {}

    monkeypatch.setattr("bubbly_chef.domain.taste.similarity_scores", capture)
    names = ["rice noodle", "tofu", "basil"]
    recipes = [_recipe("removed", names), _recipe("boosted", names, cuisine="Thai")]
    removed = {("ingredient", n): "remove" for _, n in recipe_traits(recipes[0])}
    assert len(removed) == 3

    _profile(recipes[:1], {_uid("removed"): 4.0}, overrides=removed)
    assert pulls[_uid("removed")] == 2.0

    boosted = {key: "boost" for key in removed}
    _profile(recipes[1:], {_uid("boosted"): 4.0}, overrides=boosted)
    assert pulls[_uid("boosted")] == 8.0


@pytest.mark.asyncio
async def test_a_taste_edit_reorders_cached_use_picks(client, taste_repo, monkeypatch) -> None:
    recipes = [
        _recipe("Thai rice", ["rice"], cuisine="Thai"),
        _recipe("Thai soup", ["stock"], cuisine="Thai"),
        _recipe("French rice", ["rice"], cuisine="French"),
        _recipe("French soup", ["stock"], cuisine="French"),
    ]
    overrides = {("cuisine", "thai"): "boost"}
    taste_repo.get_overrides.side_effect = lambda _user: dict(overrides)
    service = "bubbly_chef.services.suggestions_service"
    monkeypatch.setattr(f"{service}.TasteRepository", lambda _client: taste_repo)
    monkeypatch.setattr(f"{service}.schedule_embedding", lambda *_args: None)
    repo = MagicMock(
        get_all_pantry_items=AsyncMock(return_value=[_item("rice")]),
        get_user_recipes=AsyncMock(return_value=recipes),
        get_profile=AsyncMock(return_value=None),
    )
    ai = MagicMock(complete=AsyncMock(side_effect=NoProviderAvailableError("down")))

    async def first_pick() -> str:
        card = await suggestions_service.get_suggestions(
            USER, repo=repo, ai_manager=ai, use="rice"
        )
        return card.picks[0].title

    suggestions_service.clear_suggestions_cache()
    try:
        assert await first_pick() == "Thai rice"
        overrides.clear()
        overrides[("cuisine", "french")] = "boost"
        assert await first_pick() == "Thai rice"  # fixed for the window

        res = await client.put(
            "/v1/taste/overrides", json={"kind": "cuisine", "key": "french", "action": "boost"}
        )
        assert res.status_code == 200
        assert await first_pick() == "French rice"
    finally:
        suggestions_service.clear_suggestions_cache()


# --- service: soft reads and background embeddings --------------------------


def _taste_repo(**overrides: Any) -> SimpleNamespace:
    reads: dict[str, Any] = {
        "get_feedback": AsyncMock(return_value=[]),
        "get_dishes_by_meal": AsyncMock(return_value={}),
        "get_overrides": AsyncMock(return_value={}),
        "get_embeddings": AsyncMock(return_value={}),
        "set_override": AsyncMock(),
        "save_embeddings": AsyncMock(),
    }
    return SimpleNamespace(**{**reads, **overrides})


@pytest.mark.asyncio
async def test_missing_tables_still_give_a_profile() -> None:
    broken = AsyncMock(side_effect=RuntimeError("no such table"))
    repo = _taste_repo(get_feedback=broken, get_overrides=broken, get_embeddings=broken)
    recipes = [_recipe("a", cuisine="Thai"), _recipe("b", cuisine="Thai")]
    taste = await taste_service.load_taste(USER, recipes, repo, today=TODAY)  # type: ignore[arg-type]
    assert [t.label for t in taste.profile.shown] == ["Thai"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("read", "embed_calls"),
    [
        (AsyncMock(side_effect=RuntimeError("no such table")), 0),
        (AsyncMock(return_value={}), 1),
    ],
    ids=["failed-read", "empty-table"],
)
async def test_embedding_runs_only_when_the_stored_vectors_were_read(
    read: AsyncMock, embed_calls: int
) -> None:
    repo = _taste_repo(get_embeddings=read)
    ai = MagicMock(embed=AsyncMock(return_value=[[0.1]]))
    recipes = [_recipe("a")]
    taste_service._embed_failed_at.pop(USER, None)
    taste = await taste_service.load_taste(USER, recipes, repo, today=TODAY)  # type: ignore[arg-type]
    taste_service.schedule_embedding(USER, recipes, taste.embeddings, repo, ai)  # type: ignore[arg-type]
    if task := taste_service._embed_tasks.get(USER):
        await task
    assert ai.embed.await_count == embed_calls


@pytest.mark.asyncio
async def test_only_new_or_edited_recipes_are_embedded() -> None:
    same, edited, new = _recipe("same"), _recipe("edited"), _recipe("new")
    stored = {
        same["id"]: StoredEmbedding(taste_service._hash(taste_service.embedding_text(same)), [1.0]),
        edited["id"]: StoredEmbedding("older text", [1.0]),
    }
    repo, ai = _taste_repo(), MagicMock(embed=AsyncMock(return_value=[[0.1], [0.2]]))
    count = await taste_service.embed_missing(USER, [same, edited, new], stored, repo, ai)  # type: ignore[arg-type]
    assert count == 2
    assert set(repo.save_embeddings.await_args.args[2]) == {edited["id"], new["id"]}


@pytest.mark.asyncio
async def test_a_failed_run_is_not_retried_on_the_next_load() -> None:
    ai = MagicMock(embed=AsyncMock(side_effect=NoProviderAvailableError("down", kind="network")))
    taste_service._embed_failed_at.pop(USER, None)
    try:
        for _ in range(2):
            taste_service.schedule_embedding(USER, [_recipe("a")], {}, _taste_repo(), ai)  # type: ignore[arg-type]
            if task := taste_service._embed_tasks.get(USER):
                await task
        assert ai.embed.await_count == 1
    finally:
        taste_service._embed_failed_at.pop(USER, None)


# --- providers -------------------------------------------------------------


def _gemini(handler) -> GeminiProvider:
    provider = GeminiProvider(api_key="k")
    provider._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return provider


@pytest.mark.asyncio
async def test_gemini_embeds_in_batches_of_100_in_order() -> None:
    sizes: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        import json

        texts = [r["content"]["parts"][0]["text"] for r in json.loads(request.content)["requests"]]
        sizes.append(len(texts))
        return httpx.Response(200, json={"embeddings": [{"values": [float(t), 0]} for t in texts]})

    vectors = await _gemini(handler).embed([str(i) for i in range(150)], model="m", dimensions=2)
    assert sizes == [100, 50]
    assert [v[0] for v in vectors] == [float(i) for i in range(150)]


@pytest.mark.asyncio
async def test_gemini_rejects_a_short_answer() -> None:
    provider = _gemini(lambda _r: httpx.Response(200, json={"embeddings": []}))
    with pytest.raises(ProviderUnavailableError):
        await provider.embed(["a"], model="m", dimensions=2)


@pytest.mark.asyncio
async def test_manager_tries_the_fallback_key_but_not_chat_only_providers() -> None:
    first = _gemini(lambda _r: httpx.Response(401, text="bad key"))
    second = _gemini(lambda _r: httpx.Response(200, json={"embeddings": [{"values": [1, 2]}]}))
    chat_only = MagicMock(supports_embeddings=False, embed=AsyncMock())
    manager = AIManager([chat_only, first])
    manager.add_provider(second, only_after_failure_kinds=ACCOUNT_FAILURE_KINDS)
    assert await manager.embed(["a"], model="m", dimensions=2) == [[1, 2]]
    chat_only.embed.assert_not_awaited()


# --- routes ----------------------------------------------------------------


@pytest.fixture
def taste_repo(monkeypatch) -> SimpleNamespace:
    repo = _taste_repo()
    recipes = [_recipe("a", cuisine="Thai"), _recipe("b", cuisine="Thai")]
    main_repo = MagicMock(get_user_recipes=AsyncMock(return_value=recipes))
    route = "bubbly_chef.api.routes.taste"
    monkeypatch.setattr(f"{route}.get_repository", AsyncMock(return_value=main_repo))
    monkeypatch.setattr(f"{route}.get_taste_repository", AsyncMock(return_value=repo))
    return repo


@pytest_asyncio.fixture
async def client():
    app = create_app()
    app.dependency_overrides[get_current_user_id] = lambda: USER
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
        yield c


@pytest.mark.asyncio
async def test_read_taste_lists_likes_and_removed(client, taste_repo) -> None:
    taste_repo.get_overrides.return_value = {("cuisine", "french"): "remove"}
    body = (await client.get("/v1/taste")).json()
    assert body["state"] == "ok"
    assert body["likes"] == [
        {"kind": "cuisine", "key": "thai", "label": "Thai", "recipe_count": 2, "boosted": False}
    ]
    assert [t["label"] for t in body["removed"]] == ["French"]


@pytest.mark.asyncio
async def test_edit_stores_the_override_and_drops_only_this_users_picks(client, taste_repo) -> None:
    suggestions_service.clear_suggestions_cache()
    for user in (USER, "someone-else"):
        for use in ("", "rice"):
            suggestions_service._cache_put((user, "dinner", "2026-12-14", 0, use), MagicMock())
    try:
        res = await client.put(
            "/v1/taste/overrides", json={"kind": "cuisine", "key": "thai", "action": "remove"}
        )
        assert res.status_code == 200
        taste_repo.set_override.assert_awaited_once_with(USER, "cuisine", "thai", "remove")
        assert [key[0] for key in suggestions_service._cache] == ["someone-else"] * 2
    finally:
        suggestions_service.clear_suggestions_cache()


@pytest.mark.asyncio
async def test_clear_removes_the_override_and_bad_kinds_are_rejected(client, taste_repo) -> None:
    url = "/v1/taste/overrides"
    await client.put(url, json={"kind": "cuisine", "key": "thai", "action": "clear"})
    taste_repo.set_override.assert_awaited_once_with(USER, "cuisine", "thai", None)
    res = await client.put(url, json={"kind": "mood", "key": "cosy", "action": "boost"})
    assert res.status_code == 422
