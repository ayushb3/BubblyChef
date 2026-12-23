/**
 * What to tell the user when a recipe link import fails, keyed by the
 * `reason` the AI service sends (issue #528, `services/recipe_import_errors.py`).
 * Shared by the paste-a-link modal and the Android share handler (/share).
 */
export const IMPORT_ERROR_MESSAGES: Record<string, string> = {
  invalid_url: "That doesn't look like a valid URL.",
  fetch_failed: "We couldn't reach that page. Check the URL and try again.",
  paywalled: "That page is behind a paywall and can't be imported.",
  not_a_recipe: "We couldn't find a recipe in that link.",
  // Typed reasons for YouTube video import (issue #528)
  video_unavailable: "We couldn't open that video. It may be private, age-restricted or removed.",
  video_timeout: 'That took too long. Please try again in a moment.',
  video_failed: "We couldn't watch that video right now. Please try again in a moment.",
  // Too many AI requests from this account (HTTP 429, the AI service's rate_limit.py).
  rate_limited: "That's a lot of requests. Give Bubbly a little while, then try again.",
  // The browser gave up waiting (any link, not only a video).
  timeout: 'That took too long. Please try again in a moment.',
  // The session ended (HTTP 401) while importing or saving.
  signed_out: "You're signed out. Sign in again, then try once more.",
  // The import worked but saving it to the recipe book did not.
  save_failed: "We found the recipe but couldn't save it. Please try again.",
}

export function importErrorMessage(reason: string): string {
  return IMPORT_ERROR_MESSAGES[reason] ?? IMPORT_ERROR_MESSAGES.fetch_failed
}

// A video import is Gemini watching the clip, which takes longer than reading a
// page. The server gives up well inside this (60s video call); this is the
// backstop so an import can never spin forever if the request hangs.
export const IMPORT_TIMEOUT_MS = 90_000
