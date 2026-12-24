"""The `meal_plan` intent: option stage and pick stage (issue #650).
Predicted follow-up pills and the `meal_followup` inheritance turn are
issue #651, and so is "Make it a meal" (PR B): a fixed main that every option
keeps, resolved and validated in `workflows/meal/fixed_main.py`.

Two LangGraph nodes, wired in `workflows/router.py`:

- `meal_options_stage` — one structured `AIManager` call returns three meal
  outlines (a main + 0-2 sides each; fewer outlines when a thin pantry or tight
  constraints allow no more, issue #758; a fixed main keeps 1-2 sides unless
  the different-sides check, issue #762, removed every repeat). Coverage,
  to-buy, and the rescue flag are computed deterministically in code (the cook matcher's synonym-table
  path, never the LLM-substitution tier), the to-buy cap is applied, and the
  options are retained in the session next to `brainstorm_ideas` for the
  pick turn. The same call also returns 2-4 `follow_ups` pills (#651),
  cleaned by `_clean_meal_follow_ups`. With a fixed main (#651 PR B) the model's
  own mains are discarded server-side: every option is the given main plus the
  model's sides (`_fixed_main_option_dishes`).
- `meal_pick_stage` — resolves `context.meal_option_id` against the retained
  options (never fuzzy-matched), then expands every dish concurrently via
  `asyncio.gather`, one grounded, meal-aware recipe generation per dish. The
  main dish's call also carries `follow_ups` (#651), via
  `MealDishLLMResult` -- the pick stage's only pill-carrying schema. With a
  fixed main the main is NOT regenerated (its card comes from
  `load_fixed_main_card`, re-read at this stage), and the pills ride the first
  side's call instead.

Both stages reuse the brainstorm/grounded-generation building blocks from
`workflows/recipe/nodes.py` (constraint extraction, pantry scoring,
`score_and_rank`, the expiring-items wording, the pantry opt-out) rather
than re-implementing them.
"""

import asyncio
import json
import logging
import re
from collections import Counter
from typing import Any, Literal
from uuid import uuid4

from pydantic import Field, ValidationError

from bubbly_chef.ai.manager import NoProviderAvailableError
from bubbly_chef.ai.provider import user_message_for_failure
from bubbly_chef.api.deps import get_ai_manager
from bubbly_chef.domain.allergens import allergens_named
from bubbly_chef.domain.diet_terms import join_fields, norm_label
from bubbly_chef.domain.expiry_priority import (
    DEFAULT_EXPIRY_PRIORITY,
    ExpiryPriority,
    is_expiring_within_soon_window,
)
from bubbly_chef.domain.household import coerce_household_size
from bubbly_chef.domain.kitchen_limits import map_kitchen_limits_to_tags
from bubbly_chef.domain.staples import NEVER_TO_BUY, shoppable
from bubbly_chef.domain.stock import filter_usable_pantry_items, filter_usable_pantry_rows
from bubbly_chef.models.base import Intent, NextAction, WorkflowStatus
from bubbly_chef.models.meal import (
    MealConstraintsEcho,
    MealCoverage,
    MealDish,
    MealDishOutline,
    MealDishOutlineLLM,
    MealFixedMainEcho,
    MealOption,
    MealOptionLLM,
    MealOptionsLLMResult,
    MealOptionsProposal,
    MealPlanSessionState,
    MealProposal,
)
from bubbly_chef.models.pantry import PantryItem
from bubbly_chef.models.recipe import Ingredient, RecipeCard, build_structured_steps
from bubbly_chef.prompts.meal import (
    MEAL_DISH_EXPANSION_SYSTEM_PROMPT,
    MEAL_DISH_PANTRY_BLOCK_NO_PANTRY,
    MEAL_DISH_PROMISED_INGREDIENTS_RULE,
    MEAL_DISH_SEASONING_RULE,
    MEAL_FOLLOW_UPS_NO_PANTRY_RULE,
    MEAL_OPTIONS_FIXED_MAIN_BLOCK,
    MEAL_OPTIONS_FIXED_MAIN_NO_REPEAT_RULE,
    MEAL_OPTIONS_FIXED_MAIN_FOLLOW_UPS_RULE,
    MEAL_OPTIONS_FOLLOW_UPS_RULES,
    MEAL_OPTIONS_PREVIOUS_BLOCK,
    MEAL_OPTIONS_REFINEMENT_BLOCK,
    MEAL_OPTIONS_SYSTEM_PROMPT_NO_PANTRY,
    MEAL_READY_FOLLOW_UPS_RULES,
    meal_dish_pantry_block,
    meal_options_system_prompt,
)
from bubbly_chef.prompts.recipe import expiring_context_label
from bubbly_chef.repository.supabase_repo import get_repository
from bubbly_chef.services.allergen_guard import (
    AllergenViolation,
    allergen_card_warning,
    allergen_refusal_message,
    card_allergens,
    generate_allergen_safe,
)
from bubbly_chef.services.concurrent_reads import concurrent_reads
from bubbly_chef.services.cook_matcher import match_ingredients
from bubbly_chef.services.expiry_priority import get_stored_expiry_priority
from bubbly_chef.services.food_exclusions import allergy_never_block, get_stored_food_exclusions
from bubbly_chef.workflows.meal.fixed_main import (
    MEAL_FIXED_MAIN_KEY,
    FixedMainRefusal,
    ResolvedFixedMain,
    fixed_main_constraints,
    fixed_main_outline,
    has_fixed_main,
    load_fixed_main_card,
    resolve_fixed_main,
    stored_dietary_preferences,
)
from bubbly_chef.workflows.meal.refine import merge_refinement_constraints, names_overlap
from bubbly_chef.workflows.meal.variety import (
    avoid_titles_block,
    drop_repeated_options,
    exempt_proteins,
    repeats_avoided_title,
    replace_duplicate_options,
    shared_protein_among,
    shared_protein_note,
    strip_unsupported_claims,
    unsupported_claims,
)
from bubbly_chef.workflows.recipe.exclusions import apply_food_exclusions
from bubbly_chef.workflows.recipe.nodes import (
    _combine_dietary_preferences,
    _days_until_expiry,
    _dietary_contradicted,
    _expiry_priority,
    _format_pantry_item_for_prompt,
    _llm_ingredient_names,
    extract_recipe_constraints,
    is_pantry_grounded,
    score_and_rank,
    score_pantry_ingredients,
)
from bubbly_chef.workflows.recipe_result import complete_recipe
from bubbly_chef.workflows.state import LLMRecipeResult, WorkflowState

logger = logging.getLogger(__name__)

# Options with more to-buy items than this are dropped when at least one
# other option qualifies (issue #650's option stage: "pantry-first, dropped
# when enough others qualify. Otherwise the best are kept.").
_MAX_TO_BUY = 3

# "Never on a meal's to-buy list" lives in `domain/staples.py` now (issue #497:
# the grocery list shares it). Kept under the old private names for callers
# and tests that import them from here.
_NEVER_TO_BUY = NEVER_TO_BUY
_shoppable = shoppable


# How many of a user's most recent recipes (saved or cooked, whichever came
# last) to sample for the recent-cuisine soft preference (spec Q18). Small
# and cheap: one extra DB read, no LLM call.
_RECENT_CUISINE_SAMPLE = 5

# Predicted follow-up pills (issue #651). The non-meal cap,
# `workflows/chat/nodes.py:53 MAX_FOLLOW_UP_SUGGESTIONS = 3`, is unchanged --
# this is a separate cap for the meal stages' own pills.
MAX_MEAL_FOLLOW_UPS = 4

# `_clean_meal_follow_ups`'s drop rules (spec §5d). Case-insensitive; word
# boundaries so "stock" alone (as in "chicken stock") never matches the
# pantry rule -- only "in stock" does.
_MEAL_FOLLOW_UP_APP_ACTION_RE = re.compile(
    r"\b(save|saved|saving|start cooking|grocery|groceries|shopping list|open|scan)\b",
    re.IGNORECASE,
)
_MEAL_FOLLOW_UP_PANTRY_RE = re.compile(
    r"\b(pantry|fridge|in stock|on hand|expir\w*)\b", re.IGNORECASE
)


def _clean_meal_follow_ups(raw: list[str], *, pantry_grounded: bool) -> list[str]:
    """Filter, dedupe and cap a meal stage's raw model `follow_ups` (#651 §5d).

    Kept: strings only, whitespace-collapsed and stripped, 1-60 characters,
    with no app-action wording (save, open, start cooking, a grocery/
    shopping list, scan) and -- only when the pantry opt-out is in effect --
    no pantry/stock/fridge/expiry wording either. Survivors are deduped
    case-insensitively (keeping the first) and capped at
    `MAX_MEAL_FOLLOW_UPS`. Fewer than 2 survivors ship as they are; the
    client tops the row up from its own fixed set.
    """
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in raw:
        if not isinstance(item, str):
            continue
        text = " ".join(item.split())
        if not (1 <= len(text) <= 60):
            continue
        if _MEAL_FOLLOW_UP_APP_ACTION_RE.search(text):
            continue
        if not pantry_grounded and _MEAL_FOLLOW_UP_PANTRY_RE.search(text):
            continue
        key = text.lower()
        if key in seen:
            continue
        seen.add(key)
        cleaned.append(text)
        if len(cleaned) >= MAX_MEAL_FOLLOW_UPS:
            break
    return cleaned


