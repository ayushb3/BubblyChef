"""
Chat and cooking-help graph nodes.

Contains the node functions (and their helpers/prompts) for:
- general_chat_response: general conversational AI responses
- cooking_help_response: pantry-aware cooking suggestions (ReAct loop)
"""

import logging
from datetime import date
from typing import Any

from pydantic import ValidationError

import bubbly_chef.tools.cooking  # noqa: F401 — registers check_pantry on import
from bubbly_chef.ai.manager import AIManager, NoProviderAvailableError
from bubbly_chef.ai.provider import user_message_for_failure
from bubbly_chef.api.deps import get_ai_manager
from bubbly_chef.domain.expiry_priority import is_expiring_urgently
from bubbly_chef.domain.stock import filter_usable_pantry_items
from bubbly_chef.models.base import Intent, NextAction, WorkflowStatus
from bubbly_chef.models.proposals import (
    FollowUpSuggestions,
    RecipeAmendmentDetection,
    RecipeAmendmentProposal,
)
from bubbly_chef.prompts.chat import (
    _AMENDMENT_DETECTION_PROMPT,
    _COOKING_REACT_SYSTEM_PROMPT,
    _COOKING_SYSTEM_PROMPT,
    _FOLLOW_UP_PROMPT,
)

# Re-exported for callers that import these off this module (e.g.
# workflows/router.py, workflows/chat/__init__.py) — `as`-aliasing makes the
# re-export explicit so mypy --strict's --no-implicit-reexport doesn't flag it.
from bubbly_chef.prompts.chat import GENERAL_CHAT_SYSTEM_PROMPT as GENERAL_CHAT_SYSTEM_PROMPT
from bubbly_chef.prompts.chat import GENERAL_CHAT_USER_PROMPT as GENERAL_CHAT_USER_PROMPT
from bubbly_chef.prompts.chat import MODE_SYSTEM_PROMPTS as MODE_SYSTEM_PROMPTS
from bubbly_chef.prompts.recipe import (
    DIETARY_UNCHECKED_NOTICE,
    DIETARY_UNCHECKED_TEMPLATE,
)
from bubbly_chef.repository.supabase_repo import get_repository, lookup_query_terms
from bubbly_chef.services.dietary_preferences import (
    dietary_preferences_from_profile,
    read_stored_profile,
)
from bubbly_chef.services.food_exclusions import (
    allergy_never_block,
    dislikes_block,
    exclusions_from_profile,
)
from bubbly_chef.tools.registry import get_tool, get_tool_schemas
from bubbly_chef.workflows.recipe.exclusions import asks_for
from bubbly_chef.workflows.state import WorkflowState

logger = logging.getLogger(__name__)

# Maximum ReAct loop iterations (hard safety valve — prevents runaway cost/latency).
MAX_ITERATIONS = 5

# Names of tools available in the cooking_help ReAct loop (v1: check_pantry only).
_COOKING_TOOL_NAMES = ["check_pantry"]

# ─── Context-aware follow-up chips (issue #498) ───────────────────────────────

# Hard cap on suggestions carried in the envelope.  The frontend re-applies
# its own cap and sanitising; this one just keeps the payload bounded.
MAX_FOLLOW_UP_SUGGESTIONS = 3


async def suggest_follow_ups(
    ai_manager: AIManager,
    user_message: str,
    reply_text: str,
) -> list[str]:
    """Derive follow-up chip suggestions from a finished reply (issue #498).

    Best effort: any failure, unexpected result type or empty output returns
    ``[]`` so the caller degrades to the frontend's static per-intent chips.
    Never raises.  Uses structured output (``FollowUpSuggestions``) — no raw
    string parsing.
    """
    if not reply_text.strip():
        return []
    prompt = _FOLLOW_UP_PROMPT.format(user_message=user_message, reply_text=reply_text)
    try:
        result = await ai_manager.complete(
            prompt=prompt,
            response_schema=FollowUpSuggestions,
            temperature=0.3,
        )
        if isinstance(result, dict):
            result = FollowUpSuggestions(**result)
        if not isinstance(result, FollowUpSuggestions):
            logger.warning("suggest_follow_ups: unexpected result type %s", type(result))
            return []
    except Exception as exc:  # best-effort: chips must never break the reply
        logger.warning("suggest_follow_ups failed (degrading to static chips): %s", exc)
        return []

    cleaned: list[str] = []
    for raw in result.follow_up_suggestions:
        text = " ".join(str(raw).split())
        if text and text.lower() not in (c.lower() for c in cleaned):
            cleaned.append(text)
        if len(cleaned) >= MAX_FOLLOW_UP_SUGGESTIONS:
            break
    return cleaned


def get_mode_prefix(state: WorkflowState) -> str:
    """Return the system prompt prefix for the current chat mode."""
    mode = state.get("input_mode", "chat")
    return MODE_SYSTEM_PROMPTS.get(mode, "")


# ─── Mode-switch detection ────────────────────────────────────────────────────

