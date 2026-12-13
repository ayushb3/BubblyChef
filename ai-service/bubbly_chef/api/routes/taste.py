"""/v1/taste: the shown, editable taste profile (Kitchen Answers PRD, "Taste profile")."""

from fastapi import APIRouter, Depends

from bubbly_chef.api.auth import get_current_user_id
from bubbly_chef.models.taste import TasteOverrideRequest, TasteResponse
from bubbly_chef.repository.supabase_repo import get_repository
from bubbly_chef.repository.taste_repo import get_taste_repository
from bubbly_chef.services.suggestions_service import forget_suggestions
from bubbly_chef.services.taste_service import edit_taste, get_taste

router = APIRouter(prefix="/v1", tags=["taste"])


@router.get("/taste", response_model=TasteResponse, summary="What Bubbles thinks you like")
async def read_taste(user_id: str = Depends(get_current_user_id)) -> TasteResponse:
    return await get_taste(user_id, await get_repository(), await get_taste_repository())


@router.put(
    "/taste/overrides",
    response_model=TasteResponse,
    summary="Boost or remove one trait, or clear an earlier edit",
)
async def put_override(
    body: TasteOverrideRequest, user_id: str = Depends(get_current_user_id)
) -> TasteResponse:
    response = await edit_taste(
        user_id, body, await get_repository(), await get_taste_repository()
    )
    # Picks are fixed for a meal window, but an edit that changes nothing looks broken.
    forget_suggestions(user_id)
    return response
