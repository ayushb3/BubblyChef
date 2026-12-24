"""
Chat Router + Pantry Ingest workflow using LangGraph.

This is the main conversational interface for the app. It:
1. Classifies user intent (pantry_update, receipt/product/recipe request, general_chat)
2. Routes to appropriate handler
3. For pantry updates: parses, normalizes, and generates proposals
4. For ingest requests: generates handoff instructions
5. For general chat: generates conversational response

Architecture:
- AI-FIRST but SAFE: Never mutates DB directly, always produces proposals
- Human-in-the-loop: Low confidence triggers review step
- Minimal LLM usage: classify + parse only, rest is deterministic
"""

import logging
import re
from collections.abc import AsyncIterator, Hashable
from datetime import UTC, date, datetime, timedelta
from typing import Any
from uuid import uuid4

from langgraph.graph import END, StateGraph
from langgraph.graph.state import CompiledStateGraph

from bubbly_chef.ai.manager import NoProviderAvailableError
from bubbly_chef.ai.provider import ai_error_kind_for_failure, user_message_for_failure
from bubbly_chef.api.deps import get_ai_manager
from bubbly_chef.config import settings
from bubbly_chef.domain.expiry_priority import is_expiring_urgently
from bubbly_chef.domain.stock import filter_usable_pantry_items
from bubbly_chef.models.base import (
    Intent,
    NextAction,
    ProposalEnvelope,
    WorkflowStatus,
)
from bubbly_chef.models.meal import MealOptionsProposal, MealProposal
from bubbly_chef.models.pantry import (
    PantryProposal,
)
from bubbly_chef.models.proposals import HandoffKind, RecipeAmendmentProposal
from bubbly_chef.models.recipe import RecipeCard, RecipeCardProposal, RecipeConstraints
from bubbly_chef.models.session import (
    CookingRecipeSnapshot,
    PendingProposalMemory,
    SessionMode,
)
from bubbly_chef.prompts.router import (
    DIET_CHANGE_FLAG_PROMPT,
    INTENT_CLASSIFICATION_SYSTEM_PROMPT,
    INTENT_CLASSIFICATION_USER_PROMPT,
    MEAL_PLAN_ROUTING_PROMPT,
    MODE_BIAS_COOKING_PROMPT,
    MODE_BIAS_PANTRY_PROMPT,
    MODE_BIAS_RECIPE_BROWSING_PROMPT,
    MODE_BIAS_RECIPE_PICKED_PROMPT,
)
from bubbly_chef.prompts.recipe import DIETARY_UNCHECKED_NOTICE, unchecked_notice
from bubbly_chef.repository.supabase_repo import SupabaseRepository, get_repository
from bubbly_chef.services.recipe_url_ingestor import ingest_recipe_from_url
from bubbly_chef.workflows.chat.nodes import (
    COOKING_RECIPE_ID_KEY,
    COOKING_RECIPE_KEY,
    GENERAL_CHAT_SYSTEM_PROMPT,
    GENERAL_CHAT_USER_PROMPT,
    _build_amendment_proposal,
    _detect_amendment,
    _flatten_ingredient,
    cooking_help_response,
    detect_mode_suggestion,
    format_cooking_recipe_context,
    format_dietary_context,
    format_history_context,
    general_chat_response,
    get_mode_prefix,
    normalize_cooking_recipe,
    saved_recipe_lookup_response,
    suggest_follow_ups,
    with_unchecked_notice,
)
from bubbly_chef.workflows.meal.fixed_main import has_fixed_main
from bubbly_chef.workflows.meal.nodes import (
    _retained_meal_plan_state,
    meal_options_stage,
    meal_pick_stage,
)
from bubbly_chef.workflows.meal.refine import is_about_the_meal, is_meal_refinement_phrase
from bubbly_chef.workflows.pantry.nodes import (
    apply_expiry_heuristics,
    check_for_duplicates,
    create_actions,
    finalize_pantry_proposal,
    normalize_items,
    parse_pantry_items,
    review_gate,
    suggest_specifics,
)
from bubbly_chef.workflows.recipe.nodes import (
    apply_diet_change,
    brainstorm_recipe_ideas,
    constraints_to_persist,
    detect_brainstorm_followup,
    extract_recipe_constraints,
    extract_selected_recipe,
    extract_selected_recipe_by_name,
    generate_grounded_recipe,
    refine_recipe_node,
    research_recipe,
    score_pantry_ingredients,
)
from bubbly_chef.workflows.state import (
    LLMIntentResult,
    WorkflowState,
    create_cooking_help_envelope,
    create_general_chat_envelope,
    create_handoff_envelope,
    create_meal_options_envelope,
    create_meal_proposal_envelope,
    create_pantry_envelope,
    create_recipe_envelope,
)

logger = logging.getLogger(__name__)

_URL_RE = re.compile(r"https?://\S+", re.IGNORECASE)

# A request to bring back a meal the user already has (issue #760): "make that
# pasta dinner again", "show me my saved dinners", "the dinner I made last
# week". The word "dinner"/"meal" is what drags these toward meal_plan or
# recipe_generation, so they are routed deterministically instead of leaving it
# to the LLM classifier (whose prompt and replay fixtures are frozen together).
# "make a pasta dinner" and "what's for dinner?" have neither "again" nor a
# saved/made reference and are untouched.
_MEAL_WORD = r"(?:dinner|meal|lunch|supper)s?"
_GROUP = (
    r"(?:\d+|one|two|three|four|five|six|seven|eight|ten|me|us|the\s+family|"
    r"my\s+family|my\s+partner|friends|guests|company|a\s+crowd|a\s+couple)"
)
# Filler words between the meal word and "I made" may be an adjective or a dish
# ("the cozy pasta dinner I made") or a head count ("the dinner for two I made"), but
# never a preposition: "dinner with the chicken I cooked last night" is a question
# about tonight's dinner that merely mentions a past cook (#772 review).
_SAVED_FILLER = r"(?:for\s+" + _GROUP + r"\s+)?(?:(?!(?:with|for|using|from|in|on|at|to|of)\b)\w+\s+){0,3}?"
_SAVED_MEAL_LOOKUP_RE = re.compile(
    rf"^\s*(?:please\s+)?(?:(?:can|could|will|would)\s+you\s+)?"
    rf"(?:make|cook|have|do|repeat|redo|plan)\b.*\b{_MEAL_WORD}\b.*\bagain\b"
    rf"|\bsaved\s+(?:\w+\s+){{0,3}}{_MEAL_WORD}\b"
    rf"|\b{_MEAL_WORD}\s+{_SAVED_FILLER}(?:that\s+)?(?:i|we)\s+(?:made|saved|cooked)\b",
    re.IGNORECASE,
)

# A clear whole-meal ask (issue #772): "plan a cozy Italian dinner for two",
# "easy weeknight dinner, I only have eggs and rice", "a meal for 2 tonight".
# The router used to key on "tonight" and sent these to a single recipe card or a
# brainstorm, so the unambiguous shapes are routed to meal_plan deterministically,
# the same seam as the saved-meal rule above (which runs first, so "make that
# dinner for two again" still reaches the lookup). Three shapes:
#   1. "plan [a] <descriptive> dinner/lunch/meal [for N]"
#   2. "<meal word> for <N or a group>", with only descriptive words before the meal
#      word ("dinner for two", "a cozy Italian dinner for 2")
#   3. a bare occasion ask: only descriptive words, then the meal word, then the end
#      of the message or a clause ("easy weeknight dinner, I only have ...")
# Descriptive words are an allow-list on purpose: any other word before the meal word
# is a dish ("a pasta dinner for two" names pasta) and stays with the classifier, as
# does anything asking for a recipe, ideas or "something" ("recipe for dinner for two",
# "something for dinner"), which keeps a quick "recipe for X" from becoming a
# three-option meal.
_DESCRIPTIVE = (
    r"(?:easy|quick|simple|fast|cozy|cosy|light|healthy|cheap|fancy|romantic|nice|"
    r"special|hearty|comforting|casual|budget|vegetarian|vegan|"
    r"weeknight|weekend|weekday|friday|saturday|sunday|date[- ]night|family|"
    r"italian|mexican|thai|indian|french|japanese|chinese|greek|korean|"
    r"mediterranean|spanish|american)"
)
_MODIFIERS = rf"(?:{_DESCRIPTIVE}[,\s]+){{0,4}}"
_ARTICLE = r"(?:(?:a|an|the|my|our)\s+)?"
# Every shape is anchored at the start of the message and must read as a request,
# not a mention: "can I freeze the dinner for 4?", "my family loved the dinner for 6"
# and "help me plan my shopping list for dinner" all contain the words but are not
# asks for a meal. The deterministic rules skip the model, so when in doubt they
# do not match and the classifier (with its few-shots) decides.
_ASK_LEAD = (
    r"^\s*(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+)?"
    r"(?:(?:i|we)\s+(?:want|need|would\s+like)\s+|(?:i|we)'d\s+(?:like|love)\s+|"
    r"(?:give|get|make|cook|find|show)\s+(?:me|us)\s+|"
    r"what(?:'s|\s+is)\s+|(?:what|how)\s+about\s+)?"
)
_PLAN_LEAD = r"^\s*(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+)?(?:help\s+me\s+)?(?:let's\s+)?"
_ASK_END = (
    r"(?:\s+(?:tonight|today|please))*\s*"
    r"(?:[,.;:!?]|$|\s+(?:using|with|from|i|we)\b)"
)
_WHOLE_MEAL_RE = re.compile(
    # "plan [a] <descriptive> dinner [for N]" - "plan" as the verb, then the meal.
    rf"{_PLAN_LEAD}plan\s+{_ARTICLE}{_MODIFIERS}{_MEAL_WORD}(?:\s+for\s+{_GROUP})?{_ASK_END}"
    # "[a] <descriptive> dinner for N [and X]"
    rf"|{_ASK_LEAD}{_ARTICLE}{_MODIFIERS}{_MEAL_WORD}\s+for\s+{_GROUP}"
    rf"(?:\s+and\s+\w+(?:\s+\w+)?)?{_ASK_END}"
    # "[an] easy weeknight dinner[, ...]" - descriptive words only, then the meal.
    rf"|{_ASK_LEAD}(?:(?:a|an)\s+)?{_MODIFIERS}(?:dinner|lunch|supper){_ASK_END}",
    re.IGNORECASE,
)
# Words that say the user wants a recipe, a list of ideas or one dish, or is
# asking about, storing, shopping for or referring back to a meal - never a request
# for a whole meal.
_NOT_A_WHOLE_MEAL_RE = re.compile(
    r"\b(?:recipes?|ideas?|something|anything|how|why|again|saved|"
    r"made|cooked|ate|eaten|loved|enjoyed|was|were|freez\w*|stor(?:e|ed|age)|"
    r"reheat\w*|shopping|groceries|grocery|list|yesterday|last\s+(?:week|time|night))\b",
    re.IGNORECASE,
)


def _is_whole_meal_ask(text: str) -> bool:
    """True for an unambiguous whole-meal request (#772); see `_WHOLE_MEAL_RE`."""
    return bool(_WHOLE_MEAL_RE.search(text)) and not _NOT_A_WHOLE_MEAL_RE.search(text)


# Rolling cap on session.pending_proposal's two lists — bounds how much
# cross-turn pantry context a single conversation can accumulate in
# session.metadata (persisted to the DB on every pantry-update turn).
_PENDING_PROPOSAL_HISTORY_LIMIT = 20

# #370: how many further pantry-update turns a *cleanly-resolved* turn's
# item_names stay available as "earlier you mentioned X" context before
# they decay. Ayush's call in triage: keep for about 5 turns. Only applies to
# item_names written by a turn with no unclear_terms attached -- the
# pre-existing "still pending until resolved" continuity (#307-followup)
# is untouched and has no expiry.
_CLEAN_TURN_ITEM_CONTINUITY_TURNS = 5


def _extract_url(text: str) -> str | None:
    m = _URL_RE.search(text)
    return m.group(0) if m else None


def _session_has_picked_recipe(state: WorkflowState) -> bool:
    """Single source of truth for "is a recipe pinned" in RECIPE_EXPLORING (#436
    finding 3).

    Reads ``session.metadata.picked_recipe`` rather than
    ``session.pinned_recipe_id``. The two used to diverge:
    ``update_session_node`` clears ``metadata.picked_recipe`` on a genuinely
    new brainstorm but deliberately leaves ``pinned_recipe_id`` stale (clearing
    it would re-enable the deterministic re-pick path and widen into #415) —
    see the comment above ``session.metadata.picked_recipe = None`` in
    ``update_session_node``. Reading ``pinned_recipe_id`` here meant the
    confirm band and the re-pick gate kept firing as if a recipe were still
    pinned after a fresh brainstorm had cleared it.

    NOT a general "does this session have a pin" check: ``pinned_recipe_id``
    remains the correct field for the COOKING-mode pin (set on cook handoff,
    independent of the recipe_card pick flow) — this helper is only used at
    RECIPE_EXPLORING call sites.
    """
    metadata = (state.get("session") or {}).get("metadata") or {}
    return bool(metadata.get("picked_recipe"))


def _meal_on_screen(state: WorkflowState) -> bool:
    """True when the last assistant turn was a meal reply (the option cards or a picked
    meal) and the session still holds that meal's options (#846).

    That is the only time a typed "something quicker" is a change to a meal rather than
    a question or a new request: the meal's own retained state is what the change is
    applied to. Not mid-cook, where the COOKING gate owns what a message means.
    """
    if state.get("session_mode") == SessionMode.COOKING.value:
        return False
    for turn in reversed(state.get("conversation_history") or []):
        if turn.get("role") == "assistant":
            if turn.get("intent") != Intent.MEAL_PLAN.value:
                return False
            return _retained_meal_plan_state(state) is not None
    return False


def _meal_refinement_state(
    state: WorkflowState, confidence: float, reasoning: str
) -> WorkflowState:
    """The classified state for a typed refinement of the meal on screen (#846)."""
    return {
        **state,
        "intent": Intent.MEAL_PLAN.value,
        "intent_confidence": confidence,
        "intent_reasoning": reasoning,
        "detected_entities": [],
        "meal_refinement": True,
    }


# =============================================================================
# Graph Nodes
# =============================================================================


def initialize_state(state: WorkflowState) -> WorkflowState:
    """
    Node: Initialize workflow state with IDs and defaults.
    """
    return {
        **state,
        "request_id": state.get("request_id") or str(uuid4()),
        "workflow_id": state.get("workflow_id") or str(uuid4()),
        "warnings": state.get("warnings", []),
        "errors": state.get("errors", []),
        "clarifying_questions": [],
        "parsed_items": [],
        "normalized_items": [],
        "actions": [],
        "confidence": 0.0,
        "field_confidences": {},
        "per_item_confidences": [],
        "requires_review": True,
        "should_interrupt": False,
        "workflow_status": WorkflowStatus.RUNNING.value,
    }


# Session staleness threshold (reset to default if idle too long)
SESSION_STALE_MINUTES = 30