def _case_insensitive_union(retained: list[str], fresh: list[str]) -> list[str]:
    """`retained` plus any `fresh` entries not already present case-
    insensitively, order preserved (retained first) -- the union rule a
    `meal_followup` turn needs for dietary/excluded_ingredients, where the
    plain `_merge_constraints` "fresh wins when non-empty" rule would drop a
    retained value (#651 §5e)."""
    seen = {s.strip().lower() for s in retained if s.strip()}
    result = list(retained)
    for item in fresh:
        key = item.strip().lower()
        if key and key not in seen:
            seen.add(key)
            result.append(item)
    return result


def _finish_meal_followup_constraints(
    retained: dict[str, Any], merged: dict[str, Any], input_text: str
) -> dict[str, Any]:
    """Post-process `extract_recipe_constraints`'s own inherit+override merge
    (#651 §5e review fix): that merge already ran with `retained` as the
    *prior*, via `_state_with_recipe_constraints` below, so every scalar
    field (including `meal_type`, so a retained "dinner" survives a turn that
    doesn't restate it) and every plain list field is already correct. Only `dietary` and `excluded_ingredients` need fixing
    here, because the plain list rule ("fresh wins when non-empty") is an
    *override*, not the union these two fields need:

    - `dietary` reuses `_combine_dietary_preferences` -- the exact #394
      logic ("a stored preference stays in force unless the message names
      an ingredient it forbids") -- treating `retained` as the stored side
      and `merged`'s already-computed dietary as the requested side. This
      is what makes a retained `vegetarian` get set aside for a reply that
      asks for "chicken in the pasta", rather than the plain union
      re-adding a diet the fresh request just contradicted.
    - `excluded_ingredients` has no such contradiction concept, so it stays
      a plain case-insensitive union.
    """
    result = dict(merged)
    result["dietary"] = _combine_dietary_preferences(
        retained.get("dietary") or [], merged.get("dietary") or [], merged, input_text
    )
    result["excluded_ingredients"] = _case_insensitive_union(
        retained.get("excluded_ingredients") or [], merged.get("excluded_ingredients") or []
    )
    return result


def _drop_diets_the_main_contradicts(
    constraints: dict[str, Any],
    card: RecipeCard,
    *,
    carried: list[str],
    input_text: str,
) -> dict[str, Any]:
    """On a `meal_followup` turn under a fixed main (#651 PR B): drop a `dietary`
    label the main itself contradicts, unless the main carries that tag.

    Only labels that were CARRIED IN (`carried`: the user's stored diet and the
    retained meal's own) are candidates, and only when this turn's own text
    doesn't ask for them. `_finish_meal_followup_constraints` re-runs the #394
    check against the pill text alone, so without this pass a stored
    "vegetarian" that the fresh turn set aside for a chicken main would return
    on the first "Something quicker" tap. A label this turn's extraction
    produced (a pill like "Make the sides vegetarian") is an explicit ask and
    always stays, even beside a chicken main: the ask beats the main's tags.
    """
    haystack = join_fields(card.title, *(i.name for i in card.ingredients)).lower()
    tags = {norm_label(t) for t in card.dietary_tags}
    carried_keys = {norm_label(c) for c in carried}
    # Spaces, underscores and hyphens are one separator on both sides, so "dairy
    # free" in the text asks for the label "Dairy-free".
    asked = re.sub(r"[\s_-]+", " ", input_text.lower())

    def _asked_for(key: str) -> bool:
        return re.search(rf"(?<!\w){re.escape(key.replace('-', ' '))}(?!\w)", asked) is not None

    def _keep(label: str) -> bool:
        key = norm_label(label)
        if key not in carried_keys:
            return True  # this turn's extraction, not an inherited label
        if key in tags or _asked_for(key):
            return True
        return not _dietary_contradicted(label, haystack)

    return {**constraints, "dietary": [x for x in constraints.get("dietary") or [] if _keep(x)]}


MAX_SHOWN_OPTIONS = 9


def _option_descriptor(option: MealOption) -> str:
    """`Title (Dish, Dish)` -- how an option is named in the "already
    suggested" prompt block and in `MealPlanSessionState.shown_options`."""
    return f"{option.title} ({', '.join(d.name for d in option.dishes)})"


def _descriptor_key(descriptor: str) -> str:
    """The whole descriptor, case-folded with whitespace collapsed. Not just
    the title: under a fixed main every title is near-identical ("Lemon Pasta
    with ..."), so only the sides tell two options apart (#667)."""
    return " ".join(descriptor.casefold().split())


def _roll_shown_options(
    prior: list[str], new: list[str], cap: int = MAX_SHOWN_OPTIONS
) -> list[str]:
    """`new` appended after `prior`, oldest first. A repeated descriptor (by
    `_descriptor_key`) keeps the newer entry in the newer position; the last
    `cap` entries are returned (#667)."""
    rolled: list[str] = []
    for descriptor in [*prior, *new]:
        key = _descriptor_key(descriptor)
        rolled = [d for d in rolled if _descriptor_key(d) != key]
        rolled.append(descriptor)
    return rolled[-cap:]


def _retained_meal_plan_state(state: WorkflowState) -> MealPlanSessionState | None:
    """The option stage's retained state from `session.metadata.meal_plan`,
    or `None` when absent or invalid. Shared by the option stage's
    `meal_followup` inheritance (#651) and (inline) the pick stage's option
    resolution."""
    session = state.get("session") or {}
    meal_plan_raw = (session.get("metadata") or {}).get("meal_plan")
    if not isinstance(meal_plan_raw, dict):
        return None
    try:
        return MealPlanSessionState.model_validate(meal_plan_raw)
    except ValidationError:
        return None


def _state_with_recipe_constraints(
    state: WorkflowState, constraints: dict[str, Any]
) -> WorkflowState:
    """A state copy whose `session.metadata.recipe_constraints` is set to
    `constraints` (#651 §5e review fix).

    `extract_recipe_constraints` merges its fresh extraction with whatever
    that key holds (`_prior_constraints_from_state` + `_merge_constraints`)
    -- so pointing it at the retained meal's own constraints, rather than
    clearing it, is what lets a retained `meal_type: "dinner"` survive a
    followup turn that doesn't restate it: a pure fresh extraction has no
    meal_type of its own, and the retained value is inherited through the
    merge (a meal type is only ever one the user named, #408). The meal branch
    of `update_session_node` never writes this key itself, so on a
    `meal_followup` turn it could otherwise still hold leftovers from an
    earlier, unrelated recipe conversation.
    """
    session = state.get("session") or {}
    metadata = session.get("metadata") if isinstance(session, dict) else None
    new_metadata = (
        {**metadata, "recipe_constraints": constraints}
        if isinstance(metadata, dict)
        else {"recipe_constraints": constraints}
    )
    return {**state, "session": {**session, "metadata": new_metadata}}


class MealDishLLMResult(LLMRecipeResult):
    """The pick stage's one pill-carrying dish call (issue #651).

    Used only for the main dish's `_expand_dish_result(..., with_follow_ups=
    True)` call -- internal to this module: never on `RecipeCard`, `MealDish`
    or the saved recipe. Subclassing `LLMRecipeResult` (rather than a
    standalone model) means the pick stage's dish-generation prompt and
    ingredient/step parsing need no branching between the two schemas.
    """

    follow_ups: list[str] = Field(
        default_factory=list,
        description="2-4 short next asks in the user's voice, each under 60 characters, no emoji",
    )


# ---------------------------------------------------------------------------
# Shared helpers
# ---------------------------------------------------------------------------


async def _pantry_items_for_matching(user_id: str) -> list[PantryItem]:
    """The user's usable pantry rows, for deterministic ingredient matching.

    Always DB-sourced (matches the cook route's own precedent), never the
    client-supplied `pantry_snapshot` -- the option/pick stages need real
    `PantryItem` models for `match_ingredients`, and the DB is the source of
    truth for what's actually on hand. Never raises: any fetch error
    degrades to an empty pantry, which is a safe (if pessimistic) input to
    coverage/missing-ingredient matching rather than a failed turn.
    """
    try:
        repo = await get_repository()
        items = await repo.get_all_pantry_items(user_id)
        return filter_usable_pantry_items(items)
    except Exception as e:
        logger.warning("Could not fetch pantry for meal matching: %s", e)
        return []


async def _default_servings(user_id: str) -> int:
    """The servings to plan for when the ask names no number (issue #874).

    Explicit-ask servings takes priority (handled by the caller). Below it:
      1. the user's household size (issue #853's first-run answer, or the
         Profile entry) -- their own word beats a guess;
      2. the mode of the user's last three *cooked* meals;
      3. 2.

    Same order as the Next.js starter-context route's `computeDefaultServings`.
    The household read replaces the history read when a size is set, so this
    makes no more calls than before for those users, and it only runs on a turn
    that reaches this fallback.

    Ties in the learned mode are broken by the earliest occurrence in `recent`
    (i.e. the most recently cooked of the tied values), since `recent` is
    already newest-first from the repository.
    """
    try:
        repo = await get_repository()
        household = coerce_household_size(await repo.get_household_size(user_id))
    except Exception as e:
        logger.warning("Could not fetch household size: %s", e)
        household = None
    if household is not None:
        logger.info("Default servings %d from household size", household)
        return household

    try:
        repo = await get_repository()
        recent = await repo.get_recent_meal_servings(user_id, limit=3)
    except Exception as e:
        logger.warning("Could not fetch recent meal servings: %s", e)
        return 2
    if not recent:
        return 2
    counts = Counter(recent)
    top_count = max(counts.values())
    for value in recent:
        if counts[value] == top_count:
            return value
    return 2  # unreachable -- recent is non-empty and every value is in counts


