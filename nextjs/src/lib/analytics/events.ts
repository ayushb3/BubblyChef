/**
 * The product events behind the Kitchen Answers success metrics
 * (docs/plans/2026-12-01-kitchen-answers-prd.md, "Success at week 6"):
 * pick rate, cook nights per week and friend retention.
 *
 * This map is the whole vocabulary. `track()` accepts only these names, each
 * with exactly these props, so a typo or a new free-text field fails the
 * typecheck instead of reaching PostHog.
 *
 * No PII, ever: props carry ids, enums, counts and booleans only. Never an
 * email, a name, a recipe title, a pantry item's name or anything a user
 * typed. The person is identified separately by their Supabase user id
 * (guests are anonymous Supabase users, so they get an id too) in
 * `identifyUser`.
 *
 * Where each event is (or still needs to be) sent: docs/analytics-events.md.
 */

/** What a cook was of: one recipe, or a whole meal (main plus sides). */
export type CookKind = 'recipe' | 'meal'

export interface AnalyticsEvents {
  /** The home answer card showed its picks. */
  pick_shown: {
    /** How many picks the card showed (the PRD's card shows up to 3). */
    pick_count: number
    /** Recipe ids of the picks, in card order. */
    recipe_ids: string[]
  }
  /** The user opened one of the picks. */
  pick_tapped: {
    recipe_id: string
    /** 0-based position of the tapped pick on the card. */
    position: number
  }
  /** A cook began (guided recipe cook, chat "Start cooking", or a meal cook-along). */
  cook_started: {
    kind: CookKind
    /** Recipe id for a recipe cook, meal id for a meal cook. */
    target_id: string
  }
  /** A cook reached its end. */
  cook_finished: {
    kind: CookKind
    target_id: string
  }
  /** The user left a cook before its end. */
  cook_abandoned: {
    kind: CookKind
    target_id: string
  }
  /** The user rated a pick or a cooked recipe. */
  feedback_submitted: {
    recipe_id: string
    /** The thumbs; the PRD's feedback is thumbs plus "would make again". */
    rating: 'up' | 'down'
    would_make_again?: boolean
  }
}

export type AnalyticsEventName = keyof AnalyticsEvents