# Exit phrases that break out of any non-default session mode
EXIT_PHRASES = {
    "exit", "stop", "quit", "cancel", "go back", "never mind", "nevermind",
    "done", "back", "end", "leave",
}


def _merge_dedup_case_insensitive(existing: list[str], new: list[str]) -> list[str]:
    """Append `new` names onto `existing`, skipping case-insensitive repeats.

    Preserves `existing`'s order and casing; a name already present (in any
    case) is not re-added.
    """
    merged = list(existing)
    seen = {name.lower() for name in merged}
    for name in new:
        if name.lower() not in seen:
            merged.append(name)
            seen.add(name.lower())
    return merged


async def load_session(state: WorkflowState) -> WorkflowState:
    """
    Node: Load or create the conversation session.

    If session is stale (>30 min since last update), reset to default.

    A pinned first turn runs as COOKING (S4): when the request carries a
    readable cook pin (`_request_cook_pin`) and there's either no session to
    load (no `conversation_id`, or the load failed) or the stored mode is
    still `default`, the returned `session_mode` is overridden to `"cooking"`
    so the turn gets the COOKING gate and cooking-bias prompt immediately.
    Nothing is persisted here — `update_session_node` still pins the recipe
    and writes the mode at the end of the turn, as today. A stored non-default
    mode (e.g. `recipe_exploring`) is left alone.
    """
    pinned = _request_cook_pin(state.get("context")) is not None
    conversation_id = state.get("conversation_id")
    if not conversation_id:
        logger.debug("No conversation_id — skipping session load")
        return {**state, "session": None, "session_mode": "cooking" if pinned else None}

    try:
        repo = await get_repository()
        session = await repo.get_or_create_session(state.get("user_id", ""), conversation_id)
        logger.debug(
            f"Session loaded: conversation={conversation_id}, "
            f"mode={session.active_mode.value}, updated_at={session.updated_at}"
        )

        # Staleness check: reset if idle too long
        if not session.is_default():
            age = datetime.now(UTC) - session.updated_at
            if age > timedelta(minutes=SESSION_STALE_MINUTES):
                stale_min = age.total_seconds() / 60
                logger.info(
                    f"Session stale ({stale_min:.0f}m idle), resetting: "
                    f"{session.active_mode.value} → default"
                )
                session = session.reset()
                await repo.update_session(state.get("user_id", ""), session)
        logger.info(
            f"Session loaded: mode={session.active_mode.value}, "
            f"conversation={conversation_id}"
        )
        session_mode = session.active_mode.value
        if pinned and session_mode == SessionMode.DEFAULT.value:
            session_mode = SessionMode.COOKING.value
        # Q6: carry the retained brainstorm set into workflow state so a re-pick
        # ("show me the pesto one instead") can resolve against the stored ideas
        # without regeneration, even when conversation_history was truncated.
        # Only seed when the caller didn't already pass a set for this turn.
        loaded_state: WorkflowState = {
            **state,
            "session": session.model_dump(mode="json"),
            "session_mode": session_mode,
        }
        if not state.get("brainstorm_ideas"):
            loaded_state["brainstorm_ideas"] = list(session.metadata.brainstorm_ideas)
        return loaded_state
    except Exception as e:
        logger.warning(f"Failed to load session: {e}")
        return {**state, "session": None, "session_mode": "cooking" if pinned else None}


