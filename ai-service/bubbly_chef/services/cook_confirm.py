"""Confirm a single-recipe cook exactly once (#966).

A lost reply makes the app send the same confirm again. The first request writes down
what it is about to do (every pantry row's amount afterwards) in the operation ledger,
and only then does it. A repeat finds that entry:

- finished: nothing is written, and the first answer is given again;
- being worked on: `CookInProgressError`;
- abandoned half way: the repeat finishes the same plan. Each row change only matches
  the row version it was planned from, so one that already landed cannot land twice,
  and a row someone has changed since is left alone and reported as skipped.
"""

import logging
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime, timedelta
from typing import Any
from uuid import uuid4

from bubbly_chef.models.cook import CookConfirmRequest, CookJournal
from bubbly_chef.repository.operations import operation_id
from bubbly_chef.repository.supabase_repo import SupabaseRepository

logger = logging.getLogger(__name__)

INTENT = "recipe_cook"
# A holder silent for this long is taken to be dead. Same window as a meal cook (#654).
LEASE = timedelta(seconds=30)
_COUNT_ATTEMPTS = 5


class CookInProgressError(Exception):
    """Another request is applying this same cook right now."""


class CookRecipeNotFoundError(Exception):
    """The recipe does not exist for this user."""


async def confirm_recipe_cook(
    repo: SupabaseRepository, user_id: str, request: CookConfirmRequest, cook_ref: str
) -> dict[str, Any]:
    """Apply one cook, or finish or replay it when it was already confirmed."""
    recipe_id = str(request.recipe_id)
    op_id = operation_id(user_id, INTENT, recipe_id, cook_ref)

    operation = await repo.get_operation(user_id, op_id)
    if operation is None:
        if await repo.get_recipe(user_id, recipe_id) is None:
            raise CookRecipeNotFoundError(recipe_id)
        totals: dict[str, float] = {}
        for deduction in request.deductions:
            item_id = str(deduction.pantry_item_id)
            totals[item_id] = totals.get(item_id, 0.0) + deduction.deduct_qty
        plan = await repo.plan_pantry_deductions(user_id, totals)
        now = datetime.now(UTC)
        journal = CookJournal(
            deductions=plan.deductions, changes=plan.changes, cooked_at=now, leased_at=now
        )
        lease = str(uuid4())
        if not await repo.create_operation(
            user_id,
            op_id,
            INTENT,
            lease,
            {"recipe_id": recipe_id, "cook_ref": cook_ref},
            journal.model_dump(mode="json"),
        ):
            raise CookInProgressError(cook_ref)
        await _apply(repo, user_id, recipe_id, op_id, lease, journal)
        return _response(journal, already_confirmed=False)

    journal = CookJournal.model_validate(operation.journal)
    if journal.status == "applied":
        return _response(journal, already_confirmed=True)
    if journal.leased_at is not None and datetime.now(UTC) - journal.leased_at < LEASE:
        raise CookInProgressError(cook_ref)

    logger.info(f"Finishing an interrupted cook: user={user_id}, recipe={recipe_id}")
    lease = str(uuid4())
    journal.leased_at = datetime.now(UTC)
    if not await repo.save_operation(
        user_id, op_id, operation.lease, journal.model_dump(mode="json"), new_lease=lease
    ):
        raise CookInProgressError(cook_ref)
    await _apply(repo, user_id, recipe_id, op_id, lease, journal)
    return _response(journal, already_confirmed=True)


async def _apply(
    repo: SupabaseRepository,
    user_id: str,
    recipe_id: str,
    op_id: str,
    lease: str,
    journal: CookJournal,
) -> None:
    """Do whatever the journal says is still to do, recording each step."""

    async def save() -> None:
        journal.leased_at = datetime.now(UTC)
        if not await repo.save_operation(
            user_id, op_id, lease, journal.model_dump(mode="json")
        ):
            raise CookInProgressError(op_id)

    try:
        for change in journal.changes:
            if change.outcome is None:
                change.outcome = await repo.apply_planned_change(user_id, change)
                await save()
        await _count_cook(repo, user_id, recipe_id, journal, save)
        journal.status = "applied"
        await save()
    except CookInProgressError:
        raise
    except Exception:
        # Let the next attempt take over at once instead of waiting the lease out.
        journal.status = "claimed"
        journal.leased_at = None
        try:
            await repo.save_operation(user_id, op_id, lease, journal.model_dump(mode="json"))
        except Exception as release_error:
            logger.warning(f"Could not release cook {op_id}: {release_error}")
        raise


async def _count_cook(
    repo: SupabaseRepository,
    user_id: str,
    recipe_id: str,
    journal: CookJournal,
    save: Callable[[], Awaitable[None]],
) -> None:
    """Add this cook to the recipe's count once. A deleted recipe has nothing to count."""
    # Set by an attempt that stopped at or after the write below.
    earlier_attempt = journal.times_cooked_before
    for _ in range(_COUNT_ATTEMPTS):
        current = await repo.get_recipe_cook_count(user_id, recipe_id)
        if current is None:
            return
        times_cooked, last_cooked_at = current
        if last_cooked_at == journal.cooked_at:
            return
        if earlier_attempt is not None and times_cooked != earlier_attempt:
            # Another cook was counted since. Ours went out the moment
            # `times_cooked_before` was saved, so it is the one before it.
            return
        earlier_attempt = None
        journal.times_cooked_before = times_cooked
        await save()
        if await repo.count_recipe_cook(user_id, recipe_id, times_cooked, journal.cooked_at):
            return
    raise RuntimeError(f"times_cooked kept changing for recipe {recipe_id}")


def _response(journal: CookJournal, *, already_confirmed: bool) -> dict[str, Any]:
    untouched = {c.pantry_item_id for c in journal.changes if c.outcome != "done"}
    named = [d.pantry_item_id for d in journal.deductions]
    deducted = [
        d for d in journal.deductions if not d.refused and d.pantry_item_id not in untouched
    ]
    done = {d.pantry_item_id for d in deducted}
    return {
        "success": True,
        "already_confirmed": already_confirmed,
        "deductions_applied": len(deducted),
        "deductions_requested": len(named),
        # The refused items, then any other lot of the same food that was left alone.
        "deductions_skipped": [i for i in named if i not in done]
        + sorted(untouched - set(named)),
        "deducted": [
            {"pantry_item_id": d.pantry_item_id, "expiry_date": d.expiry_date} for d in deducted
        ],
        "cooked_at": journal.cooked_at.isoformat(),
    }
