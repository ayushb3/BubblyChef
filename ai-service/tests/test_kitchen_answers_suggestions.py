"""GET /v1/suggestions, the home answer card (Kitchen Answers PRD, 2026-12-01).

Covers the meal windows (including the late snack past midnight), the empty
pantry, allergies and dislikes as hard filters, the 2-of-3 rule (at most one
generated pick, labelled), the per-window cache and "show me others", and a
guest with no profile row. The AI is always mocked.
"""

from __future__ import annotations

import uuid
from datetime import UTC, date, datetime, time, timedelta
from unittest.mock import AsyncMock, MagicMock
from zoneinfo import ZoneInfo

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient

from bubbly_chef.ai.manager import NoProviderAvailableError
from bubbly_chef.api.auth import get_current_user_id
from bubbly_chef.domain.meal_window import fits_window, meal_window_at
from bubbly_chef.main import create_app
from bubbly_chef.models.pantry import FoodCategory, PantryItem, StorageLocation
from bubbly_chef.models.suggestions import GeneratedIdea
from bubbly_chef.services import suggestions_service
from bubbly_chef.services.food_exclusions import FoodExclusions
from bubbly_chef.services.suggestions_ranking import focus_on_item, rank_saved_recipes, why_for

USER = "user-suggestions"
GUEST = "guest-anon-user"
_ROUTE = "bubbly_chef.api.routes.suggestions"

_WINDOWS = {
    "breakfast_start": time(5, 0),
    "lunch_start": time(10, 30),
    "dinner_start": time(15, 0),
    "late_snack_start": time(21, 30),
}


@pytest.fixture(autouse=True)
def _clear_cache():
    suggestions_service.clear_suggestions_cache()
    yield
    suggestions_service.clear_suggestions_cache()


def _uid(label: str) -> str:
    return str(uuid.uuid5(uuid.NAMESPACE_DNS, label))


def _item(name: str, *, expiry_days: int | None = None, quantity: float = 1.0) -> PantryItem:
    expiry = (date.today() + timedelta(days=expiry_days)) if expiry_days is not None else None
    return PantryItem(
        id=uuid.uuid4(),
        name=name,
        category=FoodCategory.OTHER,
        storage_location=StorageLocation.PANTRY,
        quantity=quantity,
        unit="item",
        quantity_base=quantity,
        unit_base="count",
        expiry_date=expiry,
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
    )


def _recipe(
    label: str,
    title: str,
    ingredients: list[str],
    *,
    meal_type: str | None = None,
    source_type: str = "chat",
    source_url: str | None = None,
    created_at: str = "2026-11-01T00:00:00+00:00",
) -> dict:
    return {
        "id": _uid(label),
        "title": title,
        "ingredients": [{"name": n, "quantity": 1, "unit": "count"} for n in ingredients],
        "meal_type": meal_type,
        "source_type": source_type,
        "source_url": source_url,
        "total_time_minutes": 20,
        "created_at": created_at,
    }


def _rank(recipes, pantry, *, window="dinner", exclusions=FoodExclusions(), priority="gentle"):
    return rank_saved_recipes(
        recipes,
        pantry,
        window=window,
        exclusions=exclusions,
        expiry_priority=priority,
        weight_pantry=0.6,
        weight_expiry=0.4,
    )


# ---------------------------------------------------------------------------
# Meal windows
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("clock", "window", "day_offset"),
    [
        (time(4, 59), "late_snack", -1),
        (time(5, 0), "breakfast", 0),
        (time(10, 29), "breakfast", 0),
        (time(10, 30), "lunch", 0),
        (time(14, 59), "lunch", 0),
        (time(15, 0), "dinner", 0),
        (time(21, 29), "dinner", 0),
        (time(21, 30), "late_snack", 0),
        (time(0, 15), "late_snack", -1),
    ],
)
def test_window_boundaries(clock: time, window: str, day_offset: int) -> None:
    day = date(2026, 12, 5)
    got_window, got_date = meal_window_at(datetime.combine(day, clock), **_WINDOWS)
    assert got_window == window
    assert got_date == day + timedelta(days=day_offset)


def test_window_starts_must_be_ordered() -> None:
    with pytest.raises(ValueError):
        meal_window_at(
            datetime(2026, 12, 5, 12),
            breakfast_start=time(11),
            lunch_start=time(10),
            dinner_start=time(15),
            late_snack_start=time(21),
        )


