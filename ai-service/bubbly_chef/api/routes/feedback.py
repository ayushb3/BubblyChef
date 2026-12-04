"""POST /v1/feedback: thumbs and "would make again" after cooking (Kitchen Answers PRD).

The cook-along's finish step posts here. Contract:
`docs/plans/2026-12-03-kitchen-answers-endpoints-api.md`.
"""

from fastapi import APIRouter, Depends, HTTPException

from bubbly_chef.api.auth import get_current_user_id
from bubbly_chef.models.feedback import FeedbackRequest, FeedbackResponse
from bubbly_chef.repository.feedback_repo import (
    FeedbackTargetNotFoundError,
    get_feedback_repository,
)

router = APIRouter(prefix="/v1", tags=["feedback"])


@router.post(
    "/feedback",
    response_model=FeedbackResponse,
    status_code=201,
    summary="Record post-cook feedback on a recipe or meal",
    responses={
        201: {"description": "Stored"},
        401: {"description": "Missing or invalid JWT"},
        404: {"description": "The recipe or meal is not the caller's"},
        422: {"description": "Not exactly one target, or no signal"},
    },
)
async def post_feedback(
    body: FeedbackRequest,
    user_id: str = Depends(get_current_user_id),
) -> FeedbackResponse:
    repo = await get_feedback_repository()
    try:
        row = await repo.add_feedback(user_id, body)
    except FeedbackTargetNotFoundError as e:
        raise HTTPException(status_code=404, detail=str(e)) from e
    return FeedbackResponse.model_validate(row)
