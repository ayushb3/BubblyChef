/**
 * Chat API client — calls the AI service directly from the browser.
 *
 * Direct connection (not proxied through Next.js) to avoid
 * Vercel serverless function timeouts on long-running streams.
 */

import { createClient } from '@/lib/supabase/client'
import { proposalActionKey } from '@/types/chat'
import type {
  ChatRequest,
  ChatResponse,
  ConversationHistoryTurn,
  ConversationSession,
  AIHealthStatus,
  PantryProposalAction,
  RecipeAmendmentProposal,
} from '@/types/chat'

const AI_SERVICE_URL =
  process.env.NEXT_PUBLIC_AI_SERVICE_URL || 'http://localhost:8888'

/**
 * Get a fresh Supabase access token for Authorization header.
 */
async function getAuthToken(): Promise<string> {
  const supabase = createClient()
  const {
    data: { session },
  } = await supabase.auth.getSession()
  if (!session?.access_token) {
    throw new Error('Not authenticated')
  }
  return session.access_token
}

/**
 * Authenticated fetch wrapper for the AI service.
 */
async function aiFetch(
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const token = await getAuthToken()
  return fetch(`${AI_SERVICE_URL}${path}`, {
    ...init,
    headers: {
      ...init?.headers,
      Authorization: `Bearer ${token}`,
    },
  })
}

/**
 * Stream a chat message via SSE.
 *
 * Calls POST /v1/chat/stream on the AI service and parses the
 * Server-Sent Events stream. Each token is delivered to onToken,
 * the final envelope (with intent, proposal, etc.) to onDone.
 *
 * Ported from web/src/api/client.ts:487-556 with Supabase auth.
 */
/** Optional callbacks for events that can arrive after the envelope. */
export interface StreamExtras {
  /** Context-aware chip suggestions, sent after the envelope (issue #498). */
  onFollowUps?: (suggestions: string[]) => void
  /**
   * The stream is over — however it ended (clean close, error, abort). Lets
   * the caller stop waiting for a `follow_ups` event that will never come.
   */
  onStreamEnd?: () => void
  /**
   * How long the stream may go silent (no response headers yet, or no new
   * bytes) before it is given up on. Defaults to `CHAT_STREAM_IDLE_TIMEOUT_MS`.
   */
  idleTimeoutMs?: number
}

/**
 * A chat stream that goes this long without a byte is treated as hung (Kitchen
 * Answers PRD, known friction: "chat streams can hang with no timeout"). The
 * clock restarts on every chunk, so a long reply that keeps streaming is never
 * cut off; only silence is. Generous, because a recipe or meal reply can think
 * for a while before its first token.
 */
export const CHAT_STREAM_IDLE_TIMEOUT_MS = 60_000

/** `Error.name` of the error `onError` gets when a stream times out. */
export const CHAT_STREAM_TIMEOUT_ERROR = 'ChatStreamTimeoutError'

function streamTimeoutError(): Error {
  const err = new Error('Bubbly took too long to answer.')
  err.name = CHAT_STREAM_TIMEOUT_ERROR
  return err
}

/** `Error.name` of the error `onError` gets when this account is over its AI limit. */
export const CHAT_RATE_LIMITED_ERROR = 'ChatRateLimitedError'

/** The AI service's 429 carries a line written for the person in `detail`. */
async function rateLimitedError(response: Response): Promise<Error> {
  const body = (await response.json().catch(() => null)) as { detail?: unknown } | null
  const err = new Error(
    typeof body?.detail === 'string' ? body.detail : 'That was a lot at once. Try again in a minute.',
  )
  err.name = CHAT_RATE_LIMITED_ERROR
  return err
}