def test_untagged_recipes_fit_every_window_and_tags_filter() -> None:
    assert all(fits_window(None, w) for w in ("breakfast", "lunch", "dinner", "late_snack"))
    assert fits_window("Breakfast", "breakfast")
    assert not fits_window("breakfast", "late_snack")
    assert not fits_window("dinner", "breakfast")
    assert fits_window("lunch", "dinner")


def test_window_filters_tagged_recipes_out_of_ranking() -> None:
    pantry = [_item("eggs"), _item("bread")]
    recipes = [
        _recipe("toast", "French toast", ["eggs", "bread"], meal_type="breakfast"),
        _recipe("frittata", "Frittata", ["eggs"]),
    ]
    assert [c.title for c in _rank(recipes, pantry, window="late_snack")] == ["Frittata"]
    assert {c.title for c in _rank(recipes, pantry, window="breakfast")} == {
        "French toast",
        "Frittata",
    }


# ---------------------------------------------------------------------------
# Ranking: pantry fit, expiry, hard constraints
# ---------------------------------------------------------------------------


def test_expiring_item_lifts_a_recipe_and_names_it_in_why() -> None:
    pantry = [_item("spinach", expiry_days=1), _item("rice"), _item("chicken")]
    recipes = [
        _recipe("rice", "Chicken rice", ["chicken", "rice"]),
        _recipe("pasta", "Spinach pasta", ["spinach", "pasta"]),
    ]
    ranked = _rank(recipes, pantry)
    # Chicken rice: fit 1.0 -> 0.6. Spinach pasta: fit 0.5 + urgent -> 0.3 + 0.4 = 0.7.
    assert ranked[0].title == "Spinach pasta"
    assert why_for(ranked[0]) == "uses your spinach"
    assert why_for(ranked[1]) == "you have everything for it"


def test_expiry_priority_off_removes_the_expiry_term() -> None:
    pantry = [_item("spinach", expiry_days=1), _item("rice"), _item("chicken")]
    recipes = [
        _recipe("rice", "Chicken rice", ["chicken", "rice"]),
        _recipe("pasta", "Spinach pasta", ["spinach", "pasta"]),
    ]
    ranked = _rank(recipes, pantry, priority="off")
    assert ranked[0].title == "Chicken rice"
    assert ranked[1].expiring == []


def test_recipe_using_nothing_on_hand_is_not_a_pick() -> None:
    ranked = _rank([_recipe("beef", "Beef stew", ["beef", "carrot"])], [_item("rice")])
    assert ranked == []


def test_assumed_staples_alone_do_not_make_a_pick() -> None:
    """Salt and oil are presumed on hand, not "in the pantry" (PR #927 review)."""
    recipes = [_recipe("gb", "Garlic bread", ["bread", "butter", "garlic", "salt", "olive oil"])]
    assert _rank(recipes, [_item("spinach")]) == []


def test_staples_count_on_neither_side_of_pantry_fit() -> None:
    ranked = _rank([_recipe("eggs", "Salted eggs", ["eggs", "salt"])], [_item("eggs")])
    assert len(ranked) == 1
    assert ranked[0].uses == ["eggs"]
    assert ranked[0].missing_count == 0
    assert why_for(ranked[0]) == "you have everything for it"


def test_shortfall_is_not_everything_you_need() -> None:
    pantry = [_item("rice", quantity=1)]
    recipe = _recipe("big", "Big rice", ["rice"])
    recipe["ingredients"] = [{"name": "rice", "quantity": 50, "unit": "count"}]
    ranked = _rank([recipe], pantry)
    assert ranked[0].missing_count == 1
    assert why_for(ranked[0]) == "uses your rice"


def test_expiry_counts_from_the_clients_date() -> None:
    """An item expiring in 5 days server-side is 3 days out for a client 2 days ahead."""
    pantry = [_item("spinach", expiry_days=5)]
    recipes = [_recipe("sp", "Spinach salad", ["spinach"])]
    server_day = _rank(recipes, pantry)[0].score
    client_day = rank_saved_recipes(
        recipes,
        pantry,
        window="dinner",
        exclusions=FoodExclusions(),
        expiry_priority="gentle",
        weight_pantry=0.6,
        weight_expiry=0.4,
        today=date.today() + timedelta(days=2),
    )[0].score
    assert client_day > server_day


