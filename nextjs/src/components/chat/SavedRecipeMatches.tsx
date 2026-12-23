'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { motion } from 'framer-motion'
import { springs } from '@/lib/motion'
import type { SavedRecipeMatch } from '@/types/chat'

export interface SavedRecipeMatchesProps {
  /** The saved-recipe matches this turn returned, in backend-ranked order. */
  matches: SavedRecipeMatch[]
  /** Called with the match the user tapped "Cook this" for. */
  onSelect: (match: SavedRecipeMatch) => void
  /**
   * When true the cards render statically without pointer interaction
   * (applied to older assistant messages that are no longer the last
   * settled reply — same rule BrainstormOptions applies).
   */
  disabled?: boolean
  /**
   * Shows "Make it a meal" on the single card and on the expanded card only
   * (never on mini cards). Disabled by the existing `disabled` flag.
   */
  onMakeMeal?: (match: SavedRecipeMatch) => void
}

/**
 * Renders saved-recipe search results as tappable cards (issue #494), robust
 * to whatever count the backend returns:
 *
 * - **Zero** matches → renders nothing; the assistant's prose ("none found —
 *   want me to make one?") stands alone with the existing chips.
 * - **One** match → a single card with an Open recipe link (library entry)
 *   and a Cook this button. The Cook this button calls the *same*
 *   `onSelect` callback the many-match branch's expanded card uses — there
 *   is exactly one place (`handlePickSavedRecipe` in `app/chat/page.tsx`)
 *   that decides what picking a saved recipe does (start the cook session,
 *   clear a stale dismissal, pin via `?cooking=<id>`), so the entry points
 *   cannot drift out of sync the way they did across PR #614's review
 *   rounds — round 2 fixed the ended-cook-record gap in only one of the two
 *   paths, and round 3's dismiss fix repeated the same split-brain mistake.
 * - **Many** matches → a ranked list of tappable mini cards, shaped like
 *   BrainstormOptions. Tapping a mini card does **not** act on the recipe —
 *   it expands *inline* into that same single-match card (reusing
 *   `SingleMatchCard` below, not a duplicate), with the identical Open
 *   recipe / Cook this actions the one-match case gets. Tapping a different
 *   mini card switches the expansion to that one. Nothing starts cooking
 *   until the user presses Cook this in the expanded card (Ayush's decision,
 *   2026-09-27 — a single mismatched pick used to jump straight into a
 *   cooking session with no way to preview or back out).
 */
export default function SavedRecipeMatches({
  matches,
  onSelect,
  disabled = false,
  onMakeMeal,
}: SavedRecipeMatchesProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const expandedCardRef = useRef<HTMLDivElement>(null)

  // Move focus into the newly expanded card so a keyboard/screen-reader user
  // isn't left on a DOM node that just unmounted (the tapped mini card is
  // replaced by the expanded card, not merely restyled). Open recipe is
  // always the first focusable element inside SingleMatchCard (it precedes
  // Cook this in markup order), so this lands on it without naming it
  // directly.
  useEffect(() => {
    if (!expandedId) return
    const target = expandedCardRef.current?.querySelector<HTMLElement>('a, button')
    target?.focus()
  }, [expandedId])

  if (matches.length === 0) return null

  if (matches.length === 1) {
    return <SingleMatchCard
        match={matches[0]}
        onSelect={onSelect}
        onMakeMeal={onMakeMeal}
        disabled={disabled}
      />
  }

  return (
    <div
      className="flex flex-col gap-2 w-full max-w-[85%]"
      role="list"
      aria-label="Saved recipes — tap one to see it"
    >
      {matches.map((match, i) => {
        if (match.id === expandedId) {
          return (
            <div key={match.id} ref={expandedCardRef} role="listitem" aria-label={match.title}>
              <SingleMatchCard
                match={match}
                onSelect={onSelect}
                onMakeMeal={onMakeMeal}
                disabled={disabled}
                nested
              />
            </div>
          )
        }

        return (
          // `role="listitem"` lives on this wrapper, not the button inside
          // it — putting it directly on the button (as an earlier version
          // did) suppressed the button's own implicit role and, with it,
          // any state attribute on it (PR #614 round 6 review). The button
          // keeps its native role and accessible name. There is deliberately
          // no `aria-expanded`: expanding replaces this button with the
          // two-button card and moves focus to "Open recipe", so there is no
          // collapsed/expanded control left to describe (round 7 review).
          <div key={match.id} role="listitem" aria-label={match.title}>
            <motion.button
              type="button"
              aria-label={`Show options for ${match.title}`}
              disabled={disabled}
              onClick={() => !disabled && setExpandedId(match.id)}
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ ...springs.snappy, delay: i * 0.07 }}
              whileTap={disabled ? undefined : { scale: 0.97 }}
              className={[
                'rounded-2xl bg-[var(--color-surface)] border border-[var(--color-accent)] shadow-sm overflow-hidden',
                'w-full text-left',
                disabled
                  ? 'cursor-default opacity-70'
                  : 'cursor-pointer hover:brightness-97 active:brightness-90',
              ].join(' ')}
            >
              <div className="bg-[var(--color-accent-band)] px-4 py-2.5 flex items-center justify-between gap-3">
                <h4 className="text-[color:var(--color-on-fill)] font-bold text-sm leading-snug flex-1">
                  {match.title}
                </h4>
                {!disabled && (
                  <span
                    aria-hidden
                    className="text-[color:var(--color-on-fill)] text-xs font-semibold flex-shrink-0"
                  >
                    Tap to view →
                  </span>
                )}
              </div>
              {(match.cuisine || match.description) && (
                <div className="px-4 py-2 flex flex-col gap-1">
                  {match.cuisine && (
                    <span className="inline-block self-start px-2.5 py-0.5 rounded-full text-xs font-semibold bg-[var(--color-accent)]/30 text-[var(--color-text)]">
                      {match.cuisine}
                    </span>
                  )}
                  {match.description && (
                    <p className="text-xs text-[var(--color-muted)] line-clamp-2">
                      {match.description}
                    </p>
                  )}
                </div>
              )}
            </motion.button>
          </div>
        )
      })}
    </div>
  )
}

