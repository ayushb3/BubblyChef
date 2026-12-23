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
 * Drawn to the board: a 3 px ink rule on top, a surface bar, and the current
 * surface as a pressed key (the primary fill with a 2 px ink edge). Colours are
 * theme variables.
 */
import { usePathname } from 'next/navigation'
import Link from 'next/link'
import { motion } from 'framer-motion'
import { BookmarkSimple, ChatCircle, CookingPot, Package } from '@phosphor-icons/react/dist/ssr'
import { useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import { useMotionConfig } from '@/lib/motion'
import {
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

const ITEM_CLASS =
  'relative flex min-h-[44px] flex-1 flex-col items-center justify-center gap-0.5 border-2 border-transparent py-1.5 text-xs font-bold text-[color:var(--color-text)]'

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
          className="absolute inset-0 border-2"
          style={{ background: 'var(--color-primary)', borderColor: 'var(--color-outline)' }}
          transition={springs.snappy}
        />
      )}
      <span
        className={`relative z-10 flex flex-col items-center gap-0.5${active ? ' text-[color:var(--color-on-fill)]' : ''}`}
      >
        <Icon size={22} weight="regular" />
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

  if (pathname.startsWith('/login') || pathname.startsWith('/auth')) {
    return null
  }

  // While the overlay is up it is the current surface; the page under it is not.
  const kitchenActive = !askOpen && pathname === '/'
  const savedActive = !askOpen && (pathname.startsWith('/recipes') || pathname.startsWith('/meals'))

  return (
    <nav
      aria-label="Main"
      className="fixed bottom-0 left-0 right-0 z-50 flex gap-1.5 border-t-[3px] px-3 pt-2 pb-3"
      style={{ background: 'var(--color-surface)', borderColor: 'var(--color-outline)' }}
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
        aria-pressed={askOpen}
        aria-haspopup="dialog"
        data-tour="nav-chat"
        className={ITEM_CLASS}
      >
        <ItemFace icon={ChatCircle} label="Ask Bubbles" active={askOpen} />
      </button>
    </nav>
  )
}
