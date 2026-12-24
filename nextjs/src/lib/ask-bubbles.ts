/**
 * Ask Bubbles — the chat overlay you can open from any screen (Kitchen Answers
 * PRD, "Structure" and "Rework > Chat"). Chat is no longer a tab: it is a sheet
 * over whatever page you are on, for questions and tweaks.
 *
 * This module is the overlay's whole public surface. Anything can open it, a
 * component, an event handler or a plain function, with no provider to reach:
 *
 *   openAskBubbles()                              // resume the last conversation
 *   openAskBubbles({ ask: 'More dinner ideas' })  // a fresh thread, that text auto-sent
 *   openAskBubbles({ fresh: true })               // a fresh thread with the starter pills
 *   openAskBubbles({ cookingRecipeId: id })       // pin a recipe being cooked
 *   openAskBubbles({ href: planDinnerHref() })    // any `/chat?…` seed link (chat-seed.ts)
 *
 * The overlay itself (`components/ask/AskBubblesHost.tsx`) is mounted once in the
 * root layout and subscribes here. A request made before it mounts (the `/chat`
 * redirect's effect runs before its parent layout's) is held and delivered when
 * it subscribes.
 *
 * Context travels as the same query the old `/chat` page read (`?ask=`, `?plan=`,
 * `?cooking=`, `?new=1`, …), so `deriveChatSeed` and every seed builder keep
 * working unchanged, and a `/chat?…` link opened from outside the app (a
 * bookmark, a new tab) lands on the same thing through the `/chat` redirect.
 */

/** What `openAskBubbles` can be told about the visit. Every field is optional. */
export interface AskBubblesContext {
  /** Start a fresh thread and auto-send this text as its first message (with a context card). */
  ask?: string
  /**
   * Extra request context for that auto-sent first message, forwarded to
   * `ChatRequest.context` (e.g. `{ meal_fixed_main: { recipe_id } }`). Only used
   * with `ask` or a seed `href`; the backend ignores keys it does not know.
   */
  requestContext?: Record<string, unknown>
  /** Start a fresh, empty thread with the starter pills instead of resuming. */
  fresh?: boolean
  /** Pin a recipe being cooked (the cook → chat hand-off). */
  cookingRecipeId?: string
  /** A `/chat?…` link from `lib/chat-seed.ts` (tip, use, plan, meal, suggest, ask). */
  href?: string
}

/** One open request as the overlay receives it. */
export interface AskBubblesRequest {
  /** The seed query (`ask=…`, `cooking=…`, …) without `?`; empty resumes the last thread. */
  query: string
  requestContext?: Record<string, unknown>
}

type RequestListener = (request: AskBubblesRequest) => void

const requestListeners = new Set<RequestListener>()
let heldRequest: AskBubblesRequest | null = null

const openListeners = new Set<() => void>()
let isOpen = false
let tabsAway = false

/** The path the old chat page lived at, kept as the address of a seeded Ask Bubbles. */
export const ASK_BUBBLES_PATH = '/chat'

/** `href` → its seed query, or '' when it is not a `/chat` link (or carries none). */
export function queryFromChatHref(href: string): string {
  let url: URL
  try {
    url = new URL(href, 'http://local.invalid')
  } catch {
    return ''
  }
  if (url.pathname !== ASK_BUBBLES_PATH) return ''
  return url.searchParams.toString()
}

/** Builds the request for a context. Pure: exported for tests. */
export function requestForContext(context?: AskBubblesContext): AskBubblesRequest {
  if (!context) return { query: '' }
  const params = new URLSearchParams(context.href ? queryFromChatHref(context.href) : '')
  // The cook hand-off wins over every seed, as it always did on /chat.
  if (context.cookingRecipeId?.trim()) params.set('cooking', context.cookingRecipeId.trim())
  if (context.ask?.trim()) params.set('ask', context.ask.trim())
  if (context.fresh && params.toString() === '') params.set('new', '1')
  return {
    query: params.toString(),
    ...(context.requestContext ? { requestContext: context.requestContext } : {}),
  }
}

/**
 * Open Ask Bubbles over the current screen. With no context it resumes the last
 * conversation (or shows the starter pills); with one it starts a fresh thread
 * primed by it. Safe to call on the server render path: it does nothing there.
 */
export function openAskBubbles(context?: AskBubblesContext): void {
  if (typeof window === 'undefined') return
  const request = requestForContext(context)
  if (requestListeners.size === 0) {
    heldRequest = request
    return
  }
  requestListeners.forEach((listener) => listener(request))
}

/** Close the overlay (the conversation is kept and resumes on the next open). */
export function closeAskBubbles(): void {
  setAskBubblesOpen(false)
}

/** The overlay host subscribes here; a request held from before it mounted is delivered at once. */
export function subscribeAskBubblesRequests(listener: RequestListener): () => void {
  requestListeners.add(listener)
  if (heldRequest) {
    const request = heldRequest
    heldRequest = null
    listener(request)
  }
  return () => {
    requestListeners.delete(listener)
  }
}

/** Set by the host; read by anything that shows whether the overlay is up (the nav). */
export function setAskBubblesOpen(open: boolean): void {
  if (isOpen === open) return
  isOpen = open
  openListeners.forEach((listener) => listener())
}

export function isAskBubblesOpen(): boolean {
  return isOpen
}

/**
 * Set by the host while someone is typing in the overlay: the tab bar slides
 * away to leave the message box the room (issue #951).
 */
export function setTabsAway(away: boolean): void {
  if (tabsAway === away) return
  tabsAway = away
  openListeners.forEach((listener) => listener())
}

export function areTabsAway(): boolean {
  return tabsAway
}

/** For `useSyncExternalStore`: the open state and `areTabsAway`. */
export function subscribeAskBubblesOpen(listener: () => void): () => void {
  openListeners.add(listener)
  return () => {
    openListeners.delete(listener)
  }
}

/** Test-only: forget held requests and listeners between tests. */
export function resetAskBubblesForTests(): void {
  requestListeners.clear()
  openListeners.clear()
  heldRequest = null
  isOpen = false
  tabsAway = false
}
