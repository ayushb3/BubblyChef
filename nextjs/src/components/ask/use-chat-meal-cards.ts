'use client'

import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { createMeal, updateMeal } from '@/lib/api/meals'
import { buildCreateMealPayload } from '@/lib/meal-chat-helpers'
import type { MealProposal } from '@/types/chat'

export type MealOpenState = 'idle' | 'pending' | 'opened'
export type MealSaveState = 'idle' | 'saving' | 'saved' | 'error'

/**
 * The compact meal card's Open meal / Save meal (issue #650), moved out of the
 * old `/chat` page unchanged. `navigate` leaves for the meal page.
 */
export function useChatMealCards(navigate: (href: string) => void) {
  const queryClient = useQueryClient()
  /** msgId → the created meal's { id, isDraft }, set the first time Open or Save succeeds. */
  const [mealIds, setMealIds] = useState<Record<string, { id: string; isDraft: boolean }>>({})
  const [mealOpenStates, setMealOpenStates] = useState<Record<string, MealOpenState>>({})
  const [mealSaveStates, setMealSaveStates] = useState<Record<string, MealSaveState>>({})
  /**
   * msgId → a counter bumped by a tap on the meal-ready "Save this meal" pill
   * (issue #651, §4). The compact RecipeCard's `focusSaveToken` scrolls to,
   * focuses and highlights its own Save meal button on each change — the pill
   * itself writes nothing; the card's button is still the one confirm.
   */
  const [mealSaveFocus, setMealSaveFocus] = useState<Record<string, number>>({})
  /** In-flight POST promises keyed by msgId — the double-creation guard Open and Save share. */
  const mealCreateInFlight = useRef<Map<string, Promise<{ id: string; isDraft: boolean }>>>(new Map())

  /**
   * Resolves this message's meal id, creating it via `POST /api/meals` if it
   * doesn't exist yet. Shared by Open and Save so a tap on either while the
   * other's create is in flight reuses the same promise (contract: "A second
   * tap never creates a second meal").
   */
  const ensureMeal = (
    msgId: string,
    proposal: MealProposal,
    isDraft: boolean,
  ): Promise<{ id: string; isDraft: boolean }> => {
    const existing = mealIds[msgId]
    if (existing) return Promise.resolve(existing)

    const inflight = mealCreateInFlight.current.get(msgId)
    if (inflight) return inflight

    const promise = createMeal(buildCreateMealPayload(proposal, isDraft))
      .then((meal) => {
        const result = { id: meal.id, isDraft: meal.is_draft }
        setMealIds((prev) => ({ ...prev, [msgId]: result }))
        return result
      })
      .finally(() => {
        mealCreateInFlight.current.delete(msgId)
      })

    mealCreateInFlight.current.set(msgId, promise)
    return promise
  }

  /** Open meal: persists as a draft, then routes to the minimal meal page. */
  const handleOpenMeal = (msgId: string, proposal: MealProposal) => {
    if ((mealOpenStates[msgId] ?? 'idle') !== 'idle') return
    setMealOpenStates((prev) => ({ ...prev, [msgId]: 'pending' }))
    ensureMeal(msgId, proposal, true)
      .then(({ id }) => {
        setMealOpenStates((prev) => ({ ...prev, [msgId]: 'opened' }))
        navigate(`/meals/${id}`)
      })
      .catch(() => {
        setMealOpenStates((prev) => ({ ...prev, [msgId]: 'idle' }))
      })
  }

  /**
   * Save meal: `POST`s with `is_draft: false` if nothing exists for this card
   * yet, or `PUT { promote: true }` if Open meal already created a draft. The
   * resolved `isDraft` flag decides, not which button was tapped first, so a
   * race between the two buttons always ends in one meal.
   */
  const handleSaveMeal = (msgId: string, proposal: MealProposal) => {
    const state = mealSaveStates[msgId] ?? 'idle'
    if (state === 'saving' || state === 'saved') return
    setMealSaveStates((prev) => ({ ...prev, [msgId]: 'saving' }))

    ensureMeal(msgId, proposal, false)
      .then(async ({ id, isDraft }) => {
        if (isDraft) {
          await updateMeal(id, { promote: true })
          setMealIds((prev) => ({ ...prev, [msgId]: { id, isDraft: false } }))
        }
        setMealSaveStates((prev) => ({ ...prev, [msgId]: 'saved' }))
        queryClient.invalidateQueries({ queryKey: ['bubbles'] })
      })
      .catch(() => {
        setMealSaveStates((prev) => ({ ...prev, [msgId]: 'error' }))
      })
  }

  const focusSaveMeal = (msgId: string) =>
    setMealSaveFocus((prev) => ({ ...prev, [msgId]: (prev[msgId] ?? 0) + 1 }))

  return {
    mealOpenStates,
    mealSaveStates,
    mealSaveFocus,
    handleOpenMeal,
    handleSaveMeal,
    focusSaveMeal,
  }
}
