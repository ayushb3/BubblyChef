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
from bubbly_chef.ai.manager import NoProviderAvailableError
from bubbly_chef.models.base import Intent
from bubbly_chef.workflows import router as router_mod
from bubbly_chef.workflows.chat import nodes as nodes_mod
from bubbly_chef.workflows.chat.nodes import (
    GENERAL_CHAT_SYSTEM_PROMPT,
    GENERAL_CHAT_USER_PROMPT,
    get_mode_prefix,
)

NEVER = "NEVER include (allergy): peanut"
UNCHECKED = "could not be checked"
# The sentence the app adds to the reply itself.
NOTICE = (
    "I couldn't check your saved allergies or diet just now, "
    "so check the ingredients before you eat."
)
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
) -> tuple[str, list[dict[str, Any]]]:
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
    return prompts[0], events


@pytest.mark.asyncio
@pytest.mark.parametrize(("intent", "context"), COOKING_CASES)
async def test_allergy_diet_and_dislike_reach_the_streamed_prompt(
    intent: str, context: Any
) -> None:
    with _profile_repo(PROFILE):
        prompt, _ = await _stream(intent, context)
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
        prompt, _ = await _stream(intent, context, message="add peanut and cilantro please")
    assert NEVER in prompt
    assert "The user dislikes" not in prompt


@pytest.mark.asyncio
@pytest.mark.parametrize(("intent", "context"), COOKING_CASES)
async def test_failed_profile_read_says_allergies_were_not_checked(
    intent: str, context: Any
) -> None:
    with _profile_repo(error=RuntimeError("db down")):
        prompt, events = await _stream(intent, context)
    assert UNCHECKED in prompt
    assert {"type": "token", "content": "Sure."} in events
    assert events[-1]["type"] == "envelope"


@pytest.mark.asyncio
async def test_error_elsewhere_in_the_dietary_step_does_not_kill_the_stream() -> None:
    with (
        _profile_repo(PROFILE),
        patch("bubbly_chef.workflows.chat.nodes.asks_for", side_effect=ValueError("boom")),
    ):
        prompt, events = await _stream(Intent.GENERAL_CHAT.value)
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
        prompt, _ = await _stream(Intent.GENERAL_CHAT.value, user_id=user_id)
    assert prompt == (
        get_mode_prefix({"input_mode": "chat"})
        + GENERAL_CHAT_SYSTEM_PROMPT
        + "\n\n"
        + GENERAL_CHAT_USER_PROMPT.format(text=MESSAGE)
    )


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


def _reply_text(events: list[dict[str, Any]]) -> str:
    return "".join(e["content"] for e in events if e["type"] == "token")


def _envelope(events: list[dict[str, Any]]) -> dict[str, Any]:
    return next(e["data"] for e in events if e["type"] == "envelope")


@pytest.mark.asyncio
@pytest.mark.parametrize(("intent", "context"), COOKING_CASES)
async def test_unreadable_profile_adds_the_sentence_to_the_streamed_reply(
    intent: str, context: Any
) -> None:
    with _profile_repo(error=RuntimeError("db down")):
        _, events = await _stream(intent, context)
    expected = f"Sure.\n\n{NOTICE}"
    assert _reply_text(events) == expected
    assert _envelope(events)["assistant_message"] == expected


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("profile", "user_id"),
    [(PROFILE, "u"), (None, "u"), (PROFILE, "")],
    ids=["readable", "nothing-saved", "no-user"],
)
@pytest.mark.parametrize(("intent", "context"), COOKING_CASES)
async def test_no_sentence_when_the_profile_was_not_unreadable(
    intent: str, context: Any, profile: Any, user_id: str
) -> None:
    with _profile_repo(profile):
        _, events = await _stream(intent, context, user_id=user_id)
    assert _reply_text(events) == "Sure."
    assert _envelope(events)["assistant_message"] == "Sure."


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error", [NoProviderAvailableError("none"), RuntimeError("boom")], ids=["provider", "other"]
)
@pytest.mark.parametrize(("intent", "context"), COOKING_CASES)
async def test_no_sentence_on_the_canned_ai_failure_reply(
    intent: str, context: Any, error: Exception
) -> None:
    async def _fail(**kwargs: Any) -> Any:
        raise error
        yield ""

    manager = MagicMock()
    manager.stream_complete = _fail
    manager.complete = AsyncMock(return_value=None)
    patches = _workflow_patches(manager, intent, MESSAGE, context, "u")
    patches.append(_profile_repo(error=RuntimeError("db down")))
    for p in patches:
        p.start()
    try:
        events = [
            json.loads(c)
            async for c in router_mod.run_chat_workflow_streaming(
                message=MESSAGE, user_id="u", context=context, follow_up_chips=False
            )
        ]
    finally:
        for p in reversed(patches):
            p.stop()
    assert NOTICE not in _reply_text(events)
    assert NOTICE not in _envelope(events)["assistant_message"]