MODE_SWITCH_PATTERNS: dict[str, list[str]] = {
    "recipe": ["switch to recipe mode", "recipe mode", "try recipe mode"],
    "learn": ["switch to learn mode", "learn mode", "learning mode", "try learn mode"],
    "chat": ["switch to chat mode", "chat mode", "general chat"],
}


def detect_mode_suggestion(text: str, current_mode: str) -> str | None:
    """Detect if the assistant message suggests switching to a different chat mode."""
    text_lower = text.lower()
    for mode, patterns in MODE_SWITCH_PATTERNS.items():
        if mode == current_mode:
            continue
        if any(p in text_lower for p in patterns):
            return mode
    return None


# ─── Cook handoff: recipe the user is actively cooking ───────────────────────

COOKING_RECIPE_KEY = "cooking_recipe"
# Preferred cook-handoff payload: just the recipe id, resolved server-side from
# the DB. Avoids the client fetch/send race that could pin an empty context.
COOKING_RECIPE_ID_KEY = "cooking_recipe_id"

# `cooking_recipe.amendable: false` (issue #814) opts a pin out of amendment
# detection. Absent or any other value keeps the default: detection runs.
COOKING_RECIPE_AMENDABLE_KEY = "amendable"

# Ingredient lines kept out of the prompt beyond this — long imported recipes
# would otherwise crowd out the pantry and history context.
MAX_PROMPT_INGREDIENTS = 25


def get_cooking_recipe(state: WorkflowState) -> dict[str, Any] | None:
    """Return the recipe the user is currently cooking, if any.

    Two sources, in priority order:
    1. The request `context` — the client sends this on the first message after
       the Cook flow hands off to chat.
    2. The session metadata — where `update_session_node` pins it so later
       turns in the same conversation keep the recipe without resending it.
    """
    context = state.get("context") or {}
    recipe = context.get(COOKING_RECIPE_KEY)
    if not isinstance(recipe, dict):
        session = state.get("session") or {}
        metadata = session.get("metadata") or {}
        recipe = metadata.get(COOKING_RECIPE_KEY)
    return recipe if isinstance(recipe, dict) else None


def _flatten_ingredient(raw: Any) -> str:
    """Render one ingredient as a display string.

    Client payloads send ingredients already flattened to strings, but a
    server-resolved DB recipe stores them as objects
    ({name, quantity, unit, ...}). Mirror the frontend's `ingredientLines`
    ("<quantity> <unit> <name>", skipping empty parts) so both shapes yield the
    same prompt text.
    """
    if isinstance(raw, dict):
        parts = [raw.get("quantity"), raw.get("unit"), raw.get("name")]
        return " ".join(str(part).strip() for part in parts if str(part or "").strip())
    return str(raw).strip()


def normalize_cooking_recipe(raw: dict[str, Any]) -> dict[str, Any]:
    """Trim a client-supplied cooking recipe down to what prompts/sessions need."""
    raw_ingredients = raw.get("ingredients")
    ingredients: list[str] = []
    if isinstance(raw_ingredients, list):
        ingredients = [
            line
            for item in raw_ingredients[: MAX_PROMPT_INGREDIENTS * 2]
            if (line := _flatten_ingredient(item))
        ]
    recipe_id = raw.get("id")
    return {
        "id": str(recipe_id) if recipe_id is not None else None,
        "title": str(raw.get("title") or "").strip(),
        "ingredients": ingredients,
    }


# A meal cook (issue #814) sends the meal's stored planning constraints here, so a
# "no dairy, my kid is allergic" said while planning still applies mid-cook.
MEAL_CONSTRAINTS_KEY = "meal_constraints"

# Caps for the client-supplied constraints: a handful of short phrases is all the
# prompt needs, and this is untrusted input going into a prompt.
_MAX_CONSTRAINT_ITEMS = 12
_MAX_CONSTRAINT_ITEM_CHARS = 60


def _constraint_phrases(raw: Any) -> list[str]:
    """Return the short, non-empty string items of a client-sent list (capped)."""
    if not isinstance(raw, list):
        return []
    phrases = [
        item.strip()[:_MAX_CONSTRAINT_ITEM_CHARS]
        for item in raw
        if isinstance(item, str) and item.strip()
    ]
    return phrases[:_MAX_CONSTRAINT_ITEMS]


