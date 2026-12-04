// Server-side monitoring (Node and Edge runtimes). Sentry stays off unless
// NEXT_PUBLIC_SENTRY_DSN (or SENTRY_DSN) is set, so local dev, tests and CI
// need no keys.
import * as Sentry from '@sentry/nextjs'
import { SENTRY_TRACES_SAMPLE_RATE, sentryDataCollection } from '@/lib/analytics/sentry-options'

const dsn = process.env.SENTRY_DSN || process.env.NEXT_PUBLIC_SENTRY_DSN

export async function register(): Promise<void> {
  if (!dsn) return
  try {
    Sentry.init({
      dsn,
      environment:
        process.env.SENTRY_ENVIRONMENT ||
        process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT ||
        process.env.VERCEL_ENV ||
        process.env.NODE_ENV,
      dataCollection: sentryDataCollection,
      tracesSampleRate: SENTRY_TRACES_SAMPLE_RATE,
    })
  } catch {
    // Monitoring must never stop the server from starting.
  }
}

// Reports errors thrown in server components, route handlers and middleware.
export const onRequestError: typeof Sentry.captureRequestError = (...args) => {
  if (!dsn) return
  Sentry.captureRequestError(...args)
}
