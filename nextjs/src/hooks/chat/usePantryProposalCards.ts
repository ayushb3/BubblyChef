'use client'

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { notifyPantryChanged } from '@/lib/pantry-changed'
import { applyPantryProposal, rejectPantryProposal } from '@/lib/api/chat'
import type {
  ChatMessage,
  ChatResponse,
  PantryProposalAction,
  PantryProposalData,
  PendingProposal,
} from '@/types/chat'
import {
  getClarificationSuggestions,
  mergeTermSuggestions,
  mergeActions,
  filterResolvedTerms,
  proposalActionKey,
} from '@/types/chat'

export type ProposalCardState = 'pending' | 'approving' | 'approved' | 'rejected' | 'failed'

/** Everything a restored thread carries for its pantry cards (`buildRestoredThread`). */
export interface RestoredPantryCards {
  pendingProposals: Record<string, PendingProposal>
  proposalStates: Record<string, ProposalCardState>
  proposalErrors: Record<string, string>
  proposalFailedNames: Record<string, string[]>
}

/**
 * Chat's pantry proposal cards: one card per "add session" that follows the
 * conversation forward, approve (with retry of only the failed rows), reject,
 * and inline quantity edits. Part of `useChat`, split out with no behaviour
 * change; `useChat` owns the messages and calls in here when a turn settles.
 */