def test_allergen_recipes_are_filtered_before_scoring() -> None:
    pantry = [_item("peanut butter", expiry_days=1), _item("noodles"), _item("rice")]
    recipes = [
        _recipe("pnoodle", "Peanut noodles", ["noodles", "peanut butter"]),
        _recipe("satay", "Satay rice", ["rice", "peanuts"]),
        _recipe("plain", "Fried rice", ["rice"]),
    ]
    ranked = _rank(recipes, pantry, exclusions=FoodExclusions(allergies=("peanut",)))
    assert [c.title for c in ranked] == ["Fried rice"]


def test_broad_allergy_group_filters_by_ingredient() -> None:
    pantry = [_item("milk"), _item("oats")]
    recipes = [
        _recipe("porridge", "Porridge", ["oats", "milk"]),
        _recipe("overnight", "Overnight oats", ["oats", "water"]),
    ]
    ranked = _rank(recipes, pantry, exclusions=FoodExclusions(allergies=("dairy",)))
    assert [c.title for c in ranked] == ["Overnight oats"]


def test_dislikes_are_filtered_before_scoring() -> None:
    pantry = [_item("cilantro"), _item("rice")]
    recipes = [
        _recipe("cil", "Cilantro lime rice", ["rice", "cilantro"]),
        _recipe("plain", "Plain rice", ["rice"]),
    ]
    ranked = _rank(recipes, pantry, exclusions=FoodExclusions(dislikes=("cilantro",)))
    assert [c.title for c in ranked] == ["Plain rice"]


def test_imported_recipes_are_labelled_imported() -> None:
    pantry = [_item("rice")]
    recipes = [
        _recipe("tik", "TikTok rice", ["rice"], source_type="url", source_url="https://x"),
        _recipe("mine", "My rice", ["rice"]),
    ]
    kinds = {c.title: c.kind for c in _rank(recipes, pantry)}
    assert kinds == {"TikTok rice": "imported", "My rice": "saved"}


# ---------------------------------------------------------------------------
# Route: empty pantry, 2-of-3, cache, variants, guests
# ---------------------------------------------------------------------------


@pytest.fixture
def app():
    _app = create_app()

    async def _user() -> str:
        return USER

    _app.dependency_overrides[get_current_user_id] = _user
    return _app


@pytest_asyncio.fixture
async def client(app):
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac


def _repo(pantry, recipes, profile=None) -> MagicMock:
    repo = MagicMock()
    repo.get_all_pantry_items = AsyncMock(return_value=pantry)
    repo.get_user_recipes = AsyncMock(return_value=recipes)
    repo.get_profile = AsyncMock(return_value=profile)
    return repo


def _ai(idea: GeneratedIdea | None = None, *, error: Exception | None = None) -> MagicMock:
    manager = MagicMock()
    if error is not None:
        manager.complete = AsyncMock(side_effect=error)
    else:
        manager.complete = AsyncMock(
            return_value=idea
            or GeneratedIdea(
                title="Spinach omelette",
                why="uses your spinach",
                ingredients=["eggs", "spinach"],
                total_time_minutes=10,
            )
        )
    return manager


@pytest.fixture
def wire(monkeypatch):
    def _apply(repo: MagicMock, ai: MagicMock) -> None:
        monkeypatch.setattr(f"{_ROUTE}.get_repository", AsyncMock(return_value=repo))
        monkeypatch.setattr(f"{_ROUTE}.get_ai_manager", lambda: ai)

    return _apply


def _five_recipes() -> list[dict]:
    return [_recipe(f"r{i}", f"Rice dish {i}", ["rice"]) for i in range(5)]


@pytest.mark.asyncio
async def test_empty_pantry_prompts_scan_and_invents_nothing(client, wire) -> None:
    ai = _ai()
    repo = _repo([], _five_recipes())
    wire(repo, ai)
    body = (await client.get("/v1/suggestions")).json()
    assert body["state"] == "empty_pantry"
    assert body["picks"] == []
    ai.complete.assert_not_awaited()