def format_meal_constraints_context(state: WorkflowState) -> str:
    """Format a meal's planning constraints as read-only background for a cook turn.

    Reads `context["meal_constraints"]` -- the meal's stored `MealConstraints`
    (`{kitchen_limits, recipe_constraints}`), sent by the meal cook page. Only a
    whitelist of fields is rendered (diet, excluded ingredients, skill, time,
    kitchen limits), each coerced and capped. The cook Q&A is never merged into
    the planning conversation; this is a one-way read. Returns "" when there is
    nothing usable, so callers can concatenate it unconditionally.
    """
    context = state.get("context") or {}
    raw = context.get(MEAL_CONSTRAINTS_KEY)
    if not isinstance(raw, dict):
        return ""
    recipe_constraints = raw.get("recipe_constraints")
    if not isinstance(recipe_constraints, dict):
        recipe_constraints = {}

    lines: list[str] = []
    if dietary := _constraint_phrases(recipe_constraints.get("dietary")):
        lines.append("Dietary needs: " + ", ".join(dietary))
    if excluded := _constraint_phrases(recipe_constraints.get("excluded_ingredients")):
        lines.append(
            "Never include or recommend (excluded, possibly an allergy): " + ", ".join(excluded)
        )
    skill = recipe_constraints.get("skill_level")
    if isinstance(skill, str) and skill.strip():
        lines.append(f"Cook's skill level: {skill.strip()[:_MAX_CONSTRAINT_ITEM_CHARS]}")
    minutes = recipe_constraints.get("max_time_minutes")
    if isinstance(minutes, int) and not isinstance(minutes, bool) and minutes > 0:
        lines.append(f"Time limit: {minutes} minutes")
    if limits := _constraint_phrases(raw.get("kitchen_limits")):
        lines.append("Kitchen limits: " + ", ".join(limits))
    if not lines:
        return ""

    return (
        "\n\nBackground from planning this meal (read-only; the user set these earlier "
        "and has not repeated them now, so keep respecting them in every answer, "
        "including substitutions):\n" + "\n".join(f"- {line}" for line in lines)
    )


def format_cooking_recipe_context(state: WorkflowState) -> str:
    """Format the actively-cooked recipe as a compact prompt block.

    Returns an empty string when nothing is pinned, so callers can concatenate
    it unconditionally. A meal cook's planning constraints (#814) ride along
    only when a dish is pinned.
    """
    raw = get_cooking_recipe(state)
    if not raw:
        return ""

    recipe = normalize_cooking_recipe(raw)
    title = recipe["title"]
    if not title:
        return ""

    block = f'\n\nThe user is cooking "{title}" right now.'
    ingredients: list[str] = recipe["ingredients"]
    if ingredients:
        shown = ingredients[:MAX_PROMPT_INGREDIENTS]
        block += " Its ingredients: " + ", ".join(shown)
        if len(ingredients) > len(shown):
            block += f", plus {len(ingredients) - len(shown)} more"
        block += "."
    block += (
        " Assume their questions are about this dish — technique, timing,"
        " substitutions — unless they clearly change the subject."
    )
    return block + format_meal_constraints_context(state)


async def format_dietary_context(state: WorkflowState) -> str:
    """Format the user's stored dietary preferences as a compact prompt block.

    Precedence (#394): a stored preference stays in force and combines with
    whatever this message asks for — it is not replaced by a diet named in
    the message. Chat has no structured constraint extraction like recipe
    grounding does, so the LLM itself must reconcile the two — the wording
    below tells it explicitly to respect both together, and to set the
    stored preference aside, for this reply only, when the message
    explicitly asks for something it forbids.

    Also carries the profile's allergies and dislikes (#500), so general chat and
    both cooking-help paths (single-shot and ReAct) see them: an allergy is an
    explicit "NEVER include (allergy)" line that nothing in the message overrides,
    a dislike is left out unless this message explicitly asks for it. Returns ""
    when there is nothing stored, so callers can concatenate it unconditionally.

    Never raises. If the profile can't be read (#964), returns a block telling
    the model not to vouch for any dish, not "". Pass the block to
    `with_unchecked_notice` so the user is told.
    """
    user_id = state.get("user_id") or ""
    if not user_id:
        return ""
    try:
        profile = await read_stored_profile(user_id)
        prefs = dietary_preferences_from_profile(profile)
        exclusions = exclusions_from_profile(profile)
        input_text = state.get("input_text", "")
        dislikes = [d for d in exclusions.dislikes if not asks_for(d, input_text)]

        block = ""
        if prefs:
            block = (
                f"\n\nThe user's stored dietary preferences: {', '.join(prefs)}. "
                "Always respect these, together with anything this message asks "
                "for. Only set a stored preference aside if this message explicitly "
                "asks for something it forbids (e.g. a meat dish despite "
                "'Vegetarian'), and then only for this reply."
            )
        return block + allergy_never_block(exclusions.allergies) + dislikes_block(dislikes)
    except Exception as e:  # noqa: BLE001 — chat still answers
        logger.warning("Could not check the dietary profile for %s: %s", user_id, e)
        return "\n\n" + DIETARY_UNCHECKED_TEMPLATE


def with_unchecked_notice(reply: str, dietary_context: str) -> str:
    """`reply`, plus the "couldn't check your allergies" sentence if the profile was unreadable.

    `dietary_context` is what `format_dietary_context` returned for this turn. Only for
    replies the model wrote, not canned failure messages.
    """
    if DIETARY_UNCHECKED_TEMPLATE not in dietary_context:
        return reply
    return f"{reply}\n\n{DIETARY_UNCHECKED_NOTICE}"


