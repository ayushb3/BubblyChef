'use client'

import { useState, useRef, useCallback, useEffect } from 'react'
import { streamChatMessage, fetchChatHistory, dismissUnansweredTurn } from '@/lib/api/chat'
import type { ChatMessage, ChatResponse } from '@/types/chat'
import { isRecipeAmendmentProposal } from '@/types/chat'
import { buildRestoredThread } from '@/lib/chat-restore'
import {
  readStoredConversationId,
  writeStoredConversationId,
  clearStoredConversationId,
} from '@/hooks/chat/conversation-storage'
import { usePantryProposalCards } from '@/hooks/chat/usePantryProposalCards'
import { useCookAmendmentCards } from '@/hooks/chat/useCookAmendmentCards'

export interface UseChatOptions {
  /**
   * Skip auto-resuming a persisted conversation on mount. Used when Ask Bubbles
   * opens with its own seed (`ask=`, `use=`, `cooking=`, …) that should start a
   * fresh, purpose-built conversation rather than silently resuming whatever
   * was last open.
   */
  skipResume?: boolean
}

/**
 * Chat state machine hook: messages, streaming, conversation identity and
 * resume, sending (with retry / dismiss of a failed send). The cards a reply can
 * carry keep their own state beside it:
 *
 *  - `hooks/chat/usePantryProposalCards.ts`  pantry proposal cards
 *  - `hooks/chat/useCookAmendmentCards.ts`   "Update what I'm cooking" cards
 *  - `hooks/chat/conversation-storage.ts`    the persisted conversation id
 */