@pytest.mark.asyncio
async def test_follow_ups_get_the_models_own_text() -> None:
    chips = AsyncMock(return_value=[])
    patches = _workflow_patches(_manager([]), Intent.GENERAL_CHAT.value, MESSAGE, None, "u")
    patches.append(_profile_repo(error=RuntimeError("db down")))
    patches.append(patch.object(router_mod, "suggest_follow_ups", chips))
    for p in patches:
        p.start()
    try:
        async for _ in router_mod.run_chat_workflow_streaming(message=MESSAGE, user_id="u"):
            pass
        saved = router_mod.update_session_node.await_args.args[0]
    finally:
        for p in reversed(patches):
            p.stop()
    assert chips.await_args.args[2] == "Sure."
    assert saved["assistant_message"] == f"Sure.\n\n{NOTICE}"


NODES = ["general", "cooking-single-shot", "cooking-react"]


async def _run_node(node: str, profile_patch: Any, error: Exception | None = None,
                    user_id: str = "u") -> str:
    manager = MagicMock()
    manager.providers = [MagicMock(supports_tool_calling=node == "cooking-react")]
    manager.complete = AsyncMock(return_value="Sure.", side_effect=error)
    manager.complete_with_tools = AsyncMock(
        return_value=MagicMock(text="Sure.", tool_calls=[]), side_effect=error
    )
    pantry = MagicMock()
    pantry.get_all_pantry_items = AsyncMock(return_value=[])
    respond = (
        nodes_mod.general_chat_response if node == "general" else nodes_mod.cooking_help_response
    )
    with (
        profile_patch,
        patch.object(nodes_mod, "get_ai_manager", return_value=manager),
        patch.object(nodes_mod, "get_repository", AsyncMock(return_value=pantry)),
    ):
        result = await respond({"user_id": user_id, "input_text": MESSAGE, "errors": []})
    return result["assistant_message"]


@pytest.mark.asyncio
@pytest.mark.parametrize("node", NODES)
async def test_unreadable_profile_adds_the_sentence_to_a_node_reply(node: str) -> None:
    reply = await _run_node(node, _profile_repo(error=RuntimeError("db down")))
    assert reply == f"Sure.\n\n{NOTICE}"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("profile", "user_id"),
    [(PROFILE, "u"), (None, "u"), (PROFILE, "")],
    ids=["readable", "nothing-saved", "no-user"],
)
@pytest.mark.parametrize("node", NODES)
async def test_node_reply_unchanged_when_the_profile_was_not_unreadable(
    node: str, profile: Any, user_id: str
) -> None:
    assert await _run_node(node, _profile_repo(profile), user_id=user_id) == "Sure."


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "error", [NoProviderAvailableError("none"), RuntimeError("boom")], ids=["provider", "other"]
)
@pytest.mark.parametrize("node", NODES)
async def test_no_sentence_on_a_node_failure_reply(node: str, error: Exception) -> None:
    reply = await _run_node(node, _profile_repo(error=RuntimeError("db down")), error=error)
    assert NOTICE not in reply
