"""Which meal window a local clock time falls in, for the home answer card.

Kitchen Answers PRD (2026-12-01), decision 1: breakfast 05:00-10:30, lunch
10:30-15:00, dinner 15:00-21:30, late snack from 21:30 until breakfast. The
start times come from `Settings` so they can be tuned without a deploy.

This is a separate rule from `domain/mealtime.py` on purpose. That module
buckets by whole hours to match a stored `meal_type` tag for the old dashboard
card; this one is the PRD's window for the new card's headline, cache key and
meal-type filter. Both answer "what meal is it", so when the dashboard card is
retired its rule should go too, leaving this one.

Pure: no I/O.
"""

from __future__ import annotations

from datetime import date, datetime, time, timedelta
from typing import Literal

MealWindow = Literal["breakfast", "lunch", "dinner", "late_snack"]

# The stored `recipes.meal_type` tags a window accepts. A recipe with no tag
# fits every window (most saved and imported recipes carry none, #408); a
# tagged one shows only where its tag is listed. Lunch and dinner accept each
# other because people cook the same dishes for both; breakfast and the late
# snack are the windows where "breakfast at midnight" would be wrong.
WINDOW_MEAL_TYPES: dict[MealWindow, frozenset[str]] = {
    "breakfast": frozenset({"breakfast", "brunch"}),
    "lunch": frozenset({"lunch", "brunch", "dinner"}),
    "dinner": frozenset({"dinner", "lunch"}),
    "late_snack": frozenset({"snack", "late-night snack", "late snack", "dessert"}),
}


def parse_hhmm(value: str) -> time:
    """`"05:00"` -> `time(5, 0)`. Raises ValueError on anything else."""
    hours, _, minutes = value.strip().partition(":")
    return time(int(hours), int(minutes or 0))


def meal_window_at(
    local_now: datetime,
    *,
    breakfast_start: time,
    lunch_start: time,
    dinner_start: time,
    late_snack_start: time,
) -> tuple[MealWindow, date]:
    """The window `local_now` falls in, and the date that window started on.

    The late snack runs past midnight, so 01:00 on the 5th is the late snack of
    the 4th: the picks (cached per window and date) don't change at midnight.
    """
    if not breakfast_start < lunch_start < dinner_start < late_snack_start:
        raise ValueError("meal window start times must be in order within one day")
    clock = local_now.time()
    today = local_now.date()
    if clock < breakfast_start:
        return "late_snack", today - timedelta(days=1)
    if clock < lunch_start:
        return "breakfast", today
    if clock < dinner_start:
        return "lunch", today
    if clock < late_snack_start:
        return "dinner", today
    return "late_snack", today


def fits_window(meal_type: object, window: MealWindow) -> bool:
    """Whether a recipe's stored `meal_type` may be suggested in `window`."""
    if not isinstance(meal_type, str) or not meal_type.strip():
        return True
    return meal_type.strip().lower() in WINDOW_MEAL_TYPES[window]
