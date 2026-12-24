"""Issue #966: the same cook confirm, sent twice, must change the pantry once.

Every test drives the real routes and the real `SupabaseRepository` over tables that
keep state (`stateful_tables.py`), and asserts on what is in those tables at the end.
"""

from __future__ import annotations

import asyncio
import threading
import uuid
from collections.abc import AsyncGenerator, Callable, Iterator
from contextlib import asynccontextmanager
from datetime import date, timedelta
from typing import Any
from unittest.mock import patch

import httpx
import pytest

from bubbly_chef.api.auth import get_current_user_id
from bubbly_chef.main import create_app
from bubbly_chef.repository.supabase_repo import SupabaseRepository
from tests.stateful_tables import Killed, StatefulTables

ME = str(uuid.UUID(int=1))
SOMEONE_ELSE = str(uuid.UUID(int=2))
RECIPE = str(uuid.UUID(int=10))
SIDE = str(uuid.UUID(int=11))
THEIR_RECIPE = str(uuid.UUID(int=12))
MEAL = str(uuid.UUID(int=20))
EGGS = str(uuid.UUID(int=30))
MILK = str(uuid.UUID(int=31))
MILK_LATER = str(uuid.UUID(int=32))
FLOUR = str(uuid.UUID(int=33))
THEIR_EGGS = str(uuid.UUID(int=34))

SOON = (date.today() + timedelta(days=2)).isoformat()


def _pantry(row_id: str, name: str, qty: float, unit: str, **extra: Any) -> dict[str, Any]:
    return {
        "id": row_id,
        "user_id": ME,
        "name": name,
        "category": "other",
        "location": "fridge",
        "quantity": qty,
        "unit": unit,
        "quantity_base": None,
        "unit_base": None,
        "expiry_date": None,
        **extra,
    }


def _tables() -> StatefulTables:
    return StatefulTables(
        pantry_items=[
            _pantry(
                EGGS, "eggs", 12.0, "item", quantity_base=12.0, unit_base="count", expiry_date=SOON
            ),
            # Two lots of milk: a cook that needs 150 ml empties the first and carries on.
            _pantry(
                MILK, "milk", 100.0, "ml", quantity_base=100.0, unit_base="ml", expiry_date=SOON
            ),
            _pantry(MILK_LATER, "milk", 1000.0, "ml", quantity_base=1000.0, unit_base="ml"),
            # No base amount recorded, like a row from an old client.
            _pantry(FLOUR, "flour", 2.0, "kg"),
            _pantry(
                THEIR_EGGS,
                "eggs",
                12.0,
                "item",
                quantity_base=12.0,
                unit_base="count",
                user_id=SOMEONE_ELSE,
            ),
        ],
        recipes=[
            {
                "id": RECIPE,
                "user_id": ME,
                "title": "Pancakes",
                "times_cooked": 0,
                "last_cooked_at": None,
            },
            {
                "id": SIDE,
                "user_id": ME,
                "title": "Salad",
                "times_cooked": 0,
                "last_cooked_at": None,
            },
            {
                "id": THEIR_RECIPE,
                "user_id": SOMEONE_ELSE,
                "title": "Omelette",
                "times_cooked": 0,
                "last_cooked_at": None,
            },
        ],
        meals=[
            {
                "id": MEAL,
                "user_id": ME,
                "title": "Brunch",
                "times_cooked": 0,
                "last_cook_ref": None,
                "last_cook_status": None,
                "last_cooked_at": None,
            }
        ],
        meal_dishes=[
            {
                "id": "d1",
                "meal_id": MEAL,
                "user_id": ME,
                "role": "main",
                "position": 0,
                "recipe_id": RECIPE,
            }
        ],
    )


