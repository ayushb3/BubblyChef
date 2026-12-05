/**
 * Issue #265 — the active conversation survives navigation (and, as Ask
 * Bubbles, closing and reopening the overlay).
 *
 * The id lives in `localStorage`, not in the overlay's seed query: the query is
 * reserved for one-shot seeds (`ask=`, `use=`, …) that get consumed and dropped
 * after use (see `chat-seed.ts`), and mixing continuous session identity into
 * it would conflate two concerns.
 */
const STORAGE_KEY = 'bubblychef:chat:conversationId'

export function readStoredConversationId(): string | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage.getItem(STORAGE_KEY)
  } catch {
    // Storage unavailable (private mode, disabled, etc.) — behave as if empty.
    return null
  }
}

export function writeStoredConversationId(id: string): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(STORAGE_KEY, id)
  } catch {
    // Best effort — persistence just won't survive this session.
  }
}

export function clearStoredConversationId(): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Nothing to do — if it couldn't be read, it wasn't going to resume anyway.
  }
}
