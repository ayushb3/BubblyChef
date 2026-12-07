'use client'

import { useEffect, useState, type MutableRefObject } from 'react'
import { fetchRecipe } from '@/lib/api/recipes'
import { cookingContextForId, cookingPinContext } from '@/lib/chat-seed'
import {
  isCookSessionEnded,
  saveAmendedCook,
  getAmendedCook,
  clearAmendedCook,
} from '@/lib/cook-session'
import { amendedLinesFromProposal } from '@/lib/cook-amendment'
import type { Recipe } from '@/components/recipes/RecipePage'
import { isRecipeAmendmentProposal, type ChatMessage, type RecipeAmendmentProposal } from '@/types/chat'
import type { ChatLocation } from './chat-location'

interface UseCookingPinArgs {
  /** The `cooking=<recipeId>` seed, the cook → chat hand-off. */
  cookingRecipeId: string | null
  location: ChatLocation
  messages: ChatMessage[]
  isStreaming: boolean
  /** Shared with the seed auto-send: the cook context rides on the first message only. */
  contextSentRef: MutableRefObject<boolean>
  applyAmendment: (msgId: string) => Promise<RecipeAmendmentProposal | null>
}

/**
 * The recipe pinned while cooking (the COOKING banner, its amendments and the
 * context the first message carries). Moved out of the old `/chat` page; the
 * only change is that "drop `?cooking=`" goes through `ChatLocation`.
 */
export function useCookingPin({
  cookingRecipeId,
  location,
  messages,
  isStreaming,
  contextSentRef,
  applyAmendment,
}: UseCookingPinArgs) {
  const [loadedRecipe, setLoadedRecipe] = useState<Recipe | null>(null)
  const [dismissedRecipeId, setDismissedRecipeId] = useState<string | null>(null)

  // Two-tab double deduction guard (PR #475), part 1: `cookingRecipe` below
  // reads `isCookSessionEnded` at render, which goes stale the instant a
  // *different* tab confirms this same recipe's deduction. `cookTick` has no
  // meaning of its own; bumping it forces this tab to recompute `cookingRecipe`
  // (and hide the stale COOKING banner) the moment that happens.
  const [, setCookTick] = useState(0)
  useEffect(() => {
    const handleStorage = () => setCookTick((n) => n + 1)
    window.addEventListener('storage', handleStorage)
    return () => window.removeEventListener('storage', handleStorage)
  }, [])

  // Load the recipe named by `cooking=`.
  useEffect(() => {
    if (!cookingRecipeId) return
    let cancelled = false
    contextSentRef.current = false
    fetchRecipe(cookingRecipeId)
      .then((recipe) => {
        if (!cancelled) setLoadedRecipe(recipe)
      })
      .catch(() => {
        // Recipe unavailable — chat still works, just without the context card
        if (!cancelled) setLoadedRecipe(null)
      })
    return () => {
      cancelled = true
    }
  }, [cookingRecipeId, contextSentRef])

  // Derived, not stored: the card shows only while the loaded recipe still
  // matches the param and hasn't been dismissed. #440 — also gated on the
  // persisted cook-session record, which is what survives a navigation from a
  // cook confirmed elsewhere.
  const cookingRecipe =
    cookingRecipeId &&
    cookingRecipeId !== dismissedRecipeId &&
    !isCookSessionEnded(cookingRecipeId) &&
    loadedRecipe?.id === cookingRecipeId
      ? loadedRecipe
      : null

  // The amendment on record for the recipe being cooked (#489/#490).
  const amendedCook = cookingRecipe && cookingRecipeId ? getAmendedCook(cookingRecipeId) : null

  // Strip a `cooking=` that names an already-ended session (the hand-off right
  // after a confirmed deduction, or a stale link).
  useEffect(() => {
    if (cookingRecipeId && isCookSessionEnded(cookingRecipeId)) {
      location.replaceQuery('')
    }
  }, [cookingRecipeId, location])

  /**
   * Attach the cook context to the first message of the conversation only.
   * Derived from `cookingRecipeId`, known synchronously, NOT from
   * `loadedRecipe`, so the pin never races the client fetch (#155).
   */
  const takeCookingContext = (): Record<string, unknown> | undefined => {
    if (contextSentRef.current || isStreaming) return undefined
    const context = cookingContextForId(cookingRecipeId)
    if (!context || !cookingRecipeId) return undefined
    contextSentRef.current = true
    // #489/#490: pin what is actually being cooked. A confirmed amendment on
    // record wins; otherwise, once the recipe has loaded, the full pin lets the
    // very first turn already carry an amendment. Before either is known, the
    // id-only pin still works (#155).
    const amended = getAmendedCook(cookingRecipeId)
    if (amended) {
      return {
        ...cookingPinContext(
          cookingRecipeId,
          amended.recipeTitle || loadedRecipe?.title || '',
          amended.ingredients,
        ),
      }
    }
    if (loadedRecipe?.id === cookingRecipeId) {
      return {
        ...cookingPinContext(
          cookingRecipeId,
          loadedRecipe.title,
          loadedRecipe.ingredients.map((ing) =>
            typeof ing === 'string'
              ? ing
              : { name: ing.name, quantity: ing.quantity ?? null, unit: ing.unit ?? null },
          ),
        ),
      }
    }
    return { ...context }
  }

  /**
   * Ends the pinned cooking session: hides the banner immediately, then drops
   * `cooking=` so a reopen doesn't resurrect it. Takes the id explicitly: the
   * cook-completion path passes the id it just cooked.
   */
  const endCookingSession = (recipeId: string | null) => {
    if (!recipeId) return
    setDismissedRecipeId(recipeId)
    if (cookingRecipeId === recipeId) location.replaceQuery('')
  }

  const dismissCookingCard = () => {
    // Walking away from the cook drops an amendment made during it (#489).
    if (cookingRecipeId) clearAmendedCook(cookingRecipeId)
    endCookingSession(cookingRecipeId)
  }

  /**
   * "Update what I'm cooking" (#489). Recorded here only once the AI service
   * confirmed it, so a failed apply changes nothing.
   */
  const handleApplyAmendment = async (msgId: string) => {
    if (!cookingRecipeId) return
    const applied = await applyAmendment(msgId)
    if (!applied) return
    saveAmendedCook(cookingRecipeId, {
      title: applied.recipe_title ?? cookingRecipe?.title ?? loadedRecipe?.title,
      ingredients: amendedLinesFromProposal(applied),
      changeSummary: applied.change_summary,
    })
    setCookTick((n) => n + 1)
  }

  // Only the newest amendment card can be acted on (each one is the model's
  // full list, so an older one would roll a later change back).
  let latestAmendmentMsgId: string | null = null
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'assistant' && isRecipeAmendmentProposal(m.response?.proposal)) {
      latestAmendmentMsgId = m.id
      break
    }
  }

  const cookIsLive = Boolean(
    cookingRecipeId && cookingRecipeId !== dismissedRecipeId && !isCookSessionEnded(cookingRecipeId),
  )

  /** Whether a message's amendment card can be applied right now. */
  const isAmendmentActionable = (msg: ChatMessage): boolean =>
    cookIsLive &&
    msg.id === latestAmendmentMsgId &&
    isRecipeAmendmentProposal(msg.response?.proposal) &&
    msg.response.proposal.recipe_id === cookingRecipeId &&
    Boolean(msg.response.request_id)

  return {
    cookingRecipe,
    amendedCook,
    takeCookingContext,
    endCookingSession,
    dismissCookingCard,
    handleApplyAmendment,
    isAmendmentActionable,
  }
}