@pytest.mark.asyncio
async def test_pantry_of_only_expired_or_used_up_food_counts_as_empty(client, wire) -> None:
    pantry = [_item("milk", expiry_days=-2), _item("rice", quantity=0)]
    wire(_repo(pantry, _five_recipes()), _ai())
    body = (await client.get("/v1/suggestions")).json()
    assert body["state"] == "empty_pantry"


@pytest.mark.asyncio
async def test_empty_pantry_is_not_cached(client, wire) -> None:
    repo = _repo([], _five_recipes())
    wire(repo, _ai())
    assert (await client.get("/v1/suggestions")).json()["state"] == "empty_pantry"
    repo.get_all_pantry_items.return_value = [_item("rice")]
    body = (await client.get("/v1/suggestions")).json()
    assert body["state"] == "ok"
    assert len(body["picks"]) == 3


@pytest.mark.asyncio
async def test_three_saved_fit_means_no_generated_pick(client, wire) -> None:
    ai = _ai()
    wire(_repo([_item("rice")], _five_recipes()), ai)
    body = (await client.get("/v1/suggestions")).json()
    assert body["state"] == "ok"
    assert len(body["picks"]) == 3
    assert all(p["kind"] == "saved" and p["generated"] is False for p in body["picks"])
    assert all(p["recipe_id"] for p in body["picks"])
    ai.complete.assert_not_awaited()


@pytest.mark.asyncio
async def test_two_saved_plus_one_labelled_generated(client, wire) -> None:
    recipes = _five_recipes()[:2]
    wire(_repo([_item("rice"), _item("spinach", expiry_days=1)], recipes), _ai())
    body = (await client.get("/v1/suggestions")).json()
    assert body["state"] == "ok"
    kinds = [p["kind"] for p in body["picks"]]
    assert kinds == ["saved", "saved", "generated"]
    gen = body["picks"][2]
    assert gen["generated"] is True
    assert gen["recipe_id"] is None
    assert gen["title"] == "Spinach omelette"
    assert gen["ingredients"] == ["eggs", "spinach"]


@pytest.mark.asyncio
async def test_never_more_than_one_generated_pick(client, wire) -> None:
    """No saved recipes at all: one idea, not three invented ones."""
    wire(_repo([_item("rice")], []), _ai())
    body = (await client.get("/v1/suggestions")).json()
    assert body["state"] == "few_saved"
    assert [p["kind"] for p in body["picks"]] == ["generated"]


@pytest.mark.asyncio
async def test_ai_down_leaves_the_slot_empty_not_an_error(client, wire) -> None:
    wire(
        _repo([_item("rice")], _five_recipes()[:2]),
        _ai(error=NoProviderAvailableError("none")),
    )
    resp = await client.get("/v1/suggestions")
    assert resp.status_code == 200
    body = resp.json()
    assert body["state"] == "ok"
    assert [p["kind"] for p in body["picks"]] == ["saved", "saved"]


@pytest.mark.asyncio
async def test_generated_idea_naming_an_allergen_is_dropped(client, wire) -> None:
    idea = GeneratedIdea(title="Peanut rice", why="uses rice", ingredients=["rice", "peanuts"])
    profile = {"allergies": ["peanut"], "disliked_ingredients": []}
    wire(_repo([_item("rice")], [], profile), _ai(idea))
    body = (await client.get("/v1/suggestions")).json()
    assert body["picks"] == []
    assert body["state"] == "few_saved"


@pytest.mark.asyncio
async def test_generation_prompt_carries_allergies_and_window(client, wire) -> None:
    ai = _ai()
    profile = {"allergies": ["shellfish"], "disliked_ingredients": ["olives"]}
    wire(_repo([_item("rice"), _item("olives")], [], profile), ai)
    # 08:00 in UTC-5 is breakfast.
    now_local = datetime(2026, 12, 5, 8, 0, tzinfo=ZoneInfo("America/New_York"))
    suggestions_service.clear_suggestions_cache()
    resp = await suggestions_service.get_suggestions(
        USER,
        repo=_repo([_item("rice"), _item("olives")], [], profile),
        ai_manager=ai,
        now=now_local.astimezone(UTC),
        tz=ZoneInfo("America/New_York"),
    )
    assert resp.window == "breakfast"
    prompt = ai.complete.await_args.kwargs["prompt"]
    assert "breakfast dish" in prompt
    assert "shellfish" in prompt
    # A disliked pantry item isn't offered to the model as an ingredient.
    assert "- olives" not in prompt


