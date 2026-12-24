"""Data access for the taste profile (migration 00023, plus the feedback it reads).

Its own module for the same reason as `feedback_repo.py`: new aggregates stay out
of `supabase_repo.py`. The service role bypasses RLS, so every query scopes by
`user_id` itself.
"""

from __future__ import annotations

import json
from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, cast

from supabase import Client

from bubbly_chef.domain.taste import OverrideAction, TraitId, TraitKind
from bubbly_chef.repository.supabase_repo import get_repository

# Newest answers win, so a long history adds nothing past this.
_FEEDBACK_LIMIT = 500


@dataclass(frozen=True)
class StoredEmbedding:
    """One recipe's vector and the hash of the text it was made from."""

    content_hash: str
    vector: list[float]


def _rows(data: Any) -> list[dict[str, Any]]:
    return cast(list[dict[str, Any]], list(data or []))


class TasteRepository:
    """Reads the taste signals and stores embeddings and overrides for one user at a time."""

    def __init__(self, client: Client) -> None:
        self.client = client

    async def get_feedback(self, user_id: str) -> list[dict[str, Any]]:
        """The user's post-cook answers, newest first."""
        result = (
            self.client.table("recipe_feedback")
            .select("recipe_id, meal_id, thumb, would_make_again")
            .eq("user_id", user_id)
            .order("created_at", desc=True)
            .limit(_FEEDBACK_LIMIT)
            .execute()
        )
        return _rows(result.data)

    async def get_dishes_by_meal(self, user_id: str) -> dict[str, list[str]]:
        """Recipe ids per meal, so a meal's answer can speak for its dishes."""
        result = (
            self.client.table("meal_dishes")
            .select("meal_id, recipe_id")
            .eq("user_id", user_id)
            .execute()
        )
        dishes: dict[str, list[str]] = defaultdict(list)
        for row in _rows(result.data):
            dishes[str(row["meal_id"])].append(str(row["recipe_id"]))
        return dict(dishes)

    async def get_overrides(self, user_id: str) -> dict[TraitId, OverrideAction]:
        """What the user boosted or removed."""
        result = (
            self.client.table("taste_overrides")
            .select("kind, key, action")
            .eq("user_id", user_id)
            .execute()
        )
        return {
            (cast(TraitKind, row["kind"]), str(row["key"])): cast(OverrideAction, row["action"])
            for row in _rows(result.data)
        }

    async def set_override(
        self, user_id: str, kind: TraitKind, key: str, action: OverrideAction | None
    ) -> None:
        """Store an edit, or clear it when `action` is None."""
        table = self.client.table("taste_overrides")
        if action is None:
            table.delete().eq("user_id", user_id).eq("kind", kind).eq("key", key).execute()
            return
        table.upsert(
            {
                "user_id": user_id,
                "kind": kind,
                "key": key,
                "action": action,
                "updated_at": datetime.now(UTC).isoformat(),
            },
            on_conflict="user_id,kind,key",
        ).execute()

    async def get_embeddings(self, user_id: str, model: str) -> dict[str, StoredEmbedding]:
        """The user's recipe vectors made by `model`, keyed by recipe id."""
        result = (
            self.client.table("recipe_embeddings")
            .select("recipe_id, content_hash, embedding")
            .eq("user_id", user_id)
            .eq("model", model)
            .execute()
        )
        out: dict[str, StoredEmbedding] = {}
        for row in _rows(result.data):
            # PostgREST returns a pgvector value as its text form, "[0.1,0.2]".
            value = row["embedding"]
            vector = json.loads(value) if isinstance(value, str) else value
            out[str(row["recipe_id"])] = StoredEmbedding(
                str(row["content_hash"]), [float(x) for x in vector]
            )
        return out

    async def save_embeddings(
        self, user_id: str, model: str, embeddings: dict[str, StoredEmbedding]
    ) -> None:
        """Insert or replace vectors, keyed by recipe id."""
        if not embeddings:
            return
        now = datetime.now(UTC).isoformat()
        self.client.table("recipe_embeddings").upsert(
            [
                {
                    "recipe_id": recipe_id,
                    "user_id": user_id,
                    "model": model,
                    "content_hash": stored.content_hash,
                    "embedding": json.dumps(stored.vector),
                    "updated_at": now,
                }
                for recipe_id, stored in embeddings.items()
            ],
            on_conflict="recipe_id",
        ).execute()


async def get_taste_repository() -> TasteRepository:
    """A `TasteRepository` on the shared service-role client."""
    repo = await get_repository()
    return TasteRepository(repo.client)