async def classify_intent(state: WorkflowState) -> WorkflowState:
    """
    Node: Use LLM to classify user intent.

    This determines where to route the conversation.

    Routing priority (highest → lowest):
    1. forced_intent — deterministic override from an explicit UI action (chip tap).
       [Start over] = recipe_brainstorm + set invalidation; [Edit this recipe] = recipe_card.
    2. context.meal_option_id — deterministic meal_plan pick shortcut (#650), no LLM
       call. The pick turn's message is just the option's title, which alone would
       misclassify as recipe_generation.
    2a. context.meal_fixed_main — deterministic meal_plan make-it-a-meal shortcut
       (#651 PR B), no LLM call. Fires on any dict value (a malformed one gets the
       option stage's friendly refusal, never an unpredictable classification of the
       canned text); any other type is ignored. context.meal_option_id, checked just
       above, wins. Beats meal_followup when both are present.
    2b. context.meal_followup — deterministic meal_plan follow-up shortcut (#651),
       no LLM call. A tap on a predicted pill under a meal reply; routes to the
       option stage (never the pick) with the retained meal's constraints carried
       forward. context.meal_option_id, checked just above, always wins when both
       are present.
    3. Empty input — short-circuit to general_chat.
    4. Exit phrase — breaks out of any active mode.
    5. URL shortcut — unambiguous recipe_ingest (no LLM).
    5a. Saved-meal phrasing ("make that pasta dinner again") — saved_recipe_lookup
       (#760), no LLM; skipped while COOKING.
    5a-2. Refinement of the meal on screen ("something quicker, no butter") right after a
       meal reply — meal_plan with `meal_refinement` (#846), no LLM; a recipe edit read
       by the LLM in that spot is sent there too. Runs before 5b so the retained
       constraints are inherited.
    5b. Clear whole-meal ask ("plan a cozy dinner for two", "a meal for 2",
       "easy weeknight dinner") — meal_plan (#772), no LLM; skipped while COOKING
       or with a recipe picked. Runs after 5a, so meal-again phrasing wins.
    6. Brainstorm set re-pick — re-pick from stored set without regeneration.
    7. LLM classifier — with session-mode bias injected into the prompt.
       Post-classify logic then:
       - RECIPE_EXPLORING + pinned recipe: conservative bias (ambiguous → stay on recipe).
       - RECIPE_EXPLORING + modify-vs-new boundary: confirm band (low/medium → CONFIRM_CHOICE).
       - COOKING mode: only narrow amendments allowed; brainstorm/generation blocked.
       - #408 fix: high-confidence recipe_generation served as generation, not brainstorm.
    """
    input_text = state.get("input_text", "")

    if not input_text.strip():
        return {
            **state,
            "intent": Intent.GENERAL_CHAT.value,
            "intent_confidence": 0.0,
            "errors": state.get("errors", []) + ["Empty input text"],
        }

    # ── Priority 1: forced_intent from an explicit UI action (chip tap) ──────
    # [Start over] chip sends forced_intent=recipe_brainstorm; the set is
    # invalidated below (the chip always wins regardless of confidence).
    # [Edit this recipe] chip sends forced_intent=recipe_card.
    #
    # Allow-list only: recipe_card / recipe_brainstorm are the two chips that
    # exist. recipe_generation is deliberately NOT honoured here — no chip emits
    # it, and accepting it would let a client bypass the COOKING amendment gate
    # (Q3). The ChatRequest.forced_intent Literal already rejects other values at
    # the API boundary; this set is the defence-in-depth check.
    forced_intent_raw = state.get("forced_intent")
    _FORCED_INTENT_ALLOW = {
        Intent.RECIPE_CARD.value,
        Intent.RECIPE_BRAINSTORM.value,
    }
    if forced_intent_raw and forced_intent_raw in _FORCED_INTENT_ALLOW:
        forced = forced_intent_raw
        logger.info(f"classify_intent: forced_intent override via chip: {forced}")
        forced_state: WorkflowState = {
            **state,
            "intent": forced,
            "intent_confidence": 1.0,
            "intent_reasoning": f"Explicit chip override: {forced}",
            "detected_entities": [],
        }
        if forced == Intent.RECIPE_BRAINSTORM.value:
            # [Start over] — invalidate the stored brainstorm set so follow-up
            # turns don't re-pick from a stale menu (Q6).
            forced_state["brainstorm_ideas"] = []
        return forced_state

    # ── Priority 1.5: meal option pick (#650) — deterministic, no LLM call ──
    # The pick turn's visible message is just the chosen option's title (e.g.
    # "Cozy Pasta Night") — on its own that reads as a named dish and would
    # misclassify as recipe_generation under the meal_plan/recipe_generation
    # disambiguation below. context.meal_option_id is an explicit, unambiguous
    # UI signal (the card tap), so it short-circuits straight to meal_plan —
    # the same tier of trust as the forced_intent chip-tap above.
    # route_by_intent then reads this same field to send the turn to
    # meal_pick_stage rather than meal_options_stage.
    context = state.get("context") or {}
    if context.get("meal_option_id"):
        logger.info("classify_intent: meal_option_id present — meal_plan pick shortcut")
        return {
            **state,
            "intent": Intent.MEAL_PLAN.value,
            "intent_confidence": 1.0,
            "intent_reasoning": "Meal option pick — context.meal_option_id present",
            "detected_entities": [],
        }

    # ── Priority 2a: make it a meal (#651 PR B) — deterministic, no LLM call ──
    # A tap on a recipe card's "Make it a meal" button (or the `meal` deep-link
    # seed's one auto-send) stamps context.meal_fixed_main as an object. The
    # visible message is client-canned ("Make Lemon Butter Pasta into a meal"),
    # so it must never reach the classifier. Only a dict counts (has_fixed_main):
    # a string, list, null or number is ignored, as if the key were absent. A
    # malformed dict still routes here so the option stage can refuse it with a
    # friendly reply. Comes after meal_option_id (which wins) and before the
    # meal_followup shortcut (a fresh fixed main never inherits a retained meal).
    if has_fixed_main(context):
        logger.info("classify_intent: meal_fixed_main present — meal_plan fixed-main shortcut")
        return {
            **state,
            "intent": Intent.MEAL_PLAN.value,
            "intent_confidence": 1.0,
            "intent_reasoning": "Make it a meal — context.meal_fixed_main present",
            "detected_entities": [],
        }

    # ── Priority 2b: meal follow-up pill (#651) — deterministic, no LLM call ──
    # A tap on a predicted pill under a meal reply. Stamped by the client as
    # context.meal_followup exactly `true` (JSON boolean) — a string "true"
    # doesn't qualify, so a hand-built request can't spoof it by accident.
    # Routes to meal_options_stage (route_by_intent sends meal_plan there
    # whenever meal_option_id is absent), never the pick — the option stage
    # is what inherits the retained constraints and re-asks. Comes ahead of
    # the mode-aware routing and the picked-recipe bias below: the pill is as
    # trusted a UI signal as the option-card tap just above.
    if context.get("meal_followup") is True:
        logger.info("classify_intent: meal_followup present — meal_plan follow-up shortcut")
        return {
            **state,
            "intent": Intent.MEAL_PLAN.value,
            "intent_confidence": 1.0,
            "intent_reasoning": "Meal follow-up pill — context.meal_followup present",
            "detected_entities": [],
        }

    # ── R2: Mode-aware routing ──
    session_mode = state.get("session_mode")
    logger.debug(
        f"classify_intent: text='{input_text[:80]}', session_mode={session_mode}"
    )
    if session_mode and session_mode != SessionMode.DEFAULT.value:
        text_lower = input_text.strip().lower()

        # Exit phrase breaks out of any active mode
        if text_lower in EXIT_PHRASES:
            logger.info(
                f"Session exit: phrase='{text_lower}', exiting mode={session_mode}"
            )
            return {
                **state,
                "intent": Intent.GENERAL_CHAT.value,
                "intent_confidence": 1.0,
                "intent_reasoning": f"User exited {session_mode} mode",
                "detected_entities": [],
                "_exit_mode": True,
            }

    # ── Priority 3 (URL shortcut — no LLM needed) ──
    text_lower = input_text.lower()
    url_patterns = [
        "http://",
        "https://",
        ".com",
        ".org",
        "youtube.com",
        "tiktok.com",
        "instagram.com",
    ]
    if any(p in text_lower for p in url_patterns):
        logger.info("Intent classified: recipe_ingest (source=url_shortcut)")
        return {
            **state,
            "intent": Intent.RECIPE_INGEST.value,
            "intent_confidence": 0.95,
            "intent_reasoning": "URL detected — recipe ingest shortcut",
            "detected_entities": [],
        }

    # ── Priority 3b: bring back a saved meal (#760) — deterministic, no LLM ──
    # Skipped mid-cook: the COOKING gate below owns what a message means then.
    if session_mode != SessionMode.COOKING.value and _SAVED_MEAL_LOOKUP_RE.search(input_text):
        logger.info("classify_intent: saved-meal phrasing — saved_recipe_lookup shortcut")
        return {
            **state,
            "intent": Intent.SAVED_RECIPE_LOOKUP.value,
            "intent_confidence": 0.95,
            "intent_reasoning": "Saved-meal phrasing — saved lookup shortcut",
            "detected_entities": [],
        }

    # ── Priority 3b-2: refining the meal on screen (#846) — deterministic, no LLM ──
    # "no, something quicker, I don't have butter" right after a meal reply changes that
    # meal. Without this it read as a recipe edit, and with no pinned recipe to edit it
    # fell through to a generic "what do you have?" reply. A refinement re-runs the meal
    # option stage with the retained constraints and the pantry (route_by_intent sends
    # meal_plan there whenever meal_option_id is absent). Before 3c so the retained
    # constraints are inherited rather than a fresh brief started.
    if _meal_on_screen(state) and is_meal_refinement_phrase(input_text):
        logger.info("classify_intent: meal refinement phrasing — meal_plan refinement shortcut")
        return _meal_refinement_state(
            state, 0.95, "Refinement of the meal on screen — meal_plan refinement shortcut"
        )

    # ── Priority 3c: a clear whole-meal ask (#772) — deterministic, no LLM ──
    # After 3b so "make that dinner for two again" is still a saved lookup. Skipped
    # mid-cook (the COOKING gate owns the message) and while a recipe is picked, where
    # "dinner for 4" is far likelier a scaling tweak than a new meal.
    if (
        session_mode != SessionMode.COOKING.value
        and not _session_has_picked_recipe(state)
        and _is_whole_meal_ask(input_text)
    ):
        logger.info("classify_intent: whole-meal phrasing — meal_plan shortcut")
        return {
            **state,
            "intent": Intent.MEAL_PLAN.value,
            "intent_confidence": 0.95,
            "intent_reasoning": "Whole-meal phrasing — meal_plan shortcut",
            "detected_entities": [],
        }

    # ── Priority 4: Brainstorm set re-pick (before LLM) ──
    # Retain brainstorm_ideas across follow-ups; re-pick with no regeneration (Q6).
    # Fires when the last assistant turn was a brainstorm OR (history truncated)
    # when a stored brainstorm set is live AND no recipe is pinned yet — i.e. the
    # user is still browsing the menu.  Once a recipe is pinned the conservative
    # bias applies (follow-ups are modifications, handled by the classifier), so
    # we do NOT let a stored-set fuzzy match hijack "add pesto to it" into a
    # re-pick.
    # A pin makes follow-ups modifications, full stop — neither the
    # last-assistant-was-brainstorm signal nor a live stored set may re-pick.
    # This also seals the confirm-band leak (#416): confirm_choice_response saves
    # its history entry with a telemetry intent of recipe_brainstorm, which would
    # otherwise make detect_brainstorm_followup fire on the *next* turn against the
    # pinned recipe and hijack a modification into a re-pick (#266-flavoured).
    # "Pinned" here is the recipe_card pin (session.metadata.picked_recipe,
    # via _session_has_picked_recipe — #436 finding 3), OR an active COOKING
    # session: COOKING always sets pinned_recipe_id on cook handoff without
    # necessarily setting picked_recipe (e.g. cooking a saved recipe started
    # outside the recipe_card flow), and there is nothing to re-pick from
    # mid-cook regardless.
    stored_ideas = state.get("brainstorm_ideas") or []
    _has_pin = _session_has_picked_recipe(state) or (
        state.get("session_mode") == SessionMode.COOKING.value
    )
    _repick_ok = not _has_pin and (detect_brainstorm_followup(state) or bool(stored_ideas))
    if _repick_ok:
        selected_name = extract_selected_recipe(
            input_text,
            state.get("conversation_history") or [],
            stored_ideas=stored_ideas,
        )
        if selected_name:
            logger.info(
                f"Intent classified: recipe_card "
                f"(source=brainstorm_followup, selected='{selected_name}')"
            )
            return {
                **state,
                "intent": Intent.RECIPE_CARD.value,
                "intent_confidence": 0.95,
                "intent_reasoning": "Follow-up to recipe brainstorm",
                "detected_entities": [],
                "selected_recipe_name": selected_name,
            }
        # No confident selection — fall through to LLM intent classification
        # so informational questions expand on the brainstorm ideas.

    # ── Priority 4b: Pinned re-pick to a DIFFERENT already-offered idea ──
    # Only when a recipe is pinned (not COOKING) and there are stored ideas.
    # Uses name-only matching so positional/ordinal/cardinal references ("the
    # first one", "number two") cannot override a pin — too ambiguous with
    # modification intent. A distinctive-name match that resolves to an idea
    # OTHER than the pinned dish is allowed through; same-dish references fall
    # through to the LLM so "the garlic toast one" still means "tweak this".
    _recipe_pin_only = _session_has_picked_recipe(state) and (
        state.get("session_mode") != SessionMode.COOKING.value
    )
    if _recipe_pin_only and stored_ideas:
        picked_title = (
            (state.get("session") or {})
            .get("metadata", {})
            .get("picked_recipe", {})
            .get("title", "")
            or ""
        )
        name_only_match = extract_selected_recipe_by_name(
            input_text,
            state.get("conversation_history") or [],
            stored_ideas=stored_ideas,
            picked_title=picked_title or None,
        )
        if name_only_match:
            if name_only_match.strip().lower() != picked_title.strip().lower():
                logger.info(
                    f"Intent classified: recipe_card "
                    f"(source=pinned_repick_to_different_idea, selected='{name_only_match}')"
                )
                return {
                    **state,
                    "intent": Intent.RECIPE_CARD.value,
                    "intent_confidence": 0.95,
                    "intent_reasoning": (
                        "Re-pick to a different already-offered idea (pinned session)"
                    ),
                    "detected_entities": [],
                    "selected_recipe_name": name_only_match,
                    "repick_different_idea": True,
                }
        # No name match, ambiguous, or same-dish reference — fall through to LLM

    # ── Priority 5: LLM classifier — with session mode bias injected ──
    ai_manager = get_ai_manager()

    # Build mode-bias context to inject into the prompt as a soft prior.
    # The classifier still reads the full intent list and can override the bias.
    mode_bias_section = _build_mode_bias_prompt(session_mode, state)

    prompt = (
        INTENT_CLASSIFICATION_SYSTEM_PROMPT
        + mode_bias_section
        + MEAL_PLAN_ROUTING_PROMPT
        + DIET_CHANGE_FLAG_PROMPT
        + "\n\n"
        + INTENT_CLASSIFICATION_USER_PROMPT.format(text=input_text)
    )

    try:
        result = await ai_manager.complete(
            prompt=prompt,
            response_schema=LLMIntentResult,
            temperature=0.1,
        )

        if not isinstance(result, LLMIntentResult):
            return {
                **state,
                "intent": Intent.GENERAL_CHAT.value,
                "intent_confidence": 0.5,
                "intent_reasoning": "Unexpected response type from AI provider",
            }

        # Map LLM intent string to our enum
        intent_mapping = {
            "pantry_update": Intent.PANTRY_UPDATE.value,
            "receipt_ingest_request": Intent.RECEIPT_INGEST.value,
            "product_ingest_request": Intent.PRODUCT_INGEST.value,
            "recipe_ingest_request": Intent.RECIPE_INGEST.value,
            "recipe_generation": Intent.RECIPE_GENERATION.value,
            "recipe_brainstorm": Intent.RECIPE_BRAINSTORM.value,
            "recipe_card": Intent.RECIPE_CARD.value,
            "cooking_help": Intent.COOKING_HELP.value,
            "saved_recipe_lookup": Intent.SAVED_RECIPE_LOOKUP.value,
            "meal_plan": Intent.MEAL_PLAN.value,
            "general_chat": Intent.GENERAL_CHAT.value,
        }

        intent = intent_mapping.get(result.intent.lower(), Intent.GENERAL_CHAT.value)
        confidence = result.confidence

        logger.info(
            f"Intent classified: {intent} "
            f"(source=llm, confidence={confidence}, llm_intent={result.intent})"
        )
        logger.debug(f"LLM reasoning: {result.reasoning}, entities: {result.entities}")

        # A recipe edit read with a meal on screen (#846): with no pinned recipe for an
        # edit to land on, it is a change to the meal, not a recipe_card turn. Narrow on
        # purpose: a pinned recipe keeps its edit, and a question, a substitution question
        # or a request for another dish or recipe ("a recipe for banana pancakes") keeps
        # the classifier's routing.
        if (
            intent == Intent.RECIPE_CARD.value
            and _meal_on_screen(state)
            and not _session_has_picked_recipe(state)
            and is_about_the_meal(input_text)
        ):
            logger.info("classify_intent: recipe edit with a meal on screen → meal refinement")
            return _meal_refinement_state(
                state, confidence, f"Meal on screen, read as a recipe edit: {result.reasoning}"
            )

        # ── Post-classify: mode-aware adjustments ─────────────────────────────

        # COOKING mode gate (Q3/#279): only narrow amendments allowed mid-cook.
        # Full brainstorm/generation is blocked; route to cooking_help instead.
        # This must be explicit — _detect_amendment runs on any cooking-help turn
        # with a pinned recipe, NOT COOKING-scoped; the gate is here.
        # This conversion is UNCONDITIONAL — it runs regardless of the
        # classifier's confidence. The #408 fix (a high-confidence
        # recipe_generation must be served as generation, not downgraded to
        # brainstorm) does not live here; it is the RECIPE_GENERATION
        # fall-through inside the RECIPE_EXPLORING branch below, which this
        # COOKING gate runs BEFORE, not after.
        if session_mode == SessionMode.COOKING.value:
            if intent in (Intent.RECIPE_BRAINSTORM.value, Intent.RECIPE_GENERATION.value):
                logger.info(
                    f"COOKING mode: blocking {intent} → cooking_help "
                    "(brainstorm/generation not reachable mid-cook)"
                )
                intent = Intent.COOKING_HELP.value
                confidence = 0.9
                result = LLMIntentResult(
                    intent="cooking_help",
                    confidence=confidence,
                    reasoning="COOKING mode: brainstorm/generation blocked; route to cooking_help",
                    entities=result.entities,
                )

        # RECIPE_EXPLORING mode: conservative bias + confirm band (Q1/Q2/Q5).
        if session_mode == SessionMode.RECIPE_EXPLORING.value:
            # #436 finding 3: read the same predicate as the re-pick gate
            # above (_session_has_picked_recipe), not pinned_recipe_id — see
            # that helper's docstring for why the two diverge.
            has_pinned = _session_has_picked_recipe(state)

            if intent == Intent.RECIPE_BRAINSTORM.value:
                # Conservative bias (Q2): ambiguous → stay on the recipe.
                # Only exit to brainstorm on explicit "actually something else"
                # phrasing — i.e. the classifier was *unambiguously* asking for
                # new ideas (confidence is already the LLM's own reading).
                if has_pinned and (
                    result.modify_or_new_ambiguous
                    or confidence < settings.confirm_band_confidence_threshold
                ):
                    # Ambiguous — could be modify or new dish; ask rather than guess (Q5).
                    # Primary trigger: LLM set modify_or_new_ambiguous=True (explicit signal).
                    # Secondary trigger: confidence < threshold (belt-and-braces; harmless).
                    # CRITICAL: this must NOT run any generation. We keep the
                    # classifier's intent for logging/telemetry but set
                    # next_action=CONFIRM_CHOICE, which route_by_intent honours
                    # BEFORE reading intent — routing straight to the
                    # confirm_choice node (no extract/score/brainstorm), so the
                    # pick and the stored brainstorm set are preserved (#266/Q6).
                    logger.info(
                        f"RECIPE_EXPLORING confirm band: "
                        f"modify_or_new_ambiguous={result.modify_or_new_ambiguous}, "
                        f"confidence={confidence:.2f} "
                        f"(threshold={settings.confirm_band_confidence_threshold}) "
                        "→ CONFIRM_CHOICE"
                    )
                    return {
                        **state,
                        "intent": Intent.RECIPE_BRAINSTORM.value,
                        "intent_confidence": confidence,
                        "intent_reasoning": result.reasoning,
                        "detected_entities": result.entities,
                        "next_action": NextAction.CONFIRM_CHOICE.value,
                        "requires_review": True,
                        "assistant_message": (
                            "Did you want to tweak this recipe or start fresh with new ideas?"
                        ),
                        # The two one-tap choices the frontend renders as buttons;
                        # each carries the forced_intent to POST back on tap.
                        "confirm_options": [
                            {
                                "label": "Tweak this recipe",
                                "forced_intent": Intent.RECIPE_CARD.value,
                            },
                            {
                                "label": "Start fresh",
                                "forced_intent": Intent.RECIPE_BRAINSTORM.value,
                            },
                        ],
                    }
                # High confidence brainstorm: user clearly wants something new.
                # Invalidate brainstorm set so stale picks aren't offered (Q6).
                logger.info(
                    "RECIPE_EXPLORING: high-confidence brainstorm → "
                    "fresh brainstorm + invalidate set"
                )
                return {
                    **state,
                    "intent": Intent.RECIPE_BRAINSTORM.value,
                    "intent_confidence": confidence,
                    "intent_reasoning": result.reasoning,
                    "detected_entities": result.entities,
                    "brainstorm_ideas": [],  # invalidate stale set (Q6)
                }

            if intent == Intent.RECIPE_CARD.value:
                # Modification follow-up ("make it spicier", "add a fig glaze?").
                # If the LLM set the ambiguity flag, the message is genuinely fuzzy —
                # trigger the confirm band even though the LLM leaned recipe_card.
                if has_pinned and result.modify_or_new_ambiguous:
                    logger.info(
                        f"RECIPE_EXPLORING confirm band: "
                        f"modify_or_new_ambiguous=True on recipe_card "
                        f"(confidence={confidence:.2f}) → CONFIRM_CHOICE"
                    )
                    return {
                        **state,
                        "intent": Intent.RECIPE_CARD.value,
                        "intent_confidence": confidence,
                        "intent_reasoning": result.reasoning,
                        "detected_entities": result.entities,
                        "next_action": NextAction.CONFIRM_CHOICE.value,
                        "requires_review": True,
                        "assistant_message": (
                            "Did you want to tweak this recipe or start fresh with new ideas?"
                        ),
                        "confirm_options": [
                            {
                                "label": "Tweak this recipe",
                                "forced_intent": Intent.RECIPE_CARD.value,
                            },
                            {
                                "label": "Start fresh",
                                "forced_intent": Intent.RECIPE_BRAINSTORM.value,
                            },
                        ],
                    }
                # classifier already returns RECIPE_CARD — just log and pass through.
                logger.info(
                    f"RECIPE_EXPLORING: recipe modification follow-up "
                    f"(confidence={confidence:.2f})"
                )
                selected_name = state.get("selected_recipe_name") or extract_selected_recipe(
                    input_text,
                    state.get("conversation_history") or [],
                )
                return {
                    **state,
                    "intent": Intent.RECIPE_CARD.value,
                    "intent_confidence": confidence,
                    "intent_reasoning": result.reasoning,
                    "detected_entities": result.entities,
                    "selected_recipe_name": selected_name or input_text,
                }

            # #408 fix: high-confidence generation is served as generation even
            # in RECIPE_EXPLORING (user explicitly asked for a new specific recipe).
            if intent == Intent.RECIPE_GENERATION.value:
                logger.info(
                    f"RECIPE_EXPLORING: recipe_generation at confidence={confidence:.2f} "
                    "— serving as generation (#408 fix)"
                )
                # Fall through; no conversion to brainstorm.

            # Other intents (cooking_help, pantry_update, etc.) fall through normally.

        return {
            **state,
            "intent": intent,
            "intent_confidence": confidence,
            "intent_reasoning": result.reasoning,
            "detected_entities": result.entities,
            # Routing only (#687): it sends a general_chat / cooking_help turn to the
            # diet extractor, which decides whether anything changes.
            "diet_change_mentioned": result.diet_change_mentioned,
        }

    except NoProviderAvailableError as e:
        logger.error(f"No AI provider available for intent classification: {e}")
        return {
            **state,
            "intent": Intent.GENERAL_CHAT.value,
            "intent_confidence": 0.0,
            "intent_reasoning": "No AI provider available",
            "errors": state.get("errors", []) + ["no_ai_provider"],
            "warnings": state.get("warnings", []) + [str(e)],
            "ai_failure_kind": e.kind,
            "ai_failure_configured": e.configured,
        }
    except Exception as e:
        logger.error(f"Intent classification failed: {e}")
        return {
            **state,
            "intent": Intent.GENERAL_CHAT.value,
            "intent_confidence": 0.3,
            "intent_reasoning": f"Error: {e}",
            "errors": state.get("errors", []) + [f"Intent classification failed: {e}"],
        }


def _build_mode_bias_prompt(session_mode: str | None, state: WorkflowState) -> str:
    """Build a mode-bias section to inject into the classifier prompt as a soft prior.

    This biases the LLM without hard-locking intent — the classifier can still
    return any intent if the evidence is clear.  Mode biasing replaces the old
    mode_intent_map forcing dict (removed in #416).
    """
    if not session_mode or session_mode == SessionMode.DEFAULT.value:
        return ""

    # #436 finding 3: same predicate as classify_intent's confirm band /
    # re-pick gate (_session_has_picked_recipe), not pinned_recipe_id.
    has_pinned = _session_has_picked_recipe(state)

    if session_mode == SessionMode.RECIPE_EXPLORING.value:
        if has_pinned:
            return MODE_BIAS_RECIPE_PICKED_PROMPT
        return MODE_BIAS_RECIPE_BROWSING_PROMPT

    if session_mode == SessionMode.COOKING.value:
        return MODE_BIAS_COOKING_PROMPT

    if session_mode in (SessionMode.INGESTING.value, SessionMode.PANTRY_EDITING.value):
        return MODE_BIAS_PANTRY_PROMPT

    return ""


