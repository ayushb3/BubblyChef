"""Request and response for POST /v1/import, the direct recipe-link import.

The Android share target (and, in week 5, the iOS Shortcut) posts a link here
instead of going through the chat router.
"""

from __future__ import annotations

from urllib.parse import urlparse

from pydantic import BaseModel, ConfigDict, Field, field_validator

from bubbly_chef.domain.source_platform import SourcePlatform
from bubbly_chef.models.recipe import RecipeCard


class ImportRequest(BaseModel):
    """One recipe link to import."""

    model_config = ConfigDict(extra="forbid")

    url: str = Field(
        ..., min_length=1, max_length=2048, description="An http(s) link to a recipe or video"
    )

    @field_validator("url")
    @classmethod
    def _http_link(cls, v: str) -> str:
        v = v.strip()
        parsed = urlparse(v)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise ValueError("url must be an http(s) link")
        return v


class ImportResponse(BaseModel):
    """The extracted recipe, not yet saved, plus where it came from."""

    recipe: RecipeCard
    source_url: str
    source_platform: SourcePlatform
