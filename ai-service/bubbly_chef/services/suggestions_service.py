"""Business logic for GET /v1/suggestions, the home answer card (Kitchen Answers PRD).

The card shows three picks for the current meal window without going through
the chat intent router:

* At least two of the three come from the user's saved or imported recipes,
  ranked deterministically (`services/suggestions_ranking.py`). At most one is
  a generated idea, labelled as generated, and it only fills a slot the saved
  recipes leave open. With fewer than two saved recipes that fit, the card gets
  what there is (saved ones plus at most one idea) and `state: few_saved`; the
  rule caps invention, it never pads the card with more of it.
* An empty pantry (no usable stock) returns `state: empty_pantry` and no picks,
  so the card can prompt a scan or an add instead of inventing recipes.
* Picks made while the profile can't be read are marked `allergies_unchecked`
  and never cached, so the next request reads the profile again (#968).
* Picks are fixed per meal window: cached by user + window + the window's date
  + variant. `variant` > 0 is "show me others". The empty-pantry answer is not
  cached, so adding food shows picks straight away.
* `use` (the rescue strip's "Use this", #930) narrows the whole ranked list to
  recipes that cook with one pantry item, and builds the idea around it. Each
  item is cached on its own. An item that has left usable stock gives no picks
  and no AI call.

Guests are ordinary (anonymous) Supabase users here: no profile row just means
no stored allergies or dislikes and the default expiry priority.
"""

from __future__ import annotations

import logging
from collections import OrderedDict
from datetime import UTC, date, datetime, timedelta, tzinfo
from uuid import UUID

from bubbly_chef.ai.manager import AIManager, NoProviderAvailableError
from bubbly_chef.config import settings
from bubbly_chef.domain.diet_terms import mentions
from bubbly_chef.domain.expiry_priority import ExpiryPriority, coerce_expiry_priority
from bubbly_chef.domain.meal_window import MealWindow, meal_window_at, parse_hhmm
from bubbly_chef.domain.stock import filter_usable_pantry_items
from bubbly_chef.models.pantry import PantryItem
from bubbly_chef.models.suggestions import (
    GeneratedIdea,
    SuggestionPick,
    SuggestionsResponse,
)
from bubbly_chef.prompts.suggestions import IDEA_PROMPT, MEAL_WORDS, MUST_USE_RULE
from bubbly_chef.repository.supabase_repo import SupabaseRepository
from bubbly_chef.repository.taste_repo import TasteRepository
from bubbly_chef.services.allergen_guard import card_allergens
from bubbly_chef.services.food_exclusions import (
    FoodExclusions,
    allergy_never_block,
    dislikes_block,
    exclusions_from_profile,
)
from bubbly_chef.services.suggestions_ranking import (
    RankedCandidate,
    expiry_urgency_by_item,
    focus_on_item,
    rank_saved_recipes,
    rotate_for_variant,
    why_for,
)
from bubbly_chef.services.taste_service import load_taste, schedule_embedding

logger = logging.getLogger(__name__)

PICKS_PER_CARD = 3
_MAX_WHY_CHARS = 60
_GENERATED_WHY_FALLBACK = "a new idea from your pantry"

# ---------------------------------------------------------------------------
# Per-window cache: (user_id, window, window_date, variant, use) -> response.
# One process, LRU-bounded, no TTL: once the window or date moves on the old
# key is never looked up again. Same shape as `dashboard_service`'s cache.
# ---------------------------------------------------------------------------
_CACHE_MAX_SIZE = 2048
_CacheKey = tuple[str, str, str, int, str]
_cache: OrderedDict[_CacheKey, SuggestionsResponse] = OrderedDict()


def _cache_get(key: _CacheKey) -> SuggestionsResponse | None:
    if key not in _cache:
        return None
    _cache.move_to_end(key)
    return _cache[key]


def _cache_put(key: _CacheKey, value: SuggestionsResponse) -> None:
    _cache[key] = value
    _cache.move_to_end(key)
    while len(_cache) > _CACHE_MAX_SIZE:
        _cache.popitem(last=False)


def forget_suggestions(user_id: str) -> None:
    """Drop one user's cached picks, so a taste edit shows on the next load."""
    for key in [k for k in _cache if k[0] == user_id]:
        del _cache[key]


def clear_suggestions_cache() -> None:
    """Test-only helper to reset the module-level cache between test cases."""
    _cache.clear()


