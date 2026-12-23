"""What a user likes, worked out from what they already did (Kitchen Answers PRD).

Pure and synchronous: no I/O, no AI. Two halves:

* **Traits** (cuisine, style, ingredient) are readable, so the profile can be
  shown and edited. A trait's score is the summed signal of the recipes carrying
  it, squashed into (-1, 1).
* **Similarity** compares recipe embeddings with what the user liked. It is
  optional: with no embeddings, traits carry the score.

A recipe's signal is how strongly the user's own actions speak for it: saving,
importing, favouriting, cooking, and the newest thumb / "would make again".
"""

from __future__ import annotations

import math
from collections import defaultdict
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date, datetime
from typing import Any, Literal

from bubbly_chef.domain.normalizer import normalize_food_name
from bubbly_chef.domain.staples import is_staple

TraitKind = Literal["cuisine", "style", "ingredient"]
OverrideAction = Literal["boost", "remove"]
TraitId = tuple[TraitKind, str]

# Signal per action. A thumbs down outweighs an import plus a favourite, so a
# dish that disappointed stops being evidence for what it contains.
_SAVED = 0.5
_IMPORTED = 1.0
_FAVORITE = 2.0
_PER_COOK = 0.75
_MAX_COOKS = 4
_THUMB = {"up": 2.0, "down": -4.0}
_AGAIN = {True: 1.5, False: -1.5}

# raw / (|raw| + this): two imports of one cuisine read as 0.4, a habit as 0.8+.
_SQUASH = 3.0

_KIND_WEIGHT: dict[TraitKind, float] = {"cuisine": 0.4, "style": 0.2, "ingredient": 0.4}
_SHOWN_PER_KIND: dict[TraitKind, int] = {"cuisine": 4, "style": 4, "ingredient": 6}
_MIN_RECIPES_TO_SHOW = 2

# How the final score is split. Parts without data drop out and the rest rescale.
_OWN_WEIGHT = 0.3
_TRAIT_WEIGHT = 0.35
_SIMILARITY_WEIGHT = 0.35

# A dish cooked today keeps a fifth of its taste score, recovering over this many
# days; without this, cooking a favourite would pin it to the card every night.
_REPEAT_DAYS = 5
_REPEAT_FLOOR = 0.2

# In so many recipes that "you like onion" says nothing.
_TOO_COMMON = frozenset(
    {
        "garlic",
        "garlic clove",
        "garlic cloves",
        "onion",
        "yellow onion",
        "red onion",
        "butter",
        "unsalted butter",
        "flour",
        "all-purpose flour",
        "water",
        "egg",
        "eggs",
        "milk",
        "kosher salt",
        "sea salt",
        "salt and pepper",
        "brown sugar",
        "lemon juice",
        "cornstarch",
        "vanilla extract",
    }
)

# Recipe sites file these as tags, but they name a course or a food group, not a style.
_NOT_STYLES = frozenset(
    {
        "breakfast",
        "brunch",
        "lunch",
        "dinner",
        "supper",
        "snack",
        "main",
        "mains",
        "main course",
        "main dish",
        "entree",
        "side",
        "side dish",
        "appetizer",
        "poultry",
        "meat",
        "vegetables",
        "recipe",
        "recipes",
        "food",
    }
)


@dataclass(frozen=True)
class Trait:
    """One readable thing the user seems to like (or not, when the score is negative)."""

    kind: TraitKind
    key: str
    score: float
    recipe_count: int
    boosted: bool = False

    @property
    def label(self) -> str:
        return trait_label(self.kind, self.key)


@dataclass(frozen=True)
class TasteScore:
    """How well one recipe fits the user's taste, and the liked trait that says why."""

    score: float
    match: str | None = None


@dataclass(frozen=True)
class TasteProfile:
    """The traits worth showing, best first per kind, and every recipe's score by id."""

    shown: list[Trait] = field(default_factory=list)
    scores: dict[str, TasteScore] = field(default_factory=dict)


def trait_label(kind: TraitKind, key: str) -> str:
    """Cuisines are proper names ("Italian"); styles and ingredients are not."""
    return key.title() if kind == "cuisine" else key


def _clean(value: object) -> str:
    return " ".join(str(value or "").replace("_", " ").split()).lower()[:80].strip()