export function usePantryProposalCards(
  messagesRef: MutableRefObject<ChatMessage[]>,
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>,
  conversationIdRef: MutableRefObject<string | null>,
) {
  const queryClient = useQueryClient()
  const [proposalStates, setProposalStates] = useState<Record<string, ProposalCardState>>({})
  const [proposalErrors, setProposalErrors] = useState<Record<string, string>>({})
  /**
   * Keys (`proposalActionKey`) of the actions a failed card will retry, per
   * message id. Set on every failure, cleared on success. The card keeps rows
   * that already applied read-only and opens the editor only on these.
   */
  const [proposalFailedNames, setProposalFailedNames] = useState<Record<string, string[]>>({})
  const proposalFailedNamesRef = useRef(proposalFailedNames)
  useEffect(() => {
    proposalFailedNamesRef.current = proposalFailedNames
  }, [proposalFailedNames])
  /**
   * The requestId + actions needed to call applyPantryProposal when the user
   * clicks "Add to Pantry", keyed by the message id that owns the card.
   */
  const [pendingProposals, setPendingProposals] = useState<Record<string, PendingProposal>>({})
  // Mirrors for synchronous reads when a streamed reply settles: a closure over
  // render-time state would be stale by then.
  const proposalStatesRef = useRef(proposalStates)
  useEffect(() => {
    proposalStatesRef.current = proposalStates
  }, [proposalStates])
  // The merge path needs the EDITED actions (which live only in
  // pendingProposals after updateProposalActions) to build the merged card.
  const pendingProposalsRef = useRef(pendingProposals)
  useEffect(() => {
    pendingProposalsRef.current = pendingProposals
  }, [pendingProposals])

  /** Replace every card (a restored thread, or `null` for a new chat). */
  const resetPantryCards = useCallback((restored: RestoredPantryCards | null) => {
    setPendingProposals(restored?.pendingProposals ?? {})
    setProposalStates(restored?.proposalStates ?? {})
    setProposalErrors(restored?.proposalErrors ?? {})
    setProposalFailedNames(restored?.proposalFailedNames ?? {})
  }, [])

  /**
   * The nearest earlier pantry card that's still open (pending). Both vague-only
   * turns (0 actions, new clarification pills) AND pill-tap turns (real actions
   * from a resolved term) merge there — one card per "add session", not one per
   * turn. Absent from the states map means never approved/rejected = pending.
   */
  const findOpenCardBefore = useCallback(
    (response: ChatResponse, assistantMsgId: string): string | null => {
      if (response.intent !== 'pantry_update') return null
      const priorMessages = messagesRef.current
      for (let i = priorMessages.length - 1; i >= 0; i--) {
        const candidate = priorMessages[i]
        if (candidate.id === assistantMsgId) continue
        const candidateProposal = candidate.response?.proposal as PantryProposalData | undefined
        const candidateState = proposalStatesRef.current[candidate.id]
        if (
          candidate.intent === 'pantry_update' &&
          (candidateProposal?.actions.length ?? 0) > 0 &&
          (candidateState === 'pending' || candidateState === undefined)
        ) {
          return candidate.id
        }
      }
      return null
    },
    [messagesRef],
  )

  /**
   * Moves the open card at `targetId` forward onto this turn (the latest
   * message), merged with this turn's actions and clarifications. The old turn
   * keeps its reply text but loses the card.
   */
  const mergeCardForward = useCallback(
    (
      prev: ChatMessage[],
      targetId: string,
      assistantMsgId: string,
      response: ChatResponse,
      fallbackContent: string,
    ): ChatMessage[] => {
      const proposal = response.proposal as PantryProposalData | null
      const hasActions = !!proposal && Array.isArray(proposal.actions) && proposal.actions.length > 0
      const targetMsg = prev.find((m) => m.id === targetId)
      const targetProposal = targetMsg?.response?.proposal as PantryProposalData | undefined

      // Fix #340 display/write desync: the edited actions from pendingProposals
      // are the merge base, NOT the message's original backend values.
      const editedBaseActions =
        pendingProposalsRef.current[targetId]?.actions ?? targetProposal?.actions ?? []

      const mergedProposal: PantryProposalData | null = targetProposal
        ? {
            ...targetProposal,
            actions: hasActions ? mergeActions(editedBaseActions, proposal!.actions) : editedBaseActions,
          }
        : null

      const mergedClarifications = filterResolvedTerms(
        mergeTermSuggestions(
          getClarificationSuggestions(targetMsg?.response),
          getClarificationSuggestions(response),
        ),
        mergedProposal?.actions ?? [],
      )

      return prev.map((msg) => {
        if (msg.id === targetId && msg.response) {
          return {
            ...msg,
            response: {
              ...msg.response,
              proposal: null,
              metadata: { ...msg.response.metadata, clarification_suggestions: [] },
            },
          }
        }
        // This turn: attach the merged card. Strip the verbose "(still with X
        // from earlier...)" prefix the backend prepends — the card makes the
        // context clear; the note is noise.
        if (msg.id === assistantMsgId) {
          const cleanContent = (msg.content || fallbackContent)
            .replace(/^\([^)]*(?:still with|still don't know)[^)]*\)\s*/i, '')
            .trim()
          return {
            ...msg,
            content: cleanContent,
            intent: response.intent,
            response: {
              ...response,
              proposal: mergedProposal,
              metadata: { ...response.metadata, clarification_suggestions: mergedClarifications },
            },
          }
        }
        return msg
      })
    },
    [],
  )

  /**
   * The card is now owned by this turn, whether it started fresh or was merged
   * from an earlier one: register its pending proposal so approve/reject
   * resolve. When merging, the original card's pending proposal migrates to
   * this turn (with this turn's actions layered on), or "Add to Pantry" on the
   * merged-forward card would silently no-op.
   */
  const registerPantryTurn = useCallback(
    (response: ChatResponse, assistantMsgId: string, mergeTargetId: string | null) => {
      const proposal = response.proposal as PantryProposalData | null
      const isPantryTurn = response.intent === 'pantry_update'
      const hasActions =
        isPantryTurn && !!proposal && Array.isArray(proposal.actions) && proposal.actions.length > 0

      if (mergeTargetId) {
        const targetId = mergeTargetId
        setPendingProposals((prev) => {
          const originalPending = prev[targetId]
          const next = { ...prev }
          delete next[targetId]
          if (originalPending) {
            const mergedActions = hasActions
              ? mergeActions(originalPending.actions, proposal!.actions)
              : originalPending.actions
            next[assistantMsgId] = {
              requestId: response.request_id ?? originalPending.requestId,
              actions: mergedActions,
              // The card now spans this turn too. Any pantry turn joins,
              // zero-action ones included: it owns the card, so its id must be
              // a chain member (#444).
              turnRequestIds: response.request_id
                ? [...originalPending.turnRequestIds, response.request_id]
                : originalPending.turnRequestIds,
            }
          } else if (isPantryTurn && proposal && 'actions' in proposal) {
            next[assistantMsgId] = {
              requestId: response.request_id,
              actions: proposal.actions,
              turnRequestIds: [response.request_id],
            }
          }
          return next
        })
        setProposalStates((prev) => {
          const next = { ...prev }
          delete next[targetId]
          next[assistantMsgId] = 'pending'
          return next
        })
      } else if (isPantryTurn && proposal && 'actions' in proposal) {
        setPendingProposals((prev) => ({
          ...prev,
          [assistantMsgId]: {
            requestId: response.request_id,
            actions: proposal.actions,
            turnRequestIds: [response.request_id],
          },
        }))
        setProposalStates((prev) => ({ ...prev, [assistantMsgId]: 'pending' }))
      }
    },
    [],
  )

  /**
   * Approve a chat-proposed pantry update through `/api/ai/workflows/apply`
   * (the same proxy the receipt-scan confirm uses). A non-success response flips
   * to 'failed' and stays retryable. On partial failure only the failed actions
   * are resent (the backend `add` path would double-count a replay).
   */
  const approveProposal = useCallback(
    async (msgId: string) => {
      const pending = pendingProposals[msgId]
      if (!pending) return

      setProposalStates((prev) => ({ ...prev, [msgId]: 'approving' }))
      setProposalErrors((prev) => {
        const next = { ...prev }
        delete next[msgId]
        return next
      })

      try {
        // Record the outcome on the persisted turns the card spans (#444).
        const convId = conversationIdRef.current
        const result = convId
          ? await applyPantryProposal(pending.requestId, pending.actions, {
              conversationId: convId,
              turnRequestIds: pending.turnRequestIds,
            })
          : await applyPantryProposal(pending.requestId, pending.actions)

        if (!result.success) {
          const hasNarrowed = Boolean(result.failedActions && result.failedActions.length > 0)
          if (hasNarrowed) {
            setPendingProposals((prev) => ({
              ...prev,
              [msgId]: { ...pending, actions: result.failedActions! },
            }))
          }
          // What the retry will send: the narrowed set, else the whole pending set.
          const retryActions = hasNarrowed ? result.failedActions! : pending.actions
          setProposalFailedNames((prev) => ({
            ...prev,
            [msgId]: retryActions.map(proposalActionKey),
          }))
          setProposalErrors((prev) => ({
            ...prev,
            [msgId]: result.errors[0] ?? 'Some items could not be added. Please try again.',
          }))
          setProposalStates((prev) => ({ ...prev, [msgId]: 'failed' }))
          return
        }

        setProposalStates((prev) => ({ ...prev, [msgId]: 'approved' }))
        setProposalFailedNames((prev) => {
          const next = { ...prev }
          delete next[msgId]
          return next
        })
        // The apply route awards pantry_add bubbles server-side (#520).
        queryClient.invalidateQueries({ queryKey: ['bubbles'] })
        // The approved proposal changed the pantry: refresh pantry-derived views (#784),
        // and the kitchen or pantry page the chat is open over, which keeps its own copy.
        notifyPantryChanged(queryClient)
      } catch (err) {
        // Nothing is known to have applied: every pending row stays retryable.
        setProposalFailedNames((prev) => ({
          ...prev,
          [msgId]: pending.actions.map(proposalActionKey),
        }))
        setProposalErrors((prev) => ({
          ...prev,
          [msgId]: err instanceof Error ? err.message : 'Failed to add items. Please try again.',
        }))
        setProposalStates((prev) => ({ ...prev, [msgId]: 'failed' }))
      }
    },
    [pendingProposals, queryClient, conversationIdRef],
  )

  /**
   * Update the pending actions for a proposal in place (an inline qty/unit
   * edit). Only actions already in the pending set are kept, so after a partial
   * failure an edit cannot bring back rows that already applied.
   */
  const updateProposalActions = useCallback((msgId: string, actions: PantryProposalAction[]) => {
    setPendingProposals((prev) => {
      const existing = prev[msgId]
      if (!existing) return prev
      const pendingKeys = new Set(existing.actions.map(proposalActionKey))
      return {
        ...prev,
        [msgId]: { ...existing, actions: actions.filter((a) => pendingKeys.has(proposalActionKey(a))) },
      }
    })
  }, [])

  /**
   * Reject a chat-proposed pantry update. The card flips at once; the dismissal
   * is also recorded on the persisted turns (#444), fire and forget.
   */
  const rejectProposal = useCallback(
    (msgId: string) => {
      // Dismissing after a partial failure leaves the rows that applied in the
      // pantry, so the card reads "Added" with only those rows (#444).
      const failedNames = proposalFailedNamesRef.current[msgId]
      const shown = messagesRef.current.find((m) => m.id === msgId)?.response?.proposal as
        | PantryProposalData
        | null
        | undefined
      const appliedRows =
        proposalStatesRef.current[msgId] === 'failed' && failedNames && shown?.actions
          ? shown.actions.filter((a) => !failedNames.includes(proposalActionKey(a)))
          : []
      if (appliedRows.length > 0) {
        setMessages((prev) =>
          prev.map((m) =>
            m.id === msgId && m.response
              ? { ...m, response: { ...m.response, proposal: { ...shown!, actions: appliedRows } } }
              : m,
          ),
        )
        setProposalStates((prev) => ({ ...prev, [msgId]: 'approved' }))
      } else {
        setProposalStates((prev) => ({ ...prev, [msgId]: 'rejected' }))
      }
      const pending = pendingProposalsRef.current[msgId]
      const convId = conversationIdRef.current
      if (!convId || !pending || pending.turnRequestIds.length === 0) return
      try {
        Promise.resolve(rejectPantryProposal(convId, pending.turnRequestIds)).catch(() => {})
      } catch {
        // Best effort only.
      }
    },
    [messagesRef, setMessages, conversationIdRef],
  )

  return {
    proposalStates,
    proposalErrors,
    proposalFailedNames,
    resetPantryCards,
    findOpenCardBefore,
    mergeCardForward,
    registerPantryTurn,
    approveProposal,
    updateProposalActions,
    rejectProposal,
  }
}
