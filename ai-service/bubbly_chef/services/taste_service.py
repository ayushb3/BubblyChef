"""Loads, scores and edits a user's taste profile (Kitchen Answers PRD, week 3).

Taste only ever improves the ranking, so reading it may never break the home
card: a read that fails (a table not migrated yet, a blip) is logged and reads as
empty. Embeddings are made in the background, after the card has been answered.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import time
from collections.abc import Awaitable, Mapping, Sequence
from dataclasses import dataclass
from datetime import date
from typing import Any, TypeVar

from bubbly_chef.ai.manager import AIManager, NoProviderAvailableError
from bubbly_chef.config import settings
from bubbly_chef.domain.taste import (
    OverrideAction,
    TasteProfile,
    TraitId,
    build_taste_profile,
    newest_feedback,
    recipe_signal,
    trait_label,
)
from bubbly_chef.models.taste import TasteOverrideRequest, TasteResponse, TasteTrait
from bubbly_chef.repository.supabase_repo import SupabaseRepository
from bubbly_chef.repository.taste_repo import StoredEmbedding, TasteRepository
from bubbly_chef.services.suggestions_ranking import ingredient_names, recipe_kind

logger = logging.getLogger(__name__)

T = TypeVar("T")

# After a failed run, leave a user's embeddings alone this long rather than
# calling a provider that is down or over quota on every home load.
_EMBED_RETRY_SECONDS = 3600.0
_embed_tasks: dict[str, asyncio.Task[None]] = {}
_embed_failed_at: dict[str, float] = {}


@dataclass(frozen=True)
class LoadedTaste:
    """A profile together with the stored rows it was built from."""

    profile: TasteProfile
    overrides: dict[TraitId, OverrideAction]
    embeddings: dict[str, StoredEmbedding] | None  # None when they could not be read


async def _soft(read: Awaitable[T], empty: T, what: str) -> T:
    try:
        return await read
    except Exception as e:  # noqa: BLE001 — taste is a bonus; the card must still load
        logger.warning("Taste: could not read %s: %s", what, e)
        return empty


async def load_taste(
    user_id: str,
    recipes: Sequence[Mapping[str, Any]],
    repo: TasteRepository,
    *,
    today: date,
) -> LoadedTaste:
    """The user's taste profile over `recipes`. Never raises on a failed read."""
    feedback = await _soft(repo.get_feedback(user_id), [], "feedback")
    dishes: dict[str, list[str]] = {}
    if any(row.get("meal_id") for row in feedback):
        dishes = await _soft(repo.get_dishes_by_meal(user_id), {}, "meal dishes")
    overrides = await _soft(repo.get_overrides(user_id), {}, "overrides")
    embeddings: dict[str, StoredEmbedding] | None = await _soft(
        repo.get_embeddings(user_id, settings.embedding_model), None, "embeddings"
    )

    thumbs, again = newest_feedback(feedback, dishes)
    signals: dict[str, float] = {}
    for recipe in recipes:
        recipe_id = str(recipe.get("id"))
        signals[recipe_id] = recipe_signal(
            recipe,
            imported=recipe_kind(dict(recipe)) == "imported",
            thumb=thumbs.get(recipe_id),
            would_make_again=again.get(recipe_id),
        )
    profile = build_taste_profile(
        recipes,
        signals,
        overrides=overrides,
        embeddings={rid: e.vector for rid, e in (embeddings or {}).items()},
        today=today,
    )
    return LoadedTaste(profile, overrides, embeddings)


def embedding_text(recipe: Mapping[str, Any]) -> str:
    """What is embedded: what the dish is, not its amounts or steps."""
    parts = [
        str(recipe.get("title") or ""),
        str(recipe.get("cuisine") or ""),
        ", ".join(str(t) for t in recipe.get("tags") or []),
        ", ".join(ingredient_names(dict(recipe))),
        str(recipe.get("description") or "")[:300],
    ]
    return ". ".join(p.strip() for p in parts if p.strip())


def _hash(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


async def embed_missing(
    user_id: str,
    recipes: Sequence[Mapping[str, Any]],
    stored: Mapping[str, StoredEmbedding],
    repo: TasteRepository,
    ai_manager: AIManager,
) -> int:
    """Embed recipes with no vector, or one made from older text. Returns how many."""
    todo: dict[str, str] = {}
    for recipe in recipes:
        recipe_id, text = str(recipe.get("id")), embedding_text(recipe)
        current = stored.get(recipe_id)
        if text and (current is None or current.content_hash != _hash(text)):
            todo[recipe_id] = text
    if not todo:
        return 0
    vectors = await ai_manager.embed(
        list(todo.values()),
        model=settings.embedding_model,
        dimensions=settings.embedding_dimensions,
    )
    await repo.save_embeddings(
        user_id,
        settings.embedding_model,
        {
            recipe_id: StoredEmbedding(_hash(text), vector)
            for (recipe_id, text), vector in zip(todo.items(), vectors, strict=True)
        },
    )
    return len(todo)


def schedule_embedding(
    user_id: str,
    recipes: Sequence[Mapping[str, Any]],
    stored: Mapping[str, StoredEmbedding] | None,
    repo: TasteRepository,
    ai_manager: AIManager,
) -> None:
    """Run `embed_missing` in the background, one run per user at a time.

    Does nothing when `stored` is None: without knowing what is already stored,
    every recipe would be paid for again, and the save would likely fail too.
    """
    if stored is None or user_id in _embed_tasks:
        return
    failed_at = _embed_failed_at.get(user_id)
    if failed_at is not None and time.monotonic() - failed_at < _EMBED_RETRY_SECONDS:
        return

    async def run() -> None:
        try:
            count = await embed_missing(user_id, recipes, stored, repo, ai_manager)
            _embed_failed_at.pop(user_id, None)
            if count:
                logger.info("Taste: embedded %d recipes", count)
        except NoProviderAvailableError as e:
            _embed_failed_at[user_id] = time.monotonic()
            logger.info("Taste: no embedding provider available (%s)", e.kind)
        except Exception:  # noqa: BLE001 — background work; ranking falls back to traits
            _embed_failed_at[user_id] = time.monotonic()
            logger.exception("Taste: embedding recipes failed")
        finally:
            _embed_tasks.pop(user_id, None)

    _embed_tasks[user_id] = asyncio.create_task(run())


async def get_taste(
    user_id: str, repo: SupabaseRepository, taste_repo: TasteRepository
) -> TasteResponse:
    """The profile as shown on "Bubbles thinks you like..."."""
    recipes = await repo.get_user_recipes(user_id)
    taste = await load_taste(user_id, recipes, taste_repo, today=date.today())
    removed = sorted(trait for trait, action in taste.overrides.items() if action == "remove")
    return TasteResponse(
        state="ok" if taste.profile.shown else "learning",
        likes=[
            TasteTrait(
                kind=t.kind,
                key=t.key,
                label=t.label,
                recipe_count=t.recipe_count,
                boosted=t.boosted,
            )
            for t in taste.profile.shown
        ],
        removed=[
            TasteTrait(kind=kind, key=key, label=trait_label(kind, key)) for kind, key in removed
        ],
    )


async def edit_taste(
    user_id: str,
    edit: TasteOverrideRequest,
    repo: SupabaseRepository,
    taste_repo: TasteRepository,
) -> TasteResponse:
    """Apply one edit and return the updated profile. A failed write propagates."""
    action = None if edit.action == "clear" else edit.action
    await taste_repo.set_override(user_id, edit.kind, edit.key, action)
    return await get_taste(user_id, repo, taste_repo)
