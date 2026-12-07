'use client'

import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react'
import { applyCookAmendment, rejectPantryProposal } from '@/lib/api/chat'
import type { AmendmentCardState, ChatMessage, RecipeAmendmentProposal } from '@/types/chat'
import { isRecipeAmendmentProposal } from '@/types/chat'

/**
 * The "Update what I'm cooking" cards (#489/#490), by message id. Separate from
 * the pantry cards: an amendment is confirmed through a different call, writes
 * no pantry rows and has nothing to merge or narrow on failure. Part of
 * `useChat`, split out with no behaviour change.
 */
export function useCookAmendmentCards(
  messagesRef: MutableRefObject<ChatMessage[]>,
  conversationIdRef: MutableRefObject<string | null>,
) {
  const [amendmentStates, setAmendmentStates] = useState<Record<string, AmendmentCardState>>({})
  const [amendmentErrors, setAmendmentErrors] = useState<Record<string, string>>({})
  const amendmentStatesRef = useRef(amendmentStates)
  useEffect(() => {
    amendmentStatesRef.current = amendmentStates
  }, [amendmentStates])

  /** Replace every card's state (a restored thread, or a new chat with `{}`). */
  const resetAmendments = useCallback((states: Record<string, AmendmentCardState>) => {
    setAmendmentStates(states)
    setAmendmentErrors({})
    amendmentStatesRef.current = states
  }, [])

  /** A reply carrying an amendment gets its own pending card. It never merges. */
  const registerAmendment = useCallback((msgId: string) => {
    setAmendmentStates((prev) => ({ ...prev, [msgId]: 'pending' }))
    amendmentStatesRef.current = { ...amendmentStatesRef.current, [msgId]: 'pending' }
  }, [])

  /**
   * Confirm the amendment on `msgId`'s card through the AI service.
   *
   * Fails closed, like the pantry card: the card reads `applying` while the call
   * is in flight, `applied` only once the service has written the amended list
   * into the conversation's pinned cook and recorded the turn, and `failed`
   * (retryable, with the reason) otherwise. Resolves to the applied proposal so
   * the caller can store what was cooked, or `null` when nothing was applied.
   */
  const applyAmendment = useCallback(
    async (msgId: string): Promise<RecipeAmendmentProposal | null> => {
      const state = amendmentStatesRef.current[msgId]
      if (state !== 'pending' && state !== 'failed') return null

      const msg = messagesRef.current.find((m) => m.id === msgId)
      const proposal = msg?.response?.proposal
      const convId = conversationIdRef.current
      const requestId = msg?.response?.request_id
      if (!isRecipeAmendmentProposal(proposal) || !convId || !requestId) return null

      // Claimed synchronously so a double tap cannot reach the service twice.
      amendmentStatesRef.current = { ...amendmentStatesRef.current, [msgId]: 'applying' }
      setAmendmentStates((prev) => ({ ...prev, [msgId]: 'applying' }))
      setAmendmentErrors((prev) => {
        const next = { ...prev }
        delete next[msgId]
        return next
      })

      try {
        await applyCookAmendment({ conversationId: convId, requestId, proposal })
        amendmentStatesRef.current = { ...amendmentStatesRef.current, [msgId]: 'applied' }
        setAmendmentStates((prev) => ({ ...prev, [msgId]: 'applied' }))
        return proposal
      } catch (err) {
        amendmentStatesRef.current = { ...amendmentStatesRef.current, [msgId]: 'failed' }
        setAmendmentStates((prev) => ({ ...prev, [msgId]: 'failed' }))
        setAmendmentErrors((prev) => ({
          ...prev,
          [msgId]: err instanceof Error ? err.message : "Couldn't update what you're cooking",
        }))
        return null
      }
    },
    [messagesRef, conversationIdRef],
  )

  /**
   * "Keep original": the card reads dismissed at once, and the dismissal is
   * recorded on the persisted turn (the same `POST /v1/workflows/reject` a
   * pantry card uses) so a reload shows it dismissed. Fire and forget.
   */
  const dismissAmendment = useCallback(
    (msgId: string) => {
      const state = amendmentStatesRef.current[msgId]
      if (state === 'applied' || state === 'applying') return
      amendmentStatesRef.current = { ...amendmentStatesRef.current, [msgId]: 'dismissed' }
      setAmendmentStates((prev) => ({ ...prev, [msgId]: 'dismissed' }))
      const convId = conversationIdRef.current
      const requestId = messagesRef.current.find((m) => m.id === msgId)?.response?.request_id
      if (!convId || !requestId) return
      try {
        Promise.resolve(rejectPantryProposal(convId, [requestId])).catch(() => {})
      } catch {
        // Best effort only.
      }
    },
    [messagesRef, conversationIdRef],
  )

  return {
    amendmentStates,
    amendmentErrors,
    resetAmendments,
    registerAmendment,
    applyAmendment,
    dismissAmendment,
  }
}
