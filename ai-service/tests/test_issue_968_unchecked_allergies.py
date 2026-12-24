"""Issue #968: a suggestion made while the saved profile can't be read says so.

Every path is run three ways through the real profile read (the repository's
`get_profile`): it raises (flagged), there is no row, and the row has nothing
saved (neither flagged). The model is mocked throughout.
"""

from contextlib import ExitStack
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from bubbly_chef.models.meal import (
    MealConstraintsEcho,
    MealDishOutline,
    MealOption,
    MealOptionsLLMResult,
    MealPlanSessionState,
    MealSideAlternativesLLMResult,
)
from bubbly_chef.models.recipe import RecipeCard
from bubbly_chef.models.suggestions import GeneratedIdea
from bubbly_chef.prompts.recipe import unchecked_notice
from bubbly_chef.services.food_exclusions import get_stored_food_exclusions
from bubbly_chef.services.recipe_generator import AIRecipeIngredient, AIRecipeOutput
from bubbly_chef.services.suggestions_service import clear_suggestions_cache, get_suggestions
from bubbly_chef.workflows.state import LLMRecipeResult, WorkflowState
from tests.test_issue_500_allergies import _meal_patches, _option
from tests.test_kitchen_answers_suggestions import _item, _recipe

USER = "user-968"
NOTICE = unchecked_notice(allergies=True, diet=False)

# (name, what `get_profile` does, whether the result must be flagged)
PROFILES = [
    ("read fails", RuntimeError("db down"), True),
    ("no row", None, False),
    ("nothing saved", {"allergies": [], "disliked_ingredients": []}, False),
]
CASES = pytest.mark.parametrize(
    "row,unchecked", [(r, u) for _, r, u in PROFILES], ids=[n for n, _, _ in PROFILES]
)


def _repo(row: Any) -> MagicMock:
    repo = MagicMock()
    if isinstance(row, Exception):
        repo.get_profile = AsyncMock(side_effect=row)
    else:
        repo.get_profile = AsyncMock(return_value=row)
    repo.get_all_pantry_items = AsyncMock(return_value=[_item("rice")])
    repo.get_user_recipes = AsyncMock(return_value=[])
    repo.get_recent_meal_servings = AsyncMock(return_value=[])
    repo.get_household_size = AsyncMock(return_value=None)
    return repo


def _db(row: Any) -> Any:
    """Every `get_repository()` answers with a repo whose profile read behaves like `row`."""
    return patch("bubbly_chef.repository.supabase_repo._repository", _repo(row))


def _ai(result: Any) -> MagicMock:
    ai = MagicMock()
    ai.complete = AsyncMock(return_value=result)
    return ai


def _state(text: str = "make me dinner", **extra: Any) -> dict[str, Any]:
    return {
        "input_text": text,
        "errors": [],
        "warnings": [],
        "session": None,
        "user_id": USER,
        **extra,
    }


def _llm_card() -> LLMRecipeResult:
    return LLMRecipeResult(
        title="Rice Bowl",
        description="d",
        ingredients=[{"name": "rice", "quantity": 1, "unit": "cup"}],
        instructions=["cook"],
    )


def _refined() -> AIRecipeOutput:
    return AIRecipeOutput(
        title="Satay",
        description="d",
        ingredients=[AIRecipeIngredient(name="chicken")],
        instructions=["cook"],
    )


def _nodes_ai(ai: Any) -> Any:
    return patch("bubbly_chef.workflows.recipe.nodes.get_ai_manager", MagicMock(return_value=ai))


class TestTheRead:
    @CASES
    @pytest.mark.asyncio
    async def test_checked_says_whether_the_profile_was_read(
        self, row: Any, unchecked: bool
    ) -> None:
        with _db(row):
            got = await get_stored_food_exclusions(USER)
        assert got.checked is not unchecked
        assert got.allergies == ()

    @pytest.mark.asyncio
    async def test_no_user_id_is_nothing_saved(self) -> None:
        assert (await get_stored_food_exclusions("")).checked is True


class TestChatRecipeCard:
    @CASES
    @pytest.mark.asyncio
    async def test_direct_card(self, row: Any, unchecked: bool) -> None:
        from bubbly_chef.workflows.recipe.nodes import generate_grounded_recipe

        with _db(row), _nodes_ai(_ai(_llm_card())):
            out = await generate_grounded_recipe(_state(selected_recipe_name="Rice Bowl"))
        assert out["proposal"].recipe.allergies_unchecked is unchecked
        assert "kept out" not in out["assistant_message"]

    @CASES
    @pytest.mark.asyncio
    async def test_card_after_constraint_extraction(self, row: Any, unchecked: bool) -> None:
        from bubbly_chef.models.recipe import RecipeConstraints
        from bubbly_chef.workflows.recipe import nodes

        with _db(row), _nodes_ai(_ai(RecipeConstraints())):
            state = await nodes.extract_recipe_constraints(_state(selected_recipe_name="Rice Bowl"))
        with _db(row), _nodes_ai(_ai(_llm_card())):
            out = await nodes.generate_grounded_recipe(state)
        assert out["proposal"].recipe.allergies_unchecked is unchecked

    @CASES
    @pytest.mark.asyncio
    async def test_brainstorm_pick(self, row: Any, unchecked: bool) -> None:
        from bubbly_chef.workflows.recipe import nodes

        with (
            _db(row),
            _nodes_ai(_ai(_llm_card())),
            patch.object(nodes, "search_recipe", AsyncMock(return_value=None)),
        ):
            researched = await nodes.research_recipe(_state(selected_recipe_name="Rice Bowl"))
            out = await nodes.generate_grounded_recipe(researched)
        assert out["proposal"].recipe.allergies_unchecked is unchecked

    def test_the_graph_keeps_the_flag_between_nodes(self) -> None:
        # LangGraph drops keys the state type doesn't declare.
        assert "allergies_unchecked" in WorkflowState.__annotations__


