"""Issue #976: a recipe saved through `/v1/workflows/apply` keeps "couldn't check".

With the columns (migration 00024) and without them, when the save still works.
"""

from typing import Any
from unittest.mock import MagicMock

import pytest
from postgrest.exceptions import APIError

from bubbly_chef.models.recipe import RecipeCard
from bubbly_chef.repository.supabase_repo import SupabaseRepository

FLAGS = {"allergies_unchecked", "diet_unchecked"}
NO_COLUMN = [
    {
        "code": "PGRST204",
        "message": "Could not find the 'diet_unchecked' column of 'recipes' in the schema cache",
    },
    {"code": "42703", "message": 'column "allergies_unchecked" of relation "recipes" ...'},
]


def _repo(refuse: dict[str, str] | None = None) -> tuple[SupabaseRepository, list[dict[str, Any]]]:
    """A repository whose `recipes` insert answers a row naming a flag with `refuse`."""
    written: list[dict[str, Any]] = []

    def insert(row: dict[str, Any]) -> MagicMock:
        written.append(row)
        query = MagicMock()
        if refuse and FLAGS & row.keys():
            query.execute.side_effect = APIError(refuse)
        return query

    repo = SupabaseRepository.__new__(SupabaseRepository)
    repo.client = MagicMock()
    repo.client.table.return_value.insert.side_effect = insert
    return repo, written


@pytest.mark.parametrize(
    "allergies,diet", [(True, True), (True, False), (False, True), (False, False)]
)
@pytest.mark.asyncio
async def test_keeps_each_flag_that_is_set(allergies: bool, diet: bool) -> None:
    repo, written = _repo()
    card = RecipeCard(title="Rice Bowl", allergies_unchecked=allergies, diet_unchecked=diet)
    await repo.add_recipe("u1", card)
    assert len(written) == 1
    assert written[0].get("allergies_unchecked", False) is allergies
    assert written[0].get("diet_unchecked", False) is diet


@pytest.mark.parametrize("error", NO_COLUMN)
@pytest.mark.asyncio
async def test_still_saves_before_the_migration(error: dict[str, str]) -> None:
    repo, written = _repo(error)
    await repo.add_recipe("u1", RecipeCard(title="Rice Bowl", allergies_unchecked=True))
    assert len(written) == 2
    assert written[1]["title"] == "Rice Bowl"
    assert not FLAGS & written[1].keys()


@pytest.mark.parametrize(
    "error",
    [
        {"code": "PGRST204", "message": "Could not find the 'cuisine' column of 'recipes'"},
        {"code": "23505", "message": "duplicate key: allergies_unchecked"},
    ],
)
@pytest.mark.asyncio
async def test_any_other_error_is_a_failure_with_no_second_try(error: dict[str, str]) -> None:
    repo, written = _repo(error)
    with pytest.raises(APIError):
        await repo.add_recipe("u1", RecipeCard(title="Rice Bowl", allergies_unchecked=True))
    assert len(written) == 1
