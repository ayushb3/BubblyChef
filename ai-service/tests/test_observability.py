"""Sentry setup: off without a DSN, and no content collected when on."""

from __future__ import annotations

from typing import Any

import pytest
import sentry_sdk

from bubbly_chef.config import Settings
from bubbly_chef.observability import init_sentry


def _settings(**overrides: Any) -> Settings:
    return Settings(**overrides)


def test_no_dsn_is_a_no_op(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[dict[str, Any]] = []
    monkeypatch.setattr(sentry_sdk, "init", lambda **kw: calls.append(kw))

    assert init_sentry(_settings(sentry_dsn="")) is False
    assert calls == []


def test_dsn_starts_sentry_without_pii(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[dict[str, Any]] = []
    monkeypatch.setattr(sentry_sdk, "init", lambda **kw: calls.append(kw))

    started = init_sentry(
        _settings(sentry_dsn="https://key@o0.ingest.sentry.io/1", sentry_environment="staging")
    )

    assert started is True
    (kwargs,) = calls
    assert kwargs["dsn"] == "https://key@o0.ingest.sentry.io/1"
    assert kwargs["environment"] == "staging"
    assert kwargs["send_default_pii"] is False
    assert kwargs["max_request_body_size"] == "never"
    assert kwargs["include_local_variables"] is False
