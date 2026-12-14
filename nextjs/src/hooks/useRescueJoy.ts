'use client'

/**
 * Bubbles' relief after a rescue: how many foods were rescued just before this
 * visit (or during it), and whether the little celebration is still playing. The
 * count stays for the visit, so the line under the wall does not vanish mid-read.
 */
import { useEffect, useState } from 'react'
import type { BubbleEvent } from '@/lib/api/bubbles'
import { takeFreshRescues } from '@/lib/kitchen/bubbles-mood'

/** How long Bubbles stays happy before it settles. */
export const JOY_MS = 6000

export function useRescueJoy(recent: readonly BubbleEvent[] | undefined): {
  count: number
  celebrating: boolean
} {
  const [count, setCount] = useState(0)
  const [celebrating, setCelebrating] = useState(false)

  useEffect(() => {
    if (!recent) return
    const fresh = takeFreshRescues(recent, Date.now())
    if (fresh === 0) return
    // The ledger is an external record being synced in: "celebrated" is stored as
    // it is read, so this cannot be worked out while rendering.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setCount((n) => n + fresh)
    setCelebrating(true)
  }, [recent])

  useEffect(() => {
    if (!celebrating) return
    const id = setTimeout(() => setCelebrating(false), JOY_MS)
    return () => clearTimeout(id)
  }, [celebrating, count])

  return { count, celebrating }
}