def local_time(
    now_utc: datetime, *, tz: tzinfo | None = None, tz_offset_minutes: int = 0
) -> datetime:
    """The client's local wall-clock time: an IANA zone wins over a bare offset."""
    if tz is not None:
        return now_utc.astimezone(tz)
    return now_utc + timedelta(minutes=tz_offset_minutes)


def current_window(local_now: datetime) -> tuple[MealWindow, date]:
    """The meal window and the date it started on, for this local time, per Settings."""
    return meal_window_at(
        local_now,
        breakfast_start=parse_hhmm(settings.suggestion_window_breakfast_start),
        lunch_start=parse_hhmm(settings.suggestion_window_lunch_start),
        dinner_start=parse_hhmm(settings.suggestion_window_dinner_start),
        late_snack_start=parse_hhmm(settings.suggestion_window_late_snack_start),
    )


def _saved_pick(candidate: RankedCandidate) -> SuggestionPick:
    return SuggestionPick(
        kind="imported" if candidate.kind == "imported" else "saved",
        generated=False,
        # Already validated: `match_ingredients` rejects an id that isn't a UUID.
        recipe_id=UUID(candidate.recipe_id),
        title=candidate.title,
        why=why_for(candidate),
        total_time_minutes=candidate.total_time_minutes,
        uses=candidate.uses,
        missing_count=candidate.missing_count,
    )


def _pantry_lines(
    pantry_items: list[PantryItem],
    exclusions: FoodExclusions,
    priority: ExpiryPriority,
    today: date,
) -> str:
    """The pantry for the idea prompt, most urgent first, allergens left out."""
    urgency = expiry_urgency_by_item(pantry_items, exclusions.allergies, priority, today)
    safe = [
        item
        for item in pantry_items
        if not card_allergens(exclusions.allergies, item.name, [])
        and not any(mentions(d, item.name, plant_markers=False) for d in exclusions.dislikes)
    ]
    safe.sort(key=lambda item: -urgency.get(str(item.id), 0.0))
    lines = [
        f"- {item.name}" + (" (expiring)" if urgency.get(str(item.id), 0.0) > 0 else "")
        for item in safe[:25]
    ]
    return "\n".join(lines)


async def _generate_idea(
    ai_manager: AIManager,
    *,
    window: MealWindow,
    pantry_items: list[PantryItem],
    exclusions: FoodExclusions,
    priority: ExpiryPriority,
    today: date,
    avoid_titles: list[str],
    must_use: str | None = None,
) -> SuggestionPick | None:
    """One generated idea for the open slot, or None. Never raises.

    The result is checked against the user's allergies and dislikes
    deterministically; an idea that names one is dropped, not shown (the card
    simply has one fewer pick), so the model is never the only line of defence.
    """
    pantry = _pantry_lines(pantry_items, exclusions, priority, today)
    if not pantry:
        return None
    if must_use is not None and (
        card_allergens(exclusions.allergies, must_use, [])
        or any(mentions(d, must_use, plant_markers=False) for d in exclusions.dislikes)
    ):
        # The one food the idea must use is one the user can't or won't eat.
        return None
    prompt = IDEA_PROMPT.format(
        meal=MEAL_WORDS[window],
        pantry=pantry,
        must_use=MUST_USE_RULE.format(item=must_use) if must_use else "",
        avoid=", ".join(avoid_titles) if avoid_titles else "nothing",
        allergies=allergy_never_block(exclusions.allergies),
        dislikes=dislikes_block(exclusions.dislikes),
    )
    try:
        result = await ai_manager.complete(
            prompt=prompt, response_schema=GeneratedIdea, temperature=0.7
        )
    except NoProviderAvailableError:
        logger.info("Suggestions: no AI provider available; no generated pick")
        return None
    except Exception:  # noqa: BLE001 — a failed idea leaves the slot empty, never fails the card
        logger.exception("Suggestions: generated pick failed")
        return None
    if not isinstance(result, GeneratedIdea) or not result.title.strip():
        return None

    title = result.title.strip()
    ingredients = [i.strip() for i in result.ingredients if i and i.strip()]
    if card_allergens(exclusions.allergies, title, ingredients):
        logger.warning("Suggestions: generated idea named an allergen; dropped")
        return None
    if any(
        mentions(d, text, plant_markers=False)
        for d in exclusions.dislikes
        for text in [title, *ingredients]
    ):
        return None
    if title.lower() in {t.lower() for t in avoid_titles}:
        return None
    if must_use is not None and not any(
        mentions(must_use, text, plant_markers=False)
        or mentions(text, must_use, plant_markers=False)
        for text in [title, *ingredients]
    ):
        logger.info("Suggestions: generated idea left out the item it had to use; dropped")
        return None

    why = " ".join(result.why.split())[:_MAX_WHY_CHARS] or _GENERATED_WHY_FALLBACK
    return SuggestionPick(
        kind="generated",
        generated=True,
        recipe_id=None,
        title=title,
        why=why,
        total_time_minutes=result.total_time_minutes,
        ingredients=ingredients,
    )


