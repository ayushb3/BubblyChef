"""Issue #976: what #968 left silent.

* A saved diet that can't be read is flagged like the allergies, on every path that uses it.
* The main of a meal made from a recipe is checked against the allergies again.
* Home's daily tip never names a saved allergen, and names no food when they can't be read.

The profile is read through the repository, so "only the diet's read fails" is a real
failed read. The model is mocked throughout.
"""

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from httpx import ASGITransport, AsyncClient

from bubbly_chef.api.auth import get_current_user_id
from bubbly_chef.main import create_app
from bubbly_chef.models.dashboard import DashboardCopyResult
from bubbly_chef.models.meal import (
    MealConstraintsEcho,
    MealDishOutline,
    MealFixedMain,
    MealOption,
    MealOptionsLLMResult,
    MealPlanSessionState,
    MealSideAlternativesLLMResult,
)
from bubbly_chef.models.recipe import DietChanges, Ingredient, RecipeCard, RecipeConstraints
from bubbly_chef.prompts.recipe import DIETARY_UNCHECKED_NOTICE, unchecked_notice
from bubbly_chef.services import dashboard_service
from bubbly_chef.services.recipe_generator import AIRecipeOutput, AIRecipeRefineOutput
from bubbly_chef.workflows.state import LLMRecipeResult
from tests.test_dashboard_daily_route import _fake_repo, _pantry_item, _recipe_row
from tests.test_issue_500_allergies import _option
from tests.test_issue_968_unchecked_allergies import _llm_card, _refined, _repo, _state

USER = "user-976"
_NODES = "bubbly_chef.workflows.recipe.nodes"
_DIET_REPO = "bubbly_chef.services.dietary_preferences.get_repository"
DOWN = RuntimeError("db down")
DIET_ONLY = "I couldn't check your saved diet just now, so check the ingredients before you eat."
BOTH = (
    "I couldn't check your saved allergies or diet just now, "
    "so check the ingredients before you eat."
)

# (what the diet's read does, whether it must be flagged)
CASES = pytest.mark.parametrize(
    "diet,unchecked",
    [(DOWN, True), (None, False), ({"dietary_preferences": []}, False)],
    ids=["read fails", "no row", "nothing saved"],
)


class _AI:
    """Answers each structured call by schema, and plain text with `text`."""

    def __init__(self, text: str = "", extraction: RecipeConstraints | None = None) -> None:
        self.text = text
        self.extraction = extraction or RecipeConstraints()
        self.prompts: list[str] = []

    async def complete(self, prompt: str, response_schema: Any = None, **_: Any) -> Any:
        self.prompts.append(prompt)
        if response_schema is None:
            return self.text
        if response_schema is RecipeConstraints:
            return self.extraction
        if response_schema is MealOptionsLLMResult:
            return MealOptionsLLMResult(
                options=[_option(f"Meal {i}", f"Main {i}", ["rice"]) for i in range(3)]
            )
        if response_schema is MealSideAlternativesLLMResult:
            return MealSideAlternativesLLMResult(
                alternatives=[{"role": "side", "name": "Slaw", "key_ingredients": ["cabbage"]}]
            )
        if issubclass(response_schema, (AIRecipeOutput, AIRecipeRefineOutput)):
            return _refined()
        if issubclass(response_schema, LLMRecipeResult):
            return _llm_card()
        raise AssertionError(f"unexpected schema {response_schema}")


@contextmanager
def _env(diet: Any, ai: _AI, *, others: Any = None) -> Iterator[None]:
    """The diet's own profile read behaves like `diet`; every other read like `others`."""
    get_ai = MagicMock(return_value=ai)
    with (
        patch("bubbly_chef.repository.supabase_repo._repository", _repo(others)),
        patch(_DIET_REPO, AsyncMock(return_value=_repo(diet))),
        patch(f"{_NODES}.get_ai_manager", get_ai),
        patch("bubbly_chef.workflows.meal.nodes.get_ai_manager", get_ai),
        patch("bubbly_chef.workflows.chat.nodes.get_ai_manager", get_ai),
        patch("bubbly_chef.api.deps.get_ai_manager", get_ai),
        patch(f"{_NODES}.search_recipe", AsyncMock(return_value=None)),
    ):
        yield