DEDUCTIONS = [
    {"pantry_item_id": EGGS, "deduct_qty": 3, "base_unit": "count"},
    {"pantry_item_id": MILK, "deduct_qty": 150, "base_unit": "ml"},
    {"pantry_item_id": FLOUR, "deduct_qty": 500, "base_unit": "g"},
]
BEFORE = {EGGS: 12.0, MILK: 100.0, MILK_LATER: 1000.0, FLOUR: 2.0}
ONCE = {EGGS: 9.0, MILK: 0.0, MILK_LATER: 950.0, FLOUR: 1.5}
TWICE = {EGGS: 6.0, MILK: 0.0, MILK_LATER: 800.0, FLOUR: 1.0}


class Kitchen:
    """The AI service over one set of tables."""

    def __init__(self) -> None:
        self.db = _tables()
        self.repo = SupabaseRepository.__new__(SupabaseRepository)
        self.repo.client = self.db  # type: ignore[assignment]

    def post(self, path: str, body: dict[str, Any], user: str = ME) -> httpx.Response:
        app = create_app()

        @asynccontextmanager
        async def _no_lifespan(_app: Any) -> AsyncGenerator[None, None]:
            yield

        app.router.lifespan_context = _no_lifespan
        app.dependency_overrides[get_current_user_id] = lambda: user

        async def send() -> httpx.Response:
            transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
            async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
                return await client.post(path, json=body)

        return asyncio.run(send())

    def cook(self, ref: str | None = "cook-1", user: str = ME, **body: Any) -> httpx.Response:
        payload = {"recipe_id": RECIPE, "deductions": DEDUCTIONS, **body}
        if ref is not None:
            payload["cook_ref"] = ref
        return self.post("/v1/recipes/cook/confirm", payload, user)

    def cook_meal(self, ref: str, **body: Any) -> httpx.Response:
        payload = {
            "meal_id": MEAL,
            "cook_ref": ref,
            "recipe_ids": [RECIPE],
            "deductions": DEDUCTIONS,
        }
        return self.post("/v1/meals/cook/confirm", {**payload, **body})

    @property
    def pantry(self) -> dict[str, float]:
        return {
            r["id"]: r["quantity"] for r in self.db.tables["pantry_items"] if r["user_id"] == ME
        }

    def times_cooked(self, recipe_id: str = RECIPE) -> int:
        return int(self.db.row("recipes", recipe_id)["times_cooked"])


@pytest.fixture
def kitchen() -> Iterator[Kitchen]:
    k = Kitchen()
    with (
        patch("bubbly_chef.api.routes.recipes_ai.get_repository", return_value=k.repo),
        patch("bubbly_chef.api.routes.meals_ai.get_repository", return_value=k.repo),
    ):
        yield k


def _count_writes(k: Kitchen, act: Callable[[], Any]) -> int:
    seen: list[str] = []
    k.db.on_write = lambda table, op, when: seen.append(table) if when == "before" else None
    act()
    k.db.on_write = None
    return len(seen)


def _at_write(k: Kitchen, n: int, when: str, act: Callable[[], None]) -> None:
    """Run `act` once, just before or just after the n-th write (0-based)."""
    seen = {"before": -1, "after": -1}

    def hook(_table: str, _op: str, now: str) -> None:
        seen[now] += 1
        if now == when and seen[now] == n:
            k.db.on_write = None
            act()

    k.db.on_write = hook


def _raise(error: BaseException) -> Callable[[], None]:
    def act() -> None:
        raise error

    return act


# Writes in one full recipe confirm: ledger, then 4 rows and 4 progress notes, then the
# count, its note before it, and the final "applied".
COOK_WRITES = 12