async def _recent_cuisine_hint(user_id: str) -> str:
    """A soft, non-binding recent-cuisine preference line for the option
    prompt (spec Q18; issue #651 §6 moves the ranking itself into
    `repo.get_recent_cuisines`, shared with the Next.js starter-pill ranker).
    Best-effort: any failure or empty/non-list result yields "".

    `repo.get_recent_cuisines` never raises, but this keeps its own broad
    try/except anyway: the #650 test suite's repo mock is a bare `MagicMock`
    with no `get_recent_cuisines` configured, so calling (and awaiting) the
    auto-created attribute raises `TypeError` there -- caught here the same
    as any other failure, degrading to no hint rather than breaking those
    tests.
    """
    try:
        repo = await get_repository()
        cuisines = await repo.get_recent_cuisines(user_id, sample=_RECENT_CUISINE_SAMPLE)
    except Exception as e:
        logger.debug("Could not fetch recent cuisines for hint: %s", e)
        return ""
    if not isinstance(cuisines, list):
        cuisines = []
    top = [c for c in cuisines if isinstance(c, str) and c.strip()][:2]
    if not top:
        return ""
    return (
        "\nThe user has recently cooked or saved recipes in these cuisines: "
        + ", ".join(top)
        + ". Lean gently toward them when an option fits naturally -- never force it, "
        "and don't mention this preference to the user."
    )


_AVOID_TITLE_COUNT = 10


async def _recent_dish_titles(user_id: str) -> list[str]:
    """The user's last few saved and cooked recipe/meal titles, the "dishes to avoid
    repeating" for the option prompt (issue #852). Best-effort like the cuisine hint: any
    failure, or a repo without the method, yields no titles rather than breaking the turn
    (the #650 tests' bare `MagicMock` repo raises `TypeError` on the await)."""
    try:
        repo = await get_repository()
        titles = await repo.get_recent_dish_titles(user_id, limit=_AVOID_TITLE_COUNT)
    except Exception as e:
        logger.debug("Could not fetch recent dish titles to avoid: %s", e)
        return []
    if not isinstance(titles, list):
        return []
    return [t for t in titles if isinstance(t, str) and t.strip()]


def _format_meal_constraints(constraints: dict[str, Any], kitchen_limits: list[str]) -> str:
    parts = ""
    if constraints.get("must_use_ingredients"):
        parts += (
            f"\nMust use: {', '.join(constraints['must_use_ingredients'])}"
            " — every option has to include these"
        )
    if constraints.get("meal_type"):
        parts += f"\nMeal type: {constraints['meal_type']}"
    if constraints.get("cuisine"):
        parts += f"\nCuisine preference: {constraints['cuisine']}"
    if constraints.get("mood"):
        parts += f"\nMood/style: {constraints['mood']}"
    if constraints.get("dietary"):
        parts += f"\nDietary: {', '.join(constraints['dietary'])}"
    if constraints.get("max_time_minutes"):
        parts += f"\nMax time: {constraints['max_time_minutes']} minutes"
    if constraints.get("preferred_ingredients"):
        parts += (
            f"\nPreferred flavors/ingredients: {', '.join(constraints['preferred_ingredients'])}"
        )
    if constraints.get("excluded_ingredients"):
        parts += f"\nExclude: {', '.join(constraints['excluded_ingredients'])}"
    if kitchen_limits:
        parts += f"\nKitchen limits: {', '.join(kitchen_limits)}"
    return parts


def _meal_pantry_context(
    scored_items: list[dict[str, Any]],
    expiry_priority: ExpiryPriority = DEFAULT_EXPIRY_PRIORITY,
) -> str:
    """Mirrors `workflows.recipe.nodes.brainstorm_recipe_ideas`'s pantry block:
    must-use, expiring-soon (worded per the expiry-priority level, issues #288 and
    #718), then the rest. Off has no expiring-soon block: those items are listed
    with the rest of what's available."""
    if not scored_items:
        return ""
    usable_items = filter_usable_pantry_rows(scored_items)
    must_use = [i for i in usable_items if i.get("_must_use")]
    rest = [i for i in usable_items if not i.get("_must_use") and not i.get("_expired")]
    expiring_label = expiring_context_label(expiry_priority)
    expiring = (
        [i for i in rest if is_expiring_within_soon_window(_days_until_expiry(i))]
        if expiring_label is not None
        else []
    )
    supporting = [i for i in rest if i not in expiring]

    context = ""
    if must_use:
        context += (
            f"\nMust use (the user asked to cook with these): "
            f"{', '.join(i.get('name', '') for i in must_use[:5])}"
        )
    if expiring_label is not None:
        expiring_str = ", ".join(i.get("name", "") for i in expiring[:5]) or "none"
        context += f"\n{expiring_label}: {expiring_str}"
    supporting_str = ", ".join(i.get("name", "") for i in supporting[:15]) or "none"
    context += f"\nOther available: {supporting_str}"
    return context


def _normalize_option_dishes(
    raw_dishes: list[MealDishOutlineLLM],
) -> list[MealDishOutline] | None:
    """Coerce a model-proposed dish list into exactly one main + 0-2 sides.

    Returns `None` only when there are no dishes at all -- the caller drops
    that option. A main with no side is a valid meal (issue #758: the number
    of sides is fitted to the main), so it is never padded or dropped.
    Deterministic, so the roles are right without relying on the model.
    """
    if not raw_dishes:
        return None

    mains = [d for d in raw_dishes if d.role == "main"]
    sides = [d for d in raw_dishes if d.role == "side"]

    if mains:
        main = mains[0]
        sides = mains[1:] + sides  # demote any extra "main" to a side
    else:
        main = raw_dishes[0]
        sides = list(raw_dishes[1:])

    sides = sides[:2]

    def _to_outline(d: MealDishOutlineLLM, role: Literal["main", "side"]) -> MealDishOutline:
        return MealDishOutline(
            role=role,
            name=d.name,
            key_ingredients=list(d.key_ingredients),
            est_total_minutes=d.est_total_minutes,
            est_hands_on_minutes=d.est_hands_on_minutes,
        )

    return [_to_outline(main, "main"), *[_to_outline(d, "side") for d in sides]]


def _meal_level_estimates(dishes: list[MealDishOutline]) -> tuple[int | None, int | None]:
    """Deterministic meal-level time estimate from each dish's own estimate.

    `est_hands_on_minutes` sums across dishes -- one cook is busy for each
    dish's hands-on work in turn. `est_total_minutes` is the longest dish's
    total plus a fixed 5-minute plating/serving buffer when there's more
    than one dish, on the assumption sides mostly cook alongside the main
    rather than strictly after it. This is a cheap estimate for the option
    card only. The total is never less than the summed hands-on time: with
    one cook, the meal can't finish before all the hands-on work is done.
    The meal's *real* schedule comes from the deterministic
    scheduler (issue #649, Next.js-side); ai-service never computes an exact
    timeline.
    """
    totals = [d.est_total_minutes for d in dishes if d.est_total_minutes is not None]
    hands_on = [d.est_hands_on_minutes for d in dishes if d.est_hands_on_minutes is not None]
    est_total = (max(totals) + (5 if len(dishes) > 1 else 0)) if totals else None
    est_hands_on = sum(hands_on) if hands_on else None
    if est_total is not None and est_hands_on is not None:
        est_total = max(est_total, est_hands_on)
    return est_total, est_hands_on


def _compute_coverage_and_rescues(
    dishes: list[MealDishOutline],
    pantry_items: list[PantryItem],
) -> tuple[MealCoverage, list[str]]:
    """Deterministic pantry coverage + rescue flag for one meal option.

    Uses `match_ingredients` (the cook matcher's synonym-table path) only --
    never `match_ingredients_with_llm`'s substitution tier, per issue #650:
    the option stage must stay a single LLM call, not one plus a matching
    call per option. Culinary staples are handled by `match_ingredients`
    itself (status "assumed") and count toward neither `pantry_items_used`
    nor `to_buy`. Ingredient names repeated across dishes (e.g. butter in
    the main and a side) are counted once, so "uses N of your items" reads
    as distinct ingredients, not ingredient lines.
    """
    seen: set[str] = set()
    unique_names: list[str] = []
    for dish in dishes:
        for name in dish.key_ingredients:
            key = name.strip().lower()
            if key and key not in seen:
                seen.add(key)
                unique_names.append(name)

    if not unique_names:
        return MealCoverage(pantry_items_used=0, to_buy=[]), []

    proposal = match_ingredients(
        recipe_id=str(uuid4()),
        recipe_title="meal option",
        recipe_ingredients=[{"name": name} for name in unique_names],
        pantry_items=pantry_items,
    )

    used_matches = [m for m in proposal.matches if m.status in ("ready", "substitute")]
    expiring_names = {it.name.lower() for it in pantry_items if it.is_expiring_soon}
    rescues: list[str] = []
    rescue_seen: set[str] = set()
    for m in used_matches:
        pname = m.pantry_item_name
        if pname and pname.lower() in expiring_names and pname.lower() not in rescue_seen:
            rescue_seen.add(pname.lower())
            rescues.append(pname)

    return (
        MealCoverage(
            pantry_items_used=len(used_matches), to_buy=_shoppable(list(proposal.missing))
        ),
        rescues,
    )


