"""Per-user limits on the routes that spend AI money (api/rate_limit.py)."""

import importlib
import pkgutil
from collections.abc import Iterator

import pytest
from fastapi import Depends, FastAPI, Request
from fastapi.routing import APIRoute
from fastapi.testclient import TestClient

from bubbly_chef.api import routes as routes_pkg
from bubbly_chef.api.auth import get_current_user_id
from bubbly_chef.api.rate_limit import DAY, MINUTE, RateLimiter, ai_rate_limit
from bubbly_chef.config import settings


class Clock:
    now = 1000.0

    def __call__(self) -> float:
        return self.now


def test_minute_window_slides_and_a_refusal_is_not_counted() -> None:
    clock = Clock()
    limiter = RateLimiter(clock)
    assert limiter.check("a", 2, 0) == 0
    clock.now += 40
    assert limiter.check("a", 2, 0) == 0
    for _ in range(5):
        assert limiter.check("a", 2, 0) == pytest.approx(20)
    assert limiter.check("b", 2, 0) == 0  # someone else is unaffected
    clock.now += 20
    assert limiter.check("a", 2, 0) == 0  # the first call has left the window


def test_day_limit_outlasts_the_minute() -> None:
    clock = Clock()
    limiter = RateLimiter(clock)
    for _ in range(3):
        assert limiter.check("a", 2, 3) == 0
        clock.now += MINUTE
    assert limiter.check("a", 2, 3) == pytest.approx(DAY - 3 * MINUTE)
    clock.now += DAY
    assert limiter.check("a", 2, 3) == 0


def test_zero_turns_a_limit_off() -> None:
    limiter = RateLimiter(Clock())
    assert all(limiter.check("a", 0, 0) == 0 for _ in range(100))
    assert not limiter._calls  # switched off, it keeps no records


@pytest.fixture
def client(monkeypatch: pytest.MonkeyPatch) -> Iterator[TestClient]:
    monkeypatch.setattr(settings, "ai_rate_limit_per_minute", 1)
    app = FastAPI()
    app.add_api_route("/a", lambda: "ok", dependencies=[Depends(ai_rate_limit())])
    app.add_api_route("/b", lambda: "ok", dependencies=[Depends(ai_rate_limit())])
    app.add_api_route("/home", lambda: "ok", dependencies=[Depends(ai_rate_limit("suggestions"))])

    def user(request: Request) -> str:
        return request.headers["x-user"]

    app.dependency_overrides[get_current_user_id] = user
    with TestClient(app) as c:
        yield c


def test_over_the_limit_is_a_429_with_a_readable_detail(client: TestClient) -> None:
    me = {"x-user": "me"}
    assert client.get("/a", headers=me).status_code == 200
    refused = client.get("/b", headers=me)  # routes share one budget
    assert refused.status_code == 429
    assert refused.json()["detail"].startswith("That was a lot at once")
    assert 1 <= int(refused.headers["retry-after"]) <= 60
    assert client.get("/home", headers=me).status_code == 200  # its own budget
    assert client.get("/a", headers={"x-user": "you"}).status_code == 200


def _limited(route: APIRoute) -> bool:
    return any(
        d.call is not None and d.call.__module__ == "bubbly_chef.api.rate_limit"
        for d in route.dependant.dependencies
    )


def test_exactly_these_routes_are_limited() -> None:
    """A new AI route has to be added here on purpose, and cooking must stay out."""
    modules = [
        importlib.import_module(f"{routes_pkg.__name__}.{m.name}")
        for m in pkgutil.iter_modules(routes_pkg.__path__)
    ]
    routes = [r for m in modules for r in m.router.routes if isinstance(r, APIRoute)]
    assert "/v1/recipes/cook" in {r.path for r in routes}  # the walk found the routes
    assert {r.path for r in routes if _limited(r)} == {
        "/v1/chat",
        "/v1/chat/stream",
        "/v1/import",
        "/v1/import/preview",
        "/v1/ingest",
        "/v1/meals/expand-dish",
        "/v1/meals/side-alternatives",
        "/v1/recipes/generate",
        "/v1/recipes/refine",
        "/v1/scan/receipt",
        "/v1/suggestions",
    }