class TestRecipeCook:
    def test_a_repeat_after_a_lost_reply_changes_nothing_and_succeeds(
        self, kitchen: Kitchen
    ) -> None:
        first = kitchen.cook()
        assert first.status_code == 200
        assert kitchen.pantry == ONCE

        again = kitchen.cook()

        assert again.status_code == 200
        assert again.json()["success"] is True
        assert kitchen.pantry == ONCE
        assert kitchen.times_cooked() == 1

    def test_a_repeat_gives_the_first_answer_even_if_the_sheet_was_rebuilt(
        self, kitchen: Kitchen
    ) -> None:
        """Reopening the sheet matches against the pantry as it is now, so the amounts
        sent the second time can differ. The cook that happened is the first one."""
        first = kitchen.cook().json()
        again = kitchen.cook(deductions=DEDUCTIONS[:1]).json()

        assert kitchen.pantry == ONCE
        same = (
            "deductions_applied",
            "deductions_requested",
            "deductions_skipped",
            "deducted",
            "cooked_at",
        )
        assert {k: again.get(k) for k in same} == {k: first[k] for k in same}
        # What the bubbles are paid on: the rows cooked with, as they were then.
        assert again["deducted"][0] == {"pantry_item_id": EGGS, "expiry_date": SOON}

    def test_a_repeat_succeeds_after_the_recipe_is_deleted(self, kitchen: Kitchen) -> None:
        kitchen.cook()
        kitchen.db.tables["recipes"] = []
        assert kitchen.cook().status_code == 200
        assert kitchen.pantry == ONCE

    def test_a_new_cook_of_the_same_recipe_still_counts(self, kitchen: Kitchen) -> None:
        kitchen.cook("cook-1")
        kitchen.cook("cook-2")
        assert kitchen.pantry == TWICE
        assert kitchen.times_cooked() == 2
        # And a late repeat of the first, behind the second, is still a repeat.
        kitchen.cook("cook-1")
        assert kitchen.pantry == TWICE
        assert kitchen.times_cooked() == 2

    def test_without_a_reference_every_call_applies_as_before(self, kitchen: Kitchen) -> None:
        for _ in range(2):
            assert kitchen.cook(ref=None).status_code == 200
        assert kitchen.pantry == TWICE
        assert kitchen.times_cooked() == 2
        assert kitchen.db.tables["ingestion_logs"] == []

    def test_the_write_count_the_crash_tests_walk(self, kitchen: Kitchen) -> None:
        assert _count_writes(kitchen, kitchen.cook) == COOK_WRITES

    @pytest.mark.parametrize("when", ["before", "after"])
    @pytest.mark.parametrize("n", range(COOK_WRITES))
    def test_stopped_dead_at_any_write_a_retry_finishes_it_once(
        self, kitchen: Kitchen, n: int, when: str
    ) -> None:
        _at_write(kitchen, n, when, _raise(Killed()))
        with pytest.raises(BaseException):  # noqa: B017 - the kill, however it surfaces
            kitchen.cook()

        kitchen.db.pass_time(60)
        retry = kitchen.cook()

        assert retry.status_code == 200
        assert retry.json()["deductions_skipped"] == []
        assert kitchen.pantry == ONCE
        assert kitchen.times_cooked() == 1

    @pytest.mark.parametrize("when", ["before", "after"])
    @pytest.mark.parametrize("n", range(COOK_WRITES))
    def test_a_database_error_at_any_write_a_retry_finishes_it_once(
        self, kitchen: Kitchen, n: int, when: str
    ) -> None:
        """ "after" is the database doing the write and its own reply getting lost."""
        _at_write(kitchen, n, when, _raise(RuntimeError("connection reset")))
        assert kitchen.cook().status_code == 500

        retry = kitchen.cook()
        if retry.status_code == 409:
            # Only when the claim itself is in doubt does it wait the lease out.
            assert n == 0
            kitchen.db.pass_time(60)
            retry = kitchen.cook()

        assert retry.status_code == 200
        assert kitchen.pantry == ONCE
        assert kitchen.times_cooked() == 1

    @pytest.mark.parametrize("n", range(COOK_WRITES))
    def test_a_second_request_arriving_at_any_point_applies_nothing(
        self, kitchen: Kitchen, n: int
    ) -> None:
        second: list[httpx.Response] = []
        _at_write(kitchen, n, "before", lambda: _in_thread(lambda: second.append(kitchen.cook())))
        first = kitchen.cook()

        assert sorted([first.status_code, second[0].status_code]) == [200, 409]
        loser = first if first.status_code == 409 else second[0]
        assert loser.json()["detail"]["error_kind"] == "confirm_in_progress"
        assert kitchen.pantry == ONCE
        assert kitchen.times_cooked() == 1
        assert kitchen.cook().status_code == 200
        assert kitchen.pantry == ONCE

    @pytest.mark.parametrize("n", range(1, COOK_WRITES))
    def test_a_stalled_request_waking_up_after_a_retry_took_over_adds_nothing(
        self, kitchen: Kitchen, n: int
    ) -> None:
        def take_over() -> None:
            kitchen.db.pass_time(60)
            _in_thread(lambda: taken.append(kitchen.cook()))

        taken: list[httpx.Response] = []
        _at_write(kitchen, n, "before", take_over)
        stalled = kitchen.cook()

        assert taken[0].status_code == 200
        assert stalled.status_code == 409
        assert kitchen.pantry == ONCE
        assert kitchen.times_cooked() == 1

    def test_a_row_changed_since_the_crash_is_left_alone_and_named(self, kitchen: Kitchen) -> None:
        _at_write(kitchen, 1, "before", _raise(Killed()))
        with pytest.raises(BaseException):  # noqa: B017
            kitchen.cook()
        # Before the retry, the user corrects the eggs by hand.
        kitchen.db.table("pantry_items").update({"quantity": 7.0, "quantity_base": 7.0}).eq(
            "id", EGGS
        ).execute()
        kitchen.db.pass_time(60)

        retry = kitchen.cook().json()

        assert kitchen.pantry == {**ONCE, EGGS: 7.0}
        assert retry["deductions_skipped"] == [EGGS]
        assert retry["deductions_applied"] == 2
        assert [d["pantry_item_id"] for d in retry["deducted"]] == [MILK, FLOUR]

    def test_another_cook_between_a_crash_and_its_retry_counts_too(self, kitchen: Kitchen) -> None:
        """Stopped after the deductions, before the count."""
        _at_write(kitchen, 9, "before", _raise(Killed()))
        with pytest.raises(BaseException):  # noqa: B017
            kitchen.cook("cook-1", deductions=DEDUCTIONS)
        kitchen.db.pass_time(60)
        kitchen.cook("cook-2", deductions=[])
        kitchen.cook("cook-1")
        assert kitchen.times_cooked() == 2
        assert kitchen.pantry == ONCE

    def test_someone_elses_reference_is_worth_nothing(self, kitchen: Kitchen) -> None:
        kitchen.cook("cook-1")
        theirs = [{"pantry_item_id": THEIR_EGGS, "deduct_qty": 1, "base_unit": "count"}]
        # Same reference, another user: their own cook, not a replay of mine.
        response = kitchen.cook("cook-1", SOMEONE_ELSE, recipe_id=THEIR_RECIPE, deductions=theirs)
        assert response.status_code == 200
        assert response.json()["deductions_applied"] == 1
        assert kitchen.db.row("pantry_items", THEIR_EGGS)["quantity"] == 11.0
        # Aimed at my recipe it finds nothing, as if the recipe did not exist.
        assert kitchen.cook("cook-1", SOMEONE_ELSE).status_code == 404
        # And it cannot reach my rows.
        kitchen.cook("cook-9", SOMEONE_ELSE, recipe_id=THEIR_RECIPE)
        assert kitchen.pantry == ONCE

    def test_a_malformed_reference_is_refused(self, kitchen: Kitchen) -> None:
        assert kitchen.cook("not a ref!").status_code == 422

    def test_it_deducts_exactly_what_a_confirm_without_a_reference_does(
        self, kitchen: Kitchen
    ) -> None:
        old = Kitchen()
        with patch("bubbly_chef.api.routes.recipes_ai.get_repository", return_value=old.repo):
            was = old.cook(ref=None).json()
        now = kitchen.cook().json()
        columns = ("id", "quantity", "quantity_base", "unit_base")
        assert [[r[c] for c in columns] for r in kitchen.db.tables["pantry_items"]] == [
            [r[c] for c in columns] for r in old.db.tables["pantry_items"]
        ]
        assert {k: now[k] for k in was} == was