def routes_to_diet_change(state: WorkflowState) -> bool:
    """True when a turn goes to `apply_diet_change` instead of the ordinary chat reply (#687).

    The classifier flagged the message as being about dropping a diet, and the intent
    is one that would otherwise answer in free text (general_chat / cooking_help),
    where constraint extraction never runs. A recipe request needs no detour: it runs
    the extraction anyway. Mid-cook stays on cooking help, and the confirm band is
    left alone.
    """
    if not state.get("diet_change_mentioned"):
        return False
    if state.get("next_action") == NextAction.CONFIRM_CHOICE.value:
        return False
    if state.get("session_mode") == SessionMode.COOKING.value:
        return False
    return state.get("intent") in (Intent.GENERAL_CHAT.value, Intent.COOKING_HELP.value)


def route_by_intent(state: WorkflowState) -> str:
    """
    Router: Determine which path to take based on classified intent.

    Returns the name of the next node.
    """
    # CONFIRM_CHOICE short-circuit (#416 Q5): the confirm band emits a one-tap
    # "tweak / start fresh" prompt and must NOT run any recipe generation. This
    # check comes BEFORE the intent dispatch below — the classifier leaves
    # intent=recipe_brainstorm for telemetry, but next_action=CONFIRM_CHOICE
    # routes straight to the non-generating confirm node so the pick and the
    # stored brainstorm set survive (root cause of #266).
    if state.get("next_action") == NextAction.CONFIRM_CHOICE.value:
        return "confirm_choice_response"

    if routes_to_diet_change(state):
        return "apply_diet_change"

    intent = state.get("intent", Intent.GENERAL_CHAT.value)

    if intent == Intent.PANTRY_UPDATE.value:
        return "parse_pantry_items"
    elif intent == Intent.RECEIPT_INGEST.value:
        return "build_handoff_receipt"
    elif intent == Intent.PRODUCT_INGEST.value:
        return "build_handoff_product"
    elif intent == Intent.RECIPE_INGEST.value:
        return "build_handoff_recipe"
    elif intent == Intent.COOKING_HELP.value:
        return "cooking_help_response"
    elif intent == Intent.SAVED_RECIPE_LOOKUP.value:
        return "saved_recipe_lookup_response"
    elif intent == Intent.MEAL_PLAN.value:
        # The pick request carries the chosen option id in context; its
        # presence (not a second LLM call) decides option vs. pick (#650).
        context = state.get("context") or {}
        if context.get("meal_option_id"):
            return "meal_pick_stage"
        return "meal_options_stage"
    elif intent == Intent.RECIPE_GENERATION.value:
        # Generation and brainstorm share constraint extraction + pantry scoring;
        # they diverge AFTER score_pantry (see route_after_scoring). Generation
        # yields ONE grounded recipe, not an idea list (#408 / #416 AC4).
        return "extract_recipe_constraints"
    elif intent == Intent.RECIPE_BRAINSTORM.value:
        return "extract_recipe_constraints"
    elif intent == Intent.RECIPE_CARD.value:
        session_metadata = (state.get("session") or {}).get("metadata") or {}
        if state.get("repick_different_idea") and state.get("selected_recipe_name"):
            # Switching to a different already-offered idea is a new dish, not a
            # tweak: refine would keep the pinned recipe's id, so the two cards
            # would share an identity and saving one could overwrite the other.
            return "research_recipe"
        if session_metadata.get("picked_recipe"):
            # A recipe is already pinned in session -- this recipe_card turn is
            # a modification of it ("make it spicier", "add tomato"), not a
            # first pick. Refine the pinned card in place rather than
            # generating an unrelated new dish (#416 AC1).
            return "refine_recipe"
        if state.get("selected_recipe_name"):
            return "research_recipe"
        return "cooking_help_response"  # fallback
    else:
        return "general_chat_response"


def route_after_scoring(state: WorkflowState) -> str:
    """Split the shared constraints+scoring path by intent (#408 / #416 AC4).

    recipe_generation and recipe_brainstorm both run extract_recipe_constraints
    then score_pantry, but they diverge here: generation produces ONE grounded
    recipe (research_recipe -> generate_grounded_recipe), brainstorm produces an
    idea list (brainstorm_recipes). Before this split both intents fell through
    to brainstorm_recipes, so an explicit "recipe for X" was silently served as a
    brainstorm menu and restamped intent=recipe_brainstorm.
    """
    if state.get("intent") == Intent.RECIPE_GENERATION.value:
        return "research_recipe"
    return "brainstorm_recipes"




def build_handoff_receipt(state: WorkflowState) -> WorkflowState:
    """
    Node: Build handoff response for receipt ingest request.
    """
    return {
        **state,
        "intent": Intent.RECEIPT_INGEST.value,
        "assistant_message": (
            "I can help you add items from a receipt!"
            " Please upload a photo of your receipt,"
            " or paste the text from it."
        ),
        "next_action": NextAction.REQUEST_RECEIPT_IMAGE.value,
        "proposal": None,  # Will be built in finalize
        "requires_review": False,
        "workflow_status": WorkflowStatus.AWAITING_INPUT.value,
    }


def build_handoff_product(state: WorkflowState) -> WorkflowState:
    """
    Node: Build handoff response for product ingest request.
    """
    return {
        **state,
        "intent": Intent.PRODUCT_INGEST.value,
        "assistant_message": (
            "I can help you add a product!"
            " Please scan the barcode or take a photo of the product."
        ),
        "next_action": NextAction.REQUEST_PRODUCT_BARCODE.value,
        "proposal": None,
        "requires_review": False,
        "workflow_status": WorkflowStatus.AWAITING_INPUT.value,
    }


def confirm_choice_response(state: WorkflowState) -> WorkflowState:
    """
    Node: Emit the modify-vs-new confirm prompt WITHOUT running any generation.

    This is the terminal node for the confirm band (#416 Q5). classify_intent has
    already set assistant_message, next_action=CONFIRM_CHOICE and confirm_options;
    this node exists only so the confirm turn has a dedicated non-generating path
    to update_session → END. It deliberately does NOT touch brainstorm_ideas,
    proposal, or the pinned recipe — the pick and the stored set are preserved so
    the follow-up (tweak / start fresh) can act on them (root fix for #266).
    """
    return {
        **state,
        "intent": Intent.RECIPE_BRAINSTORM.value,
        "next_action": NextAction.CONFIRM_CHOICE.value,
        "requires_review": True,
        "workflow_status": WorkflowStatus.AWAITING_REVIEW.value,
        "assistant_message": state.get("assistant_message")
        or "Did you want to tweak this recipe or start fresh with new ideas?",
    }


async def build_handoff_recipe(state: WorkflowState) -> WorkflowState:
    """
    Node: Build response for recipe ingest.

    If a URL is present in the message, run the extractor directly and
    return a RecipeCardProposal. If no URL is present, ask the user to share one.
    """
    url = _extract_url(state.get("input_text", ""))
    if url:
        try:
            recipe_card = await ingest_recipe_from_url(url)
            proposal = RecipeCardProposal(recipe=recipe_card, source_url=url)
            return {
                **state,
                "intent": Intent.RECIPE_INGEST.value,
                "assistant_message": f"Here's the recipe I found: {recipe_card.title}. Please review.",
                "next_action": NextAction.REVIEW_PROPOSAL.value,
                "proposal": proposal,
                "requires_review": True,
                "workflow_status": WorkflowStatus.AWAITING_REVIEW.value,
            }
        except Exception as e:
            logger.warning(f"Recipe URL extraction failed for {url!r}: {e}")
            return {
                **state,
                "intent": Intent.RECIPE_INGEST.value,
                "assistant_message": (
                    "I wasn't able to extract the recipe from that URL."
                    " You can try pasting the recipe text instead."
                ),
                "next_action": NextAction.REQUEST_RECIPE_TEXT.value,
                "proposal": None,
                "requires_review": False,
                "workflow_status": WorkflowStatus.AWAITING_INPUT.value,
                "errors": state.get("errors", []) + [f"URL extraction failed: {e}"],
            }
    return {
        **state,
        "intent": Intent.RECIPE_INGEST.value,
        "assistant_message": (
            "I can help you save a recipe!"
            " Please share the recipe URL or paste the recipe text."
        ),
        "next_action": NextAction.REQUEST_RECIPE_TEXT.value,
        "proposal": None,
        "requires_review": False,
        "workflow_status": WorkflowStatus.AWAITING_INPUT.value,
    }


def _request_cook_pin(context: dict[str, Any] | None) -> dict[str, Any] | None:
    """Return `context["cooking_recipe"]` when it's a readable full pin.

    A readable pin is a dict with a non-empty stripped `title` or truthy
    `ingredients` — exactly `_resolve_cook_context`'s legacy-full-dict test.
    An id-only `cooking_recipe` dict, or `cooking_recipe_id` alone, is **not**
    a readable pin: resolving those needs a repository call this function
    doesn't make, and the two router changes that consume this (a pinned
    first turn running as COOKING, and stream-path amendment detection) are
    deliberately scoped to the full-dict payload only (S4) — see the PR B
    contract, §2c.
    """
    if not context:
        return None
    raw = context.get(COOKING_RECIPE_KEY)
    if isinstance(raw, dict) and (str(raw.get("title") or "").strip() or raw.get("ingredients")):
        return raw
    return None


async def _resolve_cook_context(
    context: dict[str, Any],
    user_id: str,
    repo: SupabaseRepository,
) -> dict[str, Any] | None:
    """Return the raw cooking-recipe dict to pin, resolving by id when needed.

    Three accepted shapes, in priority order:
    1. `cooking_recipe_id`: <str> — the preferred payload. Resolved server-side
       via the repository so pinning never depends on a client-side fetch (#155).
    2. `cooking_recipe`: {id, title, ingredients, ...} — legacy full dict; used
       as-is (non-breaking).
    3. `cooking_recipe`: {id} — a thin dict carrying only an id; also resolved
       server-side.

    Returns None when there is no cook context, or when the id resolves to no
    recipe (deleted / wrong user) — the caller then leaves the session un-pinned
    rather than crashing the turn.
    """
    recipe_id = context.get(COOKING_RECIPE_ID_KEY)

    raw = context.get(COOKING_RECIPE_KEY)
    if recipe_id is None and isinstance(raw, dict):
        # Legacy full dict already carries what we need.
        pin = _request_cook_pin(context)
        if pin is not None:
            return pin
        # Thin dict with only an id → resolve like the id-only payload.
        recipe_id = raw.get("id")

    if recipe_id is None:
        return None

    resolved = await repo.get_recipe(user_id, str(recipe_id))
    if not resolved:
        logger.warning(
            f"Cook handoff: recipe {recipe_id!r} not found for user "
            f"{user_id!r}; leaving session un-pinned"
        )
        return None
    return resolved


