"""Data access for post-cook feedback (`recipe_feedback`, migration 00021).

Kept out of `supabase_repo.py` on purpose: the Kitchen Answers PRD splits that
1,900-line class by aggregate as screens move to direct endpoints, so new
aggregates start in their own module. It shares the one service-role client
`SupabaseRepository` already holds.

The service role bypasses RLS, so every method scopes by `user_id` itself, and
the write first checks that the recipe or meal is the caller's: otherwise a
user could attach feedback to someone else's recipe by guessing its id.
"""

from __future__ import annotations

from typing import Any, cast
from uuid import UUID

from supabase import Client

from bubbly_chef.models.feedback import FeedbackRequest
from bubbly_chef.repository.supabase_repo import get_repository


class FeedbackTargetNotFoundError(LookupError):
    """The recipe or meal does not exist, or is not this user's."""


class FeedbackRepository:
    """Reads and writes `recipe_feedback` rows for one user at a time."""

    def __init__(self, client: Client) -> None:
        self.client = client

    async def _owns(self, table: str, user_id: str, row_id: UUID) -> bool:
        result = (
            self.client.table(table)
            .select("id")
            .eq("id", str(row_id))
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        )
        return bool(result.data)

    async def add_feedback(self, user_id: str, feedback: FeedbackRequest) -> dict[str, Any]:
        """Store one feedback row and return it.

        Raises `FeedbackTargetNotFoundError` when the recipe or meal isn't the user's.
        """
        if feedback.recipe_id is not None:
            table, target_id = "recipes", feedback.recipe_id
        else:
            assert feedback.meal_id is not None  # the request model guarantees one target
            table, target_id = "meals", feedback.meal_id
        if not await self._owns(table, user_id, target_id):
            raise FeedbackTargetNotFoundError(f"{table[:-1]} {target_id} not found")

        row = {
            "user_id": user_id,
            "recipe_id": str(feedback.recipe_id) if feedback.recipe_id else None,
            "meal_id": str(feedback.meal_id) if feedback.meal_id else None,
            "thumb": feedback.thumb,
            "would_make_again": feedback.would_make_again,
        }
        result = self.client.table("recipe_feedback").insert(row).execute()
        if not result.data:
            raise RuntimeError("feedback insert returned no row")
        return cast(dict[str, Any], result.data[0])


async def get_feedback_repository() -> FeedbackRepository:
    """A `FeedbackRepository` on the shared service-role client."""
    repo = await get_repository()
    return FeedbackRepository(repo.client)
