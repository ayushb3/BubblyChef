// Browser-side monitoring, run by Next.js before the app becomes interactive.
// Sentry (errors) and PostHog (product events) both stay off unless their env
// vars are set, so local dev, tests and CI run with no keys. See
// docs/analytics-events.md for the env vars and the event list.
import * as Sentry from '@sentry/nextjs'
import { SENTRY_TRACES_SAMPLE_RATE, sentryDataCollection } from '@/lib/analytics/sentry-options'
import { initAnalytics } from '@/lib/analytics/track'

const sentryDsn = process.env.NEXT_PUBLIC_SENTRY_DSN

if (sentryDsn) {
  try {
    Sentry.init({
      dsn: sentryDsn,
      environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT || process.env.NODE_ENV,
      // No cookies, headers, bodies or query strings; the user is set by id only.
      dataCollection: sentryDataCollection,
      tracesSampleRate: SENTRY_TRACES_SAMPLE_RATE,
    })
  } catch {
    // Monitoring must never stop the app from loading.
  }
}

initAnalytics()

export function onRouterTransitionStart(url: string, navigationType: string): void {
  if (sentryDsn) Sentry.captureRouterTransitionStart(url, navigationType)
}