async def update_session_node(state: WorkflowState) -> WorkflowState:
    """
    Node: Update session mode based on workflow outcome.

    Runs before END on every path. Implements mode transition logic.
    """
    conversation_id = state.get("conversation_id")
    if not conversation_id:
        return state

    try:
        repo = await get_repository()
        session = await repo.get_or_create_session(state.get("user_id", ""), conversation_id)
        intent = state.get("intent", Intent.GENERAL_CHAT.value)
        old_mode = session.active_mode.value
        # #370: set True only by the PANTRY_UPDATE clean-turn branch below,
        # exactly when it writes a *fresh* item_continuity_ttl. Every other
        # turn -- including non-pantry intents -- falls through to the
        # decay step near the end of this function, which is what makes
        # the "~5 turns" retention window actually elapse instead of
        # resetting itself on every pantry-update turn.
        continuity_refreshed_this_turn = False

        # Handle explicit exit — checked before the cook handoff so "stop" still
        # breaks out of COOKING even if the client keeps resending the recipe.
        if state.get("_exit_mode"):
            session = session.reset()
            await repo.update_session(state.get("user_id", ""), session)
            logger.info(f"Session reset (exit phrase): {old_mode} → default")
            return state

        # Cook handoff: the client pins the recipe the user just started cooking.
        # Only the request context triggers this (not the pinned copy in session
        # metadata), so a later brainstorm can still move the session on.
        #
        # Preferred payload is just the recipe id, which we resolve from the DB
        # here — this removes the client fetch/send race that could otherwise pin
        # an empty context (#155). The legacy full `cooking_recipe` dict is still
        # accepted for non-breaking rollout; a dict carrying only an `id` is also
        # routed through the server-side resolve.
        context = state.get("context") or {}
        user_id = state.get("user_id") or ""
        raw_cooking_recipe = await _resolve_cook_context(context, user_id, repo)
        if isinstance(raw_cooking_recipe, dict):
            cooking_recipe_dict = normalize_cooking_recipe(raw_cooking_recipe)
            cooking_recipe_snap = CookingRecipeSnapshot.model_validate(cooking_recipe_dict)
            session.active_mode = SessionMode.COOKING
            session.pinned_recipe_id = cooking_recipe_snap.id
            session.metadata.cooking_recipe = cooking_recipe_snap
            await repo.update_session(user_id, session)
            logger.info(
                f"Session pinned to cooking recipe: {old_mode} → cooking "
                f"(recipe_id={cooking_recipe_snap.id})"
            )
            return state

        # Mode transition rules
        if intent in (Intent.RECIPE_BRAINSTORM.value, Intent.RECIPE_GENERATION.value):
            session.active_mode = SessionMode.RECIPE_EXPLORING
            # Q6: invalidate/replace the stored brainstorm set ONLY when a
            # genuinely new brainstorm actually generated ideas this turn. The
            # brainstorm node is the only path that sets next_action=PICK_RECIPE,
            # so that flag distinguishes "new ideas generated" from a bare
            # generation turn or the confirm band (next_action=CONFIRM_CHOICE) —
            # neither of which must clobber the retained set to [] (#266/#416 #4).
            new_ideas = state.get("brainstorm_ideas") or []
            ran_new_brainstorm = (
                state.get("next_action") == NextAction.PICK_RECIPE.value and bool(new_ideas)
            )
            if ran_new_brainstorm:
                session.metadata.brainstorm_ideas = list(new_ideas)
                # A genuinely new brainstorm makes any earlier pin stale by
                # definition -- clear the full picked_recipe so the next pick
                # falls back to research_recipe (a first pick from the new
                # set) instead of "refining" the OLD pinned dish toward an
                # unrelated new pick (#416 AC1 regression). Do NOT clear
                # pinned_recipe_id here -- that would re-enable the
                # deterministic re-pick path and widen this into #415.
                session.metadata.picked_recipe = None
            # else: leave the retained set untouched (do not default-clobber to []).
            # Persist constraints so the follow-up turn (research_recipe) can inherit
            # them even though it bypasses extract_recipe_constraints (#144).
            #
            # `constraints_to_persist` decides what the session remembers (#685).
            # A diet the conversation held is kept even when this turn set it aside
            # for a contradicting dish ("chicken curry" after "vegetarian ideas"):
            # `dietary` is only ever *inherited* as a starting point by
            # `_merge_constraints` next turn, and `extract_recipe_constraints`
            # re-runs the contradiction check against that NEXT turn's own message,
            # so the preference reasserts itself as soon as a later message stops
            # contradicting it. A stored (profile) diet is never written back: it is
            # re-read from the profile every turn.
            constraints = constraints_to_persist(state)
            if constraints:
                session.metadata.recipe_constraints = RecipeConstraints.model_validate(
                    constraints
                )
                logger.debug(
                    "Session: persisted recipe_constraints for follow-up inheritance"
                )

        elif intent == Intent.RECIPE_CARD.value:
            proposal = state.get("proposal")
            if proposal is not None:
                # Stay in RECIPE_EXPLORING so follow-ups like "no bacon"
                # or "make it spicier" are treated as recipe refinements
                # rather than falling through to LLM (which misclassifies
                # them as pantry_update).
                session.active_mode = SessionMode.RECIPE_EXPLORING
                recipe_obj = getattr(proposal, "recipe", None)
                recipe_id_raw = getattr(recipe_obj, "id", None)
                # Pin the session-local ephemeral RecipeCard uuid so follow-up
                # turns (refine #303, escape-hatch #416) can target the exact
                # card the user picked.
                #
                # NOTE: this id is the RecipeCard's default_factory=uuid4 —
                # it is a SESSION-LOCAL identifier, NOT a persisted DB row id.
                # The recipe is not in the DB until the user explicitly saves it,
                # at which point it gets a different id.  Cross-session references
                # to this pin will be stale; that is accepted and documented
                # (issue #415 design decision).
                session.pinned_recipe_id = str(recipe_id_raw) if recipe_id_raw is not None else None
                session.metadata.last_recipe_title = getattr(recipe_obj, "title", None)
                # Also populate the typed cooking_recipe snapshot so the pin
                # lives in the typed SessionContext and is readable by prompt
                # nodes without string-parsing pinned_recipe_id.  Mirror the
                # COOKING handoff at router.py:681–685.
                if recipe_obj is not None:
                    raw_ingredients = getattr(recipe_obj, "ingredients", None) or []
                    flat_ingredients = [
                        line
                        for ing in raw_ingredients
                        if (line := _flatten_ingredient(
                            ing.model_dump() if hasattr(ing, "model_dump") else ing
                        ))
                    ]
                    session.metadata.cooking_recipe = CookingRecipeSnapshot(
                        id=str(recipe_id_raw) if recipe_id_raw is not None else None,
                        title=str(getattr(recipe_obj, "title", "") or "").strip(),
                        ingredients=flat_ingredients,
                    )
                    # Also carry the FULL recipe card (ingredients w/ quantities +
                    # instructions) so a later recipe_card follow-up can refine it
                    # in place via generate_recipe(previous_recipe=...) instead of
                    # generating an unrelated new dish (#416 AC1). cooking_recipe
                    # above is deliberately left as-is -- COOKING mode + prompt
                    # nodes still read it.
                    session.metadata.picked_recipe = (
                        recipe_obj
                        if isinstance(recipe_obj, RecipeCard)
                        else RecipeCard.model_validate(recipe_obj)
                    )
                # Keep constraints alive across further refinement turns. See the
                # #685 note at the RECIPE_BRAINSTORM/RECIPE_GENERATION branch above.
                constraints = constraints_to_persist(state)
                if constraints:
                    session.metadata.recipe_constraints = RecipeConstraints.model_validate(
                        constraints
                    )
            # else: stay in current mode

        elif intent == Intent.PANTRY_UPDATE.value:
            existing = session.pending_proposal or PendingProposalMemory()

            if state.get("requires_review"):
                session.active_mode = SessionMode.INGESTING
                # Remember what's still unresolved so the next turn's
                # review_gate can acknowledge it instead of reading like a
                # fresh conversation (#307-followup) — `pending_proposal`
                # was declared on the session model for exactly this but was
                # never actually written before now.
                item_names = [a.item.name for a in state.get("actions", [])]
                unclear_terms = state.get("generic_pantry_terms", [])
                merged_items = _merge_dedup_case_insensitive(
                    existing.item_names, item_names
                )
                merged_terms = _merge_dedup_case_insensitive(
                    existing.unclear_terms, unclear_terms
                )

                # Build / update the suggestions map: term.lower() → list of
                # concrete suggestions produced by suggest_specifics this turn.
                # Kept so the resolution filter below (issue #342) can check
                # overlap against actual suggestion lists rather than guessing.
                existing_suggestions: dict[str, list[str]] = existing.suggestions
                new_suggestions: dict[str, list[str]] = {
                    item["term"].lower(): item["suggestions"]
                    for item in state.get("clarification_suggestions", [])
                    if isinstance(item, dict)
                    and isinstance(item.get("term"), str)
                    and isinstance(item.get("suggestions"), list)
                }
                merged_suggestions = {**existing_suggestions, **new_suggestions}

                # Issue #342 — drop resolved terms from unclear_terms.
                # A term is resolved when at least one of ITS OWN suggestions
                # appears in this turn's action names (case-insensitive). This
                # mirrors exactly what the frontend filterResolvedTerms does.
                # A term the user never addressed (e.g. "vegetables" when the
                # user only added "eggs") must NOT be dropped — only terms
                # where the user picked a concrete item from that term's pill
                # row are removed.
                if item_names:
                    action_names_lower = {n.lower() for n in item_names}
                    resolved: set[str] = set()
                    for term in merged_terms:
                        term_suggestions = merged_suggestions.get(term.lower(), [])
                        if any(s.lower() in action_names_lower for s in term_suggestions):
                            resolved.add(term.lower())
                            matched = [
                                s for s in term_suggestions
                                if s.lower() in action_names_lower
                            ]
                            logger.info(
                                f"unclear_term '{term}' resolved via "
                                f"matched suggestions: {matched}"
                            )
                    merged_terms = [t for t in merged_terms if t.lower() not in resolved]
                    # Also remove resolved terms from the suggestions map.
                    merged_suggestions = {
                        k: v for k, v in merged_suggestions.items() if k not in resolved
                    }

                # When all vague terms are resolved (there were some before and
                # now none remain), clear pending_proposal entirely so
                # review_gate no longer prepends the context note. A turn
                # that never had any unclear terms (merged_terms was already
                # empty) must NOT clear pending_proposal — it still needs to
                # carry the item_names for context continuity.
                had_unclear_terms = bool(existing.unclear_terms)
                # #370 (orchestrator re-review on PR #600, inline comment on
                # nodes.py:609): `existing.continuity_item_names` /
                # `item_continuity_ttl` track a recent CLEAN turn's
                # already-applied items -- a wholly separate concern from
                # this branch's genuinely-still-pending `item_names` /
                # `unclear_terms` merge below. Pass them through untouched
                # (not merged, not reset) so a review turn neither drops
                # the ttl marker (which used to make the carried names
                # silently fall into the never-expiring item_names bucket
                # and leak "still with ..." onto a later ordinary add) nor
                # refreshes/resets the decay clock early.
                if merged_items and not merged_terms and had_unclear_terms:
                    session.pending_proposal = (
                        PendingProposalMemory(
                            continuity_item_names=existing.continuity_item_names,
                            item_continuity_ttl=existing.item_continuity_ttl,
                        )
                        if existing.continuity_item_names
                        else None
                    )
                    logger.info(
                        "pending_proposal cleared: all unclear_terms resolved"
                    )
                elif merged_items or merged_terms:
                    sliced_terms = merged_terms[-_PENDING_PROPOSAL_HISTORY_LIMIT:]
                    # Prune suggestions to only the terms that survived slicing,
                    # so orphaned entries never accumulate in the JSON column.
                    surviving_keys = {t.lower() for t in sliced_terms}
                    pruned_suggestions = {
                        k: v for k, v in merged_suggestions.items()
                        if k in surviving_keys
                    }
                    session.pending_proposal = PendingProposalMemory(
                        item_names=merged_items[-_PENDING_PROPOSAL_HISTORY_LIMIT:],
                        unclear_terms=sliced_terms,
                        suggestions=pruned_suggestions,
                        continuity_item_names=existing.continuity_item_names,
                        item_continuity_ttl=existing.item_continuity_ttl,
                    )
            else:
                session.active_mode = SessionMode.DEFAULT
                # #370: a turn that resolves cleanly (nothing left unclear)
                # used to wipe pending_proposal to None outright, so the
                # very next turn had no memory that these items were just
                # proposed — a vague follow-up like "some dairy" couldn't be
                # told "earlier you mentioned apples and eggs". Keep the item
                # names as short-lived continuity instead, in the dedicated
                # `continuity_item_names` field (orchestrator re-review on
                # PR #600, inline comment on nodes.py:609) -- NOT
                # `item_names`, which is reserved for genuinely-still-
                # pending review items and never expires on its own. Using
                # `item_names` here made a later review turn's merge (the
                # branch above) drop the ttl marker while the names
                # survived, leaking "still with ..." onto an ordinary add
                # a turn after that.
                #
                # Deliberately NOT merged with existing.continuity_item_names:
                # this is a snapshot of what THIS turn just added, not an
                # accumulating list — merging let it grow up to
                # _PENDING_PROPOSAL_HISTORY_LIMIT (20) across every clean
                # turn in a long conversation, and review_gate's "still
                # with ..." note (gated separately, see
                # pantry/nodes.py::review_gate) would otherwise quote an
                # ever-growing item list on every reply.
                item_names = [a.item.name for a in state.get("actions", [])]
                if item_names:
                    # Matches the pre-#370 behaviour of this branch: a
                    # clean turn's fresh pending_proposal does not carry
                    # existing.item_names/unclear_terms/suggestions
                    # forward either (out of scope here -- untouched by
                    # both the original #370 fix and this re-review pass).
                    session.pending_proposal = PendingProposalMemory(
                        continuity_item_names=item_names,
                        item_continuity_ttl=_CLEAN_TURN_ITEM_CONTINUITY_TURNS,
                    )
                    continuity_refreshed_this_turn = True
                else:
                    # Unreachable from the real graph, not defensive dead
                    # code kept on purpose: `requires_review` is False only
                    # when `review_gate` found `actions` non-empty
                    # (`pantry/nodes.py` forces `requires_review = True`
                    # whenever `not actions`), so this branch never sees
                    # empty `item_names` (orchestrator third-round review on
                    # PR #600, finding 2). A prior version here had an
                    # `elif existing.item_names or existing.continuity_item_names:`
                    # arm that preserved a still-live decaying memory in
                    # that impossible case; removed rather than kept, since
                    # a branch that can't execute is more likely to rot
                    # silently than to ever matter.
                    session.pending_proposal = None

        elif intent == Intent.SAVED_RECIPE_LOOKUP.value:
            # Pin only on an unambiguous single match — the same
            # pinned_recipe_id / last_recipe_title path RECIPE_CARD uses above,
            # but here the id is the real DB row id from search_saved_recipes,
            # not an ephemeral session-local card uuid. 0 or many matches leave
            # the session untouched: there is nothing unambiguous to pin yet.
            # A matched saved meal leads the reply (#760), so a lone recipe
            # beside it is not "the" unambiguous answer: don't pin it.
            matches = state.get("saved_recipe_matches") or []
            if len(matches) == 1 and not state.get("saved_meal_matches"):
                match = matches[0]
                session.pinned_recipe_id = str(match.get("id"))
                session.metadata.last_recipe_title = match.get("title")

        elif intent == Intent.MEAL_PLAN.value:
            # Retain the three meal options next to brainstorm_ideas (#650):
            # only the option stage sets meal_plan_session_state, so a pick
            # turn (which resolves against the ALREADY-retained set) leaves
            # it untouched rather than clobbering it with nothing. Session
            # mode is deliberately left alone -- the pick resolves purely by
            # context.meal_option_id against session.metadata.meal_plan, so
            # no dedicated SessionMode is needed for this flow.
            meal_state = state.get("meal_plan_session_state")
            if meal_state is not None:
                session.metadata.meal_plan = meal_state

        elif intent == Intent.COOKING_HELP.value:
            # Belt-and-suspenders: if brainstorm_ideas exist in state, the brainstorm
            # pipeline ran. BUT only flip to RECIPE_EXPLORING when the session is NOT
            # already COOKING — in COOKING mode the intent is gated at classify_intent,
            # so brainstorm_ideas appearing does not mean the user left the recipe.
            #
            # NOTE: this branch never clobbers the stored set to [] (it only writes
            # when ideas are present), so the Q6 no-clobber concern (#416 #4) does
            # not apply here — that was the RECIPE_BRAINSTORM/RECIPE_GENERATION
            # branch above, which now gates its overwrite on a genuinely-new
            # brainstorm (next_action=PICK_RECIPE).
            if state.get("brainstorm_ideas") and old_mode != SessionMode.COOKING.value:
                session.active_mode = SessionMode.RECIPE_EXPLORING
                session.metadata.brainstorm_ideas = state.get("brainstorm_ideas", [])
                # See the #685 note at the RECIPE_BRAINSTORM/RECIPE_GENERATION
                # branch above re: persisted dietary constraints.
                constraints = constraints_to_persist(state)
                if constraints:
                    session.metadata.recipe_constraints = RecipeConstraints.model_validate(
                        constraints
                    )
                logger.info(
                    f"Session transition (brainstorm fallback): "
                    f"{old_mode} → recipe_exploring "
                    "(intent=cooking_help but brainstorm_ideas present)"
                )

        # A conversation-scope diet removal (#687): apply_diet_change hands over the
        # session's remaining constraints, and this is the one place the session is
        # written. The mode is left alone.
        diet_change_constraints = state.get("diet_change_constraints")
        if diet_change_constraints is not None:
            session.metadata.recipe_constraints = RecipeConstraints.model_validate(
                diet_change_constraints
            )
            logger.info("Session: diet removed from persisted recipe_constraints")

        # general_chat / cooking_help (without brainstorm) don't change mode

        # #370: tick the clean-turn item-continuity TTL down on every turn
        # that didn't just refresh it -- including non-PANTRY_UPDATE
        # intents, which never touch session.pending_proposal above but
        # still count as a turn for decay purposes. Without this running
        # unconditionally here, the TTL only ever moved on a PANTRY_UPDATE
        # turn, and that branch immediately resets it back to
        # _CLEAN_TURN_ITEM_CONTINUITY_TURNS whenever it has items to write
        # -- the retention window never actually elapsed (orchestrator
        # review on PR #600). A real "still pending" memory from the
        # #307-followup mechanism always has item_continuity_ttl=None and
        # is untouched by this step.
        if not continuity_refreshed_this_turn and session.pending_proposal is not None:
            ttl = session.pending_proposal.item_continuity_ttl
            if ttl is not None:
                if ttl <= 1:
                    session.pending_proposal = session.pending_proposal.model_copy(
                        update={"continuity_item_names": [], "item_continuity_ttl": None}
                    )
                else:
                    session.pending_proposal = session.pending_proposal.model_copy(
                        update={"item_continuity_ttl": ttl - 1}
                    )

        new_mode = session.active_mode.value
        if new_mode != old_mode:
            logger.info(
                f"Session transition: {old_mode} → {new_mode} (intent={intent})"
            )
        else:
            logger.debug(
                f"Session unchanged: mode={old_mode}, intent={intent}"
            )

        await repo.update_session(state.get("user_id", ""), session)
    except Exception as e:
        logger.warning(f"Failed to update session: {e}")

    return state