async def get_suggestions(
    user_id: str,
    *,
    repo: SupabaseRepository,
    ai_manager: AIManager,
    now: datetime | None = None,
    tz: tzinfo | None = None,
    tz_offset_minutes: int = 0,
    variant: int = 0,
    use: str | None = None,
) -> SuggestionsResponse:
    """The home card's picks for this user's current meal window.

    `use` is a pantry item's name; a blank one means no filter.

    Repository failures reading the pantry or recipes propagate (there is no
    card without them); a profile read failure degrades to no stored
    exclusions, and an AI failure to no generated pick.
    """
    now = now or datetime.now(UTC)
    local_now = local_time(now, tz=tz, tz_offset_minutes=tz_offset_minutes)
    window, window_date = current_window(local_now)

    focus = " ".join((use or "").split()).lower() or None

    cache_key: _CacheKey = (user_id, window, window_date.isoformat(), variant, focus or "")
    cached = _cache_get(cache_key)
    if cached is not None:
        return cached

    pantry_items = filter_usable_pantry_items(
        await repo.get_all_pantry_items(user_id), today=local_now.date()
    )
    if not pantry_items:
        return SuggestionsResponse(
            state="empty_pantry",
            window=window,
            window_date=window_date,
            variant=variant,
            use=focus,
            picks=[],
            generated_at=now,
        )
    focus_items = [i for i in pantry_items if " ".join(i.name.split()).lower() == focus]
    if focus is not None and not focus_items:
        # Used up or edited since the strip was drawn. Not cached: it may come back.
        return SuggestionsResponse(
            state="few_saved",
            window=window,
            window_date=window_date,
            variant=variant,
            use=focus,
            picks=[],
            generated_at=now,
        )

    recipes = await repo.get_user_recipes(user_id)
    try:
        profile = await repo.get_profile(user_id)
        exclusions = exclusions_from_profile(profile)
    except Exception as e:  # noqa: BLE001 — an unreadable profile must not break the card
        logger.warning("Suggestions: could not read profile for %s: %s", user_id, e)
        profile = None
        exclusions = FoodExclusions(checked=False)
    priority = coerce_expiry_priority((profile or {}).get("expiry_priority"))

    taste_repo = TasteRepository(repo.client)
    taste = await load_taste(user_id, recipes, taste_repo, today=local_now.date())
    schedule_embedding(user_id, recipes, taste.embeddings, taste_repo, ai_manager)

    ranked = rank_saved_recipes(
        recipes,
        pantry_items,
        window=window,
        exclusions=exclusions,
        expiry_priority=priority,
        weight_pantry=settings.suggestion_weight_pantry,
        weight_expiry=settings.suggestion_weight_expiry,
        weight_taste=settings.suggestion_weight_taste,
        taste=taste.profile.scores,
        today=local_now.date(),
    )
    if focus is not None:
        ranked = focus_on_item(ranked, recipes, focus_items)
    saved = rotate_for_variant(ranked, variant, PICKS_PER_CARD)[:PICKS_PER_CARD]
    picks = [_saved_pick(candidate) for candidate in saved]

    if len(picks) < PICKS_PER_CARD:
        idea = await _generate_idea(
            ai_manager,
            window=window,
            pantry_items=pantry_items,
            exclusions=exclusions,
            priority=priority,
            today=local_now.date(),
            avoid_titles=[c.title for c in ranked],
            must_use=focus,
        )
        if idea is not None:
            picks.append(idea)

    saved_count = sum(1 for p in picks if not p.generated)
    response = SuggestionsResponse(
        state="ok" if saved_count >= 2 else "few_saved",
        window=window,
        window_date=window_date,
        variant=variant,
        use=focus,
        picks=picks,
        generated_at=now,
        allergies_unchecked=not exclusions.checked,
    )
    if exclusions.checked:
        _cache_put(cache_key, response)
    return response