@pytest.mark.asyncio
async def test_picks_fixed_per_window_and_variant_shows_others(client, wire) -> None:
    repo = _repo([_item("rice")], _five_recipes())
    wire(repo, _ai())
    first = (await client.get("/v1/suggestions")).json()
    again = (await client.get("/v1/suggestions")).json()
    assert [p["title"] for p in again["picks"]] == [p["title"] for p in first["picks"]]
    assert repo.get_user_recipes.await_count == 1  # served from the window cache

    others = (await client.get("/v1/suggestions", params={"variant": 1})).json()
    assert others["variant"] == 1
    assert {p["title"] for p in others["picks"]} != {p["title"] for p in first["picks"]}
    assert len(others["picks"]) == 3


@pytest.mark.asyncio
async def test_new_window_gets_new_picks() -> None:
    repo = _repo([_item("rice")], _five_recipes())
    ai = _ai()
    lunch = datetime(2026, 12, 5, 12, 0, tzinfo=UTC)
    dinner = datetime(2026, 12, 5, 18, 0, tzinfo=UTC)
    a = await suggestions_service.get_suggestions(USER, repo=repo, ai_manager=ai, now=lunch)
    b = await suggestions_service.get_suggestions(USER, repo=repo, ai_manager=ai, now=dinner)
    assert (a.window, b.window) == ("lunch", "dinner")
    assert repo.get_user_recipes.await_count == 2


@pytest.mark.asyncio
async def test_timezone_decides_the_window(client, wire) -> None:
    wire(_repo([_item("rice")], _five_recipes()), _ai())
    tokyo = (await client.get("/v1/suggestions", params={"tz": "Asia/Tokyo"})).json()
    utc = (await client.get("/v1/suggestions", params={"tz_offset_minutes": 0})).json()
    tokyo_hour = datetime.now(ZoneInfo("Asia/Tokyo"))
    # Both answered with their own clock; the windows agree with meal_window_at.
    expected, _ = meal_window_at(tokyo_hour.replace(tzinfo=None), **_WINDOWS)
    assert tokyo["window"] == expected
    assert utc["window"] in {"breakfast", "lunch", "dinner", "late_snack"}


@pytest.mark.asyncio
async def test_unknown_timezone_is_422(client, wire) -> None:
    wire(_repo([_item("rice")], []), _ai())
    resp = await client.get("/v1/suggestions", params={"tz": "Mars/Olympus_Mons"})
    assert resp.status_code == 422


@pytest.mark.asyncio
async def test_guest_without_profile_row_gets_picks(app, wire) -> None:
    async def _guest() -> str:
        return GUEST

    app.dependency_overrides[get_current_user_id] = _guest
    repo = _repo([_item("rice")], _five_recipes())
    repo.get_profile = AsyncMock(return_value=None)
    wire(repo, _ai())
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        body = (await ac.get("/v1/suggestions")).json()
    assert body["state"] == "ok"
    assert len(body["picks"]) == 3
    repo.get_all_pantry_items.assert_awaited_with(GUEST)


@pytest.mark.asyncio
async def test_profile_read_failure_degrades_to_no_exclusions(client, wire) -> None:
    repo = _repo([_item("rice")], _five_recipes())
    repo.get_profile = AsyncMock(side_effect=RuntimeError("db down"))
    wire(repo, _ai())
    body = (await client.get("/v1/suggestions")).json()
    assert body["state"] == "ok"


@pytest.mark.asyncio
async def test_requires_auth() -> None:
    app = create_app()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        resp = await ac.get("/v1/suggestions")
    assert resp.status_code == 401


# ---------------------------------------------------------------------------
# `use`: the rescue strip's "Use this" (issue #930)
# ---------------------------------------------------------------------------


@pytest.mark.asyncio
async def test_use_finds_a_saved_recipe_outside_the_top_three(client, wire) -> None:
    """The issue's own case: the recipe that uses the item never made the card."""
    ai = _ai(error=NoProviderAvailableError("none"))
    kale = _recipe("kale", "Kale and bean soup", ["kale", "beans", "stock", "fennel", "leeks"])
    pantry = [_item("rice"), _item("kale", expiry_days=6)]
    wire(_repo(pantry, [*_five_recipes(), kale]), ai)

    full = (await client.get("/v1/suggestions")).json()
    assert "Kale and bean soup" not in [p["title"] for p in full["picks"]]
    assert full["use"] is None

    body = (await client.get("/v1/suggestions", params={"use": "Kale"})).json()
    assert body["use"] == "kale"
    assert [p["title"] for p in body["picks"]] == ["Kale and bean soup"]
    assert body["picks"][0]["why"] == "uses your kale"


