import posthog from 'posthog-js'
import type { AnalyticsEventName, AnalyticsEvents } from './events'

/**
 * PostHog wrapper: the only way the app sends product events.
 *
 * Silent no-op unless NEXT_PUBLIC_POSTHOG_KEY is set, so local dev, tests and
 * CI need no keys. Nothing here ever throws into the caller: analytics must
 * never break a cook.
 */

const DEFAULT_HOST = 'https://us.i.posthog.com'

let initialized = false

/** True once PostHog has been initialised with a key. */
export function isAnalyticsEnabled(): boolean {
  return initialized
}

/**
 * Starts PostHog in the browser when a key is configured. Called once from
 * `src/instrumentation-client.ts`. Autocapture and session recording are off
 * on purpose: both would collect whatever text is on screen (pantry items,
 * recipe titles, chat), which is exactly the PII the events must not carry.
 */
export function initAnalytics(): void {
  if (initialized || typeof window === 'undefined') return
  const key = process.env.NEXT_PUBLIC_POSTHOG_KEY
  if (!key) return
  try {
    posthog.init(key, {
      api_host: process.env.NEXT_PUBLIC_POSTHOG_HOST || DEFAULT_HOST,
      autocapture: false,
      capture_pageview: 'history_change',
      capture_pageleave: true,
      disable_session_recording: true,
      disable_surveys: true,
      person_profiles: 'identified_only',
    })
    initialized = true
  } catch {
    // Analytics is best effort.
  }
}

/** Sends one product event. A no-op when analytics is off. */
export function track<E extends AnalyticsEventName>(event: E, props: AnalyticsEvents[E]): void {
  if (!initialized) return
  try {
    posthog.capture(event, props as Record<string, unknown>)
  } catch {
    // Analytics is best effort.
  }
}

/**
 * Ties events to a person by Supabase user id only (guests are anonymous
 * Supabase users, so they have one too). No email, no name.
 */
export function identifyUser(userId: string, isGuest: boolean): void {
  if (!initialized) return
  try {
    posthog.identify(userId, { is_guest: isGuest })
  } catch {
    // Analytics is best effort.
  }
}

/** Forgets the person on sign-out, so the next one starts fresh. */
export function resetAnalyticsUser(): void {
  if (!initialized) return
  try {
    posthog.reset()
  } catch {
    // Analytics is best effort.
  }
}

/** Test-only: forget initialisation between tests. */
export function __resetAnalyticsForTests(): void {
  initialized = false
}
