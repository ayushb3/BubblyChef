'use client'

/**
 * Registers `public/sw.js` (the app-shell cache that makes BubblyChef an
 * installable PWA, Kitchen Answers PRD "Import"). Production builds only:
 * in `next dev` a service worker would serve stale chunks across hot reloads,
 * so dev instead removes any worker a local production build left on the same
 * port. `NEXT_PUBLIC_DISABLE_SW=1` is a kill switch: it unregisters the worker
 * on every visitor's next page load without a code change.
 */

import { useEffect } from 'react'

export default function ServiceWorkerRegistrar() {
  useEffect(() => {
    if (!('serviceWorker' in navigator)) return
    const enabled =
      process.env.NODE_ENV === 'production' && process.env.NEXT_PUBLIC_DISABLE_SW !== '1'
    if (!enabled) {
      navigator.serviceWorker
        .getRegistrations()
        .then((regs) => regs.forEach((r) => void r.unregister()))
        .catch(() => {})
      return
    }
    navigator.serviceWorker
      .register('/sw.js', { scope: '/', updateViaCache: 'none' })
      .catch(() => {
        // Not installable this visit; the app works the same without it.
      })
  }, [])
  return null
}
