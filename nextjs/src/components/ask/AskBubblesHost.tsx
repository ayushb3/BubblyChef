'use client'

/**
 * Ask Bubbles — the chat overlay, mounted once in the root layout (Kitchen
 * Answers PRD, "Structure": "A chat overlay you can open from any screen, for
 * questions and tweaks"). Open it with `openAskBubbles(context?)` from
 * `lib/ask-bubbles.ts`; there is nothing to wrap or pass down.
 *
 * - Lazy: nothing mounts until the first open. After that the conversation
 *   stays mounted while the sheet is closed, so a reply keeps streaming and
 *   reopening shows it where it was.
 * - A request with context (a seed, a cook pin, `fresh`) remounts the
 *   conversation, the way arriving on `/chat?…` used to mount a fresh page.
 *   A bare open keeps whatever is there.
 * - Leaving for another page from inside it (a recipe, the cook-along, a meal)
 *   closes it; so does any route change, except the `/chat` redirect that
 *   opened it. Reaching the sign-in page drops the conversation entirely.
 * - In-app links to `/chat?…` (the seed links in `lib/chat-seed.ts`, used by
 *   the kitchen wall, storage sheet, bell and home card) open the overlay in
 *   place instead of navigating. A link opened in a new tab still goes to
 *   `/chat`, which redirects home and opens it there.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import { motion, useReducedMotion } from 'framer-motion'
import { X } from '@phosphor-icons/react/dist/ssr'
import ChatSurface from './ChatSurface'
import { getFocusable } from '@/hooks/useModalFocusTrap'
import { TIMER_DOCK_ID } from '@/components/timers/TimerDockLayer'
import type { ChatLocation } from './chat-location'
import {
  ASK_BUBBLES_PATH,
  openAskBubbles,
  setAskBubblesOpen,
  subscribeAskBubblesOpen,
  subscribeAskBubblesRequests,
  isAskBubblesOpen,
  type AskBubblesRequest,
} from '@/lib/ask-bubbles'

interface Conversation {
  /** Bumped by every request with context: the surface remounts on it. */
  key: number
  query: string
  requestContext?: Record<string, unknown>
}

/** A plain left click on a same-origin `/chat` link, or null. */
function chatLinkHref(event: MouseEvent): string | null {
  if (event.defaultPrevented || event.button !== 0) return null
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null
  const target = event.target
  if (!(target instanceof Element)) return null
  const anchor = target.closest('a[href]')
  if (!(anchor instanceof HTMLAnchorElement)) return null
  if (anchor.target && anchor.target !== '_self') return null
  if (anchor.hasAttribute('download')) return null
  let url: URL
  try {
    url = new URL(anchor.href, window.location.href)
  } catch {
    return null
  }
  if (url.origin !== window.location.origin || url.pathname !== ASK_BUBBLES_PATH) return null
  return `${url.pathname}${url.search}`
}

/** The sign-in pages: reaching one means nobody is signed in. */
function isSignInPath(pathname: string | null): boolean {
  return pathname === '/login' || (pathname?.startsWith('/auth') ?? false)
}

/** The sheet's close key, the header's right slot. */
export function AskBubblesCloseButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Close Ask Bubbles"
      className="flex h-11 w-11 items-center justify-center rounded-full text-[var(--color-text)] hover:bg-[var(--color-border)]"
    >
      <X size={22} weight="bold" />
    </button>
  )
}