def _apply_to_buy_cap(options: list[MealOption]) -> list[MealOption]:
    """Drop options over `_MAX_TO_BUY` to-buy items when others qualify.

    "The count is shown honestly" (issue #647): this can leave fewer than 3
    options when the cap genuinely filters some out, rather than padding
    back up to 3 with an option that needs a bigger shop.
    """
    within_cap = [o for o in options if o.coverage is None or len(o.coverage.to_buy) <= _MAX_TO_BUY]
    return within_cap if within_cap else options


def _missing_ingredients_for_recipe(
    recipe: RecipeCard, pantry_items: list[PantryItem]
) -> list[str]:
    """Deterministic missing-ingredient list for one expanded dish, via the
    same synonym-table matcher used for option-stage coverage."""
    ingredient_dicts = [
        {"name": ing.name, "quantity": ing.quantity, "unit": ing.unit} for ing in recipe.ingredients
    ]
    proposal = match_ingredients(
        recipe_id=str(recipe.id),
        recipe_title=recipe.title,
        recipe_ingredients=ingredient_dicts,
        pantry_items=pantry_items,
    )
    return _shoppable(list(proposal.missing))


def _recipe_card_from_llm_result(llm_result: LLMRecipeResult, servings: int) -> RecipeCard:
    """Build a `RecipeCard` from a dish-expansion structured result.

    Mirrors `workflows.recipe.nodes.generate_grounded_recipe`'s ingredient-
    building loop (duplicated rather than imported: that logic is inlined in
    a single-purpose node there, not a standalone helper).
    """
    ingredients_list: list[Ingredient] = []
    for ing_dict in llm_result.ingredients:
        if isinstance(ing_dict, str):
            ingredients_list.append(Ingredient(name=ing_dict))
            continue
        if isinstance(ing_dict, dict):
            raw_qty = ing_dict.get("quantity")
            qty: float | None = None
            extra_note: str | None = None
            if raw_qty is not None:
                try:
                    qty = float(raw_qty)
                except (ValueError, TypeError):
                    extra_note = str(raw_qty)

            prep = ing_dict.get("preparation") or ""
            if extra_note:
                prep = f"{extra_note}, {prep}" if prep else extra_note

            name = ing_dict.get("name") or ing_dict.get("ingredient") or ""
            ingredients_list.append(
                Ingredient(
                    name=name,
                    quantity=qty,
                    unit=ing_dict.get("unit"),
                    preparation=prep or None,
                    optional=ing_dict.get("optional", False),
                    substitutes=ing_dict.get("substitutes", []),
                )
            )

    return RecipeCard(
        title=llm_result.title,
        description=llm_result.description,
        prep_time_minutes=llm_result.prep_time_minutes,
        cook_time_minutes=llm_result.cook_time_minutes,
        total_time_minutes=llm_result.total_time_minutes,
        servings=llm_result.servings or servings,
        ingredients=ingredients_list,
        instructions=llm_result.instructions,
        steps=build_structured_steps(llm_result.steps, llm_result.instructions),
        cuisine=llm_result.cuisine,
        meal_type=llm_result.meal_type,
        dietary_tags=llm_result.dietary_tags,
        difficulty=llm_result.difficulty,
        tips=llm_result.tips,
    )


def _meal_unavailable_state(state: WorkflowState, error: NoProviderAvailableError) -> WorkflowState:
    """Model unavailable at either stage -- the existing recipe error_kind
    handling (mirrors `generate_grounded_recipe`'s `NoProviderAvailableError`
    branch): a clear, kind-specific message and a retry, no proposal."""
    logger.error("Meal generation: no AI provider available: %s", error)
    return {
        **state,
        "intent": Intent.GENERAL_CHAT.value,
        "assistant_message": user_message_for_failure(error.kind, error.configured),
        "ai_failure_kind": error.kind,
        "ai_failure_configured": error.configured,
        "next_action": NextAction.NONE.value,
        "proposal": None,
        "requires_review": False,
        "confidence": 0.5,
        "errors": state.get("errors", []) + [f"Meal generation error: {error}"],
        "workflow_status": WorkflowStatus.COMPLETED.value,
    }


def _meal_generation_failed_state(state: WorkflowState, reason: str) -> WorkflowState:
    """A non-provider failure (bad/empty structured output) at either stage."""
    logger.error("Meal generation failed: %s", reason)
    return {
        **state,
        "intent": Intent.GENERAL_CHAT.value,
        "assistant_message": "Sorry, I couldn't put together meal options. Please try again.",
        "next_action": NextAction.NONE.value,
        "proposal": None,
        "requires_review": False,
        "confidence": 0.5,
        "errors": state.get("errors", []) + [f"Meal generation error: {reason}"],
        "workflow_status": WorkflowStatus.COMPLETED.value,
    }


def _meal_allergen_refusal_state(
    state: WorkflowState, violation: AllergenViolation
) -> WorkflowState:
    """Generation still names an allergen after one regeneration (#500): say so, propose nothing."""
    logger.warning("Meal generation refused by the allergen guard: %s", violation)
    return {
        **state,
        "intent": Intent.GENERAL_CHAT.value,
        "assistant_message": allergen_refusal_message(violation.allergens, "that meal"),
        "next_action": NextAction.NONE.value,
        "proposal": None,
        "requires_review": False,
        "confidence": 1.0,
        "errors": state.get("errors", []) + [f"Allergen guard: {violation}"],
        "workflow_status": WorkflowStatus.COMPLETED.value,
    }


def option_allergens(option: Any, allergies: list[str], *, skip_main: bool = False) -> list[str]:
    """The allergies a raw meal option names in its title, dish names or key ingredients.

    The blurb is prose and is not read: "no peanuts in sight" must not drop an option
    (the same rule as the brainstorm guard, which reads names only). What the user
    would shop for is the structured ingredient fields.

    `skip_main` leaves the main dish out: a fixed main (#651 PR B) is the user's own
    recipe, kept exactly as it is, so its ingredients are not the model's to answer for.
    """
    title_hits = allergens_named(allergies, option.title)
    if skip_main:
        # The title often echoes the user's own main ("Peanut Noodles Night"): an
        # allergen the fixed main carries is theirs, not the model's, so the title
        # only answers for what the main does not already account for.
        main_fields = [
            f for d in option.dishes if d.role == "main" for f in (d.name, *d.key_ingredients)
        ]
        own = set(allergens_named(allergies, *main_fields))
        title_hits = [a for a in title_hits if a not in own]
    fields: list[str] = []
    for dish in option.dishes:
        if skip_main and dish.role == "main":
            continue
        fields.extend([dish.name, *dish.key_ingredients])
    dish_hits = allergens_named(allergies, *fields)
    return [a for a in allergies if a in title_hits or a in dish_hits]


def _fixed_main_allergy_warning(card: RecipeCard, allergies: list[str]) -> str:
    """A sentence for a fixed main that names a saved allergen, or "" (issue #976).

    The main is checked again here because the allergies may not have been readable when
    the recipe was made. As in a refine of the user's own recipe, the dish is kept and
    the allergen named (`allergen_card_warning`); it is never swapped out.
    """
    carried = card_allergens(allergies, card.title, [i.name for i in card.ingredients])
    warning = allergen_card_warning(carried, card.title)
    return f" {warning}" if warning else ""


def _unknown_option_state(state: WorkflowState, option_id: Any) -> WorkflowState:
    """`context.meal_option_id` didn't resolve against the retained options."""
    logger.info("meal_pick_stage: unresolved option id=%r", option_id)
    return {
        **state,
        "intent": Intent.GENERAL_CHAT.value,
        "assistant_message": (
            "I couldn't find that meal option anymore — ask me for meal ideas "
            "again and pick one of the cards."
        ),
        "next_action": NextAction.NONE.value,
        "proposal": None,
        "requires_review": False,
        "confidence": 0.5,
        "workflow_status": WorkflowStatus.COMPLETED.value,
    }


_FIXED_MAIN_NOT_FOUND_TEXT = (
    "I couldn't find that recipe in your library — it may have been deleted. "
    "Pick another recipe, or ask me to plan a meal."
)
_FIXED_MAIN_INVALID_TEXT = (
    "I couldn't read that recipe. Try again from the recipe card, or ask me to plan a meal."
)


