/**
 * The answer card's one door into Ask Bubbles ("more ideas", and a generated
 * pick, which is not a saved recipe yet): opens the overlay in place over home
 * (Kitchen Answers PRD, "Structure") and sends the card's message once.
 */
import { openAskBubbles } from '@/lib/ask-bubbles'

export interface AskBubblesContext {
  /** The first message Ask Bubbles sends, with the card's context in it. */
  message: string
  /** Where on home it was opened from (no user text: safe for analytics later). */
  source: 'home_more_ideas' | 'home_generated_pick'
}

export function openHomeAskBubbles(context: AskBubblesContext): void {
  openAskBubbles({ ask: context.message })
}
