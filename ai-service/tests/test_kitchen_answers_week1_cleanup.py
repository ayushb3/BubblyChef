"""Kitchen Answers PRD, week-1 cleanup.

* The one expiry rule (`domain/expiry_priority.py`): every "is this expiring?" check
  goes through `expiry_band`, so the bands are pinned here once.
* Product-description parsing goes through AIManager (Gemini, then Ollama) instead of
  calling Ollama directly.
"""

from datetime import date, timedelta
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from bubbly_chef.ai.manager import NoProviderAvailableError
from bubbly_chef.domain.expiry_priority import (
    EXPIRY_SOON_DAYS,
    EXPIRY_URGENT_DAYS,
    expiry_band,
    is_expiring_urgently,
    is_expiring_within_soon_window,
)
from bubbly_chef.models.pantry import PantryItem
from bubbly_chef.workflows.product_ingest import parse_description_llm
from bubbly_chef.workflows.shared_state import LLMParsedItem


@pytest.mark.parametrize(
    ("days", "band"),
    [
        (None, None),
        (-30, "expired"),
        (-1, "expired"),
        (0, "urgent"),
        (EXPIRY_URGENT_DAYS, "urgent"),
        (EXPIRY_URGENT_DAYS + 1, "soon"),
        (EXPIRY_SOON_DAYS, "soon"),
        (EXPIRY_SOON_DAYS + 1, None),
    ],
)
def test_expiry_band(days: int | None, band: str | None) -> None:
    assert expiry_band(days) == band


def test_expiry_band_overrides_for_dashboard_settings() -> None:
    assert expiry_band(4, urgent_days=5, soon_days=10) == "urgent"
    assert expiry_band(9, urgent_days=5, soon_days=10) == "soon"


def test_expired_food_is_never_urgent_or_soon() -> None:
    assert not is_expiring_urgently(-2)
    assert not is_expiring_within_soon_window(-2)
    assert is_expiring_within_soon_window(EXPIRY_SOON_DAYS)


def test_pantry_item_is_expiring_soon_uses_the_shared_rule() -> None:
    def item(days: int) -> PantryItem:
        return PantryItem(name="spinach", expiry_date=date.today() + timedelta(days=days))

    assert item(EXPIRY_URGENT_DAYS).is_expiring_soon
    assert not item(EXPIRY_URGENT_DAYS + 1).is_expiring_soon
    assert not item(-1).is_expiring_soon


def _manager(complete: AsyncMock) -> MagicMock:
    manager = MagicMock()
    manager.complete = complete
    return manager


async def test_product_description_parses_through_ai_manager() -> None:
    complete = AsyncMock(
        return_value=LLMParsedItem(name="Greek yogurt", quantity=2, unit="cup")
    )
    with patch(
        "bubbly_chef.workflows.product_ingest.get_ai_manager", return_value=_manager(complete)
    ):
        state = await parse_description_llm({"description": "2 cups greek yogurt"})  # type: ignore[typeddict-item]

    complete.assert_awaited_once()
    assert complete.await_args is not None
    assert complete.await_args.kwargs["response_schema"] is LLMParsedItem
    assert "2 cups greek yogurt" in complete.await_args.kwargs["prompt"]
    assert state["parsed_items"][0]["name"] == "Greek yogurt"
    assert state["confidence"] == 0.7


async def test_product_description_no_provider_is_a_parse_error_not_a_crash() -> None:
    complete = AsyncMock(side_effect=NoProviderAvailableError("all providers failed"))
    with patch(
        "bubbly_chef.workflows.product_ingest.get_ai_manager", return_value=_manager(complete)
    ):
        state = await parse_description_llm({"description": "mystery jar"})  # type: ignore[typeddict-item]

    assert state["parsed_items"] == []
    assert state["confidence"] == 0.0
    assert state["errors"]