def _fixed_main_refused_state(
    state: WorkflowState, kind: Literal["invalid", "not_found"]
) -> WorkflowState:
    """A fixed main that is malformed (`invalid`) or isn't one of the caller's
    recipes (`not_found`, which also covers a deleted or another user's id).

    A friendly `general_chat` reply with no proposal, returned before any model
    call in the stage. `meal_plan_session_state` is deliberately not set, so
    `update_session_node` leaves `session.metadata.meal_plan` untouched."""
    logger.info("meal fixed main refused: %s", kind)
    return {
        **state,
        "intent": Intent.GENERAL_CHAT.value,
        "assistant_message": (
            _FIXED_MAIN_NOT_FOUND_TEXT if kind == "not_found" else _FIXED_MAIN_INVALID_TEXT
        ),
        "next_action": NextAction.NONE.value,
        "proposal": None,
        "requires_review": False,
        "confidence": 0.5,
        "workflow_status": WorkflowStatus.COMPLETED.value,
    }


def _dish_name_key(name: str) -> str:
    """A name reduced to its words: casefolded, with punctuation and hyphens
    treated as spaces, and whitespace collapsed."""
    return " ".join(re.sub(r"[\W_]+", " ", name.casefold()).split())


def _same_dish_name(a: str, b: str) -> bool:
    """Names are equal ignoring case, punctuation, hyphens and spacing, so a
    model's "Lemon-Butter Pasta" or "Lemon Butter Pasta." is the fixed main."""
    return _dish_name_key(a) == _dish_name_key(b)


def _descriptor_dish_names(descriptor: str) -> list[str]:
    """The dish names inside a `Title (Dish, Dish)` descriptor."""
    _, _, tail = descriptor.rpartition(" (")
    return [name.strip() for name in tail.removesuffix(")").split(", ") if name.strip()]


def _shown_dish_keys(shown: list[str], retained_options: list[MealOption]) -> frozenset[str]:
    """Normalised names of every dish already offered in this conversation's meal
    flow: the exact dishes of the latest set plus those named in the rolling
    `shown_options` descriptors (issue #762). Includes the main, which is
    harmless: a side is never allowed to repeat it anyway."""
    keys = {_dish_name_key(d.name) for o in retained_options for d in o.dishes}
    for descriptor in shown:
        keys.update(_dish_name_key(n) for n in _descriptor_dish_names(descriptor))
    keys.discard("")
    return frozenset(keys)


def _fixed_main_option_dishes(
    raw_dishes: list[MealDishOutlineLLM],
    outline: MealDishOutline,
    shown_dish_keys: frozenset[str] = frozenset(),
) -> tuple[list[MealDishOutline], bool] | None:
    """Every option keeps the given main: `[outline, *sides]`.

    The model's own `main` is ALWAYS discarded, whatever it's called, and so is a
    side that repeats the main's name; only `side`-role dishes are kept, up to 2.
    A side whose normalised name is in `shown_dish_keys` (a different-sides
    follow-up, issue #762) is dropped too. Returns `None` (the caller drops the
    option) when the model gave no side at all; when every side it gave was a
    repeat, the option keeps just its main (an empty sides list) rather than
    repeating a side. The bool is True when the option was changed from what the
    model wrote -- built around a *different* main, or with a repeated side
    dropped -- so the caller retitles it, since its title and blurb describe
    dishes that are no longer there.
    """
    given_sides = [
        MealDishOutline(
            role="side",
            name=d.name,
            key_ingredients=list(d.key_ingredients),
            est_total_minutes=d.est_total_minutes,
            est_hands_on_minutes=d.est_hands_on_minutes,
        )
        for d in raw_dishes
        if d.role == "side" and not _same_dish_name(d.name, outline.name)
    ]
    if not given_sides:
        return None
    sides = [s for s in given_sides if _dish_name_key(s.name) not in shown_dish_keys][:2]
    # Only a repeat among the sides the option was built around (the first two, as
    # the cap keeps at most two) changes what the title and blurb describe; a
    # repeat past the cap was never going to be shown.
    dropped_repeat = any(_dish_name_key(s.name) in shown_dish_keys for s in given_sides[:2])
    discarded_other_main = any(
        d.role == "main" and not _same_dish_name(d.name, outline.name) for d in raw_dishes
    )
    return [outline, *sides], discarded_other_main or dropped_repeat


# ---------------------------------------------------------------------------
# Option stage
# ---------------------------------------------------------------------------


