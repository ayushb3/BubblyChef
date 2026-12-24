'use client'

/**
 * The phone's Back closes Ask Bubbles instead of leaving the page (issue #951).
 *
 * Opening adds one history entry with the same address and a mark in its state;
 * Back pops it, and closing any other way takes it out again. Rules that keep
 * every other Back clean:
 *
 *  - Nothing is added while the address is still `/chat` (the redirect is about
 *    to replace that entry).
 *  - Leaving from inside (a tab, a recipe) replaces the marked entry, so Back
 *    from there lands on the page the chat was opened over.
 *  - A marked entry reached with the chat closed (Forward, a reload, a
 *    navigation someone else pushed on top) is stepped over.
 */

import { useCallback, useEffect, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { ASK_BUBBLES_PATH } from '@/lib/ask-bubbles'

const MARK = 'askBubbles'

function onMarkedEntry(): boolean {
  const state: unknown = window.history.state
  return typeof state === 'object' && state !== null && MARK in state
}

function addMarkedEntry() {
  // No address: the entry is the same page, and Next's router has nothing to do.
  window.history.pushState({ ...window.history.state, [MARK]: true }, '')
}

export function useBackCloses({
  open,
  pathname,
  close,
}: {
  open: boolean
  pathname: string | null
  close: () => void
}): (href: string) => void {
  const router = useRouter()
  const openRef = useRef(open)
  // Our own `history.back()` is on its way; it lands as a popstate.
  const steppingRef = useRef(false)
  // A navigation is about to replace the marked entry: don't also step back.
  const leavingRef = useRef(false)

  useEffect(() => {
    openRef.current = open
    if (pathname === ASK_BUBBLES_PATH) return
    if (open) {
      leavingRef.current = false
      if (!steppingRef.current && !onMarkedEntry()) addMarkedEntry()
    } else if (onMarkedEntry() && !leavingRef.current && !steppingRef.current) {
      steppingRef.current = true
      window.history.back()
    }
  }, [open, pathname])

  useEffect(() => {
    const onPopState = () => {
      if (steppingRef.current) {
        steppingRef.current = false
        // Reopened before the step landed: it still needs its entry.
        if (openRef.current && !onMarkedEntry()) addMarkedEntry()
      } else if (openRef.current) {
        if (!onMarkedEntry()) close()
      } else if (onMarkedEntry()) {
        steppingRef.current = true
        window.history.back()
      }
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [close])

  /** Leave for another page and close; already there, just close. */
  return useCallback(
    (href: string) => {
      const target = new URL(href, window.location.href)
      const here = window.location
      if (target.pathname + target.search !== here.pathname + here.search) {
        if (onMarkedEntry()) {
          leavingRef.current = true
          router.replace(href)
        } else {
          router.push(href)
        }
      }
      close()
    },
    [close, router],
  )
}