# ---------------------------------------------------------------------------
# The sentence
# ---------------------------------------------------------------------------


def test_the_sentence_names_only_what_could_not_be_read() -> None:
    assert unchecked_notice(allergies=False, diet=True) == DIET_ONLY
    assert unchecked_notice(allergies=True, diet=True) == BOTH
    assert unchecked_notice(allergies=False, diet=False) == ""
    # Plain chat reads one row for both.
    assert DIETARY_UNCHECKED_NOTICE == BOTH


# ---------------------------------------------------------------------------
# The saved diet, path by path
# ---------------------------------------------------------------------------


class TestRecipes:
    @CASES
    @pytest.mark.asyncio
    async def test_direct_card(self, diet: Any, unchecked: bool) -> None:
        from bubbly_chef.workflows.recipe import nodes

        with _env(diet, _AI()):
            state = await nodes.extract_recipe_constraints(_state(selected_recipe_name="Rice Bowl"))
            out = await nodes.generate_grounded_recipe(await nodes.research_recipe(state))
        assert out["proposal"].recipe.diet_unchecked is unchecked
        assert out["proposal"].recipe.allergies_unchecked is False

    @CASES
    @pytest.mark.asyncio
    async def test_brainstorm_pick(self, diet: Any, unchecked: bool) -> None:
        from bubbly_chef.workflows.recipe import nodes

        with _env(diet, _AI()):
            out = await nodes.generate_grounded_recipe(
                await nodes.research_recipe(_state(selected_recipe_name="Rice Bowl"))
            )
        assert out["proposal"].recipe.diet_unchecked is unchecked

    def test_the_graph_keeps_the_flag_between_nodes(self) -> None:
        from bubbly_chef.workflows.state import WorkflowState

        assert "diet_unchecked" in WorkflowState.__annotations__

    @pytest.mark.asyncio
    async def test_a_diet_found_too_late_is_not_recorded_as_set_aside(self) -> None:
        """Recorded, every later refine would skip the user's Vegetarian for good."""
        from bubbly_chef.workflows.recipe import nodes

        saved = {"dietary_preferences": ["Vegetarian"]}
        with _env(DOWN, _AI()):
            state = await nodes.extract_recipe_constraints(_state(selected_recipe_name="Rice Bowl"))
        with _env(saved, _AI()):
            out = await nodes.generate_grounded_recipe(await nodes.research_recipe(state))
        card = out["proposal"].recipe
        assert card.diet_unchecked is True
        assert card.diets_set_aside == []

    @CASES
    @pytest.mark.asyncio
    async def test_ideas(self, diet: Any, unchecked: bool) -> None:
        from bubbly_chef.workflows.recipe import nodes
        from bubbly_chef.workflows.router import _build_envelope_from_state

        with _env(diet, _AI("1. **Rice Bowl**")):
            state = await nodes.extract_recipe_constraints(_state())
            out = await nodes.brainstorm_recipe_ideas(
                {**state, "scored_pantry_items": [{"name": "rice"}]}  # type: ignore[typeddict-item]
            )
        envelope = _build_envelope_from_state(dict(out), "dinner ideas", None)
        assert envelope.metadata["diet_unchecked"] is unchecked
        assert envelope.metadata["allergies_unchecked"] is False
        assert "couldn't check" not in out["assistant_message"]

    @pytest.mark.parametrize(
        "others,sentence", [(None, DIET_ONLY), (DOWN, BOTH)], ids=["diet only", "both"]
    )
    @pytest.mark.asyncio
    async def test_ideas_with_no_cards_say_it_once(self, others: Any, sentence: str) -> None:
        from bubbly_chef.workflows.recipe import nodes

        with _env(DOWN, _AI("You could make a rice bowl."), others=others):
            state = await nodes.extract_recipe_constraints(_state())
            out = await nodes.brainstorm_recipe_ideas(
                {**state, "scored_pantry_items": [{"name": "rice"}]}  # type: ignore[typeddict-item]
            )
        assert out["assistant_message"].endswith(sentence)
        assert out["assistant_message"].count("couldn't check") == 1

    @CASES
    @pytest.mark.asyncio
    async def test_chat_refine(self, diet: Any, unchecked: bool) -> None:
        from bubbly_chef.workflows.recipe.nodes import refine_recipe_node

        pinned = RecipeCard(title="Satay").model_dump(mode="json")
        with _env(diet, _AI()):
            out = await refine_recipe_node(
                _state("spicier", session={"metadata": {"picked_recipe": pinned}})
            )
        assert out["proposal"].recipe.diet_unchecked is unchecked

    @CASES
    @pytest.mark.asyncio
    async def test_library_refine(self, diet: Any, unchecked: bool) -> None:
        from bubbly_chef.api.routes.recipes_ai import RefineRequest, refine_recipe

        with _env(diet, _AI()):
            out = await refine_recipe(
                RefineRequest(recipe={"title": "Satay"}, prompt="spicier"), user_id=USER
            )
        assert out["recipe"]["diet_unchecked"] is unchecked