async def meal_options_stage(state: WorkflowState) -> WorkflowState:
    """Node: propose 3 meal options and compute their pantry coverage.

    One structured `AIManager` call for the outlines; coverage/to-buy/rescue
    are computed in code afterward, never by the model. The same call also
    returns `follow_ups` (issue #651).

    On a `context.meal_followup` turn (a tap on a predicted pill under a
    meal reply) with a valid retained option set, the fresh extraction is
    merged with that meal's own constraints and servings rather than
    whatever an unrelated earlier recipe conversation left in the session,
    and the prompt names the options already offered (#651 §5e).

    "Make it a meal" (#651 PR B): `context.meal_fixed_main` on a fresh turn, or
    a retained fixed main on a `meal_followup` turn, fixes the main dish -- see
    `_fixed_main_option_dishes`. A fresh fixed-main turn never runs constraint
    extraction (the message is client-canned); its constraints come from the
    recipe itself (`fixed_main_constraints`). Any other turn clears a retained
    fixed main, since it writes a new session state without one.
    """
    input_text = state.get("input_text", "")
    user_id = state.get("user_id") or ""
    context = state.get("context") or {}
    is_followup = context.get("meal_followup") is True
    # A typed change to the meal on screen (#846) inherits the retained meal exactly as
    # a pill tap does; `_finish_refinement` below then applies this turn's own change.
    is_refinement = state.get("meal_refinement") is True
    fresh_fixed = has_fixed_main(context)
    # A fresh fixed-main turn never inherits a retained meal, even with
    # meal_followup also set.
    retained_state = (
        _retained_meal_plan_state(state)
        if (is_followup or is_refinement) and not fresh_fixed
        else None
    )
    # Ingredients this turn says are unavailable or unwanted; kept out of the pantry
    # context and the coverage count for this turn. Never written to the pantry.
    turn_unavailable: list[str] = []

    fixed_resolved: ResolvedFixedMain | None = None
    if fresh_fixed:
        fixed_or_refusal = await resolve_fixed_main(user_id, context[MEAL_FIXED_MAIN_KEY])
        if isinstance(fixed_or_refusal, FixedMainRefusal):
            return _fixed_main_refused_state(state, fixed_or_refusal.kind)
        fixed_resolved = fixed_or_refusal
    elif retained_state is not None and retained_state.fixed_main is not None:
        # Re-read at every stage: a deletion between turns is caught here,
        # before any constraint extraction or model call.
        fixed_or_refusal = await load_fixed_main_card(user_id, retained_state.fixed_main)
        if isinstance(fixed_or_refusal, FixedMainRefusal):
            return _fixed_main_refused_state(state, fixed_or_refusal.kind)
        fixed_resolved = fixed_or_refusal

    if fixed_resolved is not None and fresh_fixed:
        # No extraction call: extraction over "Make Lemon Butter Pasta into a
        # meal" would turn the dish title into must_use_ingredients.
        constraints, diet_unchecked = await fixed_main_constraints(state, fixed_resolved.card)
        constraints_state: WorkflowState = {
            **state,
            "recipe_constraints": constraints,
            "diet_unchecked": diet_unchecked,
        }
    elif retained_state is not None:
        retained_constraints = retained_state.constraints.recipe_constraints
        # Pointing session.metadata.recipe_constraints at the retained meal's
        # own constraints (rather than clearing it) makes extract_recipe_
        # constraints run its own prior-merge against them, so a retained
        # meal_type survives -- see _state_with_recipe_constraints.
        # dietary/excluded_ingredients are blanked in that prior: the plain
        # merge's list rule ("fresh wins when non-empty, else inherit prior")
        # would otherwise make merged["dietary"] just echo the retained value
        # back whenever this turn doesn't restate a diet -- indistinguishable
        # from a genuine fresh request for the same diet, which would defeat
        # _finish_meal_followup_constraints's contradiction check below by
        # having it "re-request" a diet it just dropped. Blanking them here
        # means merged["dietary"]/["excluded_ingredients"] are exactly what
        # *this turn* asked for, nothing inherited.
        constraints_state = await extract_recipe_constraints(
            _state_with_recipe_constraints(
                state, {**retained_constraints, "dietary": [], "excluded_ingredients": []}
            )
        )
        merged_constraints: dict[str, Any] = constraints_state.get("recipe_constraints") or {}
        constraints = _finish_meal_followup_constraints(
            retained_constraints, merged_constraints, input_text
        )
        if is_refinement:
            refined, turn_unavailable = merge_refinement_constraints(
                retained_constraints, merged_constraints, input_text
            )
            constraints = {**constraints, **refined}
        if fixed_resolved is not None:
            constraints = _drop_diets_the_main_contradicts(
                constraints,
                fixed_resolved.card,
                carried=[
                    *(retained_constraints.get("dietary") or []),
                    *(await stored_dietary_preferences(user_id))[0],
                ],
                input_text=input_text,
            )
        # score_pantry_ingredients (next) reads state["recipe_constraints"] --
        # overwrite it with the fixed-up dict so dietary/exclusion filtering
        # sees the union/contradiction-checked result, not the plain merge.
        constraints_state = {**constraints_state, "recipe_constraints": constraints}
    else:
        constraints_state = await extract_recipe_constraints(state)
        constraints = constraints_state.get("recipe_constraints") or {}

    # Profile allergies and dislikes (#500) on every branch above, not just the one
    # that ran extraction: a fixed-main or follow-up turn builds its constraints
    # elsewhere. Idempotent where extraction already folded them in.
    stored_exclusions = await get_stored_food_exclusions(user_id)
    applied = apply_food_exclusions(constraints, stored_exclusions, input_text)
    constraints = applied.constraints
    allergies = applied.allergies
    constraints_state = {
        **constraints_state,
        "recipe_constraints": constraints,
        "profile_allergies": allergies,
    }
    kitchen_limit_phrases = [str(p) for p in (constraints.get("kitchen_limits") or [])]
    exclusive_tags = map_kitchen_limits_to_tags(kitchen_limit_phrases)

    pantry_grounded = is_pantry_grounded(constraints)
    scored_state = await score_pantry_ingredients(constraints_state)
    scored_items: list[dict[str, Any]] = scored_state.get("scored_pantry_items") or []

    explicit_servings = constraints.get("servings")
    if explicit_servings:
        servings = int(explicit_servings)
    elif retained_state is not None:
        servings = retained_state.servings
    else:
        servings = await _default_servings(user_id)

    # The fixed main has already decided the cuisine, so the recent-cuisine
    # weighting is skipped (the one exception to PR A's cuisine-hint behaviour).
    cuisine_hint = await _recent_cuisine_hint(user_id) if user_id and fixed_resolved is None else ""
    # Dishes to avoid repeating (#852). A fixed main fixes the dish, so nothing to vary.
    avoid_titles = (
        await _recent_dish_titles(user_id) if user_id and fixed_resolved is None else []
    )
    constraints_str = _format_meal_constraints(
        constraints, kitchen_limit_phrases
    ) + allergy_never_block(allergies)
    # The profile's expiry priority (#502) shapes the options prompt too (#718). Read
    # only for a pantry-grounded turn: the opt-out prompt carries no expiring rule.
    expiry_priority = (
        await _expiry_priority(scored_state) if pantry_grounded else DEFAULT_EXPIRY_PRIORITY
    )
    pantry_context = _meal_pantry_context(scored_items, expiry_priority) if pantry_grounded else ""
    system_prompt = (
        meal_options_system_prompt(expiry_priority)
        if pantry_grounded
        else MEAL_OPTIONS_SYSTEM_PROMPT_NO_PANTRY
    )

    previous_block = ""
    shown: list[str] = []
    if retained_state is not None:
        latest = [_option_descriptor(o) for o in retained_state.options]
        # A session saved before `shown_options` existed falls back to the
        # last set alone.
        shown = retained_state.shown_options or latest
        if latest:
            latest_keys = {_descriptor_key(d) for d in latest}
            earlier = [d for d in shown if _descriptor_key(d) not in latest_keys]
            options_text = "Just shown: " + "; ".join(latest)
            if earlier:
                options_text += ". Earlier: " + "; ".join(earlier)
            previous_block = MEAL_OPTIONS_PREVIOUS_BLOCK.format(options=options_text)
        if is_refinement:
            previous_block += MEAL_OPTIONS_REFINEMENT_BLOCK

    outline: MealDishOutline | None = None
    fixed_block = ""
    shown_dish_keys: frozenset[str] = frozenset()
    user_line = input_text
    if fixed_resolved is not None:
        outline = fixed_main_outline(fixed_resolved.card)
        # A title can't close the prompt's quotes.
        prompt_title = outline.name.replace('"', "'")
        cuisine = " ".join((fixed_resolved.card.cuisine or "").split())[:60].replace('"', "'")
        fixed_block = MEAL_OPTIONS_FIXED_MAIN_BLOCK.format(
            title=prompt_title,
            cuisine_part=f" ({cuisine})" if cuisine else "",
            ingredients=", ".join(outline.key_ingredients[:20]) or "not listed",
        )
        if retained_state is not None and previous_block:
            # A different-sides follow-up (#762): the prompt forbids repeats,
            # and the loop below drops any that slip through.
            fixed_block += MEAL_OPTIONS_FIXED_MAIN_NO_REPEAT_RULE
            shown_dish_keys = _shown_dish_keys(shown, retained_state.options)
        if fresh_fixed:
            # Built from the card, never from input_text: a deep link's
            # ?title= controls that text.
            user_line = f"Make {prompt_title} into a meal"

    follow_ups_rules = (
        MEAL_OPTIONS_FOLLOW_UPS_RULES
        + (MEAL_OPTIONS_FIXED_MAIN_FOLLOW_UPS_RULE if fixed_resolved is not None else "")
        + ("" if pantry_grounded else MEAL_FOLLOW_UPS_NO_PANTRY_RULE)
    )

    prompt = (
        system_prompt
        + pantry_context
        + constraints_str
        + cuisine_hint
        + avoid_titles_block(avoid_titles)
        + previous_block
        + fixed_block
        + follow_ups_rules
        + f"\n\nUser: {user_line}\n\nPropose 3 meal options:"
    )

    ai_manager = get_ai_manager()
    skip_main = fixed_resolved is not None

    async def _propose(extra: str) -> Any:
        return await ai_manager.complete(
            prompt=prompt + extra,
            response_schema=MealOptionsLLMResult,
            temperature=0.7,
        )

    def _named_allergens(candidate: Any) -> list[str]:
        if not isinstance(candidate, MealOptionsLLMResult):
            return []
        named: list[str] = []
        for raw in candidate.options[:3]:
            named.extend(option_allergens(raw, allergies, skip_main=skip_main))
        return list(dict.fromkeys(named))

    def _without_allergen_options(candidate: Any) -> Any:
        # Still dirty after one regeneration: keep the clean options, refuse when none is.
        clean = [
            o for o in candidate.options if not option_allergens(o, allergies, skip_main=skip_main)
        ]
        return candidate.model_copy(update={"options": clean}) if clean else None

    try:
        # The model is not the only line of defence against an allergen (#500).
        result = await generate_allergen_safe(
            _propose, _named_allergens, allergies, salvage=_without_allergen_options
        )
    except AllergenViolation as e:
        return _meal_allergen_refusal_state(state, e)
    except NoProviderAvailableError as e:
        return _meal_unavailable_state(state, e)
    except Exception as e:
        return _meal_generation_failed_state(state, str(e))

    if not isinstance(result, MealOptionsLLMResult) or not result.options:
        return _meal_generation_failed_state(state, "no options returned")

    # Pantry opt-out (#287): match nothing, so the cards claim no pantry use,
    # flag no rescues, and no option is dropped for its to-buy count.
    pantry_items = await _pantry_items_for_matching(user_id) if pantry_grounded else []
    if turn_unavailable:
        # "I don't have butter": it is not stock for this turn's coverage either.
        pantry_items = [
            i for i in pantry_items if not any(names_overlap(i.name, n) for n in turn_unavailable)
        ]

    pantry_names = [i.name for i in pantry_items]
    # An option whose main repeats a recent dish is dropped (#852), never emptying the set.
    kept_raw = {
        id(o) for o in drop_repeated_options(result.options[:3], avoid_titles, input_text)
    }
    candidates: list[tuple[int, MealOptionLLM]] = []
    for idx, raw_option in enumerate(result.options[:3], start=1):
        if id(raw_option) in kept_raw:
            candidates.append((idx, raw_option))
        else:
            logger.info(
                "meal_options_stage: dropping option %r -- repeats a recent dish", raw_option.title
            )

    # Two options with the same main protein and cuisine are one option twice (#877): keep
    # the first, ask ONCE for replacements. A fixed main fixes the dish, so nothing to vary.
    # A protein the user asked for is exempt, read from the structured constraints: the raw
    # message can name a protein to refuse it ("no chicken tonight").
    wanted_proteins = [
        *(constraints.get("must_use_ingredients") or []),
        *(constraints.get("preferred_ingredients") or []),
    ]
    refused_proteins = list(constraints.get("excluded_ingredients") or [])
    check_variety = outline is None and len(candidates) > 1
    if check_variety:

        async def _propose_replacements(extra: str) -> list[MealOptionLLM]:
            answer = await _propose(extra)
            return list(answer.options) if isinstance(answer, MealOptionsLLMResult) else []

        def _usable_replacement(candidate: MealOptionLLM) -> bool:
            return (
                not option_allergens(candidate, allergies)
                and not repeats_avoided_title(candidate, avoid_titles, input_text)
                and _normalize_option_dishes(candidate.dishes) is not None
            )

        varied = await replace_duplicate_options(
            [o for _, o in candidates],
            wanted_ingredients=wanted_proteins,
            excluded_ingredients=refused_proteins,
            propose=_propose_replacements,
            accept=_usable_replacement,
        )
        candidates = [(idx, o) for (idx, _), o in zip(candidates, varied.options, strict=True)]

    options: list[MealOption] = []
    seen_fixed_dishes: set[tuple[str, ...]] = set()
    for idx, raw_option in candidates:
        option_title: str = raw_option.title
        option_blurb: str | None = raw_option.blurb
        dishes: list[MealDishOutline] | None
        if outline is not None:
            fixed_dishes = _fixed_main_option_dishes(raw_option.dishes, outline, shown_dish_keys)
            dishes = fixed_dishes[0] if fixed_dishes is not None else None
            if fixed_dishes is not None and fixed_dishes[1]:
                # Built around a main the card no longer has, or with a repeated
                # side dropped: its title and blurb would describe dishes that
                # aren't there.
                side_names = " & ".join(d.name for d in fixed_dishes[0][1:])
                option_title = f"{outline.name} with {side_names}" if side_names else outline.name
                option_blurb = None
        else:
            dishes = _normalize_option_dishes(raw_option.dishes)
        if dishes is None:
            logger.info("meal_options_stage: dropping option %r -- no valid side", raw_option.title)
            continue
        if outline is not None:
            # Repeat-stripping can leave two options identical; show one.
            dish_key = tuple(_dish_name_key(d.name) for d in dishes)
            if dish_key in seen_fixed_dishes:
                logger.info("meal_options_stage: dropping option %r -- duplicate", raw_option.title)
                continue
            seen_fixed_dishes.add(dish_key)
        # A blurb may only name what the option's dishes contain (#852): the claim is
        # dropped in code, not by a second model call. A title can't be edited the same
        # way, so one that overreaches is logged.
        supported = [n for d in dishes for n in (d.name, *d.key_ingredients)]
        option_blurb = strip_unsupported_claims(option_blurb, supported, pantry_names)
        if overreach := unsupported_claims(option_title, supported, pantry_names):
            logger.info(
                "meal_options_stage: title %r names %s no dish has", option_title, overreach
            )
        coverage: MealCoverage | None = None
        rescues: list[str] = []
        if pantry_grounded:
            coverage, rescues = _compute_coverage_and_rescues(dishes, pantry_items)
        est_total, est_hands_on = _meal_level_estimates(dishes)
        options.append(
            MealOption(
                option_id=f"opt_{idx}",
                title=option_title,
                blurb=option_blurb,
                dishes=dishes,
                est_total_minutes=est_total,
                est_hands_on_minutes=est_hands_on,
                coverage=coverage,
                rescues=rescues,
            )
        )

    if not options:
        return _meal_generation_failed_state(state, "no valid options after normalization")

    if pantry_grounded:
        options = _apply_to_buy_cap(options)

    constraints_echo = MealConstraintsEcho(
        kitchen_limits=kitchen_limit_phrases,
        exclusive_tags=exclusive_tags,
        recipe_constraints=constraints,
        diet_unchecked=bool(constraints_state.get("diet_unchecked")),
    )
    fixed_echo: MealFixedMainEcho | None = None
    assistant_message = {
        1: "Here's a meal idea!",
        2: "Here are two meal ideas!",
        3: "Here are three meal ideas!",
    }.get(len(options), "Here are some meal ideas!")
    if check_variety:
        # Judged on what actually ships: options are still dropped after the replacement
        # step (no valid side, to-buy cap), and a repeat whose twin is gone is no repeat.
        raw_by_id = {f"opt_{idx}": o for idx, o in candidates}
        shipped_raw = [raw_by_id[o.option_id] for o in options if o.option_id in raw_by_id]
        shared = shared_protein_among(
            shipped_raw, exempt_proteins(wanted_proteins, refused_proteins)
        )
        if shared is not None:
            assistant_message += shared_protein_note(shared)
    if fixed_resolved is not None and outline is not None:
        fixed_echo = MealFixedMainEcho(
            recipe_id=fixed_resolved.linked_recipe_id, title=outline.name
        )
        assistant_message = f"Here's how I'd make {outline.name} a meal — pick your sides!"
        assistant_message += _fixed_main_allergy_warning(fixed_resolved.card, allergies)
    proposal = MealOptionsProposal(
        options=options, servings=servings, constraints=constraints_echo, fixed_main=fixed_echo,
        allergies_unchecked=not stored_exclusions.checked,
        diet_unchecked=constraints_echo.diet_unchecked
        or (fixed_resolved is not None and fixed_resolved.card.diet_unchecked),
    )
    session_state = MealPlanSessionState(
        options=options,
        servings=servings,
        constraints=constraints_echo,
        fixed_main=fixed_resolved.fixed if fixed_resolved is not None else None,
        shown_options=_roll_shown_options(shown, [_option_descriptor(o) for o in options]),
    )
    meal_follow_ups = _clean_meal_follow_ups(result.follow_ups, pantry_grounded=pantry_grounded)

    return {
        **state,
        "intent": Intent.MEAL_PLAN.value,
        "assistant_message": assistant_message,
        "next_action": NextAction.PICK_MEAL.value,
        "proposal": proposal,
        "requires_review": True,
        "confidence": 1.0,
        "recipe_constraints": constraints,
        "meal_plan_session_state": session_state,
        "meal_follow_ups": meal_follow_ups,
        "workflow_status": WorkflowStatus.AWAITING_REVIEW.value,
    }