# =============================================================================
# Graph Construction
# =============================================================================


def _dispatch_passthrough(state: WorkflowState) -> WorkflowState:
    """No-op entry node for the post-classification graph variant.

    The streaming path classifies once up front (initialize → load_session →
    classify_intent, run manually) and then resumes the graph from here so the
    LLM classification is NOT recomputed (#416 #2). route_by_intent reads the
    already-set intent / next_action off the incoming state.
    """
    return state


def _with_diet_notice(state: WorkflowState, result: WorkflowState) -> WorkflowState:
    """`result` with the turn's `diet_change_notice` (if any) in front of its reply.

    A notice written without the saved profile ends with the "couldn't check" sentence,
    unless the reply, which reads the profile itself, already does (issue #976).
    """
    notice = state.get("diet_change_notice")
    if not notice:
        return result
    answer = result.get("assistant_message") or ""
    if DIETARY_UNCHECKED_NOTICE not in answer:
        unchecked = unchecked_notice(
            allergies=bool(state.get("allergies_unchecked")),
            diet=bool(state.get("diet_unchecked")),
        )
        notice = f"{notice} {unchecked}".rstrip()
    return {**result, "assistant_message": f"{notice}\n\n{answer}".rstrip()}


async def cooking_help_with_diet_notice(state: WorkflowState) -> WorkflowState:
    """Answer a flagged cooking_help turn, with the diet sentence in front (#687).

    The question in the message still gets its ordinary (pantry-grounded) answer; the
    short deterministic sentence saying what happened to the diet goes first.
    """
    return _with_diet_notice(state, await cooking_help_response(state))


async def general_chat_with_diet_notice(state: WorkflowState) -> WorkflowState:
    """Answer a flagged general_chat turn, with the diet sentence in front (#687).

    A bare statement gets the notice plus a short chat reply; a message that also asks
    something ("...do you think that's a bad idea?") gets both.
    """
    return _with_diet_notice(state, await general_chat_response(state))


def _route_after_diet_change(state: WorkflowState) -> str:
    """Where a flagged turn goes once the diet extraction has run (#687).

    Every flagged turn is answered by the reply for the intent the classifier chose
    (cooking_help or general_chat). When the extraction changed something, that reply
    has the diet sentence in front; when it changed nothing the reply is the ordinary
    one, so a liberal flag costs only the extra extraction call.
    """
    cooking = state.get("intent") == Intent.COOKING_HELP.value
    if state.get("diet_change_applied"):
        return "cooking_help_with_diet_notice" if cooking else "general_chat_with_diet_notice"
    return "cooking_help_response" if cooking else "general_chat_response"


def build_chat_router_graph(
    entry_point: str = "initialize",
) -> StateGraph[WorkflowState]:
    """
    Build the ChatRouterGraph workflow.

    Args:
        entry_point: "initialize" (default — full pipeline, used by the
            non-streaming path and by run_chat_workflow) or "dispatch" (resume
            from an already-classified state, used by the streaming path so
            classify_intent is not run a second time — #416 #2).

    Flow:
    1. initialize_state: Set up IDs and defaults
    2. classify_intent: Determine what the user wants
    3. Route based on intent:
       - pantry_update: parse -> normalize -> expiry -> dedup -> actions -> review_gate
         -> suggest_specifics -> finalize
       - receipt/product/recipe: build_handoff_*
       - recipe_generation / recipe_brainstorm: extract_constraints -> score_pantry
         -> route_after_scoring splits by intent: recipe_generation ->
         research_recipe -> generate_grounded_recipe -> END; recipe_brainstorm ->
         brainstorm_recipes -> END (#408 / #416 AC4)
       - recipe_card (first pick from brainstorm): research_recipe -> generate_grounded_recipe -> END
       - recipe_card (follow-up on an already-pinned recipe, #416 AC1): refine_recipe -> END
       - general_chat: generate response
    """
    workflow = StateGraph(WorkflowState)

    # Classification prefix — only present on the full-pipeline entry. The
    # streaming path classifies once up front and enters at `dispatch`, so these
    # nodes are omitted there entirely (no orphaned/unreachable nodes).
    if entry_point == "initialize":
        workflow.add_node("initialize", initialize_state)
        workflow.add_node("load_session", load_session)
        workflow.add_node("classify_intent", classify_intent)
    else:
        # Alternate entry for the streaming path — resume post-classification.
        workflow.add_node("dispatch", _dispatch_passthrough)

    # Pantry update path
    workflow.add_node("parse_pantry_items", parse_pantry_items)
    workflow.add_node("normalize", normalize_items)
    workflow.add_node("expiry", apply_expiry_heuristics)
    workflow.add_node("dedup_check", check_for_duplicates)
    workflow.add_node("create_actions", create_actions)
    workflow.add_node("review_gate", review_gate)
    workflow.add_node("suggest_specifics", suggest_specifics)
    workflow.add_node("finalize_pantry", finalize_pantry_proposal)

    # Handoff paths
    workflow.add_node("build_handoff_receipt", build_handoff_receipt)
    workflow.add_node("build_handoff_product", build_handoff_product)
    workflow.add_node("build_handoff_recipe", build_handoff_recipe)

    # General chat path
    workflow.add_node("general_chat_response", general_chat_response)

    # A message about dropping a diet, with no recipe request (#687)
    workflow.add_node("apply_diet_change", apply_diet_change)
    workflow.add_node("cooking_help_with_diet_notice", cooking_help_with_diet_notice)
    workflow.add_node("general_chat_with_diet_notice", general_chat_with_diet_notice)

    # Confirm band (#416 Q5) — non-generating terminal node for CONFIRM_CHOICE
    workflow.add_node("confirm_choice_response", confirm_choice_response)

    # Cooking help path
    workflow.add_node("cooking_help_response", cooking_help_response)

    # Saved-recipe lookup path
    workflow.add_node("saved_recipe_lookup_response", saved_recipe_lookup_response)

    # Meal plan path (#650) -- option stage and pick stage
    workflow.add_node("meal_options_stage", meal_options_stage)
    workflow.add_node("meal_pick_stage", meal_pick_stage)

    # Recipe grounding path (brainstorm)
    workflow.add_node("extract_recipe_constraints", extract_recipe_constraints)
    workflow.add_node("score_pantry", score_pantry_ingredients)
    workflow.add_node("brainstorm_recipes", brainstorm_recipe_ideas)

    # Recipe grounding path (grounded generation — brainstorm follow-up)
    workflow.add_node("research_recipe", research_recipe)
    workflow.add_node("generate_grounded_recipe", generate_grounded_recipe)

    # Refine-in-place path (recipe_card follow-up on an already-pinned
    # recipe — #416 AC1). Terminal node, mirrors generate_grounded_recipe.
    workflow.add_node("refine_recipe", refine_recipe_node)

    # Session update (converge point before END)
    workflow.add_node("update_session", update_session_node)

    # Set entry point
    workflow.set_entry_point(entry_point)

    # Route map shared by both entry points (classify_intent and dispatch).
    # Typed as dict[Hashable, str] to satisfy StateGraph.add_conditional_edges.
    _route_map: dict[Hashable, str] = {
        "parse_pantry_items": "parse_pantry_items",
        "build_handoff_receipt": "build_handoff_receipt",
        "build_handoff_product": "build_handoff_product",
        "build_handoff_recipe": "build_handoff_recipe",
        "cooking_help_response": "cooking_help_response",
        "saved_recipe_lookup_response": "saved_recipe_lookup_response",
        "meal_options_stage": "meal_options_stage",
        "meal_pick_stage": "meal_pick_stage",
        "general_chat_response": "general_chat_response",
        "apply_diet_change": "apply_diet_change",
        "extract_recipe_constraints": "extract_recipe_constraints",
        "research_recipe": "research_recipe",
        "refine_recipe": "refine_recipe",
        "confirm_choice_response": "confirm_choice_response",
    }

    if entry_point == "initialize":
        # Full pipeline: initialize → load_session → classify_intent → route.
        workflow.add_edge("initialize", "load_session")
        workflow.add_edge("load_session", "classify_intent")
        workflow.add_conditional_edges("classify_intent", route_by_intent, _route_map)
    else:
        # Streaming resume: dispatch reads the intent/next_action already on the
        # incoming classified state and routes to the same targets — no
        # re-classification (#416 #2).
        workflow.add_conditional_edges("dispatch", route_by_intent, _route_map)

    # Pantry update path edges
    workflow.add_edge("parse_pantry_items", "normalize")
    workflow.add_edge("normalize", "expiry")
    workflow.add_edge("expiry", "dedup_check")
    workflow.add_edge("dedup_check", "create_actions")
    workflow.add_edge("create_actions", "review_gate")
    workflow.add_edge("review_gate", "suggest_specifics")
    workflow.add_edge("suggest_specifics", "finalize_pantry")
    workflow.add_edge("finalize_pantry", "update_session")

    # Handoff paths → update_session → END
    workflow.add_edge("build_handoff_receipt", "update_session")
    workflow.add_edge("build_handoff_product", "update_session")
    workflow.add_edge("build_handoff_recipe", "update_session")

    # General chat → update_session → END
    workflow.add_edge("general_chat_response", "update_session")

    # Diet change (#687): the reply for the classifier's intent, with the diet sentence
    # in front when the extraction changed something.
    workflow.add_conditional_edges(
        "apply_diet_change",
        _route_after_diet_change,
        {
            "general_chat_response": "general_chat_response",
            "cooking_help_response": "cooking_help_response",
            "cooking_help_with_diet_notice": "cooking_help_with_diet_notice",
            "general_chat_with_diet_notice": "general_chat_with_diet_notice",
        },
    )
    workflow.add_edge("cooking_help_with_diet_notice", "update_session")
    workflow.add_edge("general_chat_with_diet_notice", "update_session")

    # Cooking help → update_session → END
    workflow.add_edge("cooking_help_response", "update_session")

    # Saved-recipe lookup → update_session → END
    workflow.add_edge("saved_recipe_lookup_response", "update_session")

    # Meal plan (#650) → update_session → END
    workflow.add_edge("meal_options_stage", "update_session")
    workflow.add_edge("meal_pick_stage", "update_session")

    # Confirm band → update_session → END (no generation runs)
    workflow.add_edge("confirm_choice_response", "update_session")

    # Brainstorm path → update_session → END
    # Shared prefix: constraints + pantry scoring. Then split by intent —
    # generation → single grounded recipe, brainstorm → idea list (#408/#416 AC4).
    workflow.add_edge("extract_recipe_constraints", "score_pantry")
    workflow.add_conditional_edges(
        "score_pantry",
        route_after_scoring,
        {
            "research_recipe": "research_recipe",
            "brainstorm_recipes": "brainstorm_recipes",
        },
    )
    workflow.add_edge("brainstorm_recipes", "update_session")

    # Grounded generation path → update_session → END
    workflow.add_edge("research_recipe", "generate_grounded_recipe")
    workflow.add_edge("generate_grounded_recipe", "update_session")

    # Refine-in-place path → update_session → END (terminal, like grounded
    # generation — #416 AC1)
    workflow.add_edge("refine_recipe", "update_session")

    # Single converge point
    workflow.add_edge("update_session", END)

    return workflow


# Compiled graph (singletons)
_chat_router_graph = None
_chat_dispatch_graph = None


def get_chat_router_graph() -> CompiledStateGraph[Any, Any, Any, Any]:
    """Get or create the compiled chat router graph (full pipeline entry)."""
    global _chat_router_graph
    if _chat_router_graph is None:
        _chat_router_graph = build_chat_router_graph().compile()
    return _chat_router_graph


def get_chat_dispatch_graph() -> CompiledStateGraph[Any, Any, Any, Any]:
    """Get or create the post-classification graph (entry point = dispatch).

    Used by the streaming path to resume from an already-classified state so
    classify_intent (an LLM call) is not run a second time — the streamed
    decision and the enveloped decision cannot diverge (#416 #2).
    """
    global _chat_dispatch_graph
    if _chat_dispatch_graph is None:
        _chat_dispatch_graph = build_chat_router_graph(entry_point="dispatch").compile()
    return _chat_dispatch_graph


# =============================================================================
# Public API
# =============================================================================


def workflow_input_text(
    message: str, forced_intent: str | None, forced_intent_source: str | None
) -> str:
    """The text the workflow acts on for this turn.

    A confirm-band tap posts its button label ("Tweak this recipe") as the
    message so the thread reads naturally, and sends the request that raised the
    band as ``forced_intent_source``. The refine / brainstorm must run against
    that request — otherwise "hmm what about something with mushrooms" becomes a
    refine of the literal words "Tweak this recipe".
    """
    if forced_intent and forced_intent_source and forced_intent_source.strip():
        return forced_intent_source
    return message