def format_history_context(state: WorkflowState, max_turns: int = 40) -> str:
    """Format recent conversation history for injection into LLM prompts.

    Returns a compact text block like:
        Previous conversation:
        User: I bought milk
        Assistant: Got it! I've noted 1 gallon of milk.
        ...
    or an empty string if there is no history.

    #384: max_turns was 10 (~5 exchanges) — too short for real multi-step
    cooking, where details established early (marinade ratios, substitutions
    already agreed on) routinely need to survive past turn 10. Raised to 40
    (~20 exchanges) to match the repository's fetch window
    (SupabaseRepository.get_history's _HISTORY_DEFAULT_LIMIT); summarizing
    older turns instead of a flat cap is tracked separately, not done here.
    """
    history: list[dict[str, str]] = state.get("conversation_history") or []
    if not history:
        return ""

    recent = history[-max_turns:]
    lines = ["Previous conversation:"]
    for turn in recent:
        role = turn.get("role", "user").capitalize()
        content = turn.get("content", "").strip()
        if content:
            lines.append(f"{role}: {content}")

    return "\n".join(lines) + "\n\n"


# =============================================================================
# Graph Node Functions
# =============================================================================


async def general_chat_response(state: WorkflowState) -> WorkflowState:
    """
    Node: Generate general chat response using AI (Gemini -> Ollama fallback).
    """
    input_text = state.get("input_text", "")
    no_provider = "no_ai_provider" in state.get("errors", [])

    if no_provider:
        return {
            **state,
            "intent": Intent.GENERAL_CHAT.value,
            "assistant_message": user_message_for_failure(
                state.get("ai_failure_kind"),
                state.get("ai_failure_configured", True),
            ),
            "next_action": NextAction.NONE.value,
            "proposal": None,
            "requires_review": False,
            "confidence": 1.0,
            "workflow_status": WorkflowStatus.COMPLETED.value,
        }

    ai_manager = get_ai_manager()

    # Include pantry summary so the AI can mention items when relevant
    pantry_context = ""
    try:
        repo = await get_repository()
        items = filter_usable_pantry_items(
            await repo.get_all_pantry_items(state.get("user_id", ""))
        )
        if items:
            names = [it.name for it in items[:20]]
            pantry_context = (
                f"\n\nThe user has {len(items)} pantry items"
                f" including: {', '.join(names)}."
            )
    except Exception:
        pass  # non-critical for general chat

    dietary_context = await format_dietary_context(state)
    mode_prefix = get_mode_prefix(state)
    history_context = format_history_context(state)
    recipe_context = format_cooking_recipe_context(state)
    prompt = (
        mode_prefix
        + GENERAL_CHAT_SYSTEM_PROMPT
        + pantry_context
        + dietary_context
        + recipe_context
        + "\n\n"
        + history_context
        + GENERAL_CHAT_USER_PROMPT.format(text=input_text)
    )

    try:
        result = await ai_manager.complete(prompt=prompt, temperature=0.7)
        response_text = (
            result if isinstance(result, str) else getattr(result, "response", str(result))
        )

        suggested_mode = detect_mode_suggestion(response_text, state.get("input_mode", "chat"))

        return {
            **state,
            "intent": Intent.GENERAL_CHAT.value,
            "assistant_message": with_unchecked_notice(response_text, dietary_context),
            "next_action": NextAction.NONE.value,
            "proposal": None,
            "requires_review": False,
            "confidence": 1.0,
            "workflow_status": WorkflowStatus.COMPLETED.value,
            "suggested_mode": suggested_mode,
        }

    except NoProviderAvailableError as e:
        return {
            **state,
            "intent": Intent.GENERAL_CHAT.value,
            "assistant_message": user_message_for_failure(e.kind, e.configured),
            "ai_failure_kind": e.kind,
            "ai_failure_configured": e.configured,
            "next_action": NextAction.NONE.value,
            "proposal": None,
            "requires_review": False,
            "confidence": 1.0,
            "workflow_status": WorkflowStatus.COMPLETED.value,
        }
    except Exception as e:
        logger.error(f"General chat error: {e}")
        return {
            **state,
            "intent": Intent.GENERAL_CHAT.value,
            "assistant_message": "Sorry, I ran into an error. Please try again.",
            "next_action": NextAction.NONE.value,
            "proposal": None,
            "requires_review": False,
            "confidence": 0.5,
            "errors": state.get("errors", []) + [f"Chat response error: {e}"],
            "workflow_status": WorkflowStatus.COMPLETED.value,
        }


