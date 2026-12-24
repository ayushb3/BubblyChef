"""Fetch a user's stored dietary preferences (issue #394).

Single call site for the "profile default" half of the recipe/chat dietary
rule: a stored preference stays in force and *combines* with whatever this
message (or, for recipe grounding, an earlier turn in the same session) asks
for — it is never silently dropped just because a turn didn't repeat it. A
stored preference is set aside, for that one reply only, when the message
explicitly asks for an ingredient it forbids (e.g. a meat dish despite a
stored "Vegetarian"). See `workflows/recipe/nodes.py`'s
`_combine_dietary_preferences` for the recipe-grounding implementation of
this rule, and `workflows/chat/nodes.py`'s `format_dietary_context` for the
prompt-text equivalent used in plain chat.

"Nothing saved" and "couldn't be read" are different answers (issue #976): a
missing row, or an empty or malformed column, is `[]`, while a failed read raises.
Callers go through `diet_or_unchecked`, which turns the failure into a flag, so a
suggestion made without the diet can say so.
"""

import logging
from collections.abc import Awaitable
from typing import Any

from bubbly_chef.repository.supabase_repo import get_repository

logger = logging.getLogger(__name__)


async def read_stored_profile(user_id: str) -> dict[str, Any] | None:
    """The user's profile row, or None when there is none. Raises if it can't be read."""
    repo = await get_repository()
    return await repo.get_profile(user_id)


def dietary_preferences_from_profile(profile: dict[str, Any] | None) -> list[str]:
    """`dietary_preferences` on an already-read profile row, or `[]` (no I/O)."""
    prefs = profile.get("dietary_preferences") if profile else None
    if not isinstance(prefs, list):
        return []
    return [str(p) for p in prefs if p]


async def get_stored_dietary_preferences(user_id: str) -> list[str]:
    """Return the user's saved `profiles.dietary_preferences`, or `[]` for none saved.

    Raises if the profile can't be read; call it through `diet_or_unchecked`.
    """
    if not user_id:
        return []
    return dietary_preferences_from_profile(await read_stored_profile(user_id))


async def diet_or_unchecked(read: Awaitable[list[str]]) -> tuple[list[str], bool]:
    """`(diet, unchecked)` from a `get_stored_dietary_preferences` call. Never raises.

    `unchecked` is True only when the read failed: the empty diet then means
    unknown, not none, and what is made without it has to say so (issue #976).
    """
    try:
        return await read, False
    except Exception as e:  # noqa: BLE001 — a profile lookup failure must degrade, not raise
        logger.warning("Could not read the saved diet: %s", e)
        return [], True
