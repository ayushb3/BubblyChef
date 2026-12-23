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

import type { SourcePlatform } from '@/lib/source-platform'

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
  /** The user rated a pick or a cooked recipe or meal. */
  feedback_submitted: ({ recipe_id: string; meal_id?: never } | { meal_id: string; recipe_id?: never }) & {
    /** The thumbs; absent when only "would make again" was answered. */
    rating?: 'up' | 'down'
    would_make_again?: boolean
  }
  /** A shared link, or a pick from a saved-posts export, was imported and saved. */
  recipe_imported: {
    /** How the link arrived: the share target, or the saved-posts importer. */
    entry: 'share' | 'saves'
    /** Null when the import answered without a known platform. */
    source_platform: SourcePlatform | null
    /** The link was already in the book, so nothing new was saved. */
    already_saved: boolean
  }
  /** A shared or picked link could not be imported or saved. */
  recipe_import_failed: {
    entry: 'share' | 'saves'
    /** The AI service's typed reason (`not_a_recipe`, `video_timeout`, ...), `timeout` (the browser's 90s backstop), `save_failed`, `signed_out` or `no_link`. */
    reason: string
  }
}

export type AnalyticsEventName = keyof AnalyticsEvents
