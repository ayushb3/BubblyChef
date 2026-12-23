/**
 * What each action earns (issues #520, #524, #654). Plain data with no imports,
 * so the server's award helper (`lib/bubbles.ts`) and the client's "what bubbles
 * are for" sheet read the same numbers and can never disagree.
 */
export const BUBBLE_AMOUNTS = {
  scan_confirm: 5,
  pantry_add: 2,
  recipe_save: 3,
  cook_confirm: 10,
  daily_visit: 1,
  /** Using up an item while it's expiring soon (0-3 days left, see `isExpiringSoon`) — issue #524. */
  rescue: 8,
  /** A completed Mon-Sun week with at least one bubble_event and no waste — issue #524. */
  weekly_streak: 20,
  /** Finishing a whole meal — issue #654. PROVISIONAL: tuned once the flow is playable (spec #647, "Further Notes"). */
  meal_bonus: 10,
} as const