async def saved_recipe_lookup_response(state: WorkflowState) -> WorkflowState:
    """
    Node: Look up a recipe, or a meal, the user already saved.
    Routes here when intent == SAVED_RECIPE_LOOKUP.

    Deterministic — no LLM call. Searches only this user's own saved recipes
    (`SupabaseRepository.search_saved_recipes` is scoped by user_id) and, for
    a named dish, their saved meals (`search_saved_meals`, issue #760: saved
    and non-draft only), and replies with a ranked text summary. Never
    generates anything new; a 0-match reply invites the user to ask for
    generation explicitly instead, which a follow-up already routes to
    recipe_generation.

    A matched meal rides on `saved_meal_matches` and leads the text — the
    user said "dinner"/"meal" — while `saved_recipe_matches` keeps its shape
    and order. A meal-search failure never costs the user their recipe
    matches; it only matters when nothing else was found, because then
    "no match" would be a guess.
    """
    user_id = state.get("user_id") or ""
    input_text = state.get("input_text", "")
    # No dish named ("show me my saved recipes") means browse, not search:
    # list the most recent saves instead of reporting zero matches.
    browsing = not lookup_query_terms(input_text)

    rows: list[dict[str, Any]] = []
    meal_rows: list[dict[str, Any]] = []
    meal_lookup_failed = False
    try:
        repo = await get_repository()
        if browsing:
            rows = await repo.get_user_recipes(user_id, limit=5)
        else:
            rows = await repo.search_saved_recipes(user_id, input_text, limit=5)
    except Exception as e:
        # A failed lookup must not read as "you have no such recipe" — that
        # reply offers to generate a duplicate of something the user saved.
        logger.warning(f"saved_recipe_lookup_response: search failed: {e}")
        return {
            **state,
            "intent": Intent.SAVED_RECIPE_LOOKUP.value,
            "assistant_message": (
                "Oops — I couldn't reach your saved recipes just now."
                " Please try again in a moment."
            ),
            "next_action": NextAction.NONE.value,
            "proposal": None,
            "requires_review": False,
            "confidence": 0.5,
            "errors": state.get("errors", []) + [f"Saved recipe lookup error: {e}"],
            "workflow_status": WorkflowStatus.COMPLETED.value,
            "saved_recipe_matches": [],
            "saved_meal_matches": [],
        }

    if not browsing:
        try:
            meal_rows = await repo.search_saved_meals(user_id, input_text, limit=3)
        except Exception as e:
            logger.warning(f"saved_recipe_lookup_response: meal search failed: {e}")
            meal_lookup_failed = True

    # Only the fields the issue's metadata contract names leave this node;
    # full rows (user_id, ingredients, instructions) never go over the wire.
    matches = [
        {key: row.get(key) for key in ("id", "title", "description", "cuisine")}
        for row in rows
    ]
    meal_matches = [
        {
            **{key: meal.get(key) for key in ("id", "title", "description", "servings")},
            "dishes": [
                {key: dish.get(key) for key in ("role", "position", "recipe_id", "title")}
                for dish in meal.get("dishes") or []
            ],
        }
        for meal in meal_rows
    ]

    if meal_matches:
        if len(meal_matches) == 1:
            message = f"Found it — your saved meal {meal_matches[0].get('title') or 'that meal'}!"
        else:
            meal_lines = [
                f"{i + 1}. {m.get('title') or 'Untitled'}" for i, m in enumerate(meal_matches)
            ]
            message = (
                "I found a few saved meals that might match:\n"
                + "\n".join(meal_lines)
                + "\nWhich one did you mean?"
            )
        if matches:
            message += " Saved recipes that match follow below."
    elif not matches and meal_lookup_failed:
        message = (
            "Oops — I couldn't reach your saved meals just now."
            " Please try again in a moment."
        )
    elif not matches and browsing:
        message = (
            "You haven't saved any recipes yet — ask me for one"
            " and you can save it from there!"
        )
    elif not matches:
        message = (
            "I couldn't find a saved recipe matching that."
            " Want me to generate a new one instead?"
        )
    elif browsing:
        lines = [f"{i + 1}. {m.get('title') or 'Untitled'}" for i, m in enumerate(matches)]
        message = (
            "Here are your most recent saved recipes:\n"
            + "\n".join(lines)
            + "\nWhich one would you like?"
        )
    elif len(matches) == 1:
        title = str(matches[0].get("title") or "that recipe")
        message = f"Found it — your saved {title}!"
    else:
        lines = [f"{i + 1}. {m.get('title') or 'Untitled'}" for i, m in enumerate(matches)]
        message = (
            "I found a few saved recipes that might match:\n"
            + "\n".join(lines)
            + "\nWhich one did you mean?"
        )

    return {
        **state,
        "intent": Intent.SAVED_RECIPE_LOOKUP.value,
        "assistant_message": message,
        "next_action": NextAction.NONE.value,
        "proposal": None,
        "requires_review": False,
        "confidence": 1.0,
        "workflow_status": WorkflowStatus.COMPLETED.value,
        "saved_recipe_matches": matches,
        "saved_meal_matches": meal_matches,
    }


async def cooking_help_response(state: WorkflowState) -> WorkflowState:
    """
    Node: Generate a cooking help response (techniques, meal ideas, substitutions).
    Routes here when intent == COOKING_HELP.

    If a tool-calling-capable provider is available, runs a hand-rolled ReAct
    loop (reason → act → observe → repeat, up to MAX_ITERATIONS).  Otherwise
    degrades gracefully to the original single-shot completion path so cooking
    help never breaks.

    Grounding note (issue #540): the two paths get pantry context two
    different ways. `_cooking_help_single_shot` always prepends a pantry
    block via `_fetch_pantry_context`. `_cooking_help_react` carries no such
    block — `_build_react_initial_message` has none — so a stock question
    ("do I have spinach?", "what cheese do I have?") is only grounded if the
    model decides to call the `check_pantry` tool. Gemini reports
    `supports_tool_calling = True` (ai/gemini.py), so production always takes
    the ReAct path, not the single-shot one. `check_pantry` itself applies
    the #443 usable-stock filter and matches on whole shared words, so a
    category question ("what cheese do I have?") only grounds against a
    pantry row sharing that exact word — see
    `tests/test_issue_540_stock_question_intent.py::TestReactPathGroundsStockQuestions`
    for both cases exercised end to end against the real tool.
    """
    ai_manager = get_ai_manager()

    # Decide which path to take: ReAct loop or single-shot fallback.
    has_tool_calling = any(p.supports_tool_calling for p in ai_manager.providers)

    if has_tool_calling:
        return await _cooking_help_react(state, ai_manager)
    return await _cooking_help_single_shot(state, ai_manager)


