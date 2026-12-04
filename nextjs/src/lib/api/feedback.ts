/**
 * Post-cook feedback (Kitchen Answers PRD, "One cook path"): thumbs up or down
 * plus "would make again", sent to the AI service's `POST /v1/feedback`.
 *
 * Fails soft by design. Feedback is a nice-to-have on top of a finished cook:
 * the cook is already over and the pantry already updated, so a missing
 * endpoint (404 before it ships), a network error or a signed-out session is
 * logged and swallowed, never thrown. Callers can await it or fire and forget.
 *
 * Calls the AI service directly with the Supabase access token, the same way
 * the chat client does (`lib/api/chat.ts`).
 */

import { createClient } from '@/lib/supabase/client'
import { track } from '@/lib/analytics/track'

const AI_SERVICE_URL = process.env.NEXT_PUBLIC_AI_SERVICE_URL || 'http://localhost:8888'

export type FeedbackRating = 'up' | 'down'

export interface CookFeedback {
  /** The recipe cooked; null for a meal. Exactly one of recipeId / mealId is set. */
  recipeId?: string | null
  /** The meal cooked; null for a single recipe. */
  mealId?: string | null
  /** Thumbs up or down; null when the cook did not pick one. */
  rating: FeedbackRating | null
  /** "Would make again"; null when not answered. */
  wouldMakeAgain: boolean | null
  /**
   * Whether finishing updated the pantry (false: finished without a deduction).
   * Kept on the client for the caller's own use; `POST /v1/feedback` does not
   * take it (its request model forbids extra keys).
   */
  deducted: boolean
}

/**
 * The JSON body `POST /v1/feedback` receives (`FeedbackRequest` in
 * `ai-service/bubbly_chef/models/feedback.py`): exactly one of recipe_id /
 * meal_id, and `thumb` (not "rating"). Unset fields are left out rather than
 * sent as null; the model forbids any key it does not know.
 */
export function feedbackBody(feedback: CookFeedback) {
  const body: {
    recipe_id?: string
    meal_id?: string
    thumb?: FeedbackRating
    would_make_again?: boolean
  } = {}
  if (feedback.recipeId) body.recipe_id = feedback.recipeId
  else if (feedback.mealId) body.meal_id = feedback.mealId
  if (feedback.rating !== null) body.thumb = feedback.rating
  if (feedback.wouldMakeAgain !== null) body.would_make_again = feedback.wouldMakeAgain
  return body
}

/** True when there is something to send: an empty answer is a skip. */
export function hasFeedback(feedback: Pick<CookFeedback, 'rating' | 'wouldMakeAgain'>): boolean {
  return feedback.rating !== null || feedback.wouldMakeAgain !== null
}

/**
 * Sends the feedback. Resolves `true` when the service accepted it and `false`
 * otherwise (nothing to send, signed out, 4xx/5xx, network error). Never rejects.
 */
export async function submitFeedback(feedback: CookFeedback): Promise<boolean> {
  if (!hasFeedback(feedback)) return false
  if (!feedback.recipeId && !feedback.mealId) return false
  try {
    const {
      data: { session },
    } = await createClient().auth.getSession()
    if (!session?.access_token) {
      console.warn('[feedback] not sent: no session')
      return false
    }
    const res = await fetch(`${AI_SERVICE_URL}/v1/feedback`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session.access_token}`,
      },
      body: JSON.stringify(feedbackBody(feedback)),
    })
    if (!res.ok) {
      console.warn(`[feedback] not saved: ${res.status}`)
      return false
    }
    // The analytics vocabulary (`lib/analytics/events.ts`) records a recipe's
    // thumbs; a meal, or an answer with no thumb, has no event shape yet.
    if (feedback.recipeId && feedback.rating !== null) {
      track('feedback_submitted', {
        recipe_id: feedback.recipeId,
        rating: feedback.rating,
        ...(feedback.wouldMakeAgain !== null ? { would_make_again: feedback.wouldMakeAgain } : {}),
      })
    }
    return true
  } catch (err) {
    console.warn('[feedback] not sent:', err)
    return false
  }
}