async def run_chat_workflow(
    message: str,
    conversation_id: str | None = None,
    mode: str = "text",
    pantry_snapshot: list[dict[str, Any]] | None = None,
    history: list[dict[str, Any]] | None = None,
    user_id: str | None = None,
    context: dict[str, Any] | None = None,
    forced_intent: str | None = None,
    forced_intent_source: str | None = None,
) -> ProposalEnvelope[Any]:
    """
    Run the chat router workflow and return a ProposalEnvelope.

    This is the main entry point for the /v1/chat endpoint.

    Args:
        message: User's message text
        conversation_id: Optional conversation thread ID
        mode: "text" or "voice"
        pantry_snapshot: Optional current pantry for dedup
        history: Prior conversation turns [{role, content, intent, created_at}]
        user_id: Supabase auth user ID
        context: Client-supplied context, e.g. {"cooking_recipe": {...}}

    Returns:
        ProposalEnvelope with appropriate proposal type based on intent
    """
    graph = get_chat_router_graph()

    # Initialize state
    initial_state: WorkflowState = {
        "request_id": str(uuid4()),
        "workflow_id": str(uuid4()),
        "conversation_id": conversation_id,
        "user_id": user_id,
        "input_text": workflow_input_text(message, forced_intent, forced_intent_source),
        "input_type": "chat",
        "input_mode": mode,
        "pantry_snapshot": pantry_snapshot,
        "conversation_history": history or [],
        "context": context,
        "forced_intent": forced_intent,
        "warnings": [],
        "errors": [],
    }

    # Run the graph
    final_state = await graph.ainvoke(initial_state)

    # Build appropriate envelope based on intent
    intent = final_state.get("intent", Intent.GENERAL_CHAT.value)

    if intent == Intent.PANTRY_UPDATE.value:
        proposal = final_state.get("proposal")
        if proposal is None:
            proposal = PantryProposal(actions=[], source_text=message)

        pantry_envelope = create_pantry_envelope(
            proposal=proposal,
            confidence=final_state.get("confidence", 0.0),
            field_confidences=final_state.get("field_confidences", {}),
            warnings=final_state.get("warnings", []),
            errors=final_state.get("errors", []),
            assistant_message=final_state.get("assistant_message", ""),
            next_action=NextAction(final_state.get("next_action", NextAction.NONE.value)),
            request_id=final_state.get("request_id"),
            workflow_id=final_state.get("workflow_id"),
            conversation_id=final_state.get("conversation_id"),
            clarifying_questions=final_state.get("clarifying_questions", []),
            per_item_confidences=final_state.get("per_item_confidences", []),
        )
        pantry_envelope.metadata["clarification_suggestions"] = final_state.get(
            "clarification_suggestions", []
        )
        return pantry_envelope

    elif intent == Intent.RECEIPT_INGEST.value:
        return create_handoff_envelope(
            handoff_kind=HandoffKind.RECEIPT,
            assistant_message=final_state.get("assistant_message", ""),
            next_action=NextAction.REQUEST_RECEIPT_IMAGE,
            instructions="Upload a photo of your receipt or paste the text.",
            required_inputs=["receipt_image"],
            optional_inputs=["store_name", "purchase_date"],
            request_id=final_state.get("request_id"),
            workflow_id=final_state.get("workflow_id"),
            conversation_id=final_state.get("conversation_id"),
        )

    elif intent == Intent.PRODUCT_INGEST.value:
        return create_handoff_envelope(
            handoff_kind=HandoffKind.PRODUCT,
            assistant_message=final_state.get("assistant_message", ""),
            next_action=NextAction.REQUEST_PRODUCT_BARCODE,
            instructions="Scan the product barcode or take a photo.",
            required_inputs=["barcode"],
            optional_inputs=["product_photo", "description"],
            request_id=final_state.get("request_id"),
            workflow_id=final_state.get("workflow_id"),
            conversation_id=final_state.get("conversation_id"),
        )

    elif intent == Intent.RECIPE_INGEST.value:
        proposal = final_state.get("proposal")
        if isinstance(proposal, RecipeCardProposal):
            return create_recipe_envelope(
                proposal=proposal,
                confidence=final_state.get("confidence", 0.9),
                field_confidences=final_state.get("field_confidences", {}),
                warnings=final_state.get("warnings", []),
                errors=final_state.get("errors", []),
                assistant_message=final_state.get("assistant_message", ""),
                request_id=final_state.get("request_id"),
                workflow_id=final_state.get("workflow_id"),
            )
        return create_handoff_envelope(
            handoff_kind=HandoffKind.RECIPE,
            assistant_message=final_state.get("assistant_message", ""),
            next_action=NextAction.REQUEST_RECIPE_TEXT,
            instructions="Share the recipe URL or paste the recipe text.",
            required_inputs=["recipe_url", "recipe_text"],
            optional_inputs=["title"],
            request_id=final_state.get("request_id"),
            workflow_id=final_state.get("workflow_id"),
            conversation_id=final_state.get("conversation_id"),
        )

    elif intent == Intent.RECIPE_CARD.value:
        proposal = final_state.get("proposal")
        if isinstance(proposal, RecipeCardProposal):
            recipe_env = create_recipe_envelope(
                proposal=proposal,
                confidence=final_state.get("confidence", 0.5),
                field_confidences=final_state.get("field_confidences", {}),
                warnings=final_state.get("warnings", []),
                errors=final_state.get("errors", []),
                assistant_message=final_state.get("assistant_message", ""),
                request_id=final_state.get("request_id"),
                workflow_id=final_state.get("workflow_id"),
            )
            recipe_env.metadata["ingredient_availability"] = final_state.get(
                "ingredient_availability", []
            )
            recipe_env.suggested_mode = final_state.get("suggested_mode")
            return recipe_env
        # Fallback if proposal wasn't built
        return create_general_chat_envelope(
            assistant_message=final_state.get("assistant_message", "I'm here to help!"),
            intent=Intent.GENERAL_CHAT,
            request_id=final_state.get("request_id"),
            workflow_id=final_state.get("workflow_id"),
            conversation_id=final_state.get("conversation_id"),
        )

    elif intent == Intent.MEAL_PLAN.value:
        proposal = final_state.get("proposal")
        if isinstance(proposal, MealOptionsProposal):
            options_env = create_meal_options_envelope(
                proposal=proposal,
                assistant_message=final_state.get("assistant_message", ""),
                confidence=final_state.get("confidence", 1.0),
                warnings=final_state.get("warnings", []),
                errors=final_state.get("errors", []),
                request_id=final_state.get("request_id"),
                workflow_id=final_state.get("workflow_id"),
                conversation_id=final_state.get("conversation_id"),
            )
            options_env.metadata["follow_up_suggestions"] = final_state.get("meal_follow_ups") or []
            return options_env
        if isinstance(proposal, MealProposal):
            meal_env = create_meal_proposal_envelope(
                proposal=proposal,
                assistant_message=final_state.get("assistant_message", ""),
                confidence=final_state.get("confidence", 0.9),
                warnings=final_state.get("warnings", []),
                errors=final_state.get("errors", []),
                request_id=final_state.get("request_id"),
                workflow_id=final_state.get("workflow_id"),
                conversation_id=final_state.get("conversation_id"),
            )
            meal_env.metadata["follow_up_suggestions"] = final_state.get("meal_follow_ups") or []
            return meal_env
        # Model-unavailable / unknown-option-id paths degrade intent to
        # general_chat before returning (see meal.nodes), so this is
        # defensive only -- mirrors the RECIPE_CARD fallback above.
        return create_general_chat_envelope(
            assistant_message=final_state.get("assistant_message", "I'm here to help!"),
            intent=Intent.GENERAL_CHAT,
            request_id=final_state.get("request_id"),
            workflow_id=final_state.get("workflow_id"),
            conversation_id=final_state.get("conversation_id"),
        )

    else:  # general_chat, cooking_help, recipe_brainstorm — all return plain text envelope
        envelope = create_general_chat_envelope(
            assistant_message=final_state.get("assistant_message", "I'm here to help!"),
            intent=Intent(intent),
            request_id=final_state.get("request_id"),
            workflow_id=final_state.get("workflow_id"),
            conversation_id=final_state.get("conversation_id"),
        )
        envelope.suggested_mode = final_state.get("suggested_mode")
        envelope.suggested_action = final_state.get("suggested_action")
        envelope.metadata["brainstorm_ideas"] = final_state.get("brainstorm_ideas", [])
        envelope.metadata["allergies_unchecked"] = bool(final_state.get("allergies_unchecked"))
        envelope.metadata["diet_unchecked"] = bool(final_state.get("diet_unchecked"))
        envelope.metadata["saved_recipe_matches"] = final_state.get("saved_recipe_matches", [])
        envelope.metadata["saved_meal_matches"] = final_state.get("saved_meal_matches", [])
        # Confirm band (#416 Q5) — surface the CONFIRM_CHOICE decision + options.
        if final_state.get("next_action") == NextAction.CONFIRM_CHOICE.value:
            envelope.next_action = NextAction.CONFIRM_CHOICE
            envelope.requires_review = True
            envelope.metadata["confirm_options"] = final_state.get("confirm_options", [])
        return envelope


# =============================================================================
# Streaming API
# =============================================================================


def _build_envelope_from_state(
    final_state: dict[str, Any],
    message: str,
    conversation_id: str | None,
) -> "ProposalEnvelope[Any]":
    """Build the appropriate ProposalEnvelope from final workflow state."""
    intent = final_state.get("intent", Intent.GENERAL_CHAT.value)

    if intent == Intent.PANTRY_UPDATE.value:
        proposal = final_state.get("proposal")
        if proposal is None:
            proposal = PantryProposal(actions=[], source_text=message)
        envelope: ProposalEnvelope[Any] = create_pantry_envelope(
            proposal=proposal,
            confidence=final_state.get("confidence", 0.0),
            field_confidences=final_state.get("field_confidences", {}),
            warnings=final_state.get("warnings", []),
            errors=final_state.get("errors", []),
            assistant_message=final_state.get("assistant_message", ""),
            next_action=NextAction(final_state.get("next_action", NextAction.NONE.value)),
            request_id=final_state.get("request_id"),
            workflow_id=final_state.get("workflow_id"),
            conversation_id=final_state.get("conversation_id"),
            clarifying_questions=final_state.get("clarifying_questions", []),
            per_item_confidences=final_state.get("per_item_confidences", []),
        )
        envelope.metadata["clarification_suggestions"] = final_state.get(
            "clarification_suggestions", []
        )
    elif intent == Intent.RECEIPT_INGEST.value:
        envelope = create_handoff_envelope(
            handoff_kind=HandoffKind.RECEIPT,
            assistant_message=final_state.get("assistant_message", ""),
            next_action=NextAction.REQUEST_RECEIPT_IMAGE,
            instructions="Upload a photo of your receipt or paste the text.",
            required_inputs=["receipt_image"],
            optional_inputs=["store_name", "purchase_date"],
            request_id=final_state.get("request_id"),
            workflow_id=final_state.get("workflow_id"),
            conversation_id=final_state.get("conversation_id"),
        )
    elif intent == Intent.PRODUCT_INGEST.value:
        envelope = create_handoff_envelope(
            handoff_kind=HandoffKind.PRODUCT,
            assistant_message=final_state.get("assistant_message", ""),
            next_action=NextAction.REQUEST_PRODUCT_BARCODE,
            instructions="Scan the product barcode or take a photo.",
            required_inputs=["barcode"],
            optional_inputs=["product_photo", "description"],
            request_id=final_state.get("request_id"),
            workflow_id=final_state.get("workflow_id"),
            conversation_id=final_state.get("conversation_id"),
        )
    elif intent == Intent.RECIPE_INGEST.value:
        proposal = final_state.get("proposal")
        if isinstance(proposal, RecipeCardProposal):
            envelope = create_recipe_envelope(
                proposal=proposal,
                confidence=final_state.get("confidence", 0.9),
                field_confidences=final_state.get("field_confidences", {}),
                warnings=final_state.get("warnings", []),
                errors=final_state.get("errors", []),
                assistant_message=final_state.get("assistant_message", ""),
                request_id=final_state.get("request_id"),
                workflow_id=final_state.get("workflow_id"),
            )
        else:
            envelope = create_handoff_envelope(
                handoff_kind=HandoffKind.RECIPE,
                assistant_message=final_state.get("assistant_message", ""),
                next_action=NextAction.REQUEST_RECIPE_TEXT,
                instructions="Share the recipe URL or paste the recipe text.",
                required_inputs=["recipe_url", "recipe_text"],
                optional_inputs=["title"],
                request_id=final_state.get("request_id"),
                workflow_id=final_state.get("workflow_id"),
                conversation_id=final_state.get("conversation_id"),
            )
    elif intent == Intent.RECIPE_CARD.value:
        proposal = final_state.get("proposal")
        if isinstance(proposal, RecipeCardProposal):
            env: ProposalEnvelope[Any] = create_recipe_envelope(
                proposal=proposal,
                confidence=final_state.get("confidence", 0.5),
                field_confidences=final_state.get("field_confidences", {}),
                warnings=final_state.get("warnings", []),
                errors=final_state.get("errors", []),
                assistant_message=final_state.get("assistant_message", ""),
                request_id=final_state.get("request_id"),
                workflow_id=final_state.get("workflow_id"),
            )
            env.metadata["ingredient_availability"] = final_state.get(
                "ingredient_availability", []
            )
            env.suggested_mode = final_state.get("suggested_mode")
            return env
        envelope_fallback: ProposalEnvelope[Any] = create_general_chat_envelope(
            assistant_message=final_state.get("assistant_message", "I'm here to help!"),
            intent=Intent.GENERAL_CHAT,
            request_id=final_state.get("request_id"),
            workflow_id=final_state.get("workflow_id"),
            conversation_id=final_state.get("conversation_id"),
        )
        envelope_fallback.suggested_mode = final_state.get("suggested_mode")
        return envelope_fallback
    elif intent == Intent.MEAL_PLAN.value:
        proposal = final_state.get("proposal")
        if isinstance(proposal, MealOptionsProposal):
            meal_options_env: ProposalEnvelope[Any] = create_meal_options_envelope(
                proposal=proposal,
                assistant_message=final_state.get("assistant_message", ""),
                confidence=final_state.get("confidence", 1.0),
                warnings=final_state.get("warnings", []),
                errors=final_state.get("errors", []),
                request_id=final_state.get("request_id"),
                workflow_id=final_state.get("workflow_id"),
                conversation_id=final_state.get("conversation_id"),
            )
            meal_options_env.metadata["follow_up_suggestions"] = (
                final_state.get("meal_follow_ups") or []
            )
            return meal_options_env
        if isinstance(proposal, MealProposal):
            meal_env: ProposalEnvelope[Any] = create_meal_proposal_envelope(
                proposal=proposal,
                assistant_message=final_state.get("assistant_message", ""),
                confidence=final_state.get("confidence", 0.9),
                warnings=final_state.get("warnings", []),
                errors=final_state.get("errors", []),
                request_id=final_state.get("request_id"),
                workflow_id=final_state.get("workflow_id"),
                conversation_id=final_state.get("conversation_id"),
            )
            meal_env.metadata["follow_up_suggestions"] = final_state.get("meal_follow_ups") or []
            return meal_env
        # Model-unavailable / unknown-option-id paths degrade intent to
        # general_chat before returning (see meal.nodes), so this is
        # defensive only -- mirrors the RECIPE_CARD fallback above.
        meal_fallback: ProposalEnvelope[Any] = create_general_chat_envelope(
            assistant_message=final_state.get("assistant_message", "I'm here to help!"),
            intent=Intent.GENERAL_CHAT,
            request_id=final_state.get("request_id"),
            workflow_id=final_state.get("workflow_id"),
            conversation_id=final_state.get("conversation_id"),
        )
        meal_fallback.suggested_mode = final_state.get("suggested_mode")
        return meal_fallback
    else:
        envelope = create_general_chat_envelope(
            assistant_message=final_state.get("assistant_message", "I'm here to help!"),
            intent=Intent(intent),
            request_id=final_state.get("request_id"),
            workflow_id=final_state.get("workflow_id"),
            conversation_id=final_state.get("conversation_id"),
        )

    envelope.suggested_mode = final_state.get("suggested_mode")
    if intent in (
        Intent.GENERAL_CHAT.value,
        Intent.COOKING_HELP.value,
        Intent.RECIPE_BRAINSTORM.value,
    ):
        envelope.metadata["brainstorm_ideas"] = final_state.get("brainstorm_ideas", [])
        envelope.metadata["allergies_unchecked"] = bool(final_state.get("allergies_unchecked"))
        envelope.metadata["diet_unchecked"] = bool(final_state.get("diet_unchecked"))
    if intent == Intent.SAVED_RECIPE_LOOKUP.value:
        envelope.metadata["saved_recipe_matches"] = final_state.get("saved_recipe_matches", [])
        envelope.metadata["saved_meal_matches"] = final_state.get("saved_meal_matches", [])

    # Confirm band (#416 Q5): carry the CONFIRM_CHOICE next_action + the two
    # one-tap options into the envelope so the frontend can render the buttons.
    # create_general_chat_envelope hardcodes next_action=NONE / requires_review
    # =False, so override them here for the confirm turn.
    if final_state.get("next_action") == NextAction.CONFIRM_CHOICE.value:
        envelope.next_action = NextAction.CONFIRM_CHOICE
        envelope.requires_review = True
        envelope.metadata["confirm_options"] = final_state.get("confirm_options", [])
    # An AI-failure reply is canned text, not an answer: tag it so the client
    # doesn't offer follow-ups that would only fail the same way (#732).
    if "ai_failure_configured" in final_state:
        envelope.metadata["ai_error_kind"] = ai_error_kind_for_failure(
            final_state.get("ai_failure_kind"), final_state["ai_failure_configured"]
        )
    return envelope