# =============================================================================
# Single-shot (fallback) path — preserved exactly as the pre-R3 implementation
# =============================================================================


def _build_cooking_prompt(
    state: WorkflowState,
    cooking_system: str,
    pantry_context: str,
    dietary_context: str = "",
) -> str:
    """Assemble the full cooking-help prompt from shared context helpers."""
    input_text = state.get("input_text", "")
    user_prompt = f"\n\nUser: {input_text}\n\nRespond helpfully and concisely."
    mode_prefix = get_mode_prefix(state)
    history_context = format_history_context(state)
    recipe_context = format_cooking_recipe_context(state)
    return (
        mode_prefix
        + cooking_system
        + pantry_context
        + dietary_context
        + recipe_context
        + "\n\n"
        + history_context
        + user_prompt
    )


async def _fetch_pantry_context(state: WorkflowState) -> str:
    """Fetch the user's pantry and return a formatted context block.

    Returns an empty string on any error (non-critical — callers proceed
    without pantry context rather than surfacing an error to the user).
    """
    try:
        repo = await get_repository()
        # Expired / zero-quantity rows are not stock (#443). Dropping them
        # first also keeps the "EXPIRING SOON" line honest: the unbounded
        # `days <= 3` below used to sweep up food already past its date.
        items = filter_usable_pantry_items(
            await repo.get_all_pantry_items(state.get("user_id") or "")
        )
        if not items:
            return ""
        expiring = [
            it for it in items
            if it.expiry_date
            and is_expiring_urgently((it.expiry_date - date.today()).days)
        ]
        pantry_lines = [f"- {it.name} ({it.quantity} {it.unit})" for it in items]
        context = (
            f"\n\nThe user's pantry currently has {len(items)} items:\n"
            + "\n".join(pantry_lines[:30])
        )
        if len(items) > 30:
            context += f"\n... and {len(items) - 30} more items"
        if expiring:
            exp_names = ", ".join(it.name for it in expiring)
            context += f"\n\nEXPIRING SOON (use first!): {exp_names}"
        return context
    except Exception as e:
        logger.warning(f"Could not fetch pantry for cooking help: {e}")
        return ""


async def _detect_amendment(
    state: WorkflowState,
    ai_manager: AIManager,
    prose_reply: str,
) -> RecipeAmendmentDetection | None:
    """Run a second structured-output pass to detect recipe ingredient amendments.

    Called after the prose reply is produced so there is no added latency to the
    user-visible response. Returns None on any failure so the caller can degrade
    gracefully to prose-only behavior.
    """
    raw_recipe = get_cooking_recipe(state)
    if not raw_recipe:
        # No pinned recipe — amendment detection is not applicable.
        return None
    if raw_recipe.get(COOKING_RECIPE_AMENDABLE_KEY) is False:
        # The client opted this pin out (issue #814): a single-recipe cook has no
        # ingredient store to apply an amendment to, so the extra model call would
        # be paid for and thrown away. Only an explicit `false` opts out; every
        # other pin (meal cook, chat page, session snapshot) keeps detection.
        return None

    recipe = normalize_cooking_recipe(raw_recipe)
    ingredients = recipe.get("ingredients") or []
    if not ingredients:
        return None

    ingredient_list = "\n".join(f"- {ing}" for ing in ingredients)
    user_message = state.get("input_text", "")

    prompt = _AMENDMENT_DETECTION_PROMPT.format(
        ingredient_list=ingredient_list,
        user_message=user_message,
        prose_reply=prose_reply,
    )

    try:
        result = await ai_manager.complete(
            prompt=prompt,
            response_schema=RecipeAmendmentDetection,
            temperature=0.0,
        )
        if isinstance(result, RecipeAmendmentDetection):
            return result
        # Some providers return a dict; coerce it.
        if isinstance(result, dict):
            return RecipeAmendmentDetection(**result)
        logger.warning("_detect_amendment: unexpected result type %s", type(result))
        return None
    except (ValueError, TypeError, ValidationError) as exc:
        logger.warning("_detect_amendment failed (degrading to prose-only): %s", exc)
        return None


def _build_amendment_proposal(
    state: WorkflowState,
    amendment: RecipeAmendmentDetection | None,
) -> RecipeAmendmentProposal | None:
    """Turn a detection result into the typed proposal the state carries.

    Returns None when there is nothing to propose (no detection, not an
    amendment, or an empty ingredient list) so both cooking-help paths can fall
    through to the prose-only response.
    """
    if amendment is None:
        return None
    raw_recipe = get_cooking_recipe(state)
    recipe = normalize_cooking_recipe(raw_recipe) if raw_recipe else {}
    return RecipeAmendmentProposal.from_detection(
        amendment,
        recipe_id=recipe.get("id"),
        recipe_title=recipe.get("title") or None,
    )