export async function streamChatMessage(
  request: ChatRequest,
  onToken: (token: string) => void,
  onDone: (response: ChatResponse) => void,
  onError: (error: Error) => void,
  signal?: AbortSignal,
  extra?: StreamExtras,
): Promise<void> {
  // The idle watchdog aborts this request, not the caller's: the caller's own
  // abort (Stop, a new chat) stays a silent, deliberate end, while a timeout
  // ends in `onError`, so the turn shows Retry / Dismiss instead of spinning.
  if (signal?.aborted) return
  const controller = new AbortController()
  const onCallerAbort = () => controller.abort()
  signal?.addEventListener('abort', onCallerAbort, { once: true })
  const idleMs = extra?.idleTimeoutMs ?? CHAT_STREAM_IDLE_TIMEOUT_MS
  let timedOut = false
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  let cancelReader: (() => void) | null = null
  const stopWatchdog = () => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = null
    signal?.removeEventListener('abort', onCallerAbort)
  }
  const armWatchdog = () => {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      timedOut = true
      controller.abort()
      cancelReader?.()
    }, idleMs)
  }
  armWatchdog()

  let response: Response
  try {
    response = await aiFetch('/v1/chat/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      signal: controller.signal,
    })
  } catch (err) {
    stopWatchdog()
    if (timedOut) {
      onError(streamTimeoutError())
      return
    }
    if ((err as DOMException)?.name === 'AbortError') return
    onError(err instanceof Error ? err : new Error(String(err)))
    return
  }

  if (!response.ok || !response.body) {
    stopWatchdog()
    onError(
      response.status === 429
        ? await rateLimitedError(response)
        : new Error(`Chat request failed: ${response.status}`),
    )
    return
  }

  const reader = response.body.getReader()
  cancelReader = () => {
    reader.cancel().catch(() => {})
  }
  armWatchdog()
  const decoder = new TextDecoder()
  let buffer = ''

  // The caller clears its streaming state only from `onDone`/`onError`, so a
  // stream that ends without emitting an `envelope` or `error` event (backend
  // crash mid-stream, dropped proxy connection, truncated body) used to leave
  // the UI streaming forever with no way out but a reload (#241). Track whether
  // a terminal callback actually fired and synthesise one if it did not.
  let settled = false
  const settle = (fn: () => void) => {
    if (settled) return
    settled = true
    fn()
  }

  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      armWatchdog()

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''

      let currentEventType = ''
      for (const line of lines) {
        if (line.startsWith('event: ')) {
          currentEventType = line.slice(7).trim()
        } else if (line.startsWith('data: ')) {
          const jsonStr = line.slice(6)
          let parsed: { type?: string; content?: string; data?: ChatResponse; message?: string }
          try {
            parsed = JSON.parse(jsonStr)
          } catch (err) {
            console.error('[streamChatMessage] Failed to parse SSE line:', err)
            continue
          }

          try {
            if (parsed.type === 'token' || currentEventType === 'token') {
              onToken(parsed.content ?? '')
              // 20ms visual throttle for streaming effect
              await new Promise((r) => setTimeout(r, 20))
            } else if (
              parsed.type === 'envelope' ||
              currentEventType === 'envelope'
            ) {
              settle(() => onDone(parsed.data as ChatResponse))
            } else if (
              parsed.type === 'follow_ups' ||
              currentEventType === 'follow_ups'
            ) {
              // `follow_ups` carries { suggestions }, not a ChatResponse (issue #498).
              const raw = (parsed.data as { suggestions?: unknown } | undefined)?.suggestions
              extra?.onFollowUps?.(
                Array.isArray(raw) ? raw.filter((s: unknown): s is string => typeof s === 'string') : [],
              )
            } else if (
              parsed.type === 'error' ||
              currentEventType === 'error'
            ) {
              // onError is the terminal callback for this branch, so if it
              // throws there is no second callback left to redispatch to —
              // swallow locally instead of letting it fall into the generic
              // "a callback threw" catch below, which would call onError a
              // second time for the same event.
              try {
                settle(() =>
                  onError(new Error(parsed.message ?? 'Stream error')),
                )
              } catch (onErrorErr) {
                console.error(
                  '[streamChatMessage] onError callback itself threw:',
                  onErrorErr,
                )
              }
              return
            }
            // 'done' event is informational; envelope follows it
          } catch (err) {
            // onToken/onDone threw (onError's own throw is handled above and
            // never reaches here). `settle()` marks itself settled before
            // invoking its callback, so if onDone threw, `settled` is already
            // true; go around `settle()` directly so this corrective error
            // still reaches the caller. Mark `settled` here too (it may still
            // be false, e.g. a throwing onToken) so the `finally` block's
            // fallback onError does not fire a second terminal callback on
            // top of this one.
            //
            // Bypassing `settle()` means "exactly one terminal callback"
            // (#241) now also relies on the backend sending nothing after the
            // envelope: every envelope yield in ai-service's workflows/router.py
            // is followed by `return`. If that ever changes, a callback throwing
            // on a later line would overwrite a reply that already rendered.
            console.error(
              '[streamChatMessage] Callback threw while handling SSE line:',
              err,
            )
            settled = true
            onError(err instanceof Error ? err : new Error(String(err)))
            return
          }
        }
      }
    }
  } catch (err) {
    // An abort is a deliberate user action; the caller already reset its own
    // state when it aborted, so mark this settled without firing a callback.
    if (timedOut) {
      settle(() => onError(streamTimeoutError()))
      return
    }
    if ((err as DOMException)?.name === 'AbortError') {
      settled = true
      return
    }
    settle(() => onError(err instanceof Error ? err : new Error(String(err))))
  } finally {
    stopWatchdog()
    try {
      reader.releaseLock()
    } catch {
      // Already released by a cancel; nothing to do.
    }
    // Reached when the body closed (or the watchdog cut it) with no envelope.
    settle(() =>
      onError(
        timedOut
          ? streamTimeoutError()
          : new Error('The response ended unexpectedly. Please try again.'),
      ),
    )
    extra?.onStreamEnd?.()
  }
}

