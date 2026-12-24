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
 * - The bottom nav stays in reach (issue #951): it sits on the sheet's bottom
 *   edge, under the message box, as one panel. It slides away while you type
 *   (`use-typing-room.ts`). The page behind is inert; the nav is not, so the
 *   sheet does not claim `aria-modal`, which would hide the nav.
 * - The phone's Back closes it (`use-back-closes.ts`).
 * - Leaving for another page from inside it (a tab, a recipe, the cook-along)
 *   closes it; so does any route change, except the `/chat` redirect that
 *   opened it. Reaching the sign-in page drops the conversation entirely.
 * - In-app links to `/chat?…` (the seed links in `lib/chat-seed.ts`, used by
 *   the kitchen wall, storage sheet, bell and home card) open the overlay in
 *   place instead of navigating. A link opened in a new tab still goes to
 *   `/chat`, which redirects home and opens it there.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { usePathname } from 'next/navigation'
import { motion, useReducedMotion } from 'framer-motion'
import { X } from '@phosphor-icons/react/dist/ssr'
import ChatSurface from './ChatSurface'
import { getFocusable } from '@/hooks/useModalFocusTrap'
import { BOTTOM_NAV_ID } from '@/components/layout/BottomNav'
import { useBackCloses } from './use-back-closes'
import { useTypingRoom } from './use-typing-room'
import type { ChatLocation } from './chat-location'
import {
  ASK_BUBBLES_PATH,
  openAskBubbles,
  setAskBubblesOpen,
  setTabsAway,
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

/** A plain left click on a same-origin link: the link and where it goes, or null. */
function plainLinkClick(event: MouseEvent): { anchor: HTMLAnchorElement; url: URL } | null {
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
  return url.origin === window.location.origin ? { anchor, url } : null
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
  const leaveFor = useBackCloses({ open, pathname, close })
  const { tabsAway, freeArea, recallTabs } = useTypingRoom(open, dialogRef)
  useEffect(() => {
    setTabsAway(tabsAway)
  }, [tabsAway])

  // The nav reads the open state; keep the module's copy in step both ways
  // (`closeAskBubbles()` writes there).
  useEffect(() => {
    setAskBubblesOpen(open)
  }, [open])
  // An unmounted host leaves nothing marked open (the nav key unpressed).
  useEffect(
    () => () => {
      setAskBubblesOpen(false)
      setTabsAway(false)
    },
    [],
  )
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
        if (!isAskBubblesOpen() && document.activeElement instanceof HTMLElement) {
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

  // In-app `/chat?…` links open the overlay in place. While it is open, any
  // other link in it or in the nav leaves through `leaveFor`, so Back stays
  // clean and the page underneath's own tab simply closes it. Capture on window,
  // so it runs before the Link's own client navigation.
  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      const link = plainLinkClick(event)
      if (!link) return
      const href = `${link.url.pathname}${link.url.search}${link.url.hash}`
      const toChat = link.url.pathname === ASK_BUBBLES_PATH
      if (!toChat) {
        const nav = document.getElementById(BOTTOM_NAV_ID)
        const ours = dialogRef.current?.contains(link.anchor) || nav?.contains(link.anchor)
        if (!open || !ours || link.anchor.getAttribute('aria-disabled') === 'true') return
      }
      // preventDefault only: the link's own onClick still runs (the bell
      // closes its dropdown, the storage sheet steps aside), and Next's Link
      // skips its navigation for a default-prevented click.
      event.preventDefault()
      if (toChat) openAskBubbles({ href })
      else leaveFor(href)
    }
    window.addEventListener('click', onClick, true)
    return () => window.removeEventListener('click', onClick, true)
  }, [open, leaveFor])

  // The page behind cannot be tabbed to, tapped or read out. The nav, the timer
  // announcements and toasts are outside `main` and stay live.
  useEffect(() => {
    if (!open) return
    const page = document.querySelector('main')
    page?.setAttribute('inert', '')
    return () => page?.removeAttribute('inert')
  }, [open])

  // Escape closes and Tab cycles the sheet's controls, then the bottom nav's
  // (the page under it is inert), unless a dialog inside the sheet (the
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
      const nav = document.getElementById(BOTTOM_NAV_ID)
      const tabs = nav ? getFocusable(nav) : []
      // With nothing to focus in the sheet, the sheet itself holds its place.
      const sheet = focusables.length > 0 ? focusables : [panel]
      const tail = tabs.length > 0 ? tabs : sheet
      const active = document.activeElement
      const outside = !panel.contains(active) && !nav?.contains(active)
      // Only the seams are moved by hand, whichever comes first in the DOM.
      let next: HTMLElement | undefined
      if (event.shiftKey) {
        if (outside || active === sheet[0] || active === panel) next = tail[tail.length - 1]
        else if (active === tabs[0]) next = sheet[sheet.length - 1]
      } else if (outside || active === tail[tail.length - 1]) {
        next = sheet[0]
      } else if (active === sheet[sheet.length - 1]) {
        next = tabs[0]
      }
      // The tabs are away (and inert) while the message box has focus: bring
      // them back before moving onto one.
      if (next && nav?.contains(next)) {
        flushSync(() => {
          recallTabs()
          setTabsAway(false)
        })
      }
      if (next) {
        event.preventDefault()
        next.focus({ preventScroll: true })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, recallTabs])

  // Focus moves into the sheet on open and back to the opener on close.
  useEffect(() => {
    if (open) {
      dialogRef.current?.focus({ preventScroll: true })
    } else if (returnFocusRef.current) {
      const back = returnFocusRef.current
      returnFocusRef.current = null
      // Closed from a tab: focus is already where it belongs.
      const active = document.activeElement
      const moved = active && active !== document.body && !dialogRef.current?.contains(active)
      if (back.isConnected && !moved) back.focus({ preventScroll: true })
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
      navigate: leaveFor,
    }),
    [params, leaveFor],
  )

  if (!conversation) return null

  return (
    <motion.div
      ref={dialogRef}
      role="dialog"
      aria-label="Ask Bubbles"
      aria-hidden={open ? undefined : 'true'}
      tabIndex={-1}
      data-testid="ask-bubbles"
      initial={false}
      animate={open ? { opacity: 1, y: 0 } : { opacity: 0, y: 24 }}
      transition={{ duration: reduceMotion ? 0 : 0.2, ease: 'easeOut' }}
      onAnimationComplete={() => {
        if (!open) setClosing(false)
      }}
      // Full screen, over the page and the timer dock, with the nav (z-[61] while
      // open) on its bottom edge. A nested dialog lifts the sheet over the nav, so
      // the tabs never cover the dialog's buttons. Closing, it drops below the
      // nav's usual z-50 so it fades out behind the tabs.
      className={`fixed inset-x-0 ${open ? 'z-[60] has-[[role=dialog]]:z-[62]' : 'z-[45]'} flex-col bg-[var(--color-bg)] outline-none`}
      // Shown while open and while the close animation plays; never takes a tap
      // once closing starts. React owns `display`, not the animation, so a closed
      // sheet can never sit invisible over the page and swallow its taps.
      style={{
        ...(freeArea
          ? {
              top: freeArea.top,
              height: freeArea.height,
              bottom: 'auto',
              // Keeps the page behind out of sight while the keyboard moves.
              boxShadow: '0 0 0 100vmax var(--color-bg)',
            }
          : { top: 0, height: 'auto', bottom: 0 }),
        display: open || closing ? 'flex' : 'none',
        pointerEvents: open ? 'auto' : 'none',
      }}
    >
      <ChatSurface
        key={conversation.key}
        location={location}
        seedContext={conversation.requestContext}
        active={open}
        tabsAway={tabsAway}
        className="h-full w-full"
        headerRightSlot={<AskBubblesCloseButton onClick={close} />}
      />
    </motion.div>
  )
}
