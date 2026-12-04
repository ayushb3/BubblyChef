/**
 * The answer card's one door into Ask Bubbles ("more ideas", and a generated
 * pick, which is not a saved recipe yet).
 *
 * The Ask Bubbles overlay (Kitchen Answers PRD, "Structure") is being built in
 * a sibling session and will export `openAskBubbles(context)`. Until it lands,
 * this opens the existing chat seeded with the same message, so the swap is the
 * one line marked below.
 */
import { askHref } from '@/lib/chat-seed'

export interface AskBubblesContext {
  /** The first message Ask Bubbles sends, with the card's context in it. */
  message: string
  /** Where on home it was opened from (no user text: safe for analytics later). */
  source: 'home_more_ideas' | 'home_generated_pick'
}

/** Anything with a `push`, e.g. Next's `useRouter()`. */
export interface Navigator {
  push: (href: string) => void
}

/** The chat link the interim path uses. */
export function askBubblesHref(context: AskBubblesContext): string {
  return askHref(context.message)
}

export function openHomeAskBubbles(context: AskBubblesContext, router: Navigator): void {
  // Swap for the overlay once it merges: `openAskBubbles(context)`.
  router.push(askBubblesHref(context))
}