class TestDroppingADietInChat:
    """ "I'm not vegetarian any more" while the profile, which may hold it, can't be read."""

    async def _reply(self, others: Any) -> str:
        from bubbly_chef.workflows.recipe.nodes import apply_diet_change
        from bubbly_chef.workflows.router import general_chat_with_diet_notice

        ai = _AI(
            "Sure.",
            RecipeConstraints(
                diet_changes=DietChanges(remove=["Vegetarian"], scope="conversation").model_dump()
            ),
        )
        session = {"metadata": {"recipe_constraints": {"dietary": ["Vegetarian"]}}}
        with _env(DOWN, ai, others=others):
            state = await apply_diet_change(
                _state("I'm not vegetarian any more", session=session)
            )
        assert state["diet_change_applied"] is True
        with _env(others, ai, others=others):
            return str((await general_chat_with_diet_notice(state))["assistant_message"])

    @pytest.mark.asyncio
    async def test_the_notice_says_the_diet_was_not_checked(self) -> None:
        reply = await self._reply(None)
        assert DIET_ONLY in reply
        assert reply.count("couldn't check") == 1

    @pytest.mark.asyncio
    async def test_one_sentence_when_the_reply_says_it_too(self) -> None:
        reply = await self._reply(DOWN)
        assert BOTH in reply
        assert reply.count("couldn't check") == 1


# ---------------------------------------------------------------------------
# Meals
# ---------------------------------------------------------------------------


def _plan(*, diet_unchecked: bool = False, main: RecipeCard | None = None) -> dict[str, Any]:
    option = MealOption(
        option_id="opt_1",
        title="Night",
        dishes=[
            MealDishOutline(role="main", name=main.title if main else "Noodles"),
            MealDishOutline(role="side", name="Slaw", key_ingredients=["cabbage"]),
        ],
    )
    plan = MealPlanSessionState(
        options=[option],
        servings=2,
        constraints=MealConstraintsEcho(diet_unchecked=diet_unchecked),
        fixed_main=MealFixedMain(source="chat", title=main.title, recipe=main) if main else None,
    )
    return _state(
        "Night",
        session={"metadata": {"meal_plan": plan.model_dump(mode="json")}},
        context={"meal_option_id": "opt_1"},
    )


def _make_a_meal(card: RecipeCard) -> dict[str, Any]:
    payload = {"title": card.title, "ingredients": [{"name": i.name} for i in card.ingredients]}
    return _state(
        f"Make {card.title} into a meal", context={"meal_fixed_main": {"recipe": payload}}
    )


class TestMealsDiet:
    @CASES
    @pytest.mark.asyncio
    async def test_options(self, diet: Any, unchecked: bool) -> None:
        from bubbly_chef.workflows.meal.nodes import meal_options_stage

        with _env(diet, _AI()):
            out = await meal_options_stage(_state("what's for dinner?"))
        assert out["proposal"].diet_unchecked is unchecked
        # Kept for the pick, and with the saved meal.
        assert out["proposal"].constraints.diet_unchecked is unchecked
        assert out["meal_plan_session_state"].constraints.diet_unchecked is unchecked

    @CASES
    @pytest.mark.asyncio
    async def test_options_around_a_recipe(self, diet: Any, unchecked: bool) -> None:
        from bubbly_chef.workflows.meal.nodes import meal_options_stage

        with _env(diet, _AI()):
            out = await meal_options_stage(_make_a_meal(RecipeCard(title="Rice Bowl")))
        assert out["proposal"].diet_unchecked is unchecked

    @pytest.mark.parametrize("unchecked", [True, False])
    @pytest.mark.asyncio
    async def test_the_picked_meal_carries_its_options_flag(self, unchecked: bool) -> None:
        from bubbly_chef.workflows.meal.nodes import meal_pick_stage

        with _env(None, _AI()):
            out = await meal_pick_stage(_plan(diet_unchecked=unchecked))
        assert out["proposal"].diet_unchecked is unchecked
        assert out["proposal"].constraints.diet_unchecked is unchecked
        assert [d.recipe.diet_unchecked for d in out["proposal"].dishes] == [unchecked] * 2