/**
 * Fetch conversation history from the AI service.
 */
export async function fetchChatHistory(
  conversationId: string,
): Promise<ConversationHistoryTurn[]> {
  const res = await aiFetch(`/v1/chat/history/${conversationId}`)
  if (!res.ok) throw new Error(`Failed to fetch history: ${res.status}`)
  return res.json()
}

/**
 * Delete the conversation's newest stored message when it is an unanswered user
 * turn (issue #871). The AI service saves the user turn before it streams the
 * reply, so a failed send leaves it stored with no reply; Dismiss calls this so
 * it does not come back on reload. `content` is the text of the dismissed send:
 * the service deletes only a newest stored turn with exactly that text, so a send
 * that never reached it cannot take an older, unrelated turn with it. Resolves to
 * whether a row was deleted.
 */
export async function dismissUnansweredTurn(
  conversationId: string,
  content: string,
): Promise<boolean> {
  const res = await aiFetch(
    `/v1/chat/history/${encodeURIComponent(conversationId)}/unanswered`,
    {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content }),
    },
  )
  if (!res.ok) throw new Error(`Failed to dismiss turn: ${res.status}`)
  const body = (await res.json()) as { deleted?: boolean }
  return body.deleted === true
}

/**
 * List the current user's conversation sessions.
 */
export async function fetchChatSessions(): Promise<ConversationSession[]> {
  const res = await aiFetch('/v1/chat/sessions')
  if (!res.ok) throw new Error(`Failed to fetch sessions: ${res.status}`)
  return res.json()
}

/**
 * Check AI provider availability (unauthenticated).
 */
export async function checkAIHealth(): Promise<AIHealthStatus> {
  const res = await fetch(`${AI_SERVICE_URL}/health/ai`)
  if (!res.ok) throw new Error(`Health check failed: ${res.status}`)
  return res.json()
}

/**
 * Result of applying a chat-proposed pantry update.
 */
/** Where an apply is recorded (issue #444): the conversation and the chain of turns the card spans. */
export interface ProposalReviewArgs {
  conversationId: string
  turnRequestIds: string[]
}

export interface ApplyProposalResult {
  success: boolean
  appliedCount: number
  failedCount: number
  errors: string[]
  /**
   * Subset of the original actions that failed to apply.
   *
   * The AI service does not return failed action objects directly — it returns
   * error strings like `"Item not found: eggs"`. We reconstruct this list by
   * matching error messages against the original action names so the retry path
   * in useChat can resend only the failed subset and avoid double-counting the
   * ones that already succeeded (`add` is not idempotent: it does
   * `new_qty = existing + qty`).
   *
   * When no names can be extracted (e.g. an unexpected error format), this is
   * undefined — callers fall back to resending all original actions.
   */
  failedActions?: PantryProposalAction[]
}

const APPLY_FALLBACK_MESSAGE = "Couldn't update your pantry"
const AMENDMENT_FALLBACK_MESSAGE = "Couldn't update what you're cooking"

/**
 * A readable message from a non-2xx `/api/ai/workflows/apply` body. `error`
 * may be a string (the proxy's own errors) or an object, and a FastAPI 422
 * arrives as `{ detail: [{ msg, ... }] }` (top level or under `error`).
 * Anything unreadable becomes a generic line rather than "[object Object]".
 */
function applyErrorMessage(body: unknown, fallback: string = APPLY_FALLBACK_MESSAGE): string {
  const asRecord = (v: unknown): Record<string, unknown> | null =>
    v && typeof v === 'object' ? (v as Record<string, unknown>) : null
  const root = asRecord(body)
  if (!root) return fallback
  if (typeof root.error === 'string' && root.error.trim()) return root.error
  for (const holder of [root, asRecord(root.error)]) {
    const detail = holder?.detail
    if (typeof detail === 'string' && detail.trim()) return detail
    if (Array.isArray(detail)) {
      const msg = asRecord(detail[0])?.msg
      if (typeof msg === 'string' && msg.trim()) return msg
    }
  }
  return fallback
}

/**
 * Apply a pantry-update proposal surfaced by chat.
 *
 * Routes through the same Next.js proxy the receipt-scan confirmation flow
 * uses (`POST /api/ai/workflows/apply` → AI service `POST /v1/workflows/apply`),
 * so chat approval and scan confirmation persist items the same way. The
 * proxy forwards the Supabase session server-side, so no token handling is
 * needed here (unlike the direct-to-service calls above).
 *
 * The AI service's `apply_pantry_proposal` reads a flat action shape
 * (`action`, `name`, `quantity`, `unit`, `category`, `location`), not the
 * nested `{ action_type, item }` shape chat's `PantryProposalAction` uses —
 * this maps between the two.
 */
