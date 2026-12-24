"""Deterministic ranking of saved recipes for the home answer card (Kitchen Answers PRD).

GET /v1/suggestions picks from the user's saved and imported recipes here, with
no AI call: pantry fit, taste and expiry. Taste arrives already scored from
`domain/taste.py`. The one generated pick, when there is room for it, is the service's job
(`services/suggestions_service.py`), not this module's.

Order of operations, per the PRD's "Ranking" section:

1. Hard constraints filter first: a recipe whose title or ingredients name an
   allergy or a dislike (#500) is never a candidate. The meal window filters
   tagged recipes the same way (no breakfast at midnight).
2. Expiry urgency comes from the shared `score_and_rank` (the Recipe Grounding
   Workflow's pantry ranker), so the profile's expiry priority (#502) and the
   allergen filter apply exactly as they do in chat.
3. Pantry fit is `cook_matcher.match_ingredients` coverage, the same matcher
   the cook path uses, so "uses your spinach" agrees with what Cook will find.

Pure and synchronous: no I/O, no AI.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass, field, replace
from datetime import date, timedelta
from typing import Any

from bubbly_chef.domain.allergens import allergens_named
from bubbly_chef.domain.diet_terms import mentions
from bubbly_chef.domain.expiry_priority import ExpiryPriority, urgency_weights
from bubbly_chef.domain.meal_window import MealWindow, fits_window
from bubbly_chef.domain.taste import TasteScore
from bubbly_chef.models.pantry import PantryItem
from bubbly_chef.services.cook_matcher import match_ingredients
from bubbly_chef.services.dashboard_ranking import _parse_dt, _sortable_seconds
from bubbly_chef.services.food_exclusions import FoodExclusions
from bubbly_chef.workflows.recipe.nodes import score_and_rank

# Source types that mean the recipe came in from outside (a link, a video), as
# opposed to one saved from chat or typed in by hand.
_IMPORTED_SOURCE_TYPES = frozenset({"url", "video", "import", "imported", "tiktok", "instagram"})

# Match statuses where the pantry row covers the line. "shortfall" and
# "unit_conflict" are on hand but not (provably) enough, so they count as
# something to buy and keep "you have everything for it" honest.
_COVERED_STATUSES = frozenset({"ready", "substitute", "imprecise", "to_taste"})


@dataclass(frozen=True)
class RankedCandidate:
    """A saved recipe that passed the filters, with its score and the words for "why"."""

    recipe_id: str
    title: str
    kind: str  # "saved" | "imported"
    score: float
    total_time_minutes: int | None
    uses: list[str] = field(default_factory=list)
    expiring: list[str] = field(default_factory=list)
    missing_count: int = 0
    taste_match: str | None = None  # a liked trait it carries, e.g. "Italian"


def ingredient_names(recipe: dict[str, Any]) -> list[str]:
    """A recipe row's ingredient names, whichever of the two stored shapes it uses."""
    names: list[str] = []
    for ing in recipe.get("ingredients") or []:
        if isinstance(ing, str):
            name = ing
        elif isinstance(ing, dict):
            name = str(ing.get("name") or "")
        else:
            continue
        if name.strip():
            names.append(name.strip())
    return names