async def _cooking_help_single_shot(
    state: WorkflowState,
    ai_manager: Any,
) -> WorkflowState:
    """Original single-shot cooking help path (pre-R3 behavior).

    Used as the graceful fallback when no tool-calling-capable provider is
    available.
    """
    pantry_context = await _fetch_pantry_context(state)
    dietary_context = await format_dietary_context(state)
    prompt = _build_cooking_prompt(state, _COOKING_SYSTEM_PROMPT, pantry_context, dietary_context)

    try:
        result = await ai_manager.complete(prompt=prompt, temperature=0.7)
        response_text = (
            result if isinstance(result, str) else getattr(result, "response", str(result))
        )
        suggested_mode = detect_mode_suggestion(response_text, state.get("input_mode", "chat"))

        amendment = await _detect_amendment(state, ai_manager, response_text)
        proposal = _build_amendment_proposal(state, amendment)
        reply = with_unchecked_notice(response_text, dietary_context)
        if proposal is not None:
            return {
                **state,
                "intent": Intent.COOKING_HELP.value,
                "assistant_message": reply,
                "next_action": NextAction.REVIEW_PROPOSAL.value,
                "proposal": proposal,
                "requires_review": True,
                "confidence": 1.0,
                "workflow_status": WorkflowStatus.AWAITING_REVIEW.value,
                "suggested_mode": suggested_mode,
            }

        return {
            **state,
            "intent": Intent.COOKING_HELP.value,
            "assistant_message": reply,
            "next_action": NextAction.NONE.value,
            "proposal": None,
            "requires_review": False,
            "confidence": 1.0,
            "workflow_status": WorkflowStatus.COMPLETED.value,
            "suggested_mode": suggested_mode,
        }
    except NoProviderAvailableError as e:
        return {
            **state,
            "intent": Intent.COOKING_HELP.value,
            "assistant_message": user_message_for_failure(e.kind, e.configured),
            "ai_failure_kind": e.kind,
            "ai_failure_configured": e.configured,
            "next_action": NextAction.NONE.value,
            "proposal": None,
            "requires_review": False,
            "confidence": 1.0,
            "workflow_status": WorkflowStatus.COMPLETED.value,
        }
    except Exception as e:
        logger.error(f"Cooking help response error: {e}")
        return {
            **state,
            "intent": Intent.COOKING_HELP.value,
            "assistant_message": "Sorry, I ran into an error answering that. Please try again.",
            "next_action": NextAction.NONE.value,
            "proposal": None,
            "requires_review": False,
            "confidence": 0.5,
            "errors": state.get("errors", []) + [f"Cooking help error: {e}"],
            "workflow_status": WorkflowStatus.COMPLETED.value,
        }


# =============================================================================
# ReAct loop path
# =============================================================================

def _build_react_initial_message(state: WorkflowState, dietary_context: str = "") -> str:
    """Build the initial user message text for the ReAct loop."""
    input_text = state.get("input_text", "")
    mode_prefix = get_mode_prefix(state)
    history_context = format_history_context(state)
    recipe_context = format_cooking_recipe_context(state)
    system_block = (
        mode_prefix + _COOKING_REACT_SYSTEM_PROMPT + dietary_context + recipe_context
    )
    user_block = f"User: {input_text}\n\nRespond helpfully and concisely."
    return system_block + "\n\n" + history_context + user_block


async def _invoke_tool(
    tool_name: str,
    arguments: dict[str, Any],
    user_id: str,
) -> str:
    """Look up a registered tool by name and invoke it, injecting user_id."""
    fn, _ = get_tool(tool_name)
    raw = fn(**arguments, user_id=user_id)
    # Support both sync and async tool functions
    if hasattr(raw, "__await__"):
        result = await raw
    else:
        result = raw
    return str(result)