export async function applyPantryProposal(
  requestId: string,
  actions: PantryProposalAction[],
  review?: ProposalReviewArgs,
): Promise<ApplyProposalResult> {
  const res = await fetch('/api/ai/workflows/apply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      request_id: requestId,
      intent: 'pantry_update',
      // Issue #444: lets the AI service record the outcome on the persisted
      // turns (and drop rows it already applied). Omitted for scan-style callers.
      ...(review
        ? { conversation_id: review.conversationId, turn_request_ids: review.turnRequestIds }
        : {}),
      proposal: {
        actions: actions.map((action) => ({
          action: action.action_type,
          name: action.item.name,
          quantity: action.item.quantity,
          unit: action.item.unit,
          category: action.item.category,
          location: action.item.storage_location,
        })),
      },
    }),
  })

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to add items' }))
    throw new Error(applyErrorMessage(err))
  }

  const data = await res.json()
  const errors: string[] = Array.isArray(data.errors) ? data.errors : []
  const failedCount: number = typeof data.failed_count === 'number' ? data.failed_count : 0

  // Prefer `failed_names` (the failed rows' keys, computed server side from row
  // indices, issue #444). Older backends don't send it, and some errors carry no
  // parseable name, so fall back to reading names out of the error strings.
  let failedActions: PantryProposalAction[] | undefined
  const serverNames = Array.isArray(data.failed_names)
    ? new Set(
        (data.failed_names as unknown[])
          .filter((n): n is string => typeof n === 'string')
          .map((n) => n.trim().toLowerCase()),
      )
    : null
  if (failedCount > 0 && serverNames && serverNames.size > 0) {
    const matched = actions.filter((a) => serverNames.has(proposalActionKey(a)))
    if (matched.length > 0) failedActions = matched
  }

  // Derive the failed action objects from error strings so the retry path can
  // resend only what failed. The backend emits "Item not found: <name>" and
  // similar patterns — extract the name after ": " and match against the
  // original action list (case-insensitive).
  if (!failedActions && failedCount > 0 && errors.length > 0) {
    const failedNames = new Set(
      errors
        .map((e) => {
          const m = e.match(/:\s*(.+)$/)
          return m ? m[1].trim().toLowerCase() : null
        })
        .filter((n): n is string => n !== null),
    )
    const matched = failedNames.size > 0
      ? actions.filter((a) => failedNames.has(proposalActionKey(a)))
      : undefined
    // If we couldn't match any names, leave failedActions undefined so the
    // caller falls back to resending all actions (better than silently dropping).
    failedActions = matched && matched.length > 0 ? matched : undefined
  }

  return {
    success: Boolean(data.success),
    appliedCount: typeof data.applied_count === 'number' ? data.applied_count : 0,
    failedCount,
    errors,
    failedActions,
  }
}

/**
 * Confirm a mid-cook amendment card ("Update what I'm cooking", #489).
 *
 * Same proxy and same `POST /v1/workflows/apply` as a pantry proposal, with the
 * `recipe_amendment` intent: the AI service writes the amended list into the
 * conversation's pinned cook (so the NEXT amendment is detected against it) and
 * records the turn as applied, so a reloaded thread shows the card as applied.
 * It never writes the saved recipe. Throws on any failure, so the card fails
 * closed and stays retryable; nothing is stored client-side until this resolves.
 */
export async function applyCookAmendment(args: {
  conversationId: string
  /** The amendment turn's own `request_id`: the key the service records the outcome under. */
  requestId: string
  proposal: RecipeAmendmentProposal
}): Promise<void> {
  const res = await fetch('/api/ai/workflows/apply', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      request_id: args.requestId,
      intent: 'recipe_amendment',
      conversation_id: args.conversationId,
      turn_request_ids: [args.requestId],
      proposal: args.proposal,
    }),
  })

  if (!res.ok) {
    const err = await res.json().catch(() => null)
    throw new Error(applyErrorMessage(err, AMENDMENT_FALLBACK_MESSAGE))
  }
  const data = (await res.json().catch(() => null)) as { success?: unknown } | null
  if (data?.success !== true) throw new Error(AMENDMENT_FALLBACK_MESSAGE)
}

/**
 * Record that the user dismissed a pantry proposal (issue #444), against every
 * persisted turn the card spans. Goes straight to the AI service, like history.
 * The service answers 200 for ids it doesn't know. Throws on a non-2xx; callers
 * treat the record as best effort.
 */
export async function rejectPantryProposal(
  conversationId: string,
  turnRequestIds: string[],
): Promise<void> {
  const res = await aiFetch('/v1/workflows/reject', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      conversation_id: conversationId,
      turn_request_ids: turnRequestIds,
    }),
  })
  if (!res.ok) throw new Error(`Failed to record dismissal: ${res.status}`)
}