class TestAMainMadeWithoutTheDiet:
    """Only its allergies are checked again, so the meal keeps saying so."""

    @pytest.mark.asyncio
    async def test_from_a_chat_card(self) -> None:
        from bubbly_chef.workflows.meal.nodes import meal_options_stage, meal_pick_stage

        tap = _make_a_meal(RecipeCard(title="Rice Bowl"))
        tap["context"]["meal_fixed_main"]["recipe"]["diet_unchecked"] = True
        with _env(None, _AI()):
            options = await meal_options_stage(tap)
            pick = await meal_pick_stage(
                _plan(main=RecipeCard(title="Rice Bowl", diet_unchecked=True))
            )
        assert options["proposal"].diet_unchecked is True
        assert options["meal_plan_session_state"].fixed_main.recipe.diet_unchecked is True
        assert pick["proposal"].diet_unchecked is True
        # The diet was read for the side, and for any swapped in later.
        assert [d.recipe.diet_unchecked for d in pick["proposal"].dishes] == [True, False]
        assert pick["proposal"].constraints.diet_unchecked is False

    def test_from_a_saved_row_with_or_without_the_column(self) -> None:
        from bubbly_chef.workflows.meal.fixed_main import recipe_card_from_row

        row = {"id": "6f1f4a4e-7e0a-4a39-9d9c-0f3e6f0f2b11", "title": "Rice Bowl"}
        assert recipe_card_from_row({**row, "diet_unchecked": True}).diet_unchecked is True
        assert recipe_card_from_row(row).diet_unchecked is False


def _saved_meal(*, diet_unchecked: bool) -> MagicMock:
    repo = MagicMock()
    repo.get_meal_with_dishes = AsyncMock(
        return_value={
            "meal": {
                "title": "Night",
                "servings": 2,
                "constraints": {
                    "recipe_constraints": {"use_pantry": False},
                    "diet_unchecked": diet_unchecked,
                },
            },
            "dishes": [{"role": "main", "position": 0, "recipe": {"title": "Noodles"}}],
        }
    )
    return repo


class TestSides:
    """A meal keeps the diet it was made with; one made without it asks again."""

    # (made without the diet, the read now, flagged, the diet reaches the prompt)
    SIDES = pytest.mark.parametrize(
        "made_without,diet,unchecked,applied",
        [
            (True, DOWN, True, False),
            (True, {"dietary_preferences": ["Vegetarian"]}, False, True),
            (True, None, False, False),
            (False, DOWN, False, False),
        ],
        ids=["still down", "readable again", "none saved", "made with it"],
    )

    @SIDES
    @pytest.mark.asyncio
    async def test_alternatives(
        self, made_without: bool, diet: Any, unchecked: bool, applied: bool
    ) -> None:
        from bubbly_chef.api.routes.meals_ai import SideAlternativesRequest, side_alternatives

        ai, route = _AI(), "bubbly_chef.api.routes.meals_ai"
        repo = _saved_meal(diet_unchecked=made_without)
        with (
            _env(diet, ai),
            patch(f"{route}.get_repository", AsyncMock(return_value=repo)),
            patch(f"{route}.get_ai_manager", MagicMock(return_value=ai)),
        ):
            out = await side_alternatives(SideAlternativesRequest(meal_id="m1"), user_id=USER)
        assert out.diet_unchecked is unchecked
        assert ("Vegetarian" in ai.prompts[0]) is applied

    @SIDES
    @pytest.mark.asyncio
    async def test_the_built_dish(
        self, made_without: bool, diet: Any, unchecked: bool, applied: bool
    ) -> None:
        from bubbly_chef.workflows.meal.sides import expand_meal_dish

        ai = _AI()
        with _env(diet, ai):
            recipe = await expand_meal_dish(
                user_id=USER,
                meal_id="m1",
                position=1,
                outline=MealDishOutline(role="side", name="Slaw", key_ingredients=["cabbage"]),
                repo=_saved_meal(diet_unchecked=made_without),
                ai_manager=ai,  # type: ignore[arg-type]
            )
        assert recipe.diet_unchecked is unchecked
        assert ("Vegetarian" in ai.prompts[0]) is applied