class TestMealCook:
    def test_a_late_repeat_behind_a_newer_cook_changes_nothing(self, kitchen: Kitchen) -> None:
        """The meal row remembers only its last cook, so A, B, then A again used to
        look like a third cook."""
        first = kitchen.cook_meal("A").json()
        assert kitchen.cook_meal("B").status_code == 200
        assert kitchen.pantry == TWICE

        late = kitchen.cook_meal("A")

        assert late.status_code == 200
        assert late.json()["already_confirmed"] is True
        # The first cook's own instant, so its bubbles land on the same key.
        assert late.json()["cooked_at"] == first["cooked_at"]
        assert kitchen.pantry == TWICE
        assert kitchen.times_cooked() == 2
        assert kitchen.db.row("meals", MEAL)["times_cooked"] == 2
        assert kitchen.db.row("meals", MEAL)["last_cook_ref"] == "B"

    def test_a_late_repeat_is_recognised_after_the_dishes_change(self, kitchen: Kitchen) -> None:
        kitchen.cook_meal("A")
        kitchen.cook_meal("B")
        kitchen.db.tables["meal_dishes"][0]["recipe_id"] = SIDE
        late = kitchen.cook_meal("A")
        assert late.status_code == 200
        assert kitchen.pantry == TWICE
        # A cook this meal has never seen is still checked against its dishes.
        assert kitchen.cook_meal("C").json()["detail"]["error_kind"] == "dish_mismatch"

    def test_a_late_repeat_of_an_unfinished_cook_says_so(self, kitchen: Kitchen) -> None:
        _at_write(kitchen, 1, "after", _raise(Killed()))
        with pytest.raises(BaseException):  # noqa: B017
            kitchen.cook_meal("A")
        after_crash = kitchen.pantry
        assert after_crash != BEFORE
        kitchen.db.pass_time(60)
        assert kitchen.cook_meal("B", deductions=[]).status_code == 200

        late = kitchen.cook_meal("A")

        assert late.status_code == 409
        assert late.json()["detail"]["error_kind"] == "confirm_incomplete"
        assert kitchen.pantry == after_crash

    def test_a_cook_that_finishes_after_being_replaced_replays_as_finished(
        self, kitchen: Kitchen
    ) -> None:
        # B is claimed while A is taking things out of the pantry.
        _at_write(kitchen, 1, "before", lambda: _in_thread(lambda: kitchen.cook_meal("B")))
        assert kitchen.cook_meal("A").status_code == 200
        late = kitchen.cook_meal("A")
        assert late.status_code == 200
        assert late.json()["already_confirmed"] is True

    def test_two_of_the_same_confirm_with_another_cook_between_them(self, kitchen: Kitchen) -> None:
        """The duplicate has read the meal row but not yet claimed it when the first A
        and then B go through. It must see A in the ledger, not claim over B."""

        def meanwhile() -> None:
            _in_thread(lambda: kitchen.cook_meal("A"))
            _in_thread(lambda: kitchen.cook_meal("B"))

        kitchen.cook_meal("Z", deductions=[])
        _at_write(kitchen, 0, "before", meanwhile)
        duplicate = kitchen.cook_meal("A")

        assert duplicate.json()["already_confirmed"] is True
        assert kitchen.pantry == TWICE
        assert kitchen.db.row("meals", MEAL)["times_cooked"] == 3


def _in_thread(act: Callable[[], Any]) -> None:
    thread = threading.Thread(target=act)
    thread.start()
    thread.join()
