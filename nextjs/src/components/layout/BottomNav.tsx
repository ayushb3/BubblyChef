'use client'

/**
 * The bottom nav: the four surfaces of the Kitchen Answers PRD ("Structure").
 *
 *  - Kitchen: the home, with the pixel kitchen.
 *  - Saved: the recipe library, imports and meals (renamed from Recipes,
 *    Decision 8; the address stays `/recipes`).
 *  - Pantry: the storage sheet's List over the kitchen (#750), unchanged.
 *  - Ask Bubbles: the chat overlay over whatever page you are on. A button, not
 *    a link: it opens in place and resumes the last conversation.
 *
 * Scan is not a tab any more: it is one tap from home (the add sheet's scan tab,
 * and the answer card's button). Grocery and Profile stay reachable from home
 * (the bell, the storage rows' cart key, the header's profile button). Inside
 * the fullscreen guided cook flow only Grocery is linked (the pantry check);
 * leaving the flow returns to the recipe page, where this nav is back.
 *
 * Drawn (issue #951) as a surface bar with a 3 px ink rule on top; the current
 * surface has a filled icon on a soft rounded highlight. Colours are theme
 * variables.
 *
 * While Ask Bubbles is open the bar stays, over the sheet's bottom edge and
 * without its rule, so it reads as one panel with the message box, and Ask
 * Bubbles is the current surface. It slides away while someone types there, and
 * is inert then. Its height goes out as `--bottom-nav-h` for the chat to keep
 * that much room.
 */
import { usePathname } from 'next/navigation'
import Link from 'next/link'
import { motion } from 'framer-motion'
import { BookmarkSimple, ChatCircle, CookingPot, Package } from '@phosphor-icons/react/dist/ssr'
import {
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type ComponentType,
  type ReactNode,
} from 'react'
import { useMotionConfig } from '@/lib/motion'
import {
  areTabsAway,
  isAskBubblesOpen,
  openAskBubbles,
  subscribeAskBubblesOpen,
} from '@/lib/ask-bubbles'

interface IconProps {
  size?: number
  weight?: 'fill' | 'regular' | 'bold'
  className?: string
}

/** Where the Pantry tab lands: the fridge's storage sheet, on its List (#750). */
export const PANTRY_TAB_HREF = '/?place=fridge&view=list'

/** The nav's DOM id: Ask Bubbles keeps it inside its Tab cycle. */
export const BOTTOM_NAV_ID = 'bottom-nav'

const ITEM_CLASS =
  'relative flex min-h-[44px] min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-[16px] py-2 text-xs font-bold text-[color:var(--color-text)]'

function ItemFace({
  icon: Icon,
  label,
  active,
}: {
  icon: ComponentType<IconProps>
  label: string
  active: boolean
}) {
  const { springs } = useMotionConfig()
  return (
    <>
      {active && (
        <motion.span
          aria-hidden="true"
          layoutId="nav-key"
          className="absolute inset-0"
          style={{ background: 'var(--color-nav-active)', borderRadius: 16 }}
          transition={springs.snappy}
        />
      )}
      <span className="relative z-10 flex flex-col items-center gap-0.5">
        <Icon size={22} weight={active ? 'fill' : 'regular'} />
        <span>{label}</span>
      </span>
    </>
  )
}

function NavLink({
  href,
  active,
  tourId,
  children,
}: {
  href: string
  active: boolean
  tourId?: string
  children: ReactNode
}) {
  return (
    <Link
      href={href}
      aria-current={active ? 'page' : undefined}
      {...(tourId ? { 'data-tour': tourId } : {})}
      className={ITEM_CLASS}
    >
      {children}
    </Link>
  )
}

export default function BottomNav() {
  const pathname = usePathname()
  const askOpen = useSyncExternalStore(subscribeAskBubblesOpen, isAskBubblesOpen, () => false)
  const away = useSyncExternalStore(subscribeAskBubblesOpen, areTabsAway, () => false) && askOpen
  const navRef = useRef<HTMLElement>(null)
  const hidden = pathname.startsWith('/login') || pathname.startsWith('/auth')

  useLayoutEffect(() => {
    const nav = navRef.current
    if (hidden || !nav) return
    const publish = () =>
      document.documentElement.style.setProperty('--bottom-nav-h', `${nav.offsetHeight || 79}px`)
    publish()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(publish)
    observer.observe(nav, { box: 'border-box' })
    return () => observer.disconnect()
  }, [hidden])

  if (hidden) return null

  // While the overlay is up it is the current surface; the page under it is not.
  const kitchenActive = !askOpen && pathname === '/'
  const savedActive = !askOpen && (pathname.startsWith('/recipes') || pathname.startsWith('/meals'))

  return (
    <nav
      ref={navRef}
      id={BOTTOM_NAV_ID}
      aria-label="Main"
      inert={away}
      // z-[61] is just over the Ask Bubbles sheet (60). `invisible` waits for the
      // slide to end, and keeps a tab nobody can see from being found.
      className={`fixed bottom-0 left-0 right-0 flex gap-1 border-t-[3px] px-2 pt-2 min-[360px]:gap-1.5 min-[360px]:px-3 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] transition-[translate,visibility] duration-200 ease-out motion-reduce:transition-none ${askOpen ? 'z-[61]' : 'z-50'} ${away ? 'invisible translate-y-full' : ''}`}
      style={{
        background: 'var(--color-surface)',
        borderColor: askOpen ? 'var(--color-surface)' : 'var(--color-outline)',
      }}
    >
      <NavLink href="/" active={kitchenActive}>
        <ItemFace icon={CookingPot} label="Kitchen" active={kitchenActive} />
      </NavLink>
      <NavLink href="/recipes" active={savedActive} tourId="nav-recipes">
        <ItemFace icon={BookmarkSimple} label="Saved" active={savedActive} />
      </NavLink>
      <NavLink href={PANTRY_TAB_HREF} active={false}>
        <ItemFace icon={Package} label="Pantry" active={false} />
      </NavLink>
      <button
        type="button"
        onClick={() => openAskBubbles()}
        aria-current={askOpen ? 'true' : undefined}
        aria-haspopup="dialog"
        data-tour="nav-chat"
        className={ITEM_CLASS}
      >
        <ItemFace icon={ChatCircle} label="Ask Bubbles" active={askOpen} />
      </button>
    </nav>
  )
}