class TestTheMainIsCheckedAgain:
    """A recipe made while the allergies couldn't be read, turned into a meal once they can."""

    SATAY = RecipeCard(
        title="Satay Noodles", ingredients=[Ingredient(name="noodles"), Ingredient(name="peanuts")]
    )
    WARNING = "Satay Noodles contains peanut, which is on your allergy list."
    PEANUT = {"allergies": ["peanut"]}

    @pytest.mark.asyncio
    async def test_the_options_name_the_allergen_in_the_main(self) -> None:
        from bubbly_chef.workflows.meal.nodes import meal_options_stage

        with _env(None, _AI(), others=self.PEANUT):
            out = await meal_options_stage(_make_a_meal(self.SATAY))
        assert self.WARNING in out["assistant_message"]
        # The user's own dish is kept, as a refine keeps it.
        assert out["proposal"].options[0].dishes[0].name == "Satay Noodles"
        assert out["proposal"].allergies_unchecked is False

    @pytest.mark.asyncio
    async def test_the_picked_meal_names_it_too(self) -> None:
        from bubbly_chef.workflows.meal.nodes import meal_pick_stage

        with _env(None, _AI(), others=self.PEANUT):
            out = await meal_pick_stage(_plan(main=self.SATAY))
        assert self.WARNING in out["assistant_message"]

    @pytest.mark.parametrize("others", [None, {"allergies": ["shrimp"]}])
    @pytest.mark.asyncio
    async def test_a_safe_main_says_nothing(self, others: Any) -> None:
        from bubbly_chef.workflows.meal.nodes import meal_options_stage, meal_pick_stage

        with _env(None, _AI(), others=others):
            options = await meal_options_stage(_make_a_meal(self.SATAY))
            pick = await meal_pick_stage(_plan(main=self.SATAY))
        assert "allergy list" not in options["assistant_message"]
        assert "allergy list" not in pick["assistant_message"]

    @pytest.mark.asyncio
    async def test_allergies_still_unreadable_flags_the_meal(self) -> None:
        from bubbly_chef.workflows.meal.nodes import meal_options_stage, meal_pick_stage

        with _env(None, _AI(), others=DOWN):
            options = await meal_options_stage(_make_a_meal(self.SATAY))
            pick = await meal_pick_stage(_plan(main=self.SATAY))
        assert options["proposal"].allergies_unchecked is True
        assert pick["proposal"].allergies_unchecked is True
        assert [d.recipe.allergies_unchecked for d in pick["proposal"].dishes] == [True, True]


# ---------------------------------------------------------------------------
# Home's daily tip
# ---------------------------------------------------------------------------

_ROUTE = "bubbly_chef.api.routes.dashboard"
FOOD_FREE = {
    "Season your pan, not just your food!",
    "Taste as you cook — adjust seasoning throughout.",
}