async def _cooking_help_react(
    state: WorkflowState,
    ai_manager: Any,
) -> WorkflowState:
    """Hand-rolled ReAct loop for cooking-help.

    Loop shape:
        1. Build initial user message.
        2. Call complete_with_tools.
        3. If tool calls returned: invoke each tool, append observations, loop.
        4. If final text returned (or MAX_ITERATIONS hit): break, return answer.

    Safety valve: MAX_ITERATIONS caps the loop so a misbehaving model can't run
    forever and burn tokens/time.
    """
    user_id: str = state.get("user_id") or ""
    tool_schemas = get_tool_schemas(_COOKING_TOOL_NAMES)
    dietary_context = await format_dietary_context(state)
    initial_text = _build_react_initial_message(state, dietary_context)

    # Provider-neutral message history.  Anthropic and Gemini require different
    # raw formats for tool-use/result turns, so we store pre-built blocks keyed
    # to the active provider in the loop and let each provider's
    # _messages_to_* do the final translation.
    messages: list[dict[str, Any]] = [{"role": "user", "content": initial_text}]

    last_text: str | None = None
    active_provider_name: str = ""

    try:
        for iteration in range(MAX_ITERATIONS):
            response = await ai_manager.complete_with_tools(
                messages=messages,
                tools=tool_schemas,
                temperature=0.7,
            )

            # Track which provider is handling the loop (for message formatting)
            if ai_manager.current_provider is not None:
                active_provider_name = ai_manager.current_provider.name

            if response.text is not None:
                last_text = response.text
                break

            if not response.tool_calls:
                # Model returned neither text nor tool calls — treat as done
                logger.warning(
                    "ReAct loop got empty response (no text, no tool calls) "
                    f"on iteration {iteration + 1}"
                )
                break

            # --- Execute tool calls and collect observations ---
            is_anthropic = "anthropic" in active_provider_name.lower()

            if is_anthropic:
                # Anthropic: assistant turn = list of tool_use blocks
                assistant_blocks: list[dict[str, Any]] = []
                tool_result_blocks: list[dict[str, Any]] = []

                for tc in response.tool_calls:
                    try:
                        observation = await _invoke_tool(tc.name, tc.arguments, user_id)
                    except Exception as exc:
                        observation = f"Error calling {tc.name}: {exc}"
                        logger.warning(f"Tool {tc.name} failed: {exc}")

                    assistant_blocks.append(
                        {"type": "tool_use", "id": tc.id, "name": tc.name, "input": tc.arguments}
                    )
                    tool_result_blocks.append(
                        {
                            "type": "tool_result",
                            "tool_use_id": tc.id,
                            "content": observation,
                        }
                    )

                messages.append({"role": "assistant", "content": assistant_blocks})
                messages.append({"role": "tool_result", "content": tool_result_blocks})

            else:
                # Gemini: assistant turn = functionCall part(s); user turn = functionResponse(s)
                assistant_parts: list[dict[str, Any]] = []
                tool_response_parts: list[dict[str, Any]] = []

                for tc in response.tool_calls:
                    try:
                        observation = await _invoke_tool(tc.name, tc.arguments, user_id)
                    except Exception as exc:
                        observation = f"Error calling {tc.name}: {exc}"
                        logger.warning(f"Tool {tc.name} failed: {exc}")

                    assistant_parts.append(
                        {"functionCall": {"name": tc.name, "args": tc.arguments}}
                    )
                    tool_response_parts.append(
                        {
                            "functionResponse": {
                                "name": tc.name,
                                "response": {"result": observation},
                            }
                        }
                    )

                messages.append({"role": "assistant", "content": assistant_parts})
                messages.append({"role": "tool_result", "content": tool_response_parts})

        # If we exhausted iterations without a final text, use whatever the last
        # text was (may be None if the model never produced one).
        answered = last_text is not None
        if last_text is None:
            logger.warning(
                f"ReAct loop hit MAX_ITERATIONS ({MAX_ITERATIONS}) without a "
                "final text answer — returning graceful fallback."
            )
            last_text = (
                "I worked through your question but wasn't able to form a complete answer. "
                "Could you rephrase or give me a bit more detail?"
            )

        suggested_mode = detect_mode_suggestion(last_text, state.get("input_mode", "chat"))

        amendment = await _detect_amendment(state, ai_manager, last_text)
        proposal = _build_amendment_proposal(state, amendment)
        reply = with_unchecked_notice(last_text, dietary_context) if answered else last_text
        if proposal is not None:
            return {
                **state,
                "intent": Intent.COOKING_HELP.value,
                "assistant_message": reply,
                "next_action": NextAction.REVIEW_PROPOSAL.value,
                "proposal": proposal,
                "requires_review": True,
                "confidence": 1.0,
                "workflow_status": WorkflowStatus.AWAITING_REVIEW.value,
                "suggested_mode": suggested_mode,
            }

        return {
            **state,
            "intent": Intent.COOKING_HELP.value,
            "assistant_message": reply,
            "next_action": NextAction.NONE.value,
            "proposal": None,
            "requires_review": False,
            "confidence": 1.0,
            "workflow_status": WorkflowStatus.COMPLETED.value,
            "suggested_mode": suggested_mode,
        }

    except NoProviderAvailableError as e:
        return {
            **state,
            "intent": Intent.COOKING_HELP.value,
            "assistant_message": user_message_for_failure(e.kind, e.configured),
            "ai_failure_kind": e.kind,
            "ai_failure_configured": e.configured,
            "next_action": NextAction.NONE.value,
            "proposal": None,
            "requires_review": False,
            "confidence": 1.0,
            "workflow_status": WorkflowStatus.COMPLETED.value,
        }
    except Exception as e:
        logger.error(f"Cooking help ReAct error: {e}")
        return {
            **state,
            "intent": Intent.COOKING_HELP.value,
            "assistant_message": "Sorry, I ran into an error answering that. Please try again.",
            "next_action": NextAction.NONE.value,
            "proposal": None,
            "requires_review": False,
            "confidence": 0.5,
            "errors": state.get("errors", []) + [f"Cooking help error: {e}"],
            "workflow_status": WorkflowStatus.COMPLETED.value,
        }