# Intents whose reply is plain prose with nothing tappable under it. Every
# other reply already carries its own actions (idea cards, recipe card,
# pantry proposal), so it gets no follow-up chips and no extra model call.
_FOLLOW_UP_INTENTS = frozenset({Intent.GENERAL_CHAT.value, Intent.COOKING_HELP.value})


def _wants_follow_ups(envelope: Any) -> bool:
    """True when a reply should get context-aware follow-up chips (issue #498)."""
    intent = getattr(envelope.intent, "value", envelope.intent)
    return (
        intent in _FOLLOW_UP_INTENTS
        and envelope.proposal is None
        and envelope.next_action == NextAction.NONE
        and bool((envelope.assistant_message or "").strip())
    )


async def _envelope_then_follow_ups(
    envelope: Any,
    message: str,
    ai_manager: Any | None = None,
    *,
    allowed: bool = True,
    reply_text: str | None = None,
) -> AsyncIterator[str]:
    """Yield the envelope, then (when wanted) the follow-up chips as their own event.

    The envelope goes out first so the client can settle the turn and unlock
    its input the moment the reply is done; the chip suggestions follow as a
    separate ``follow_ups`` event. ``metadata.follow_ups_pending`` tells the
    client whether to wait for one. This is the only place the follow-up
    pass runs, so a turn costs at most one extra model call.

    ``allowed=False`` skips the pass outright: a caller that renders no chips,
    or a reply that is the streaming error fallback. ``reply_text`` is what the
    chips are derived from, when it isn't the whole envelope message.
    """
    import json as _json

    wants = allowed and _wants_follow_ups(envelope)
    envelope.metadata["follow_ups_pending"] = wants
    yield _json.dumps({"type": "envelope", "data": envelope.model_dump(mode="json")})
    if not wants:
        return
    suggestions = await suggest_follow_ups(
        ai_manager or get_ai_manager(),
        message,
        envelope.assistant_message if reply_text is None else reply_text,
    )
    yield _json.dumps({"type": "follow_ups", "data": {"suggestions": suggestions}})


def merge_follow_ups_into_envelope(envelope_data: dict[str, Any], data: dict[str, Any]) -> None:
    """Fold a ``follow_ups`` event into an already-received envelope dict.

    The chat route persists the envelope after the stream ends; this keeps
    the saved metadata in step with what the client showed.
    """
    raw = data.get("suggestions")
    suggestions = [s for s in raw if isinstance(s, str)] if isinstance(raw, list) else []
    metadata = envelope_data.setdefault("metadata", {})
    metadata["follow_up_suggestions"] = suggestions
    metadata["follow_ups_pending"] = False


async def run_chat_workflow_streaming(
    message: str,
    conversation_id: str | None = None,
    mode: str = "text",
    pantry_snapshot: list[dict[str, Any]] | None = None,
    history: list[dict[str, Any]] | None = None,
    user_id: str | None = None,
    context: dict[str, Any] | None = None,
    forced_intent: str | None = None,
    forced_intent_source: str | None = None,
    follow_up_chips: bool = True,
) -> AsyncIterator[str]:
    """
    Streaming variant of run_chat_workflow.

    For streamable intents (general_chat, cooking_help): streams tokens then
    yields a final envelope JSON.  For all other intents: runs the full
    LangGraph workflow and yields the envelope as a single chunk.

    Yields JSON-encoded strings, each representing an SSE event payload:
      {"type": "token", "content": "..."}
      {"type": "done"}
      {"type": "envelope", "data": {...}}
    """
    import json as _json

    # Post-classification graph: resumes at `dispatch`, so classify_intent is not
    # rerun on the graph path (#416 #2). We classify once, manually, below and
    # feed the resulting state straight in.
    dispatch_graph = get_chat_dispatch_graph()

    initial_state: WorkflowState = {
        "request_id": str(uuid4()),
        "workflow_id": str(uuid4()),
        "conversation_id": conversation_id,
        "user_id": user_id,
        "input_text": workflow_input_text(message, forced_intent, forced_intent_source),
        "input_type": "chat",
        "input_mode": mode,
        "pantry_snapshot": pantry_snapshot,
        "conversation_history": history or [],
        "context": context,
        "forced_intent": forced_intent,
        "warnings": [],
        "errors": [],
    }
    init_state = initialize_state(initial_state)
    session_state = await load_session(init_state)
    classified_state = await classify_intent(session_state)
    intent = classified_state.get("intent", Intent.GENERAL_CHAT.value)
    input_mode = mode  # alias used below

    logger.info(
        f"Stream: intent={intent}, confidence={classified_state.get('intent_confidence')}, "
        f"reasoning={classified_state.get('intent_reasoning')}, mode={input_mode}"
    )
    logger.debug(
        f"Stream context: session_mode={classified_state.get('session_mode')}, "
        f"message='{message[:80]}'"
    )

    # Only stream for free-text intents.
    # RECIPE_BRAINSTORM must NOT be streamed — it needs the full pipeline
    # (constraint extraction → pantry scoring → brainstorm generation)
    # to produce structured brainstorm_ideas and transition to RECIPE_EXPLORING.
    streamable_intents = {
        Intent.GENERAL_CHAT.value,
        Intent.COOKING_HELP.value,
    }
    if intent == Intent.COOKING_HELP.value and input_mode == "recipe":
        intent = Intent.RECIPE_GENERATION.value
        logger.info("Recipe mode: routing cooking_help through grounded recipe generation")
        # Resume the graph from the already-classified state with the recipe-mode
        # override applied; dispatch reads this intent and routes to generation.
        # No re-classification, so the streamed decision and enveloped decision
        # cannot diverge (#416 #2). next_action is cleared so a stale CONFIRM_CHOICE
        # cannot short-circuit the forced generation path.
        dispatch_state: WorkflowState = {
            **classified_state,
            "intent": intent,
            "next_action": NextAction.NONE.value,
        }
        final_state = await dispatch_graph.ainvoke(dispatch_state)
        env = _build_envelope_from_state(final_state, message, conversation_id)
        async for chunk in _envelope_then_follow_ups(env, message, allowed=follow_up_chips):
            yield chunk
        return

    if intent not in streamable_intents or routes_to_diet_change(classified_state):
        # A diet-change turn (#687) is not streamed: its reply is built from what the
        # extraction applied, so it resumes the graph like any non-streamable turn.
        # Non-streamable (incl. the confirm band and forced_intent results): resume
        # the graph from the classified state — never re-invoke from raw
        # initial_state, which would recompute classify_intent and discard the
        # confirm/forced-intent decision (#416 #2).
        final_state = await dispatch_graph.ainvoke(classified_state)
        env = _build_envelope_from_state(final_state, message, conversation_id)
        async for chunk in _envelope_then_follow_ups(env, message, allowed=follow_up_chips):
            yield chunk
        return

    # ── Streamable intent: build prompt and stream tokens ──
    ai_manager = get_ai_manager()

    # Build the same prompt the node functions would use
    pantry_context = ""
    try:
        repo = await get_repository()
        # Expired / zero-quantity rows are not stock (#443); see
        # chat/nodes.py::_fetch_pantry_context, which this block mirrors.
        items = filter_usable_pantry_items(
            await repo.get_all_pantry_items(classified_state.get("user_id", ""))
        )
        if items:
            if intent == Intent.COOKING_HELP.value:
                expiring = [
                    it for it in items
                    if it.expiry_date
                    and is_expiring_urgently((it.expiry_date - date.today()).days)
                ]
                pantry_lines = [f"- {it.name} ({it.quantity} {it.unit})" for it in items]
                pantry_context = (
                    f"\n\nThe user's pantry currently has {len(items)} items:\n"
                    + "\n".join(pantry_lines[:30])
                )
                if len(items) > 30:
                    pantry_context += f"\n... and {len(items) - 30} more items"
                if expiring:
                    exp_names = ", ".join(it.name for it in expiring)
                    pantry_context += f"\n\nEXPIRING SOON (use first!): {exp_names}"
            else:
                names = [it.name for it in items[:20]]
                pantry_context = (
                    f"\n\nThe user has {len(items)} pantry items"
                    f" including: {', '.join(names)}."
                )
    except Exception:
        pass  # non-critical

    mode_prefix = get_mode_prefix(classified_state)
    history_context = format_history_context(classified_state)
    # Cook handoff — empty string unless a recipe is pinned for this conversation.
    recipe_context = format_cooking_recipe_context(classified_state)
    # Saved allergies, diet and dislikes; never raises.
    dietary_context = await format_dietary_context(classified_state)

    if intent == Intent.COOKING_HELP.value:
        system = (
            "You are Bubbly, a friendly cooking assistant for BubblyChef, "
            "a pantry-aware recipe app.\n\n"
            "Help the user with:\n"
            "- Cooking techniques and how-to questions\n"
            "- Meal ideas and recipe suggestions based on what they have\n"
            "- Ingredient substitutions\n"
            "- Food storage tips\n"
            "- General culinary advice\n\n"
            "When suggesting meals or recipes, prioritize ingredients the user "
            "already has in their pantry (listed below). If items are expiring soon, "
            "suggest ways to use them first.\n\n"
            "Keep responses friendly, concise, and practical."
        )
        user_prompt = f"\n\nUser: {message}\n\nRespond helpfully and concisely."
    else:
        system = GENERAL_CHAT_SYSTEM_PROMPT
        user_prompt = GENERAL_CHAT_USER_PROMPT.format(text=message)

    prompt = (
        mode_prefix
        + system
        + pantry_context
        + dietary_context
        + recipe_context
        + "\n\n"
        + history_context
        + user_prompt
    )

    # Stream tokens
    collected_text = ""
    # Set when the reply below is a canned failure message rather than an
    # answer: there's nothing to suggest follow-ups for (issue #498).
    stream_failed = False
    # What kind of AI failure the canned reply stands for (#732); None = a real answer.
    ai_error_kind: str | None = None

    try:
        async for token in ai_manager.stream_complete(prompt=prompt, temperature=0.7):
            collected_text += token
            yield _json.dumps({"type": "token", "content": token})
    except NoProviderAvailableError as e:
        stream_failed = True
        ai_error_kind = ai_error_kind_for_failure(e.kind, e.configured)
        collected_text = user_message_for_failure(e.kind, e.configured)
        yield _json.dumps({"type": "token", "content": collected_text})
    except Exception as e:
        logger.error(f"Streaming error: {e}")
        stream_failed = True
        ai_error_kind = "unknown"
        collected_text = "Sorry, I ran into an error. Please try again."
        yield _json.dumps({"type": "token", "content": collected_text})

    # The model's own words. An unreadable profile adds the app's sentence to the
    # reply the user sees and keeps; chips and detection read this instead.
    model_text = collected_text
    if not stream_failed:
        collected_text = with_unchecked_notice(model_text, dietary_context)
        if added := collected_text[len(model_text):]:
            yield _json.dumps({"type": "token", "content": added})

    # Detect mode suggestion from the model's text
    suggested_mode = detect_mode_suggestion(model_text, mode)

    # Update session state after streaming
    stream_final_state = WorkflowState(
        **{
            **classified_state,
            "intent": intent,
            "assistant_message": collected_text,
        }
    )
    await update_session_node(stream_final_state)
    logger.debug(
        f"Stream session updated: intent={intent}, "
        f"response_length={len(collected_text)}"
    )

    # Stream-path amendment detection (issue #654 PR B, B1; widened by #489). A
    # cooking_help turn is checked when the cook is pinned by a readable
    # request-context pin (a full `cooking_recipe` dict, the meal overlay) OR by
    # the session snapshot of a COOKING session (the chat page sends its cook
    # context once, on the first message, so every later turn, and the amended
    # list a confirmed amendment writes back, lives only on the snapshot). Never
    # for an id-only pin, never for a snapshot left by RECIPE_EXPLORING (a
    # suggestion the user isn't cooking), and never after a stream failure.
    # `_detect_amendment` returns None without a model call when the pin has no
    # ingredients, and re-raises provider errors (it only catches ValueError/
    # TypeError/ValidationError itself), so this is wrapped to never break the
    # stream.
    proposal: RecipeAmendmentProposal | None = None
    if (
        intent == Intent.COOKING_HELP.value
        and not stream_failed
        and (
            _request_cook_pin(classified_state.get("context")) is not None
            or classified_state.get("session_mode") == SessionMode.COOKING.value
        )
    ):
        try:
            amendment = await _detect_amendment(stream_final_state, ai_manager, model_text)
            proposal = _build_amendment_proposal(stream_final_state, amendment)
        except Exception as e:  # _detect_amendment re-raises provider errors; never break the stream
            logger.warning(f"Stream amendment detection failed (prose only): {e}")
            proposal = None

    # Build final envelope
    envelope: ProposalEnvelope[RecipeAmendmentProposal] | ProposalEnvelope[None]
    if proposal is not None:
        envelope = create_cooking_help_envelope(
            collected_text,
            proposal,
            classified_state.get("request_id"),
            classified_state.get("workflow_id"),
            conversation_id,
        )
    else:
        envelope = create_general_chat_envelope(
            assistant_message=collected_text,
            intent=Intent(intent) if intent in (
                Intent.GENERAL_CHAT.value, Intent.COOKING_HELP.value, Intent.RECIPE_BRAINSTORM.value
            ) else Intent.GENERAL_CHAT,
            request_id=classified_state.get("request_id"),
            workflow_id=classified_state.get("workflow_id"),
            conversation_id=conversation_id,
        )
    envelope.suggested_mode = suggested_mode
    if ai_error_kind is not None:
        envelope.metadata["ai_error_kind"] = ai_error_kind

    yield _json.dumps({"type": "done"})

    async for chunk in _envelope_then_follow_ups(
        envelope,
        message,
        ai_manager,
        allowed=follow_up_chips and not stream_failed,
        reply_text=model_text,
    ):
        yield chunk
