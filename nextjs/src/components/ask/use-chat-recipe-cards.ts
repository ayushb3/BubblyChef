'use client'

import { useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { createRecipe } from '@/lib/api/recipes'
import { getAmendedCook } from '@/lib/cook-session'
import type { ChatRecipeData } from '@/types/chat'

export type RecipeSaveState = 'idle' | 'saving' | 'saved' | 'error'

/**
 * When set, the CookModal is open for this recipe. `mode` decides which
 * question it asks: 'preview' (what will this cost me, deducts nothing) or
 * 'confirm' (I cooked it, deduct now). `msgId` is carried so a preview that
 * proceeds to cooking can mark the originating card as started.
 */
export interface CookTarget {
  recipeId: string
  recipeTitle: string
  isDraft: boolean
  mode: 'preview' | 'confirm'
  msgId?: string
}

function persistRecipe(recipe: ChatRecipeData, options: { draft: boolean }) {
  return createRecipe({
    title: recipe.title,
    description: recipe.description,
    ingredients: recipe.ingredients,
    instructions: recipe.instructions,
    // Structured steps (issue #648) carried through from the proposal so
    // guided cook mode doesn't have to derive them again on first open.
    steps: recipe.steps,
    cuisine: recipe.cuisine,
    meal_type: recipe.meal_type,
    dietary_tags: recipe.dietary_tags,
    difficulty: recipe.difficulty,
    prep_time_minutes: recipe.prep_time_minutes,
    cook_time_minutes: recipe.cook_time_minutes,
    total_time_minutes: recipe.total_time_minutes,
    servings: recipe.servings,
    is_draft: options.draft,
  })
}

/**
 * The chat recipe cards' own state: Save, the draft row a Cook tap creates, the
 * cook buttons' pending/started state and the CookModal target. Moved out of the
 * old `/chat` page unchanged.
 */
export function useChatRecipeCards() {
  const queryClient = useQueryClient()
  const [saveStates, setSaveStates] = useState<Record<string, RecipeSaveState>>({})
  /** Maps message id → saved recipe db id, populated after a successful save. */
  const [savedRecipeIds, setSavedRecipeIds] = useState<Record<string, string>>({})
  /** msgIds whose recipe row was created as a draft (is_draft: true). */
  const [draftRecipeIds, setDraftRecipeIds] = useState<Set<string>>(new Set())
  /** In-flight POST promises keyed by msgId — prevents double-tap from creating two rows. */
  const ensureInFlight = useRef<Map<string, Promise<{ id: string; isDraft: boolean }>>>(new Map())
  /**
   * msgIds whose recipe the user has started cooking. Once a card is in here it
   * stays inert for the life of the conversation (#269) — re-entering cook mode
   * or re-running the deduction on the same card is never what the user wants.
   */
  const [cookStartedIds, setCookStartedIds] = useState<Set<string>>(new Set())
  /** msgIds whose cook button is pending (draft POST in flight). Re-renders on change. */
  const [cookPending, setCookPending] = useState<Set<string>>(new Set())
  const [cookTarget, setCookTarget] = useState<CookTarget | null>(null)

  const handleSaveRecipe = async (msgId: string, recipe: ChatRecipeData) => {
    setSaveStates((prev) => ({ ...prev, [msgId]: 'saving' }))
    try {
      const saved = await persistRecipe(recipe, { draft: false })
      setSaveStates((prev) => ({ ...prev, [msgId]: 'saved' }))
      queryClient.invalidateQueries({ queryKey: ['bubbles'] })
      if (saved?.id) {
        setSavedRecipeIds((prev) => ({ ...prev, [msgId]: saved.id }))
      }
    } catch {
      setSaveStates((prev) => ({ ...prev, [msgId]: 'error' }))
    }
  }

  /** Reverse lookup: the msgId that owns a recipe db id. */
  const msgIdForRecipeId = (recipeId: string): string | undefined =>
    Object.keys(savedRecipeIds).find((k) => savedRecipeIds[k] === recipeId)

  /**
   * Returns { id, isDraft } for msgId, creating a draft row if needed.
   * isDraft is derived authoritatively inside this function:
   *   - pre-existing row → isDraft is whether msgId is already in draftRecipeIds
   *   - newly created draft → isDraft is always true (we just POSTed with is_draft:true)
   * Double-tap safe: a second call while the POST is in flight reuses the same promise.
   * On POST failure the promise rejects; callers must handle (buttons re-enable via finally).
   */
  const ensureRecipeId = (
    msgId: string,
    recipe: ChatRecipeData,
  ): Promise<{ id: string; isDraft: boolean }> => {
    const existing = savedRecipeIds[msgId]
    if (existing) return Promise.resolve({ id: existing, isDraft: draftRecipeIds.has(msgId) })

    const inflight = ensureInFlight.current.get(msgId)
    if (inflight) return inflight

    const promise = persistRecipe(recipe, { draft: true })
      .then((saved) => {
        // Cooking needs the new row's id, so an unreadable body is a failure here.
        if (!saved) throw new Error('Failed to persist draft recipe')
        setSavedRecipeIds((prev) => ({ ...prev, [msgId]: saved.id }))
        setDraftRecipeIds((prev) => new Set(prev).add(msgId))
        return { id: saved.id, isDraft: true }
      })
      .finally(() => {
        ensureInFlight.current.delete(msgId)
        setCookPending((prev) => {
          const next = new Set(prev)
          next.delete(msgId)
          return next
        })
      })

    ensureInFlight.current.set(msgId, promise)
    return promise
  }

  const markCookPending = (msgId: string) => setCookPending((prev) => new Set(prev).add(msgId))
  const markCookStarted = (msgId: string) => setCookStartedIds((prev) => new Set(prev).add(msgId))

  /** After a draft is promoted from the CookModal, it is a real library row. */
  const forgetDraft = (recipeId: string) =>
    setDraftRecipeIds((prev) => {
      const next = new Set(prev)
      const msgId = msgIdForRecipeId(recipeId)
      if (msgId) next.delete(msgId)
      return next
    })

  const cookStateFor = (msgId: string): 'idle' | 'pending' | 'started' =>
    cookPending.has(msgId) ? 'pending' : cookStartedIds.has(msgId) ? 'started' : 'idle'

  // Read once per cook sheet (keyed on the target), not on every render: the
  // sheet's confirm ends the cook and clears the record mid-render (#489).
  const cookTargetAmended = useMemo(
    () =>
      cookTarget?.mode === 'confirm'
        ? (getAmendedCook(cookTarget.recipeId)?.ingredients ?? null)
        : null,
    [cookTarget],
  )

  return {
    saveStates,
    savedRecipeIds,
    draftRecipeIds,
    cookTarget,
    setCookTarget,
    cookTargetAmended,
    handleSaveRecipe,
    msgIdForRecipeId,
    ensureRecipeId,
    markCookPending,
    markCookStarted,
    forgetDraft,
    cookStateFor,
  }
}