@pytest.mark.asyncio
async def test_use_builds_the_idea_around_the_item(client, wire) -> None:
    ai = _ai()
    wire(_repo([_item("rice"), _item("spinach", expiry_days=1)], _five_recipes()), ai)
    body = (await client.get("/v1/suggestions", params={"use": "spinach"})).json()
    assert [p["title"] for p in body["picks"]] == ["Spinach omelette"]
    assert "built around the user's spinach" in ai.complete.await_args.kwargs["prompt"]


@pytest.mark.asyncio
async def test_use_drops_an_idea_that_ignores_the_item(client, wire) -> None:
    idea = GeneratedIdea(title="Egg toast", why="quick", ingredients=["eggs", "bread"])
    wire(_repo([_item("spinach", expiry_days=1)], []), _ai(idea))
    body = (await client.get("/v1/suggestions", params={"use": "spinach"})).json()
    assert body["picks"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("field", ["allergies", "disliked_ingredients"])
async def test_use_of_an_excluded_food_asks_no_ai(client, wire, field) -> None:
    ai = _ai()
    profile = {"allergies": [], "disliked_ingredients": [], field: ["peanut"]}
    wire(_repo([_item("peanuts", expiry_days=1), _item("rice")], [], profile), ai)
    body = (await client.get("/v1/suggestions", params={"use": "peanuts"})).json()
    assert body["picks"] == []
    ai.complete.assert_not_awaited()


@pytest.mark.asyncio
async def test_use_of_an_item_no_longer_in_stock_gives_no_picks(client, wire) -> None:
    ai = _ai()
    wire(_repo([_item("rice")], _five_recipes()), ai)
    body = (await client.get("/v1/suggestions", params={"use": "kale"})).json()
    assert body["state"] == "few_saved"
    assert body["picks"] == []
    ai.complete.assert_not_awaited()


@pytest.mark.asyncio
async def test_use_counts_a_recipe_the_full_match_filled_from_another_row(client, wire) -> None:
    """"spinach" matches the plain row first; baby spinach would cook in it too."""
    pantry = [_item("spinach"), _item("baby spinach", expiry_days=1)]
    ai = _ai(error=NoProviderAvailableError("none"))
    wire(_repo(pantry, [_recipe("s", "Saag", ["spinach"])]), ai)
    body = (await client.get("/v1/suggestions", params={"use": "baby spinach"})).json()
    assert [p["title"] for p in body["picks"]] == ["Saag"]
    assert body["picks"][0]["uses"][0] == "baby spinach"


@pytest.mark.asyncio
async def test_use_is_cached_per_item(client, wire) -> None:
    repo = _repo([_item("rice"), _item("beans")], [*_five_recipes(), _recipe("b", "Beans", ["beans"])])
    wire(repo, _ai(error=NoProviderAvailableError("none")))
    rice = (await client.get("/v1/suggestions", params={"use": "rice"})).json()
    beans = (await client.get("/v1/suggestions", params={"use": "beans"})).json()
    again = (await client.get("/v1/suggestions", params={"use": " RICE "})).json()
    assert len(rice["picks"]) == 3
    assert [p["title"] for p in beans["picks"]] == ["Beans"]
    assert again == rice
    assert repo.get_user_recipes.await_count == 2


def test_focus_keeps_you_have_everything_when_nothing_is_expiring() -> None:
    """Naming the food must not hide the stronger reason (PR #944 review)."""
    kale, rice = _item("kale"), _item("rice")
    recipes = [_recipe("bowl", "Kale rice", ["kale", "rice"]), _recipe("stew", "Kale stew", ["rice", "kale", "beef"])]
    ranked = _rank(recipes, [kale, rice])
    whys = {c.title: why_for(c) for c in focus_on_item(ranked, recipes, [kale])}
    assert whys == {"Kale rice": "you have everything for it", "Kale stew": "uses your kale and rice"}
