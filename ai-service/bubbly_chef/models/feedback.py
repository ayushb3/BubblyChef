"""Request and response for POST /v1/feedback, post-cook feedback (Kitchen Answers PRD).

Thumbs up or down plus "would make again", for one recipe or one meal, asked
right after cooking. Week 3's taste profile reads these rows.
"""

from __future__ import annotations

from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, model_validator

Thumb = Literal["up", "down"]


class FeedbackRequest(BaseModel):
    """Feedback on exactly one recipe or one meal, with at least one signal."""

    model_config = ConfigDict(extra="forbid")

    recipe_id: UUID | None = Field(default=None, description="The recipe that was cooked")
    meal_id: UUID | None = Field(default=None, description="The meal that was cooked")
    thumb: Thumb | None = Field(default=None, description="Thumbs up or down")
    would_make_again: bool | None = Field(default=None, description='"Would make again"')

    @model_validator(mode="after")
    def _one_target_and_a_signal(self) -> FeedbackRequest:
        if (self.recipe_id is None) == (self.meal_id is None):
            raise ValueError("give exactly one of recipe_id or meal_id")
        if self.thumb is None and self.would_make_again is None:
            raise ValueError("give a thumb, would_make_again, or both")
        return self


class FeedbackResponse(BaseModel):
    """The stored feedback row."""

    id: UUID
    recipe_id: UUID | None = None
    meal_id: UUID | None = None
    thumb: Thumb | None = None
    would_make_again: bool | None = None
    created_at: datetime
