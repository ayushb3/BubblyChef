"""POST /v1/feedback, post-cook feedback (Kitchen Answers PRD, 2026-12-01).

The Supabase client is a fake that records the queries, so these tests check
what is written and that the ownership check runs before the write (the
service role bypasses RLS).
"""

from __future__ import annotations

import uuid
from typing import Any
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from httpx import ASGITransport, AsyncClient

from bubbly_chef.api.auth import get_current_user_id
from bubbly_chef.main import create_app
from bubbly_chef.repository.feedback_repo import FeedbackRepository

USER = "user-feedback"
RECIPE = str(uuid.uuid4())
MEAL = str(uuid.uuid4())


class _Result:
    def __init__(self, data: list[dict[str, Any]]) -> None:
        self.data = data


class _Query:
    def __init__(self, db: _FakeDB, table: str) -> None:
        self.db, self.table, self.filters, self.row = db, table, {}, None

    def select(self, *_a: Any) -> _Query:
        return self

    def eq(self, col: str, val: Any) -> _Query:
        self.filters[col] = val
        return self

    def limit(self, _n: int) -> _Query:
        return self

    def insert(self, row: dict[str, Any]) -> _Query:
        self.row = row
        return self

    def execute(self) -> _Result:
        if self.row is not None:
            stored = {"id": str(uuid.uuid4()), "created_at": "2026-12-03T18:40:00+00:00", **self.row}
            self.db.inserted.append((self.table, stored))
            return _Result([stored])
        self.db.selects.append((self.table, dict(self.filters)))
        rows = [
            r
            for r in self.db.rows.get(self.table, [])
            if all(r.get(k) == v for k, v in self.filters.items())
        ]
        return _Result(rows)


class _FakeDB:
    def __init__(self) -> None:
        self.rows = {
            "recipes": [{"id": RECIPE, "user_id": USER}],
            "meals": [{"id": MEAL, "user_id": USER}],
        }
        self.inserted: list[tuple[str, dict[str, Any]]] = []
        self.selects: list[tuple[str, dict[str, Any]]] = []

    def table(self, name: str) -> _Query:
        return _Query(self, name)


@pytest.fixture
def db(monkeypatch) -> _FakeDB:
    fake = _FakeDB()
    monkeypatch.setattr(
        "bubbly_chef.api.routes.feedback.get_feedback_repository",
        AsyncMock(return_value=FeedbackRepository(fake)),  # type: ignore[arg-type]
    )
    return fake


@pytest_asyncio.fixture
async def client():
    app = create_app()

    async def _user() -> str:
        return USER

    app.dependency_overrides[get_current_user_id] = _user
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        yield ac


@pytest.mark.asyncio
async def test_thumbs_up_and_would_make_again_on_a_recipe(client, db) -> None:
    resp = await client.post(
        "/v1/feedback", json={"recipe_id": RECIPE, "thumb": "up", "would_make_again": True}
    )
    assert resp.status_code == 201
    body = resp.json()
    assert body["recipe_id"] == RECIPE
    assert body["thumb"] == "up"
    assert body["would_make_again"] is True
    assert body["id"]
    table, row = db.inserted[0]
    assert table == "recipe_feedback"
    assert row["user_id"] == USER
    assert row["meal_id"] is None
    # Ownership was checked, scoped to the caller, before the write.
    assert db.selects == [("recipes", {"id": RECIPE, "user_id": USER})]


@pytest.mark.asyncio
async def test_feedback_on_a_meal(client, db) -> None:
    resp = await client.post("/v1/feedback", json={"meal_id": MEAL, "thumb": "down"})
    assert resp.status_code == 201
    assert resp.json()["meal_id"] == MEAL
    assert resp.json()["would_make_again"] is None
    assert db.inserted[0][1]["recipe_id"] is None


@pytest.mark.asyncio
async def test_would_make_again_alone_is_enough(client, db) -> None:
    resp = await client.post("/v1/feedback", json={"recipe_id": RECIPE, "would_make_again": False})
    assert resp.status_code == 201
    assert resp.json()["thumb"] is None


@pytest.mark.asyncio
async def test_someone_elses_recipe_is_404_and_nothing_written(client, db) -> None:
    db.rows["recipes"] = [{"id": RECIPE, "user_id": "someone-else"}]
    resp = await client.post("/v1/feedback", json={"recipe_id": RECIPE, "thumb": "up"})
    assert resp.status_code == 404
    assert db.inserted == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "payload",
    [
        {"thumb": "up"},  # no target
        {"recipe_id": RECIPE, "meal_id": MEAL, "thumb": "up"},  # two targets
        {"recipe_id": RECIPE},  # no signal
        {"recipe_id": RECIPE, "thumb": "meh"},  # not a thumb
        {"recipe_id": "not-a-uuid", "thumb": "up"},
        {"recipe_id": RECIPE, "thumb": "up", "stars": 5},  # unknown field
    ],
)
async def test_invalid_payloads_are_422(client, db, payload) -> None:
    resp = await client.post("/v1/feedback", json=payload)
    assert resp.status_code == 422
    assert db.inserted == []


@pytest.mark.asyncio
async def test_requires_auth() -> None:
    app = create_app()
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
        resp = await ac.post("/v1/feedback", json={"recipe_id": RECIPE, "thumb": "up"})
    assert resp.status_code == 401