class TestBrainstorm:
    async def _run(self, row: Any, reply: str) -> dict[str, Any]:
        from bubbly_chef.workflows.recipe.nodes import brainstorm_recipe_ideas

        with _db(row), _nodes_ai(_ai(reply)):
            return dict(
                await brainstorm_recipe_ideas(
                    _state(scored_pantry_items=[{"name": "rice"}], recipe_constraints={})
                )
            )

    @CASES
    @pytest.mark.asyncio
    async def test_ideas_are_flagged_beside_the_names(self, row: Any, unchecked: bool) -> None:
        from bubbly_chef.workflows.router import _build_envelope_from_state

        out = await self._run(row, "1. **Rice Bowl**\n2. **Fried Rice**")
        envelope = _build_envelope_from_state(out, "dinner ideas", None)

        assert envelope.metadata["brainstorm_ideas"] == ["Rice Bowl", "Fried Rice"]
        assert envelope.metadata["allergies_unchecked"] is unchecked
        # The idea cards carry the line, so the text doesn't repeat it.
        assert NOTICE not in out["assistant_message"]

    @CASES
    @pytest.mark.asyncio
    async def test_ideas_with_no_cards_carry_the_line_in_the_text(
        self, row: Any, unchecked: bool
    ) -> None:
        out = await self._run(row, "You could make a rice bowl or fried rice.")
        assert (NOTICE in out["assistant_message"]) is unchecked


class TestRefine:
    async def _chat(self, row: Any, pinned: RecipeCard) -> dict[str, Any]:
        from bubbly_chef.workflows.recipe.nodes import refine_recipe_node

        with _db(row), _nodes_ai(_ai(_refined())):
            return dict(
                await refine_recipe_node(
                    _state(
                        "make it spicier",
                        session={"metadata": {"picked_recipe": pinned.model_dump(mode="json")}},
                    )
                )
            )

    @CASES
    @pytest.mark.asyncio
    async def test_chat_refine(self, row: Any, unchecked: bool) -> None:
        out = await self._chat(row, RecipeCard(title="Satay"))
        assert out["proposal"].recipe.allergies_unchecked is unchecked
        assert "kept out" not in out["assistant_message"]

    @pytest.mark.asyncio
    async def test_a_later_working_read_judges_itself_and_sees_the_cards_allergen(self) -> None:
        from bubbly_chef.models.recipe import Ingredient

        pinned = RecipeCard(
            title="Satay",
            ingredients=[Ingredient(name="peanut sauce")],
            allergies_unchecked=True,
        )
        ai = _ai(
            AIRecipeOutput(
                title="Satay",
                description="d",
                ingredients=[AIRecipeIngredient(name="peanut sauce")],
                instructions=["cook"],
            )
        )
        from bubbly_chef.workflows.recipe.nodes import refine_recipe_node

        with _db({"allergies": ["peanut"]}), _nodes_ai(ai):
            out = await refine_recipe_node(
                _state(
                    "make it spicier",
                    session={"metadata": {"picked_recipe": pinned.model_dump(mode="json")}},
                )
            )
        assert out["proposal"].recipe.allergies_unchecked is False
        assert "peanut" in out["assistant_message"]
        assert "kept out" not in out["assistant_message"]

    @CASES
    @pytest.mark.asyncio
    async def test_library_refine_route(self, row: Any, unchecked: bool) -> None:
        from bubbly_chef.api.routes.recipes_ai import RefineRequest, refine_recipe

        with _db(row), patch(
            "bubbly_chef.api.deps.get_ai_manager", MagicMock(return_value=_ai(_refined()))
        ):
            out = await refine_recipe(
                RefineRequest(recipe={"title": "Satay"}, prompt="spicier"), user_id=USER
            )
        assert out["recipe"]["allergies_unchecked"] is unchecked


class TestGenerateRoute:
    @CASES
    @pytest.mark.asyncio
    async def test_generate(self, row: Any, unchecked: bool) -> None:
        from bubbly_chef.api.routes.recipes_ai import GenerateRequest, generate_recipe

        with _db(row), patch(
            "bubbly_chef.api.deps.get_ai_manager", MagicMock(return_value=_ai(_refined()))
        ):
            out = await generate_recipe(GenerateRequest(prompt="satay"), user_id=USER)
        assert out["recipe"]["allergies_unchecked"] is unchecked