# ---------------------------------------------------------------------------
# Pick stage
# ---------------------------------------------------------------------------


def _score_items_for_dish_prompt(
    pantry_items: list[PantryItem],
    constraints: dict[str, Any],
    allergies: list[str] | None = None,
    expiry_priority: ExpiryPriority = DEFAULT_EXPIRY_PRIORITY,
) -> list[dict[str, Any]]:
    rows = [it.model_dump(mode="json") for it in pantry_items]
    return score_and_rank(rows, constraints, allergies, expiry_priority)


def _dish_pantry_block(
    scored_items: list[dict[str, Any]],
    expiry_priority: ExpiryPriority = DEFAULT_EXPIRY_PRIORITY,
) -> str:
    """The grounded `{pantry_block}` text for a dish prompt, per expiry-priority level (#718).

    Shared by the pick stage and the meal screen's side swap / add. Off singles
    nothing out: every cookable item is listed as plain stock (Off scores no urgency
    points, so a preference-matched item would otherwise be mislabelled "expiring").
    """
    if expiry_priority == "off":
        stock = [_format_pantry_item_for_prompt(i) for i in scored_items if i.get("_score", 0) >= 0]
        return meal_dish_pantry_block("off").format(
            priority_items="", supporting_items=", ".join(stock[:18]) or "none"
        )
    priority_items = [
        _format_pantry_item_for_prompt(i) for i in scored_items if i.get("_score", 0) >= 5
    ]
    supporting_items = [
        _format_pantry_item_for_prompt(i) for i in scored_items if 0 <= i.get("_score", 0) < 5
    ]
    return meal_dish_pantry_block(expiry_priority).format(
        priority_items=", ".join(priority_items[:8]) or "none specified",
        supporting_items=", ".join(supporting_items[:10]) or "none",
    )


async def _expand_dish_result(
    ai_manager: Any,
    dish: MealDishOutline,
    option: MealOption,
    servings: int,
    constraints_echo: MealConstraintsEcho,
    scored_items: list[dict[str, Any]],
    pantry_grounded: bool = True,
    *,
    with_follow_ups: bool = False,
    allergies: list[str] | None = None,
    expiry_priority: ExpiryPriority = DEFAULT_EXPIRY_PRIORITY,
) -> LLMRecipeResult:
    """One grounded, meal-aware recipe generation for a single dish.

    The prompt names the meal's other dishes (so sides complement rather
    than duplicate the main) and the exclusive-equipment tags in play, and
    asks for the meal's servings exactly. With `pantry_grounded` false (the
    user opted out, issue #287) no pantry item reaches the prompt.
    `expiry_priority` (issues #502, #718) words the pantry block: Off has no
    expiring-items emphasis, Aggressive a stronger one.

    `with_follow_ups=True` (issue #651) uses `MealDishLLMResult` instead of
    plain `LLMRecipeResult` and appends `MEAL_READY_FOLLOW_UPS_RULES` (plus
    the no-pantry rule when `pantry_grounded` is false) so this one call also
    returns 2-4 predicted pills -- no extra model call. The caller uses this
    on exactly one dish per pick turn (the main).
    """
    other_dishes = [d for d in option.dishes if d is not dish]
    other_dishes_str = (
        "; ".join(f"{d.role}: {d.name}" for d in other_dishes)
        if other_dishes
        else "none — this is the only dish"
    )

    constraints_json = json.dumps(
        {
            k: v
            for k, v in constraints_echo.recipe_constraints.items()
            if v and k not in ("use_pantry", "servings", "kitchen_limits")
        }
    )

    pantry_block = (
        _dish_pantry_block(scored_items, expiry_priority)
        if pantry_grounded
        else MEAL_DISH_PANTRY_BLOCK_NO_PANTRY
    )

    prompt = MEAL_DISH_EXPANSION_SYSTEM_PROMPT.format(
        dish_name=dish.name,
        role=dish.role,
        meal_title=option.title,
        other_dishes=other_dishes_str,
        servings=servings,
        kitchen_limits=", ".join(constraints_echo.kitchen_limits) or "none",
        exclusive_tags=", ".join(constraints_echo.exclusive_tags) or "none",
        constraints_json=constraints_json,
        pantry_block=pantry_block,
    )

    response_schema: type[LLMRecipeResult] = LLMRecipeResult
    if with_follow_ups:
        response_schema = MealDishLLMResult
        prompt += MEAL_READY_FOLLOW_UPS_RULES
        if not pantry_grounded:
            prompt += MEAL_FOLLOW_UPS_NO_PANTRY_RULE

    # What the option card promised, and a seasoning bar the recipe has to meet (#852).
    if dish.key_ingredients:
        prompt += MEAL_DISH_PROMISED_INGREDIENTS_RULE.format(
            ingredients=", ".join(dish.key_ingredients)
        )
    prompt += MEAL_DISH_SEASONING_RULE

    allergy_list = list(allergies or [])
    prompt += allergy_never_block(allergy_list)

    async def _expand(extra: str) -> LLMRecipeResult:
        # A dish with no ingredients or steps is retried once and then fails the meal
        # (issue #720): the caller reports a failed generation, never a blank dish.
        return await complete_recipe(
            ai_manager, prompt=prompt + extra, response_schema=response_schema, temperature=0.5
        )

    # A dish that names an allergen is regenerated once, then refused (#500).
    return await generate_allergen_safe(
        _expand,
        lambda r: card_allergens(allergy_list, r.title, _llm_ingredient_names(r)),
        allergy_list,
    )