export function useChat(options?: UseChatOptions) {
  const skipResume = options?.skipResume ?? false

  // Both server and first client render start empty/null — reading
  // localStorage happens only inside an effect below, so there is no
  // server/client markup mismatch on hydration.
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [isStreaming, setIsStreaming] = useState(false)
  const [conversationId, setConversationId] = useState<string | null>(null)
  const streamAbortRef = useRef<AbortController | null>(null)
  const historyLoaded = useRef(false)
  // Guards against `sendMessage` racing the in-flight history fetch below: if
  // the user sends before the fetch resolves, the resolution must not clobber
  // the message(s) that arrived in the meantime.
  const hasSentRef = useRef(false)
  // True only while a stored conversation id exists and its history fetch is
  // in flight. Gates the empty-state UI so the welcome screen doesn't flash
  // before the restored messages appear.
  const [isResuming, setIsResuming] = useState(() => {
    if (skipResume) return false
    return Boolean(readStoredConversationId())
  })

  // Mirror messages for synchronous reads when a streamed reply settles —
  // sendMessage's closure over render-time `messages` would be stale by then.
  const messagesRef = useRef(messages)
  useEffect(() => {
    messagesRef.current = messages
  }, [messages])
  // The conversation an approve/reject records against (#444). Read through a
  // ref, never a closure: on a fresh mount the id is only set inside the resume
  // effect, after the first render, so a captured value would be null.
  const conversationIdRef = useRef(conversationId)
  useEffect(() => {
    conversationIdRef.current = conversationId
  }, [conversationId])

  const pantry = usePantryProposalCards(messagesRef, setMessages, conversationIdRef)
  const amendments = useCookAmendmentCards(messagesRef, conversationIdRef)
  const { resetPantryCards, findOpenCardBefore, mergeCardForward, registerPantryTurn } = pantry
  const { resetAmendments, registerAmendment } = amendments

  // ── History loading / resume ─────────────────────────────────────────────

  useEffect(() => {
    // The guard is set on *every* path through this effect on its FIRST run —
    // including the skipped one. `skipResume` can flip true → false on a live
    // conversation (a seed dropped after use), and that later re-run must not
    // read storage and overwrite the live thread (#265 follow-up).
    if (historyLoaded.current) return
    historyLoaded.current = true
    if (skipResume) return

    const storedId = readStoredConversationId()
    if (!storedId) return

    // Set synchronously, not after the fetch resolves: a send while the fetch is
    // in flight must reuse this id, not mint a second one. (localStorage is an
    // external system read once on mount, which is what this effect is for.)
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setConversationId(storedId)
    conversationIdRef.current = storedId

    fetchChatHistory(storedId)
      .then((turns) => {
        // A send that happened while this fetch was in flight owns the thread.
        if (hasSentRef.current) { setIsResuming(false); return }

        // A persisted id with no history must not silently attach new messages
        // to invisible prior context — clear it and start fresh.
        if (!turns || turns.length === 0) {
          clearStoredConversationId()
          setConversationId(null)
          setIsResuming(false)
          return
        }

        // Cards restore from the outcome the AI service recorded on the
        // persisted turns, so a card is live only if it was never handled
        // (#444, #490). The mapper never throws.
        const restored = buildRestoredThread(turns, storedId)
        setMessages(restored.messages)
        resetPantryCards(restored)
        resetAmendments(restored.amendmentStates)
        setIsResuming(false)
      })
      .catch(() => {
        if (hasSentRef.current) { setIsResuming(false); return }
        // History fetch failed — the id is unusable. Clear it.
        clearStoredConversationId()
        setConversationId(null)
        setIsResuming(false)
      })
  }, [skipResume, resetPantryCards, resetAmendments])

  // ── Send message ─────────────────────────────────────────────────────────

  /**
   * Send a message. `context` is optional extra payload for the AI workflow
   * (e.g. `{ cooking_recipe: {...} }` after the Cook flow hands off to chat).
   * `forcedIntent` is set by the confirm-band to deterministically route the
   * turn without going through the classifier.
   */
  const sendMessage = useCallback(
    (
      text: string,
      context?: Record<string, unknown> | null,
      forcedIntent?: 'recipe_card' | 'recipe_brainstorm' | null,
      forcedIntentSource?: string | null,
    ) => {
      const trimmed = text.trim()
      if (!trimmed || isStreaming) return

      // Marks the thread as owned by this send, so a still-in-flight resume
      // fetch (above) knows not to overwrite it when it resolves.
      hasSentRef.current = true

      // Ensure we have a conversation ID
      let convId = conversationId
      if (!convId) {
        convId = crypto.randomUUID()
        setConversationId(convId)
        conversationIdRef.current = convId
        // Persist as soon as the conversation actually exists, so it becomes
        // resumable after navigation even if the user never returns before
        // sending another message.
        writeStoredConversationId(convId)
      }

      const userMsg: ChatMessage = {
        id: crypto.randomUUID(),
        role: 'user',
        content: trimmed,
        timestamp: new Date(),
      }

      const assistantMsgId = crypto.randomUUID()
      const placeholderMsg: ChatMessage = {
        id: assistantMsgId,
        role: 'assistant',
        content: '',
        timestamp: new Date(),
      }

      setMessages((prev) => [...prev, userMsg, placeholderMsg])
      setIsStreaming(true)

      const abortController = new AbortController()
      streamAbortRef.current = abortController

      streamChatMessage(
        {
          message: trimmed,
          conversation_id: convId,
          ...(context ? { context } : {}),
          ...(forcedIntent ? { forced_intent: forcedIntent } : {}),
          ...(forcedIntent && forcedIntentSource
            ? { forced_intent_source: forcedIntentSource }
            : {}),
        },

        // onToken — append each token to the placeholder
        (token: string) => {
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === assistantMsgId
                ? { ...msg, content: msg.content + token }
                : msg,
            ),
          )
        },

        // onDone — attach the full response envelope
        (response: ChatResponse) => {
          setIsStreaming(false)
          streamAbortRef.current = null

          const fallbackContent =
            response.assistant_message ||
            "I'm not sure how to help with that. Try asking about recipes or groceries!"

          // A pantry turn joins the nearest still-open card (one card per "add
          // session"); the card moves forward onto this turn.
          const mergeTargetId = findOpenCardBefore(response, assistantMsgId)

          setMessages((prev) => {
            if (mergeTargetId) {
              return mergeCardForward(prev, mergeTargetId, assistantMsgId, response, fallbackContent)
            }
            return prev.map((msg) =>
              msg.id === assistantMsgId
                ? {
                    ...msg,
                    content: msg.content || fallbackContent,
                    intent: response.intent,
                    response,
                    ...(response.next_action === 'confirm_choice'
                      ? { confirmSource: trimmed }
                      : {}),
                  }
                : msg,
            )
          })

          // A mid-cook amendment (#489) gets its own card state. It never merges.
          if (response.intent === 'cooking_help' && isRecipeAmendmentProposal(response.proposal)) {
            registerAmendment(assistantMsgId)
          }

          registerPantryTurn(response, assistantMsgId, mergeTargetId)
        },

        // onError
        (err: Error) => {
          setIsStreaming(false)
          streamAbortRef.current = null
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === assistantMsgId
                ? {
                    ...msg,
                    // A hung stream (the idle watchdog in streamChatMessage) reads as
                    // what it is, not as a crash; either way Retry / Dismiss follow.
                    content:
                      err.name === 'ChatStreamTimeoutError'
                        ? 'Bubbly took too long to answer. Try again?'
                        : err.name === 'ChatRateLimitedError'
                          ? err.message
                          : `Oops! Something went wrong (${err.message}). Please try again!`,
                    // Remember exactly what was sent so Retry is identical (#847).
                    sendFailure: {
                      text: trimmed,
                      context: context ?? null,
                      forcedIntent: forcedIntent ?? null,
                      forcedIntentSource: forcedIntentSource ?? null,
                    },
                  }
                : msg,
            ),
          )
        },

        abortController.signal,

        {
          // Chips land after the envelope (issue #498); the turn is already
          // settled and the input unlocked by then.
          onFollowUps: (suggestions: string[]) => {
            setMessages((prev) =>
              prev.map((msg) =>
                msg.id === assistantMsgId && msg.response
                  ? {
                      ...msg,
                      response: {
                        ...msg.response,
                        metadata: {
                          ...msg.response.metadata,
                          follow_up_suggestions: suggestions,
                          follow_ups_pending: false,
                        },
                      },
                    }
                  : msg,
              ),
            )
          },
          // However the stream ended, stop waiting for chips; a reply that
          // never got them falls back to the static set.
          onStreamEnd: () => {
            setMessages((prev) =>
              prev.map((msg) =>
                msg.id === assistantMsgId && msg.response?.metadata?.follow_ups_pending === true
                  ? {
                      ...msg,
                      response: {
                        ...msg.response,
                        metadata: { ...msg.response.metadata, follow_ups_pending: false },
                      },
                    }
                  : msg,
              ),
            )
          },
        },
      )
    },
    [isStreaming, conversationId, findOpenCardBefore, mergeCardForward, registerAmendment, registerPantryTurn],
  )

  // ── Cancel stream ────────────────────────────────────────────────────────

  const cancelStream = useCallback(() => {
    if (streamAbortRef.current) {
      streamAbortRef.current.abort()
      streamAbortRef.current = null
    }
    setIsStreaming(false)
  }, [])

  // ── New chat ─────────────────────────────────────────────────────────────

  const startNewChat = useCallback(() => {
    cancelStream()
    setMessages([])
    setConversationId(null)
    conversationIdRef.current = null
    clearStoredConversationId()
    resetPantryCards(null)
    resetAmendments({})
    historyLoaded.current = false
  }, [cancelStream, resetPantryCards, resetAmendments])

  // ── Chip tap send (interrupts streaming) ────────────────────────────────
  // Clarification pill taps need to send even while a prior response is
  // streaming — the user has already seen enough to respond. Abort the
  // current stream first so sendMessage's isStreaming guard doesn't block it.
  //
  // `context` (issue #651, §1c/§4) forwards a stamped pill's request context
  // (e.g. `{ meal_followup: true }`) straight through to `sendMessage` — set
  // only by the resolver, never from model output.
  const sendChipMessage = useCallback(
    (text: string, context?: Record<string, unknown> | null) => {
      if (streamAbortRef.current) {
        streamAbortRef.current.abort()
        streamAbortRef.current = null
        setIsStreaming(false)
      }
      sendMessage(text, context)
    },
    [sendMessage],
  )

  // ── Failed send: Retry / Dismiss (#847) ──────────────────────────────────

  /** Drop a failed reply and the user bubble that triggered it; returns what was sent. */
  const takeFailedSend = useCallback((failedId: string) => {
    const list = messagesRef.current
    const at = list.findIndex((m) => m.id === failedId)
    const failure = at >= 0 ? list[at].sendFailure : undefined
    if (!failure) return null
    const userId = list[at - 1]?.role === 'user' ? list[at - 1].id : null
    setMessages((prev) => prev.filter((m) => m.id !== failedId && m.id !== userId))
    return failure
  }, [])

  /**
   * Resend a failed turn: the identical text, context and forced intent, once.
   * The failed pair is replaced by the fresh send, so the thread keeps a single
   * user bubble for it.
   */
  const retryFailedSend = useCallback(
    (failedId: string) => {
      if (isStreaming) return
      const failure = takeFailedSend(failedId)
      if (!failure) return
      sendMessage(failure.text, failure.context, failure.forcedIntent, failure.forcedIntentSource)
    },
    [isStreaming, takeFailedSend, sendMessage],
  )

  /**
   * Drop a failed turn without resending; returns its text so the page can put it back in the input.
   *
   * The AI service stored the user turn before the reply failed, so Dismiss also
   * asks it to delete that unanswered turn (#871); otherwise it returns on reload.
   * The dismissed text goes along so the service deletes only a matching turn.
   * Fire and forget: if the call fails the bubble is still gone and the turn is
   * simply restored on the next reload, as it was before.
   */
  const dismissFailedSend = useCallback(
    (failedId: string): string | null => {
      const failure = takeFailedSend(failedId)
      if (!failure) return null
      const convId = conversationIdRef.current
      if (convId) {
        dismissUnansweredTurn(convId, failure.text).catch((err: unknown) => {
          console.warn('[useChat] Could not delete the dismissed turn:', err)
        })
      }
      return failure.text
    },
    [takeFailedSend],
  )

  // ── Confirm-band send ────────────────────────────────────────────────────
  // Called when the user taps a confirm-band button. Aborts any in-flight
  // stream (same as sendChipMessage), then sends the button label as the
  // visible user turn with forced_intent set so the backend bypasses the
  // classifier entirely and routes deterministically.
  const sendConfirmChoice = useCallback(
    (
      label: string,
      forcedIntent: 'recipe_card' | 'recipe_brainstorm',
      source?: string | null,
    ) => {
      if (streamAbortRef.current) {
        streamAbortRef.current.abort()
        streamAbortRef.current = null
        setIsStreaming(false)
      }
      sendMessage(label, null, forcedIntent, source)
    },
    [sendMessage],
  )

  return {
    messages,
    isStreaming,
    isResuming,
    conversationId,
    proposalStates: pantry.proposalStates,
    proposalErrors: pantry.proposalErrors,
    proposalFailedNames: pantry.proposalFailedNames,
    amendmentStates: amendments.amendmentStates,
    amendmentErrors: amendments.amendmentErrors,
    sendMessage,
    sendChipMessage,
    sendConfirmChoice,
    retryFailedSend,
    dismissFailedSend,
    cancelStream,
    startNewChat,
    approveProposal: pantry.approveProposal,
    rejectProposal: pantry.rejectProposal,
    updateProposalActions: pantry.updateProposalActions,
    applyAmendment: amendments.applyAmendment,
    dismissAmendment: amendments.dismissAmendment,
  }
}
