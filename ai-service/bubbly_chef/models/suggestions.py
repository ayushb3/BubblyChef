"""Response shapes for GET /v1/suggestions, the home answer card (Kitchen Answers PRD).

See `docs/plans/2026-12-03-kitchen-answers-endpoints-api.md` for the contract the
home card builds on.
"""

from __future__ import annotations

from datetime import date, datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field

from bubbly_chef.domain.meal_window import MealWindow

PickKind = Literal["saved", "imported", "generated"]
SuggestionsState = Literal["ok", "few_saved", "empty_pantry"]


class SuggestionPick(BaseModel):
    """One of the card's (up to) three picks."""

    kind: PickKind = Field(
        description=(
            "saved: a recipe the user saved from chat or by hand; imported: a saved "
            "recipe that came from a link or video; generated: a new idea, not saved"
        )
    )
    generated: bool = Field(description="True only for a generated idea; label it as such")
    recipe_id: UUID | None = Field(
        default=None, description="The saved recipe to open; null for a generated idea"
    )
    title: str
    why: str = Field(description='A few words on why it was picked ("uses your spinach")')
    total_time_minutes: int | None = None
    uses: list[str] = Field(
        default_factory=list, description="Pantry items the pick uses, most urgent first"
    )
    missing_count: int | None = Field(
        default=None,
        description="Ingredients with no pantry match (saved picks only)",
    )
    ingredients: list[str] = Field(
        default_factory=list,
        description="A generated idea's ingredient names, to seed generating the full recipe",
    )


class SuggestionsResponse(BaseModel):
    """The home card's picks for the current meal window."""

    state: SuggestionsState = Field(
        description=(
            "ok: at least two saved picks; few_saved: fewer than two saved recipes fit "
            "(the card may nudge an import); empty_pantry: nothing in the pantry, so no "
            "picks — the card should prompt scan or add"
        )
    )
    window: MealWindow
    window_date: date = Field(
        description="The local date the window started (a late snack after midnight "
        "belongs to the day before)"
    )
    variant: int = Field(description="0 for the window's picks; n for the nth 'show me others'")
    use: str | None = Field(
        default=None,
        description="The pantry item the picks were narrowed to (the request's `use`), or null",
    )
    picks: list[SuggestionPick] = Field(default_factory=list)
    generated_at: datetime
    allergies_unchecked: bool = Field(
        default=False, description="The saved allergies could not be read for these picks"
    )


class GeneratedIdea(BaseModel):
    """The structured output of the one generated-pick call."""

    title: str = Field(description="Dish name, at most 6 words")
    why: str = Field(description="At most 6 words on why it suits this pantry")
    ingredients: list[str] = Field(description="Main ingredient names, no quantities")
    total_time_minutes: int | None = None