function SingleMatchCard({
  match,
  onSelect,
  onMakeMeal,
  disabled,
  nested = false,
}: {
  match: SavedRecipeMatch
  onSelect: (match: SavedRecipeMatch) => void
  /** Renders the "Make it a meal" button below the action row when set. */
  onMakeMeal?: (match: SavedRecipeMatch) => void
  disabled: boolean
  /**
   * True when this card is the many-match list's expanded card, i.e.
   * already inside that list's own `max-w-[85%]` container. The
   * one-match case (`nested` false, the default) needs its own
   * `max-w-[85%]` — it has no such ancestor. Applying both nested one
   * 85%-of-85% ≈ 72% of the chat column, visibly narrower than the mini
   * cards beside it and enough to wrap "Open recipe" onto two lines
   * (PR #614 round 6 review).
   */
  nested?: boolean
}) {
  const linkClass = (variant: 'primary' | 'secondary') =>
    [
      'flex-1 text-center py-2.5 px-3 rounded-full text-sm font-semibold transition-colors',
      variant === 'primary'
        ? 'bg-[var(--color-primary)] text-[var(--color-on-primary)]'
        : 'border border-[var(--color-border)] bg-[var(--color-paper)] text-[var(--color-muted)] hover:bg-[var(--color-bg)]',
      disabled ? 'pointer-events-none opacity-60' : 'cursor-pointer',
    ].join(' ')
  const buttonClass = (variant: 'primary' | 'secondary', fullWidth = false) =>
    [
      // fullWidth: its own row under Open recipe / Cook this, with the 44px
      // touch target (the row buttons above are py-2.5, ~40px).
      fullWidth ? 'w-full min-h-[44px]' : 'flex-1',
      'text-center py-2.5 px-3 rounded-full text-sm font-semibold transition-colors',
      variant === 'primary'
        ? 'bg-[var(--color-primary)] text-[var(--color-on-primary)]'
        : 'border border-[var(--color-border)] bg-[var(--color-paper)] text-[var(--color-muted)] hover:bg-[var(--color-bg)]',
      disabled ? 'cursor-default opacity-60' : 'cursor-pointer',
    ].join(' ')

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={springs.snappy}
      className={[
        'rounded-2xl bg-[var(--color-surface)] border border-[var(--color-accent)] shadow-sm overflow-hidden w-full',
        nested ? '' : 'max-w-[85%]',
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <div className="bg-[var(--color-accent-band)] px-4 py-2.5">
        <h4 className="text-[color:var(--color-on-fill)] font-bold text-sm leading-snug">
          {match.title}
        </h4>
        {match.cuisine && (
          <span className="inline-block mt-1 px-2.5 py-0.5 rounded-full text-xs font-semibold bg-[var(--color-surface)] text-[var(--color-text)]">
            {match.cuisine}
          </span>
        )}
      </div>
      <div className="px-4 py-3 flex flex-col gap-3">
        {match.description && (
          <p className="text-sm text-[var(--color-text)] line-clamp-3">{match.description}</p>
        )}
        <div className="flex flex-col gap-2 mx-0.5">
          <div className="flex gap-2">
            <Link
              href={`/recipes/${encodeURIComponent(match.id)}`}
              aria-disabled={disabled}
              tabIndex={disabled ? -1 : undefined}
              onClick={(e) => disabled && e.preventDefault()}
              className={linkClass('secondary')}
            >
              Open recipe
            </Link>
            <button
              type="button"
              disabled={disabled}
              // A plain <button> that defers entirely to the shared onSelect
              // handler (`handlePickSavedRecipe` in app/chat/page.tsx), the
              // same one the many-match tap uses — not a <Link>, so there is
              // no second, independent place that decides what "cook this
              // saved recipe" means. Round 2 fixed the ended-cook-record gap
              // only in the many-match path and had to fix this Link
              // separately; round 3 fixed the dismissed-banner gap only in
              // handlePickSavedRecipe and missed this Link entirely. Routing
              // both through one function removes the seam that kept letting
              // the two drift out of sync (PR #614 round 4).
              onClick={() => !disabled && onSelect(match)}
              className={buttonClass('primary')}
            >
              Cook this
            </button>
          </div>
          {/* Make it a meal (issue #651 PR B). Comes after Open recipe in the
              markup so focus-on-expand still lands on Open recipe. The
              accessible name keeps the visible words first and adds the dish. */}
          {onMakeMeal && (
            <button
              type="button"
              disabled={disabled}
              aria-label={`Make it a meal: ${match.title}`}
              onClick={() => !disabled && onMakeMeal(match)}
              className={buttonClass('secondary', true)}
            >
              <span aria-hidden="true">🍽️</span> Make it a meal
            </button>
          )}
        </div>
      </div>
    </motion.div>
  )
}
