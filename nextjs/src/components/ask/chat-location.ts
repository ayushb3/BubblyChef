import type { ReadableSearchParams } from '@/lib/chat-seed'

/**
 * Where the chat surface reads its seed query and writes changes to it.
 *
 * The chat used to be the `/chat` page and kept its one-shot seeds (`?ask=`,
 * `?plan=`, `?cooking=`, `?new=1`, …) in the address bar. As the Ask Bubbles
 * overlay it lives over any page, so the query is the overlay's own state
 * instead (`AskBubblesHost`). The surface only talks to this seam, so the seed,
 * cook-pin and strip-after-use rules are the same code they were on `/chat`.
 */
export interface ChatLocation {
  /** The current seed query. */
  params: ReadableSearchParams
  /**
   * Replace the seed query: `''` is a bare chat (what `router.replace('/chat')`
   * did), `cooking=<id>` pins a cook. The conversation is kept.
   */
  replaceQuery(query: string): void
  /**
   * Drop a consumed one-shot param at once (#854), so a reopen or reload does not
   * act on it again. The seed itself is held by the surface.
   */
  dropParams(): void
  /** Leave for another page (a recipe, a meal, the cook-along, the scan sheet). */
  navigate(href: string): void
}