def recipe_traits(recipe: Mapping[str, Any]) -> set[TraitId]:
    """The traits a recipe carries, staples and near-universal ingredients left out."""
    traits: set[TraitId] = set()
    if cuisine := _clean(recipe.get("cuisine")):
        traits.add(("cuisine", cuisine))
    ingredient_words: set[str] = set()
    for ing in recipe.get("ingredients") or []:
        raw = ing.get("name") if isinstance(ing, dict) else ing
        if not isinstance(raw, str) or not raw.strip():
            continue
        name = _clean(normalize_food_name(raw))
        ingredient_words.update(name.split())
        if name and name not in _TOO_COMMON and not is_staple(name):
            traits.add(("ingredient", name))
    for tag in recipe.get("tags") or []:
        style = _clean(tag) if isinstance(tag, str) else ""
        # A "Chicken" tag on a chicken dish repeats its ingredients.
        if style and style not in _NOT_STYLES and style not in ingredient_words:
            if ("cuisine", style) not in traits:
                traits.add(("style", style))
    return traits


def recipe_signal(
    recipe: Mapping[str, Any],
    *,
    imported: bool,
    thumb: str | None = None,
    would_make_again: bool | None = None,
) -> float:
    """How strongly the user's own actions speak for (or against) this recipe."""
    signal = _IMPORTED if imported else _SAVED
    if recipe.get("is_favorite"):
        signal += _FAVORITE
    signal += _PER_COOK * min(int(recipe.get("times_cooked") or 0), _MAX_COOKS)
    if thumb is not None:
        signal += _THUMB.get(thumb, 0.0)
    if would_make_again is not None:
        signal += _AGAIN[would_make_again]
    return signal


def newest_feedback(
    rows: Iterable[Mapping[str, Any]], dishes_by_meal: Mapping[str, Sequence[str]]
) -> tuple[dict[str, str], dict[str, bool]]:
    """Each recipe's newest thumb and newest "would make again".

    `rows` come newest first. Minds change, so only the latest answer counts, and
    the two halves are tracked apart because either can be skipped. A meal's
    answer speaks for each of its dishes.
    """
    thumbs: dict[str, str] = {}
    again: dict[str, bool] = {}
    for row in rows:
        if row.get("recipe_id"):
            targets: Sequence[str] = [str(row["recipe_id"])]
        else:
            targets = dishes_by_meal.get(str(row.get("meal_id")), ())
        for recipe_id in targets:
            if row.get("thumb") is not None:
                thumbs.setdefault(recipe_id, str(row["thumb"]))
            if row.get("would_make_again") is not None:
                again.setdefault(recipe_id, bool(row["would_make_again"]))
    return thumbs, again


def _squash(raw: float) -> float:
    return raw / (abs(raw) + _SQUASH)


def _unit(vector: Sequence[float]) -> list[float] | None:
    norm = math.sqrt(sum(x * x for x in vector))
    return [x / norm for x in vector] if norm > 0 else None


def _weighted_centre(pairs: list[tuple[float, list[float]]]) -> list[float] | None:
    if not pairs:
        return None
    total = [0.0] * len(pairs[0][1])
    for weight, vector in pairs:
        for i, x in enumerate(vector):
            total[i] += weight * x
    return _unit(total)


def _dot(a: Sequence[float], b: Sequence[float]) -> float:
    return sum(x * y for x, y in zip(a, b, strict=True))


def similarity_scores(
    signals: Mapping[str, float], embeddings: Mapping[str, Sequence[float]]
) -> dict[str, float]:
    """Each embedded recipe's closeness to what the user liked, in [0, 1].

    Closeness to the liked centre, less half the closeness to the disliked one.
    Raw cosines between recipes sit in a narrow band, so they are spread over the
    user's own library; when the library is too alike to tell apart, nothing is
    returned and the other parts of the score decide.
    """
    vectors = {
        rid: unit
        for rid, vector in embeddings.items()
        if rid in signals and (unit := _unit(vector)) is not None
    }
    liked = _weighted_centre([(signals[r], v) for r, v in vectors.items() if signals[r] > 0])
    if liked is None:
        return {}
    disliked = _weighted_centre([(-signals[r], v) for r, v in vectors.items() if signals[r] < 0])
    raw = {
        rid: _dot(v, liked) - (0.5 * _dot(v, disliked) if disliked else 0.0)
        for rid, v in vectors.items()
    }
    low, high = min(raw.values()), max(raw.values())
    if high - low < 0.02:
        return {}
    return {rid: (value - low) / (high - low) for rid, value in raw.items()}


