"""Issue #964 -- saved allergies, diet and dislikes reach the streamed chat prompt.

The profile is faked at the repository's `get_profile`, so the real
`format_dietary_context` runs. No live model calls.
"""

from __future__ import annotations

import json
from typing import Any
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from httpx import ASGITransport, AsyncClient

from bubbly_chef.api.auth import get_current_user_id
from bubbly_chef.main import create_app
from bubbly_chef.models.base import Intent
from bubbly_chef.workflows import router as router_mod
from bubbly_chef.workflows.chat.nodes import (
    GENERAL_CHAT_SYSTEM_PROMPT,
    GENERAL_CHAT_USER_PROMPT,
    get_mode_prefix,
)

NEVER = "NEVER include (allergy): peanut"
UNCHECKED = "could not be checked"
PROFILE = {
    "allergies": ["peanut"],
    "dietary_preferences": ["Vegetarian"],
    "disliked_ingredients": ["cilantro"],
}
PIN = {"cooking_recipe": {"id": "r-1", "title": "Noodles", "ingredients": ["200 g noodles"]}}
MESSAGE = "what sauce goes with noodles?"
_PROFILE_REPO = "bubbly_chef.services.dietary_preferences.get_repository"

COOKING_CASES = [
    pytest.param(Intent.GENERAL_CHAT.value, None, id="general"),
    pytest.param(Intent.COOKING_HELP.value, None, id="cooking"),
    pytest.param(Intent.COOKING_HELP.value, PIN, id="cooking-pinned"),
]


def _profile_repo(profile: Any = None, error: Exception | None = None) -> Any:
    repo = MagicMock()
    repo.get_profile = AsyncMock(return_value=profile, side_effect=error)
    return patch(_PROFILE_REPO, AsyncMock(return_value=repo))


def _manager(prompts: list[str]) -> MagicMock:
    async def _tokens(**kwargs: Any) -> Any:
        prompts.append(kwargs["prompt"])
        yield "Sure."

    manager = MagicMock()
    manager.stream_complete = _tokens
    manager.complete = AsyncMock(return_value=None)
    return manager


def _workflow_patches(
    manager: MagicMock, intent: str, message: str, context: Any, user_id: str
) -> list[Any]:
    classified = {
        "request_id": "11111111-1111-4111-8111-111111111111",
        "workflow_id": "22222222-2222-4222-8222-222222222222",
        "user_id": user_id,
        "input_text": message,
        "input_mode": "chat",
        "warnings": [],
        "errors": [],
        "session": None,
        "intent": intent,
        "context": context,
        "conversation_history": [],
    }
    pantry = MagicMock()
    pantry.get_all_pantry_items = AsyncMock(return_value=[])
    return [
        patch.object(router_mod, "get_chat_dispatch_graph", return_value=MagicMock()),
        patch.object(router_mod, "initialize_state", side_effect=lambda s: s),
        patch.object(router_mod, "load_session", AsyncMock(side_effect=lambda s: s)),
        patch.object(router_mod, "classify_intent", AsyncMock(return_value=classified)),
        patch.object(router_mod, "get_ai_manager", return_value=manager),
        patch.object(router_mod, "get_repository", AsyncMock(return_value=pantry)),
        patch.object(router_mod, "update_session_node", AsyncMock(side_effect=lambda s: s)),
    ]


async def _stream(
    intent: str,
    context: Any = None,
    message: str = MESSAGE,
    user_id: str = "u",
) -> tuple[str, list[dict[str, Any]], MagicMock]:
    prompts: list[str] = []
    manager = _manager(prompts)
    patches = _workflow_patches(manager, intent, message, context, user_id)
    for p in patches:
        p.start()
    try:
        events = [
            json.loads(c)
            async for c in router_mod.run_chat_workflow_streaming(
                message=message, user_id=user_id, context=context, follow_up_chips=False
            )
        ]
    finally:
        for p in reversed(patches):
            p.stop()
    return prompts[0], events, manager


@pytest.mark.asyncio
@pytest.mark.parametrize(("intent", "context"), COOKING_CASES)
async def test_allergy_diet_and_dislike_reach_the_streamed_prompt(
    intent: str, context: Any
) -> None:
    with _profile_repo(PROFILE):
        prompt, _, _ = await _stream(intent, context)
    assert NEVER in prompt
    assert "Vegetarian" in prompt
    assert "dislikes: cilantro" in prompt
    assert UNCHECKED not in prompt
    if context:
        assert prompt.index(NEVER) < prompt.index("200 g noodles")


@pytest.mark.asyncio
@pytest.mark.parametrize(("intent", "context"), COOKING_CASES)
async def test_asked_for_dislike_is_dropped_but_an_allergy_never_is(
    intent: str, context: Any
) -> None:
    with _profile_repo(PROFILE):
        prompt, _, _ = await _stream(intent, context, message="add peanut and cilantro please")
    assert NEVER in prompt
    assert "The user dislikes" not in prompt


@pytest.mark.asyncio
@pytest.mark.parametrize(("intent", "context"), COOKING_CASES)
async def test_failed_profile_read_says_allergies_were_not_checked(
    intent: str, context: Any
) -> None:
    with _profile_repo(error=RuntimeError("db down")):
        prompt, events, _ = await _stream(intent, context)
    assert UNCHECKED in prompt
    assert {"type": "token", "content": "Sure."} in events
    assert events[-1]["type"] == "envelope"


@pytest.mark.asyncio
async def test_error_elsewhere_in_the_dietary_step_does_not_kill_the_stream() -> None:
    with (
        _profile_repo(PROFILE),
        patch("bubbly_chef.workflows.chat.nodes.asks_for", side_effect=ValueError("boom")),
    ):
        prompt, events, _ = await _stream(Intent.GENERAL_CHAT.value)
    assert UNCHECKED in prompt
    assert events[-1]["type"] == "envelope"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("profile", "user_id"),
    [(None, "u"), ({}, "u"), ({"allergies": [], "dietary_preferences": []}, "u"), (PROFILE, "")],
    ids=["no-row", "no-columns", "empty-lists", "no-user"],
)
async def test_nothing_saved_leaves_the_prompt_unchanged(profile: Any, user_id: str) -> None:
    with _profile_repo(profile):
        prompt, _, _ = await _stream(Intent.GENERAL_CHAT.value, user_id=user_id)
    assert prompt == (
        get_mode_prefix({"input_mode": "chat"})
        + GENERAL_CHAT_SYSTEM_PROMPT
        + "\n\n"
        + GENERAL_CHAT_USER_PROMPT.format(text=MESSAGE)
    )


@pytest.mark.asyncio
async def test_amendment_detection_is_told_about_the_allergy() -> None:
    with _profile_repo(PROFILE):
        _, _, manager = await _stream(Intent.COOKING_HELP.value, PIN)
    assert NEVER in manager.complete.await_args.kwargs["prompt"]


@pytest.mark.asyncio
async def test_non_streaming_route_sends_the_allergy_to_the_model() -> None:
    prompts: list[str] = []
    app = create_app()
    app.dependency_overrides[get_current_user_id] = lambda: "u"
    patches = _workflow_patches(
        _manager(prompts), Intent.GENERAL_CHAT.value, MESSAGE, None, "u"
    )
    patches.append(_profile_repo(PROFILE))
    for p in patches:
        p.start()
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as ac:
            response = await ac.post(
                "/v1/chat", json={"message": MESSAGE, "follow_up_chips": False}
            )
    finally:
        for p in reversed(patches):
            p.stop()
    assert response.status_code == 200
    assert NEVER in prompts[0]
