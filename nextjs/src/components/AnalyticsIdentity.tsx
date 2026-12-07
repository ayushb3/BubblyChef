'use client'

import { useEffect } from 'react'
import * as Sentry from '@sentry/nextjs'
import { createClient } from '@/lib/supabase/client'
import { isGuestUser } from '@/lib/auth/guest'
import { identifyUser, isAnalyticsEnabled, resetAnalyticsUser } from '@/lib/analytics/track'

/**
 * Tells PostHog and Sentry who is using the app, by Supabase user id only
 * (guests are anonymous Supabase users, so they have one too). Renders
 * nothing. Does nothing at all when neither tool is configured.
 */
export default function AnalyticsIdentity() {
  useEffect(() => {
    const sentryOn = Boolean(process.env.NEXT_PUBLIC_SENTRY_DSN)
    if (!isAnalyticsEnabled() && !sentryOn) return

    let unsubscribe: (() => void) | undefined
    try {
      const supabase = createClient()
      const { data } = supabase.auth.onAuthStateChange((_event, session) => {
        const user = session?.user ?? null
        if (user) {
          identifyUser(user.id, isGuestUser(user))
          if (sentryOn) Sentry.setUser({ id: user.id })
        } else {
          resetAnalyticsUser()
          if (sentryOn) Sentry.setUser(null)
        }
      })
      unsubscribe = () => data.subscription.unsubscribe()
    } catch {
      // Identity is best effort; events still send anonymously.
    }
    return () => unsubscribe?.()
  }, [])

  return null
}