def _meal_nodes(ai: Any) -> ExitStack:
    stack = ExitStack()
    # Keep the pantry/AI/extraction fakes, but let the profile read go to `_db`.
    for p in _meal_patches(ai):
        if p.attribute != "get_repository":
            stack.enter_context(p)
    return stack


def _plan_state() -> dict[str, Any]:
    option = MealOption(
        option_id="opt_1",
        title="Night",
        dishes=[
            MealDishOutline(role="main", name="Noodles", key_ingredients=["noodles"]),
            MealDishOutline(role="side", name="Slaw", key_ingredients=["cabbage"]),
        ],
    )
    plan = MealPlanSessionState(options=[option], servings=2, constraints=MealConstraintsEcho())
    return _state(
        "Night",
        session={"metadata": {"meal_plan": plan.model_dump(mode="json")}},
        context={"meal_option_id": "opt_1"},
    )


class TestMeals:
    @CASES
    @pytest.mark.asyncio
    async def test_options(self, row: Any, unchecked: bool) -> None:
        from bubbly_chef.workflows.meal.nodes import meal_options_stage

        ai = _ai(
            MealOptionsLLMResult(
                options=[_option(f"Meal {i}", f"Main {i}", ["rice"]) for i in range(3)]
            )
        )
        with _db(row), _meal_nodes(ai):
            out = await meal_options_stage(_state("what's for dinner?"))
        assert out["proposal"].allergies_unchecked is unchecked

    @CASES
    @pytest.mark.asyncio
    async def test_pick(self, row: Any, unchecked: bool) -> None:
        from bubbly_chef.workflows.meal.nodes import meal_pick_stage

        with _db(row), _meal_nodes(_ai(_llm_card())):
            out = await meal_pick_stage(_plan_state())
        assert out["proposal"].allergies_unchecked is unchecked
        assert [d.recipe.allergies_unchecked for d in out["proposal"].dishes] == [unchecked] * 2


def _loaded_meal() -> MagicMock:
    loaded = MagicMock()
    loaded.dishes = [{"role": "main", "position": 0, "recipe": {"title": "Noodles"}}]
    loaded.constraints_echo = MealConstraintsEcho()
    loaded.title = "Night"
    loaded.servings = 2
    return loaded


class TestMealScreen:
    @CASES
    @pytest.mark.asyncio
    async def test_side_alternatives(self, row: Any, unchecked: bool) -> None:
        from bubbly_chef.api.routes.meals_ai import SideAlternativesRequest, side_alternatives

        ai = _ai(
            MealSideAlternativesLLMResult(
                alternatives=[{"role": "side", "name": "Slaw", "key_ingredients": ["cabbage"]}]
            )
        )
        with (
            _db(row),
            patch("bubbly_chef.workflows.meal.sides._load_meal", AsyncMock(return_value=_loaded_meal())),
            patch("bubbly_chef.api.routes.meals_ai.get_ai_manager", MagicMock(return_value=ai)),
        ):
            out = await side_alternatives(SideAlternativesRequest(meal_id="m1"), user_id=USER)
        assert out.allergies_unchecked is unchecked

    @CASES
    @pytest.mark.asyncio
    async def test_expanded_dish(self, row: Any, unchecked: bool) -> None:
        from bubbly_chef.workflows.meal.sides import expand_meal_dish

        with (
            _db(row),
            patch("bubbly_chef.workflows.meal.sides._load_meal", AsyncMock(return_value=_loaded_meal())),
        ):
            recipe = await expand_meal_dish(
                user_id=USER,
                meal_id="m1",
                position=1,
                outline=MealDishOutline(role="side", name="Slaw", key_ingredients=["cabbage"]),
                repo=MagicMock(),
                ai_manager=_ai(_llm_card()),
            )
        assert recipe.allergies_unchecked is unchecked


class TestHomePicks:
    async def _get(self, row: Any) -> tuple[Any, MagicMock]:
        repo = _repo(row)
        repo.get_user_recipes = AsyncMock(return_value=[_recipe("r1", "Plain Rice", ["rice"])])
        ai = _ai(GeneratedIdea(title="Rice cakes", why="rice", ingredients=["rice"]))
        response = await get_suggestions(USER, repo=repo, ai_manager=ai)
        return response, repo

    @CASES
    @pytest.mark.asyncio
    async def test_flag_and_cache(self, row: Any, unchecked: bool) -> None:
        clear_suggestions_cache()
        first, _ = await self._get(row)
        assert first.picks
        assert first.allergies_unchecked is unchecked

        # An unchecked answer is never served again: the next read is its own.
        second, repo = await self._get({"allergies": []})
        assert second.allergies_unchecked is False
        assert repo.get_profile.await_count == (1 if unchecked else 0)
        clear_suggestions_cache()