class TestDailyTip:
    @pytest.fixture(autouse=True)
    def _clear(self) -> Iterator[None]:
        dashboard_service.clear_dashboard_cache()
        yield
        dashboard_service.clear_dashboard_cache()

    async def _get(
        self, profile: Any, ai: MagicMock, *, allowed: bool = True, season: str | None = None
    ) -> dict[str, Any]:
        repo = _fake_repo(self.pantry, self.recipes)
        repo.get_profile = (
            AsyncMock(side_effect=profile)
            if isinstance(profile, Exception)
            else AsyncMock(return_value=profile)
        )
        app = create_app()
        app.dependency_overrides[get_current_user_id] = lambda: USER
        with (
            patch(f"{_ROUTE}.get_repository", AsyncMock(return_value=repo)),
            patch(f"{_ROUTE}.get_ai_manager", lambda: ai),
            patch(f"{_ROUTE}.ai_call_allowed", lambda *_: allowed),
        ):
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as client:
                params = {"season": season} if season else {}
                response = await client.get("/v1/dashboard/daily", params=params)
        assert response.status_code == 200
        return dict(response.json())

    pantry = [_pantry_item("peanut butter", 2), _pantry_item("rice")]
    recipes = [_recipe_row("satay", "Satay", ["peanut butter"])]

    @staticmethod
    def _ai(tip: str, copy: str | None = None) -> MagicMock:
        ai = MagicMock()
        ai.complete = AsyncMock(
            return_value=DashboardCopyResult(tip_text=tip, tip_category="t", suggestion_copy=copy)
        )
        return ai

    @pytest.mark.asyncio
    async def test_the_prompt_leaves_the_allergen_out_and_forbids_it(self) -> None:
        ai = self._ai("Rinse your rice.")
        body = await self._get({"allergies": ["peanut"]}, ai)
        prompt = ai.complete.call_args.kwargs["prompt"]
        assert "NEVER include (allergy): peanut" in prompt
        assert "peanut butter" not in prompt
        assert body["tip"]["text"] == "Rinse your rice."
        # The only saved recipe is made of it.
        assert body["suggestion"] is None

    @pytest.mark.parametrize(
        "tip,copy", [("Stir peanut butter into noodles.", None), ("Rinse rice.", "Peanuts!")]
    )
    @pytest.mark.asyncio
    async def test_a_tip_that_names_one_anyway_is_replaced_without_another_call(
        self, tip: str, copy: str | None
    ) -> None:
        ai = self._ai(tip, copy)
        for _ in range(2):
            body = await self._get({"allergies": ["peanut"]}, ai)
            assert "eanut" not in str(body)
        assert ai.complete.await_count == 1

    @pytest.mark.asyncio
    async def test_built_in_tips_respect_the_allergy_too(self) -> None:
        body = await self._get({"allergies": ["wheat"]}, self._ai("x"), allowed=False)
        assert "Pasta water makes sauces silky." not in [body["tip"]["text"], *body["more_tips"]]
        assert body["more_tips"]

    @pytest.mark.asyncio
    async def test_a_new_allergy_drops_the_days_tip(self) -> None:
        old = self._ai("Stir peanut butter into noodles.")
        assert "peanut" in (await self._get({"allergies": []}, old))["tip"]["text"]
        new = self._ai("Rinse your rice.")
        body = await self._get({"allergies": ["peanut"]}, new)
        assert body["tip"]["text"] == "Rinse your rice."

    @pytest.mark.asyncio
    async def test_unreadable_gives_a_tip_naming_no_food_with_no_ai_call(self) -> None:
        ai = self._ai("Stir peanut butter into noodles.")
        body = await self._get(DOWN, ai, season="strawberries")
        ai.complete.assert_not_awaited()
        assert body["tip"]["text"] in FOOD_FREE
        assert set(body["more_tips"]) == FOOD_FREE
        assert body["suggestion"] is None
        assert body["season_ok"] is False

        # Not kept: the next visit that can read the profile gets the real tip.
        body = await self._get({"allergies": []}, ai)
        assert body["source"] == "ai"

    @pytest.mark.asyncio
    async def test_an_unreadable_profile_does_not_serve_the_cached_tip(self) -> None:
        ai = self._ai("Stir peanut butter into noodles.")
        await self._get({"allergies": []}, ai)
        assert (await self._get(DOWN, ai))["tip"]["text"] in FOOD_FREE

    @pytest.mark.asyncio
    async def test_the_seasonal_food_is_checked_on_every_request(self) -> None:
        ai, profile = self._ai("Rinse your rice."), {"allergies": ["strawberries"]}
        assert (await self._get(profile, ai, season="strawberries"))["season_ok"] is False
        assert (await self._get(profile, ai, season="lettuce"))["season_ok"] is True
        assert (await self._get(profile, ai))["season_ok"] is None
        assert ai.complete.await_count == 1

    @pytest.mark.asyncio
    async def test_no_allergies_changes_nothing(self) -> None:
        ai = self._ai("Rinse your rice.", "Use up that peanut butter.")
        body = await self._get({"allergies": []}, ai)
        assert "allergy" not in ai.complete.call_args.kwargs["prompt"]
        assert body["suggestion"]["copy"] == "Use up that peanut butter."
        assert len(body["more_tips"]) == 7