async def _expand_dish(
    ai_manager: Any,
    dish: MealDishOutline,
    option: MealOption,
    servings: int,
    constraints_echo: MealConstraintsEcho,
    scored_items: list[dict[str, Any]],
    pantry_grounded: bool = True,
    allergies: list[str] | None = None,
    expiry_priority: ExpiryPriority = DEFAULT_EXPIRY_PRIORITY,
) -> RecipeCard:
    """`_expand_dish_result`, built into a `RecipeCard` (issue #650's original
    signature -- `workflows/meal/sides.py` needs a `RecipeCard`, never a
    `follow_ups`-carrying result, so it keeps calling this rather than
    `_expand_dish_result` directly)."""
    result = await _expand_dish_result(
        ai_manager,
        dish,
        option,
        servings,
        constraints_echo,
        scored_items,
        pantry_grounded,
        allergies=allergies,
        expiry_priority=expiry_priority,
    )
    return _recipe_card_from_llm_result(result, servings)


async def meal_pick_stage(state: WorkflowState) -> WorkflowState:
    """Node: resolve the picked option and expand every dish concurrently.

    `context.meal_option_id` resolves the retained option by id -- never
    fuzzy-matched. An unknown id gets a clear message and falls back to
    `general_chat` (`next_action: none`).
    """
    context = state.get("context") or {}
    option_id = context.get("meal_option_id")
    session = state.get("session") or {}
    meal_plan_raw = (session.get("metadata") or {}).get("meal_plan")

    if not option_id or not isinstance(meal_plan_raw, dict):
        return _unknown_option_state(state, option_id)

    try:
        session_state = MealPlanSessionState.model_validate(meal_plan_raw)
    except ValidationError:
        return _unknown_option_state(state, option_id)

    option = next((o for o in session_state.options if o.option_id == option_id), None)
    if option is None:
        return _unknown_option_state(state, option_id)

    servings = session_state.servings
    constraints_echo = session_state.constraints
    user_id = state.get("user_id") or ""

    # A fixed main (#651 PR B) is never regenerated: a saved one is re-read here,
    # so a deletion between the option and pick turns is caught before any model
    # call (or pantry read). A draft by now becomes a copy with no recipe id.
    fixed_resolved: ResolvedFixedMain | None = None
    if session_state.fixed_main is not None:
        fixed_or_refusal = await load_fixed_main_card(user_id, session_state.fixed_main)
        if isinstance(fixed_or_refusal, FixedMainRefusal):
            return _fixed_main_refused_state(state, fixed_or_refusal.kind)
        fixed_resolved = fixed_or_refusal

    # The same opt-out gate the option stage applies (PR #659 review): after
    # "don't use my pantry" the pantry is neither read, nor fed to the dish
    # prompts, nor used for missing_ingredients (which is [] then -- there is
    # no stock to be missing from).
    pantry_grounded = is_pantry_grounded(constraints_echo.recipe_constraints)
    # The three reads are independent, so they go out together (issue #888): they used
    # to run one after another in front of the first model call.
    # Allergies are re-read from the profile, never trusted from the retained echo (#500):
    # one added after the options were shown still binds the dishes built from them.
    # Likewise the expiry priority (#502, #718): the profile's current setting, not the
    # one in force when the options were shown.
    pantry_items: list[PantryItem] = []
    expiry_priority = DEFAULT_EXPIRY_PRIORITY
    if pantry_grounded:
        pantry_items, exclusions, expiry_priority = await concurrent_reads(
            _pantry_items_for_matching(user_id),
            get_stored_food_exclusions(user_id),
            get_stored_expiry_priority(user_id),
        )
    else:
        exclusions = await get_stored_food_exclusions(user_id)
    allergies = list(exclusions.allergies)
    scored_items = (
        _score_items_for_dish_prompt(
            pantry_items, constraints_echo.recipe_constraints, allergies, expiry_priority
        )
        if pantry_grounded
        else []
    )

    first_generated = 1 if fixed_resolved is not None else 0
    pill_position = first_generated

    ai_manager = get_ai_manager()
    try:
        # `with_follow_ups=True` on exactly one dish per turn -- the main, at
        # position 0, or the first side (position 1) when the main is fixed and
        # so isn't generated at all -- so issue #651's predicted pills ride that
        # one dish's own structured call rather than a separate model call.
        expanded = await asyncio.gather(
            *(
                _expand_dish_result(
                    ai_manager,
                    dish,
                    option,
                    servings,
                    constraints_echo,
                    scored_items,
                    pantry_grounded,
                    with_follow_ups=(position == pill_position),
                    allergies=allergies,
                    expiry_priority=expiry_priority,
                )
                for position, dish in enumerate(option.dishes)
                if position >= first_generated
            )
        )
    except AllergenViolation as e:
        return _meal_allergen_refusal_state(state, e)
    except NoProviderAvailableError as e:
        return _meal_unavailable_state(state, e)
    except Exception as e:
        return _meal_generation_failed_state(state, str(e))

    meal_dishes: list[MealDish] = []
    dish_titles: list[str] = []
    missing_all: list[str] = []
    meal_follow_ups: list[str] = []
    if fixed_resolved is not None:
        # The fixed main: the recipe's own card (its own servings -- the meal
        # screen scales each dish to the meal's), and its id only when it's a
        # saved, non-draft row that `POST /api/meals` links without copying.
        main_card = fixed_resolved.card.model_copy(
            update={"allergies_unchecked": not exclusions.checked}
        )
        meal_dishes.append(
            MealDish(
                role="main",
                position=0,
                recipe=main_card,
                recipe_id=fixed_resolved.linked_recipe_id,
            )
        )
        dish_titles.append(main_card.title)
        if pantry_grounded:
            missing_all.extend(_missing_ingredients_for_recipe(main_card, pantry_items))
    for position, (dish_outline, llm_result) in enumerate(
        zip(option.dishes[first_generated:], expanded), start=first_generated
    ):
        recipe_card = _recipe_card_from_llm_result(llm_result, servings)
        recipe_card.allergies_unchecked = not exclusions.checked
        recipe_card.diet_unchecked = constraints_echo.diet_unchecked
        meal_dishes.append(MealDish(role=dish_outline.role, position=position, recipe=recipe_card))
        dish_titles.append(recipe_card.title)
        if pantry_grounded:
            missing_all.extend(_missing_ingredients_for_recipe(recipe_card, pantry_items))
        # A stub or non-complying provider returns plain LLMRecipeResult even
        # for the pill-carrying dish -- degrades to no pills, and the meal
        # still builds.
        if position == pill_position and isinstance(llm_result, MealDishLLMResult):
            meal_follow_ups = _clean_meal_follow_ups(
                llm_result.follow_ups, pantry_grounded=pantry_grounded
            )

    missing = list(dict.fromkeys(missing_all))  # dedupe, preserve order

    proposal = MealProposal(
        title=option.title,
        servings=servings,
        constraints=constraints_echo,
        dishes=meal_dishes,
        missing_ingredients=missing,
        allergies_unchecked=not exclusions.checked,
        # The diet is the one read with the options, so its flag comes with them; a fixed
        # main brings its own, since only its allergies are checked again.
        diet_unchecked=any(dish.recipe.diet_unchecked for dish in meal_dishes)
        or constraints_echo.diet_unchecked,
    )

    # Names the dishes so the meal-ready pills have something concrete to
    # answer against (#651 §5b) -- replaces the old "Here's your {title}!".
    main_title = dish_titles[0] if dish_titles else option.title
    side_titles = dish_titles[1:]
    # The title says it once when the option and its main share a name (#846).
    named = (
        option.title
        if _dish_name_key(main_title) == _dish_name_key(option.title)
        else f"{option.title}: {main_title}"
    )
    assistant_message = (
        f"Here's your {named} with {' and '.join(side_titles)}!"
        if side_titles
        else f"Here's your {named}!"
    )
    if fixed_resolved is not None:
        assistant_message += _fixed_main_allergy_warning(fixed_resolved.card, allergies)

    return {
        **state,
        "intent": Intent.MEAL_PLAN.value,
        "assistant_message": assistant_message,
        "next_action": NextAction.REVIEW_PROPOSAL.value,
        "proposal": proposal,
        "requires_review": True,
        "confidence": 0.9,
        "meal_follow_ups": meal_follow_ups,
        "workflow_status": WorkflowStatus.AWAITING_REVIEW.value,
    }
