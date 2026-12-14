"""Chat HTTP routes for the BubblyChef AI microservice.

Exposes these endpoints under /v1/chat:
- POST /v1/chat/stream  — SSE streaming chat
- POST /v1/chat         — Non-streaming fallback
- GET  /v1/chat/history/{conversation_id} — Fetch history
- DELETE /v1/chat/history/{conversation_id}/unanswered — Dismiss a failed send (#871)
- GET  /v1/chat/sessions — List user's conversation sessions
"""

import asyncio
import json
import logging
from collections.abc import AsyncGenerator
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse

from bubbly_chef.api.auth import get_current_user_id
from bubbly_chef.api.rate_limit import ai_rate_limit
from bubbly_chef.models.requests import ChatRequest, DismissUnansweredTurnRequest
from bubbly_chef.repository.supabase_repo import get_repository
from bubbly_chef.services.proposal_review import (
    is_amendment_proposal_turn,
    is_pantry_proposal_turn,
    metadata_for_save,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/v1/chat", tags=["chat"])


@router.post(
    "/stream",
    dependencies=[Depends(ai_rate_limit())],
    summary="Streaming chat endpoint (SSE)",
    responses={
        200: {
            "description": "SSE stream of chat tokens + final envelope",
            "content": {"text/event-stream": {}},
        },
        401: {"description": "Missing or invalid JWT"},
    },
)
async def chat_stream(
    request: ChatRequest,
    user_id: str = Depends(get_current_user_id),
) -> StreamingResponse:
    """SSE streaming variant of the chat endpoint.

    Yields Server-Sent Events:
    - event: token    — individual text chunks as they arrive
    - event: done     — signals text streaming complete
    - event: envelope — full structured response JSON
    - event: error    — error payload on failure
    """
    conversation_id = str(request.conversation_id) if request.conversation_id else None

    logger.info(
        f"Chat stream: user={user_id}, conversation_id={conversation_id}, mode={request.mode}"
    )

    async def save_user_message(conv_id: str) -> None:
        try:
            repo = await get_repository()
            await repo.save_message(
                user_id=user_id,
                conversation_id=conv_id,
                role="user",
                content=request.message,
            )
        except Exception as save_err:
            logger.warning(f"Failed to save user message: {save_err}")

    def save_user_message_in_thread(conv_id: str) -> None:
        """Run the user-turn save on a worker thread (the repo blocks on a sync client).

        This is a WRITE, so it is deliberately not routed through `concurrent_reads`,
        which is for read-only calls. It never raises: every failure is logged, so
        awaiting the task cannot break the stream.
        """
        try:
            asyncio.run(save_user_message(conv_id))
        except Exception as save_err:
            logger.warning(f"Failed to save user message: {save_err}")

    # A meal pick (issue #888) is decided by context.meal_option_id alone and its stage
    # reads neither the history nor the message, so it skips the history read and saves
    # the user turn alongside the workflow instead of in front of it; the assistant turn
    # waits for that save, so the order in conversation_history is unchanged. A chip
    # override (forced_intent) beats the pick in classify_intent and can reach nodes that
    # do read history, so that turn takes the normal path.
    meal_pick = bool((request.context or {}).get("meal_option_id")) and not request.forced_intent
    user_save: asyncio.Task[None] | None = None

    history: list[dict[str, Any]] = []
    if conversation_id and meal_pick:
        user_save = asyncio.create_task(asyncio.to_thread(save_user_message_in_thread, conversation_id))
        await asyncio.sleep(0)  # let the save's thread start now, not at the next await
    elif conversation_id:
        # Load conversation history for context BEFORE saving user message
        try:
            repo = await get_repository()
            history = await repo.get_history(user_id=user_id, conversation_id=conversation_id)
        except Exception as hist_err:
            logger.warning(f"Failed to load conversation history: {hist_err}")

        # Persist user message after loading history (avoids duplicate in LLM context)
        await save_user_message(conversation_id)

    async def event_generator() -> AsyncGenerator[str, None]:
        """Wrap workflow streaming output as SSE events."""
        from bubbly_chef.workflows.router import (  # lazy
            merge_follow_ups_into_envelope,
            run_chat_workflow_streaming,
        )

        assistant_message = ""
        envelope_data: dict[str, Any] | None = None
        saved_assistant = False

        async def persist_assistant(content: str, envelope: dict[str, Any] | None) -> bool:
            """Save the assistant turn; a failure is a logged warning, never an error."""
            if not conversation_id or not content:
                return False
            try:
                if user_save is not None:
                    await user_save  # the user turn lands first
                repo = await get_repository()
                intent_str = envelope.get("intent", "general_chat") if envelope else "general_chat"
                await repo.save_message(
                    user_id=user_id,
                    conversation_id=conversation_id,
                    role="assistant",
                    content=content,
                    intent=intent_str,
                    proposal=envelope.get("proposal") if envelope else None,
                    metadata=metadata_for_save(envelope),
                )
                logger.info(
                    f"Saved assistant message: intent={intent_str}, length={len(content)}"
                )
                return True
            except Exception as save_err:
                logger.warning(f"Failed to save assistant message: {save_err}")
                return False

        try:
            async for chunk_json in run_chat_workflow_streaming(
                message=request.message,
                conversation_id=conversation_id,
                mode=request.mode,
                pantry_snapshot=request.pantry_snapshot,
                history=history,
                user_id=user_id,
                context=request.context,
                forced_intent=request.forced_intent,
                forced_intent_source=request.forced_intent_source,
                follow_up_chips=request.follow_up_chips,
            ):
                parsed = json.loads(chunk_json)
                event_type = parsed.get("type", "token")

                if event_type == "token":
                    assistant_message += parsed.get("content", "")

                if event_type == "envelope":
                    envelope_data = parsed.get("data", {})
                    # Issue #444: a pantry proposal turn is saved (and stamped with its
                    # request_id) BEFORE its envelope is yielded, so a fast tap on Add
                    # can't reach /v1/workflows/apply ahead of the row it records onto.
                    # These turns get no follow-up chips, so nothing arrives after.
                    # A mid-cook amendment turn (#489) is treated the same way: its
                    # Apply records onto the row, so the row has to exist first.
                    if is_pantry_proposal_turn(envelope_data) or is_amendment_proposal_turn(
                        envelope_data
                    ):
                        saved_assistant = await persist_assistant(
                            assistant_message or envelope_data.get("assistant_message", ""),
                            envelope_data,
                        )

                if event_type == "follow_ups" and envelope_data is not None:
                    merge_follow_ups_into_envelope(envelope_data, parsed.get("data", {}))

                yield f"event: {event_type}\ndata: {chunk_json}\n\n"

        except Exception as e:
            logger.error(f"Streaming error: {e}", exc_info=True)
            error_payload = json.dumps({"type": "error", "message": str(e)})
            yield f"event: error\ndata: {error_payload}\n\n"
            return

        # Persist assistant message after stream completes (unless a pantry proposal
        # turn was already saved before its envelope, above).
        # Fall back to envelope message for non-streaming intents (recipe_card, brainstorm)
        # so they are still saved to history.
        if not saved_assistant:
            await persist_assistant(
                assistant_message
                or (envelope_data.get("assistant_message", "") if envelope_data else ""),
                envelope_data,
            )

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.post(
    "",
    dependencies=[Depends(ai_rate_limit())],
    summary="Non-streaming chat (collects full response)",
    responses={
        200: {"description": "Full chat response as JSON"},
        401: {"description": "Missing or invalid JWT"},
    },
)
async def chat_non_streaming(
    request: ChatRequest,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    """Non-streaming fallback: collects all SSE events and returns the envelope.

    Useful for clients that don't support SSE (e.g., server-side callers).
    """
    conversation_id = str(request.conversation_id) if request.conversation_id else None

    logger.info(f"Chat non-streaming: user={user_id}, conversation_id={conversation_id}")

    # Load history
    history: list[dict[str, Any]] = []
    if conversation_id:
        try:
            repo = await get_repository()
            history = await repo.get_history(user_id=user_id, conversation_id=conversation_id)
        except Exception as hist_err:
            logger.warning(f"Failed to load conversation history: {hist_err}")

    # Collect all events, capture envelope
    envelope_data: dict[str, Any] | None = None
    assistant_message = ""

    try:
        from bubbly_chef.workflows.router import (  # lazy
            merge_follow_ups_into_envelope,
            run_chat_workflow_streaming,
        )

        async for chunk_json in run_chat_workflow_streaming(
            message=request.message,
            conversation_id=conversation_id,
            mode=request.mode,
            pantry_snapshot=request.pantry_snapshot,
            history=history,
            user_id=user_id,
            context=request.context,
            forced_intent=request.forced_intent,
            forced_intent_source=request.forced_intent_source,
            follow_up_chips=request.follow_up_chips,
        ):
            parsed = json.loads(chunk_json)
            event_type = parsed.get("type", "token")
            if event_type == "token":
                assistant_message += parsed.get("content", "")
            elif event_type == "envelope":
                envelope_data = parsed.get("data", {})
            elif event_type == "follow_ups" and envelope_data is not None:
                merge_follow_ups_into_envelope(envelope_data, parsed.get("data", {}))
    except Exception as e:
        logger.error(f"Non-streaming workflow error: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail=f"Chat processing failed: {str(e)}") from e

    if envelope_data is None:
        raise HTTPException(status_code=500, detail="Workflow did not return an envelope")

    # Persist both messages
    if conversation_id:
        try:
            repo = await get_repository()
            await repo.save_message(
                user_id=user_id,
                conversation_id=conversation_id,
                role="user",
                content=request.message,
            )
            save_content = assistant_message or envelope_data.get("assistant_message", "")
            if save_content:
                await repo.save_message(
                    user_id=user_id,
                    conversation_id=conversation_id,
                    role="assistant",
                    content=save_content,
                    intent=envelope_data.get("intent", "general_chat"),
                    proposal=envelope_data.get("proposal"),
                    metadata=metadata_for_save(envelope_data),
                )
        except Exception as save_err:
            logger.warning(f"Failed to persist messages: {save_err}")

    return envelope_data


@router.get(
    "/history/{conversation_id}",
    summary="Fetch conversation history",
    responses={
        200: {"description": "List of messages ordered by created_at"},
        401: {"description": "Missing or invalid JWT"},
    },
)
async def get_history(
    conversation_id: str,
    user_id: str = Depends(get_current_user_id),
    limit: int = Query(default=20, ge=1, le=200),
) -> list[dict[str, Any]]:
    """Return conversation history for a given conversation_id.

    Returns the most recent `limit` messages, oldest-first (#384 fixed
    get_history to actually honor "most recent"; reopening a long chat now
    restores its latest messages rather than its first 20).
    """
    try:
        repo = await get_repository()
        return await repo.get_history(
            user_id=user_id,
            conversation_id=conversation_id,
            limit=limit,
        )
    except Exception as e:
        logger.error(f"Failed to fetch history: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to fetch conversation history") from e


@router.delete(
    "/history/{conversation_id}/unanswered",
    summary="Delete the conversation's trailing unanswered user turn",
    responses={
        200: {"description": "`{deleted: bool}` -- false when no such turn matched the text"},
        401: {"description": "Missing or invalid JWT"},
    },
)
async def delete_unanswered_turn(
    conversation_id: str,
    body: DismissUnansweredTurnRequest,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, bool]:
    """Back Dismiss on a failed chat send (#871).

    The user turn is saved before the reply streams, so a failed send leaves it
    stored with no reply. This removes the conversation's newest message only if
    it is a user turn whose text equals `body.content`, so an answered turn, or an
    older unrelated one (when the failed send never reached the server), is never
    touched.
    """
    try:
        repo = await get_repository()
        deleted = await repo.delete_unanswered_user_turn(
            user_id=user_id, conversation_id=conversation_id, content=body.content
        )
    except Exception as e:
        logger.error(f"Failed to delete unanswered turn: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to delete unanswered turn") from e
    return {"deleted": deleted}


@router.get(
    "/sessions",
    summary="List user's conversation sessions",
    responses={
        200: {"description": "List of conversation sessions"},
        401: {"description": "Missing or invalid JWT"},
    },
)
async def list_sessions(
    user_id: str = Depends(get_current_user_id),
) -> list[dict[str, Any]]:
    """Return all conversation sessions for the authenticated user."""
    try:
        repo = await get_repository()
        result = (
            repo.client.table("conversation_sessions")
            .select("conversation_id, active_mode, metadata, created_at, updated_at")
            .eq("user_id", user_id)
            .order("updated_at", desc=True)
            .execute()
        )
        return result.data  # type: ignore[return-value]
    except Exception as e:
        logger.error(f"Failed to list sessions: {e}", exc_info=True)
        raise HTTPException(status_code=500, detail="Failed to list sessions") from e