def _repeat_factor(last_cooked_at: object, today: date) -> float:
    if not last_cooked_at:
        return 1.0
    try:
        cooked = datetime.fromisoformat(str(last_cooked_at).replace("Z", "+00:00")).date()
    except ValueError:
        return 1.0
    return min(1.0, max(_REPEAT_FLOOR, (today - cooked).days / _REPEAT_DAYS))


def build_taste_profile(
    recipes: Sequence[Mapping[str, Any]],
    signals: Mapping[str, float],
    *,
    overrides: Mapping[TraitId, OverrideAction],
    embeddings: Mapping[str, Sequence[float]],
    today: date,
) -> TasteProfile:
    """The traits worth showing and every recipe's taste score.

    Removing a trait makes it neutral (an inference withdrawn, not a dislike) and
    halves the pull of the recipes carrying it on similarity, where a trait can't
    be picked out of the vector. Boosting scores it full and doubles their pull.
    """
    carried_by = {str(r["id"]): recipe_traits(r) for r in recipes if r.get("id") is not None}
    raw: dict[TraitId, float] = defaultdict(float)
    counts: dict[TraitId, int] = defaultdict(int)
    for recipe_id, trait_ids in carried_by.items():
        for trait_id in trait_ids:
            raw[trait_id] += signals.get(recipe_id, 0.0)
            counts[trait_id] += 1

    traits: dict[TraitId, Trait] = {}
    for trait_id, total in raw.items():
        action = overrides.get(trait_id)
        if action == "boost":
            score = 1.0
        elif action == "remove":
            score = 0.0
        else:
            score = _squash(total)
        kind, key = trait_id
        traits[trait_id] = Trait(kind, key, score, counts[trait_id], boosted=action == "boost")
    shown = _shown_traits(traits)
    shown_ids = {(t.kind, t.key) for t in shown}

    pull: dict[str, float] = {}
    for recipe_id, trait_ids in carried_by.items():
        weight = signals.get(recipe_id, 0.0)
        # Once per kind of edit, however many of the recipe's traits were edited.
        actions = {overrides[t] for t in trait_ids & overrides.keys()}
        if "boost" in actions:
            weight *= 2.0
        if "remove" in actions:
            weight *= 0.5
        pull[recipe_id] = weight
    similarity = similarity_scores(pull, embeddings)

    scores: dict[str, TasteScore] = {}
    for recipe in recipes:
        recipe_id = str(recipe.get("id"))
        if recipe_id not in carried_by:
            continue
        signal = signals.get(recipe_id, 0.0)
        carried = [traits[t] for t in carried_by[recipe_id]]
        parts = [(_OWN_WEIGHT, (_squash(signal) + 1) / 2)]
        if carried:
            parts.append((_TRAIT_WEIGHT, _trait_affinity(carried)))
        if recipe_id in similarity:
            parts.append((_SIMILARITY_WEIGHT, similarity[recipe_id]))
        score = sum(w * s for w, s in parts) / sum(w for w, _ in parts)
        liked = [t for t in carried if (t.kind, t.key) in shown_ids]
        best = min(liked, key=_display_order, default=None)
        scores[recipe_id] = TasteScore(
            score=score * _repeat_factor(recipe.get("last_cooked_at"), today),
            # Never "you like Thai" on a dish they voted down.
            match=best.label if best and signal > 0 else None,
        )
    return TasteProfile(shown=shown, scores=scores)


def _trait_affinity(carried: list[Trait]) -> float:
    by_kind: dict[TraitKind, list[float]] = defaultdict(list)
    for trait in carried:
        by_kind[trait.kind].append(trait.score)
    total = sum(_KIND_WEIGHT[kind] for kind in by_kind)
    mean = sum(_KIND_WEIGHT[k] * sum(v) / len(v) for k, v in by_kind.items()) / total
    return (mean + 1) / 2


def _display_order(trait: Trait) -> tuple[bool, float, int, str]:
    return (not trait.boosted, -trait.score, -trait.recipe_count, trait.key)


def _shown_traits(traits: Mapping[TraitId, Trait]) -> list[Trait]:
    shown: list[Trait] = []
    for kind, limit in _SHOWN_PER_KIND.items():
        eligible = sorted(
            (
                t
                for t in traits.values()
                if t.kind == kind
                and (t.boosted or (t.score > 0 and t.recipe_count >= _MIN_RECIPES_TO_SHOW))
            ),
            key=_display_order,
        )
        # Boosts sort first and are never cut off: they are the user's own edits.
        shown += eligible[: max(limit, sum(t.boosted for t in eligible))]
    return shown