export default function AskBubblesHost() {
  const router = useRouter()
  const pathname = usePathname()
  const reduceMotion = useReducedMotion()
  const [conversation, setConversation] = useState<Conversation | null>(null)
  const [open, setOpen] = useState(false)
  // True from a close until its animation ends: the sheet stays drawn (fading
  // out) but takes no taps. Adjusted while rendering when `open` turns false.
  const [closing, setClosing] = useState(false)
  const [wasOpen, setWasOpen] = useState(open)
  if (wasOpen !== open) {
    setWasOpen(open)
    setClosing(!open && !reduceMotion)
  }
  // Backstop: a close always ends, even if the animation never reports back.
  useEffect(() => {
    if (!closing) return
    const timer = setTimeout(() => setClosing(false), 400)
    return () => clearTimeout(timer)
  }, [closing])
  const dialogRef = useRef<HTMLDivElement>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)

  const close = useCallback(() => setOpen(false), [])

  // The nav reads the open state; keep the module's copy in step both ways
  // (`closeAskBubbles()` writes there).
  useEffect(() => {
    setAskBubblesOpen(open)
  }, [open])
  // An unmounted host leaves nothing marked open (the nav key unpressed).
  useEffect(() => () => setAskBubblesOpen(false), [])
  useEffect(
    () =>
      subscribeAskBubblesOpen(() => {
        if (!isAskBubblesOpen()) setOpen(false)
      }),
    [],
  )

  useEffect(
    () =>
      subscribeAskBubblesRequests((request: AskBubblesRequest) => {
        if (document.activeElement instanceof HTMLElement) {
          returnFocusRef.current = document.activeElement
        }
        setConversation((current) => {
          if (request.query) {
            return {
              key: (current?.key ?? 0) + 1,
              query: request.query,
              requestContext: request.requestContext,
            }
          }
          return current ?? { key: 1, query: '' }
        })
        setOpen(true)
      }),
    [],
  )

  // Any route change closes the sheet, except the `/chat` redirect that opened
  // it (that hop goes `/chat` → `/` with the request already delivered).
  // Adjusting state while rendering (the documented pattern for state that
  // follows a prop), so the sheet is already closed on the new page's first paint.
  const [lastPath, setLastPath] = useState(pathname)
  if (lastPath !== pathname) {
    setLastPath(pathname)
    if (lastPath !== ASK_BUBBLES_PATH) setOpen(false)
    // Signed out: forget the thread, so the next person to sign in on this
    // tab never sees it (sign-out and sign-in are client navigations).
    if (isSignInPath(pathname)) setConversation(null)
  }

  // In-app `/chat?…` links open the overlay in place. Capture on window, so it
  // runs before the Link's own client navigation.
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      const href = chatLinkHref(event)
      if (!href) return
      // preventDefault only: the link's own onClick still runs (the bell
      // closes its dropdown, the storage sheet steps aside), and Next's Link
      // skips its navigation for a default-prevented click.
      event.preventDefault()
      openAskBubbles({ href })
    }
    window.addEventListener('click', onClick, true)
    return () => window.removeEventListener('click', onClick, true)
  }, [])

  // Escape closes and Tab cycles the sheet's controls, then the timer dock's
  // (it is aria-modal, and the page under it is out of sight), unless a dialog inside the sheet (the
  // cook sheet) is open: that one has its own trap and its own Escape. Not
  // `useModalFocusTrap`, whose document-level Escape would fire before the
  // nested sheet's and close both.
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      const panel = dialogRef.current
      if (!panel || panel.querySelector('[role="dialog"]')) return
      if (event.key === 'Escape') {
        setOpen(false)
        return
      }
      if (event.key !== 'Tab') return
      const focusables = getFocusable(panel)
      const dock = document.getElementById(TIMER_DOCK_ID)
      const dockControls = dock ? getFocusable(dock) : []
      // With nothing to focus in the sheet, the sheet itself holds its place.
      const sheet = focusables.length > 0 ? focusables : [panel]
      const tail = dockControls.length > 0 ? dockControls : sheet
      const active = document.activeElement
      const outside = !panel.contains(active) && !dock?.contains(active)
      // Only the seams are moved by hand, whichever comes first in the DOM.
      let next: HTMLElement | undefined
      if (event.shiftKey) {
        if (outside || active === sheet[0] || active === panel) next = tail[tail.length - 1]
        else if (active === dockControls[0]) next = sheet[sheet.length - 1]
      } else if (outside || active === tail[tail.length - 1]) {
        next = sheet[0]
      } else if (active === sheet[sheet.length - 1]) {
        next = dockControls[0]
      }
      if (next) {
        event.preventDefault()
        next.focus({ preventScroll: true })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  // Focus moves into the sheet on open and back to the opener on close.
  useEffect(() => {
    if (open) {
      dialogRef.current?.focus({ preventScroll: true })
    } else if (returnFocusRef.current) {
      const back = returnFocusRef.current
      returnFocusRef.current = null
      if (back.isConnected) back.focus({ preventScroll: true })
    }
  }, [open])

  const query = conversation?.query ?? ''
  const params = useMemo(() => new URLSearchParams(query), [query])
  const location = useMemo<ChatLocation>(
    () => ({
      params,
      replaceQuery: (next) =>
        setConversation((current) => (current ? { ...current, query: next } : current)),
      dropParams: () =>
        setConversation((current) => (current ? { ...current, query: '' } : current)),
      navigate: (href) => {
        setOpen(false)
        router.push(href)
      },
    }),
    [params, router],
  )

  if (!conversation) return null

  return (
    <motion.div
      ref={dialogRef}
      role="dialog"
      aria-modal={open ? 'true' : undefined}
      aria-label="Ask Bubbles"
      // The dock sits outside this element but is usable with it: own it, so
      // aria-modal does not hide it from screen readers.
      aria-owns={open ? TIMER_DOCK_ID : undefined}
      aria-hidden={open ? undefined : 'true'}
      tabIndex={-1}
      data-testid="ask-bubbles"
      initial={false}
      animate={open ? { opacity: 1, y: 0 } : { opacity: 0, y: 24 }}
      transition={{ duration: reduceMotion ? 0 : 0.2, ease: 'easeOut' }}
      onAnimationComplete={() => {
        if (!open) setClosing(false)
      }}
      // Full screen, above the bottom nav (z-50). While open, the timer dock
      // moves to z-[61] at the bottom and the sheet pads its content clear of it
      // (issues #848, #936). A nested dialog lifts the sheet over the dock, so
      // the dock never covers the dialog's buttons.
      className="fixed inset-x-0 top-0 z-[60] has-[[role=dialog]]:z-[62] flex-col bg-[var(--color-bg)] outline-none"
      // Shown while open and while the close animation plays; never takes a tap
      // once closing starts. React owns `display`, not the animation, so a closed
      // sheet can never sit invisible over the page and swallow its taps.
      style={{
        bottom: 0,
        // The dock's height, plus the safe area it also sits above. min() keeps
        // both at 0 with no timer (the dock is always taller than the inset).
        paddingBottom:
          'calc(var(--timer-dock-h, 0px) + min(var(--timer-dock-h, 0px), env(safe-area-inset-bottom, 0px)))',
        display: open || closing ? 'flex' : 'none',
        pointerEvents: open ? 'auto' : 'none',
      }}
    >
      <ChatSurface
        key={conversation.key}
        location={location}
        seedContext={conversation.requestContext}
        active={open}
        className="h-full mx-auto w-full max-w-[640px]"
        headerRightSlot={<AskBubblesCloseButton onClick={close} />}
      />
    </motion.div>
  )
}
