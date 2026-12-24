from unittest.mock import AsyncMock, MagicMock, patch
import pytest
from bubbly_chef.models.meal import *
from bubbly_chef.models.recipe import Ingredient, RecipeCard
from tests.test_issue_976_unchecked_diet import _AI, _env, _plan, _make_a_meal, _state, DOWN, USER
from bubbly_chef.workflows.meal.nodes import meal_options_stage, meal_pick_stage

SATAY = RecipeCard(title="Satay Noodles", ingredients=[Ingredient(name="noodles"), Ingredient(name="Roasted Peanuts, chopped")])
P = {"allergies": ["Peanuts"]}

@pytest.mark.asyncio
async def test_more_options_retained_names_allergen():
    st = _plan(main=SATAY)
    st = {**st, "input_text": "show me others", "meal_followup": True, "context": {}}
    with _env(None, _AI(), others=P):
        out = await meal_options_stage(st)
    print(out["assistant_message"], out.get("proposal"))
    assert "allergy list" in out["assistant_message"]

@pytest.mark.asyncio
async def test_refinement_retained_names_allergen():
    st = _plan(main=SATAY)
    st = {**st, "input_text": "something lighter", "meal_refinement": True, "context": {}}
    with _env(None, _AI(), others=P):
        out = await meal_options_stage(st)
    assert "allergy list" in out["assistant_message"]

@pytest.mark.asyncio
async def test_more_options_retained_unread():
    st = _plan(main=SATAY)
    st = {**st, "input_text": "show me others", "meal_followup": True, "context": {}}
    with _env(DOWN, _AI(), others=DOWN):
        out = await meal_options_stage(st)
    assert out["proposal"].allergies_unchecked and out["proposal"].diet_unchecked

@pytest.mark.parametrize("allergy,name", [("egg","Eggs"),("tree nuts","Cashews"),("Dairy","Cheddar cheese"),("shellfish","king prawns"),("SESAME","tahini")])
@pytest.mark.asyncio
async def test_groups(allergy, name):
    c = RecipeCard(title="Thing", ingredients=[Ingredient(name=name)])
    with _env(None, _AI(), others={"allergies":[allergy]}):
        o = await meal_options_stage(_make_a_meal(c)); p = await meal_pick_stage(_plan(main=c))
    assert allergy in o["assistant_message"] and allergy in p["assistant_message"]

@pytest.mark.asyncio
async def test_saved_by_id_through_graph():
    from bubbly_chef.workflows import router
    row = {"id": "6f1f4a4e-7e0a-4a39-9d9c-0f3e6f0f2b11","title":"Satay Noodles","ingredients":[{"name":"peanuts"}],"instructions":["x"],"is_draft":False}
    from tests.test_issue_968_unchecked_allergies import _repo
    r = _repo(P); r.get_recipe = AsyncMock(return_value=row)
    for n in dir(r):
        pass
    with _env(None, _AI(), others=P), patch("bubbly_chef.repository.supabase_repo._repository", r):
        out = await meal_options_stage(_state("Make it a meal", context={"meal_fixed_main": {"recipe_id": row["id"]}}))
    print(out["assistant_message"]); assert "allergy list" in out["assistant_message"]

@pytest.mark.parametrize("allergies", [["Clementines"],["clementine"],["CLEMENTINE "],["citrus"],["strawberry"],["beet"],["tomatoes"],["peach"]])
def test_season_match(allergies):
    from bubbly_chef.domain.allergens import allergens_named
    for s in ["clementines","citrus","strawberries","berries","beets","tomatoes","peaches","blood oranges"]:
        print(allergies, s, allergens_named(allergies, s))