def _as_ingredient_dicts(recipe: dict[str, Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for ing in recipe.get("ingredients") or []:
        if isinstance(ing, dict):
            out.append(ing)
        elif isinstance(ing, str) and ing.strip():
            out.append({"name": ing.strip(), "quantity": None, "unit": None})
    return out


def names_excluded_food(text_fields: list[str], exclusions: FoodExclusions) -> bool:
    """True when any field names one of the user's allergies or dislikes."""
    if exclusions.allergies and allergens_named(exclusions.allergies, *text_fields):
        return True
    return any(
        mentions(dislike, text, plant_markers=False)
        for dislike in exclusions.dislikes
        for text in text_fields
    )


def recipe_kind(recipe: dict[str, Any]) -> str:
    """'imported' for a recipe that came from a link or video, else 'saved'."""
    source_type = str(recipe.get("source_type") or "").strip().lower()
    if source_type in _IMPORTED_SOURCE_TYPES or recipe.get("source_url"):
        return "imported"
    return "saved"


def expiry_urgency_by_item(
    pantry_items: list[PantryItem],
    allergies: tuple[str, ...],
    expiry_priority: ExpiryPriority,
    today: date | None = None,
) -> dict[str, float]:
    """Each pantry item's expiry urgency in [0, 1], keyed by item id.

    The points come from `score_and_rank` with no chat constraints, so they are
    the expiry points alone, scaled by the user's expiry priority; dividing by
    the "within 3 days" points puts them on 0-1. Off gives every item 0.
    `score_and_rank` keeps its top 15, so with more than 15 items expiring at
    once the least urgent of them read as 0 here.

    `today` is the client's local date. `score_and_rank` counts days from the
    server's own date, so each expiry is shifted by the difference to make it
    count from the client's day instead (the pantry filter and window already do).
    """
    near_points, _soon_points = urgency_weights(expiry_priority)
    if near_points <= 0:
        return {}
    shift = timedelta(days=(date.today() - today).days if today else 0)
    rows = [
        {
            "id": str(item.id),
            "name": item.name,
            "expiry_date": (item.expiry_date + shift).isoformat() if item.expiry_date else None,
        }
        for item in pantry_items
    ]
    scored = score_and_rank(rows, {}, list(allergies), expiry_priority)
    return {
        str(row["id"]): min(float(row.get("_score") or 0.0) / near_points, 1.0)
        for row in scored
        if float(row.get("_score") or 0.0) > 0
    }


def rank_saved_recipes(
    recipes: list[dict[str, Any]],
    pantry_items: list[PantryItem],
    *,
    window: MealWindow,
    exclusions: FoodExclusions,
    expiry_priority: ExpiryPriority,
    weight_pantry: float,
    weight_expiry: float,
    weight_taste: float = 0.0,
    taste: Mapping[str, TasteScore] | None = None,
    today: date | None = None,
) -> list[RankedCandidate]:
    """Every saved recipe that can be a pick right now, best first.

    A candidate must fit the window, name none of the user's allergies or
    dislikes, and use at least one thing in `pantry_items` (callers pass usable
    stock only): a saved recipe that uses nothing on hand is not something to
    cook right now. Ties go to the most recently saved, then the recipe id.
    """
    urgency = expiry_urgency_by_item(
        pantry_items, exclusions.allergies, expiry_priority, today
    )
    ranked: list[tuple[RankedCandidate, float]] = []

    for recipe in recipes:
        recipe_id = recipe.get("id")
        if recipe_id is None:
            continue
        title = str(recipe.get("title") or "").strip()
        if not title or not fits_window(recipe.get("meal_type"), window):
            continue
        if names_excluded_food([title, *ingredient_names(recipe)], exclusions):
            continue

        try:
            proposal = match_ingredients(
                recipe_id=str(recipe_id),
                recipe_title=title,
                recipe_ingredients=_as_ingredient_dicts(recipe),
                pantry_items=pantry_items,
            )
        except ValueError:
            # A malformed recipe id: skip the recipe, never fail the card.
            continue
        # `matches` also holds culinary staples presumed on hand ("assumed",
        # some "to_taste" lines) with no pantry row behind them. Those are
        # neither a reason to pick the recipe nor a gap in it, so they count
        # on neither side; only lines backed by a real pantry row are "uses".
        on_hand = [m for m in proposal.matches if m.pantry_item_id is not None]
        if not on_hand:
            continue
        covered = sum(1 for m in on_hand if m.status in _COVERED_STATUSES)
        short = len(on_hand) - covered  # shortfall / unit_conflict: on hand, not enough
        pantry_fit = covered / (len(on_hand) + len(proposal.missing))

        best_urgency = 0.0
        uses_with_urgency: list[tuple[float, str]] = []
        for match in on_hand:
            name = (match.pantry_item_name or match.ingredient_name or "").strip().lower()
            if not name:
                continue
            item_urgency = urgency.get(str(match.pantry_item_id), 0.0)
            best_urgency = max(best_urgency, item_urgency)
            uses_with_urgency.append((item_urgency, name))
        if not uses_with_urgency:
            continue
        # Most urgent first, then the recipe's own order (sort is stable).
        uses_with_urgency.sort(key=lambda pair: -pair[0])
        uses = list(dict.fromkeys(name for _u, name in uses_with_urgency))
        expiring = list(dict.fromkeys(name for u, name in uses_with_urgency if u > 0))

        liking = (taste or {}).get(str(recipe_id), TasteScore(score=0.0))
        score = (
            weight_pantry * pantry_fit
            + weight_taste * liking.score
            + weight_expiry * best_urgency
        )
        candidate = RankedCandidate(
            recipe_id=str(recipe_id),
            title=title,
            kind=recipe_kind(recipe),
            score=score,
            total_time_minutes=recipe.get("total_time_minutes"),
            uses=uses,
            expiring=expiring,
            missing_count=len(proposal.missing) + short,
            taste_match=liking.match,
        )
        saved_at = _parse_dt(recipe.get("created_at") or recipe.get("updated_at"))
        ranked.append((candidate, _sortable_seconds(saved_at)))

    ranked.sort(key=lambda pair: (-pair[0].score, -pair[1], pair[0].recipe_id))
    return [candidate for candidate, _ in ranked]


def focus_on_item(
    ranked: list[RankedCandidate],
    recipes: list[dict[str, Any]],
    focus_items: list[PantryItem],
) -> list[RankedCandidate]:
    """The ranked candidates that would cook with `focus_items`, order kept (#930).

    `focus_items` are the pantry rows of one food (its lots). Each recipe is
    matched against those rows alone, with the cook path's own matcher, so this
    agrees with what Cook will take off the shelf, and a recipe that the full
    match filled from another row (baby spinach before spinach) still counts.
    The food leads `uses`, and `expiring` when the recipe uses up anything, so the
    card's "why" names it. With nothing expiring, "you have everything for it" stands.
    Taste still orders the picks, but "you like ..." is dropped from the reason: the
    user asked about this food, so the words are about it.
    """
    if not focus_items:
        return []
    name = focus_items[0].name.strip().lower()
    by_id = {str(recipe.get("id")): recipe for recipe in recipes}
    focused: list[RankedCandidate] = []
    for candidate in ranked:
        proposal = match_ingredients(
            recipe_id=candidate.recipe_id,
            recipe_title=candidate.title,
            recipe_ingredients=_as_ingredient_dicts(by_id[candidate.recipe_id]),
            pantry_items=focus_items,
        )
        if not any(m.pantry_item_id is not None for m in proposal.matches):
            continue
        focused.append(
            replace(
                candidate,
                uses=[name, *(u for u in candidate.uses if u != name)],
                taste_match=None,
                expiring=(
                    [name, *(e for e in candidate.expiring if e != name)]
                    if candidate.expiring
                    else []
                ),
            )
        )
    return focused


def _join_names(names: list[str]) -> str:
    if len(names) == 1:
        return names[0]
    return f"{names[0]} and {names[1]}"


def why_for(candidate: RankedCandidate) -> str:
    """A few words on why a saved recipe was picked."""
    if candidate.expiring:
        return f"uses your {_join_names(candidate.expiring[:2])}"
    if candidate.taste_match:
        return f"you like {candidate.taste_match}"
    if candidate.missing_count == 0:
        return "you have everything for it"
    if candidate.uses:
        return f"uses your {_join_names(candidate.uses[:2])}"
    return "one of your saved recipes"


def rotate_for_variant(ranked: list[RankedCandidate], variant: int, slots: int = 3) -> list[RankedCandidate]:
    """The ranked list started `variant * slots` places in, wrapping round.

    Variant 0 is the window's own picks; each "show me others" moves on by a
    full card, and once the list is used up it comes back to the start.
    """
    if not ranked or variant <= 0:
        return list(ranked)
    offset = (variant * slots) % len(ranked)
    return ranked[offset:] + ranked[:offset]
