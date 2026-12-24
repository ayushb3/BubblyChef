"""Request and response for /v1/taste, the "Bubbles thinks you like..." list."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from bubbly_chef.domain.taste import TraitKind


class TasteTrait(BaseModel):
    """One readable thing Bubbles has inferred, or one the user removed."""

    kind: TraitKind
    key: str = Field(description="Stable id within its kind; send it back to edit")
    label: str
    recipe_count: int = Field(default=0, description="Saved recipes that carry it")
    boosted: bool = False


class TasteResponse(BaseModel):
    """The taste profile as the user sees and edits it."""

    state: Literal["ok", "learning"] = Field(
        description="'learning' when there is not enough to show yet"
    )
    likes: list[TasteTrait] = Field(default_factory=list)
    removed: list[TasteTrait] = Field(default_factory=list)


class TasteOverrideRequest(BaseModel):
    """Boost a trait, remove it, or clear an earlier edit."""

    model_config = ConfigDict(extra="forbid")

    kind: TraitKind
    key: str = Field(min_length=1, max_length=80)
    action: Literal["boost", "remove", "clear"]
