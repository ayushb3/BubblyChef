'use client'

/**
 * The rescue strip (Kitchen Answers PRD, "The rescue strip"): the 3
 * soonest-expiring items, each with a one-tap "Use this" that narrows the
 * answer card's picks to that item. Tapping the chosen item again clears it.
 * Replaces the old Use Soon route and the Bubbles card's "expires today" nudge.
 * Renders nothing when nothing is close to expiring.
 */
import { rescueLabel, type RescueItem } from '@/lib/kitchen/answer-card'

export interface RescueStripProps {
  items: RescueItem[]
  /** The item the picks are narrowed to (by name), or null. */
  focusItem: string | null
  onUse: (item: RescueItem | null) => void
}

export default function RescueStrip({ items, focusItem, onUse }: RescueStripProps) {
  if (items.length === 0) return null
  return (
    <section aria-labelledby="rescue-strip-heading" className="px-4 pt-3" data-testid="rescue-strip">
      <h2
        id="rescue-strip-heading"
        className="pb-2 text-xs font-bold tracking-wide text-[color:var(--color-muted)] uppercase"
      >
        Use these soon
      </h2>
      <ul className="flex flex-col gap-2">
        {items.map((item) => {
          const on = focusItem === item.name
          return (
            <li
              key={item.id}
              className="flex min-h-[52px] items-center gap-3 rounded-2xl border-2 bg-[var(--color-surface)] px-3 py-1.5"
              style={{ borderColor: on ? 'var(--color-field-outline)' : 'var(--color-border)' }}
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm leading-5 font-bold text-[color:var(--color-text)]">
                  {item.name}
                </span>
                <span
                  className="inline-block rounded-full px-2 text-[11px] leading-4 font-bold"
                  style={{
                    background: item.daysUntil <= 1 ? 'var(--color-expired)' : 'var(--color-expiring)',
                    color: item.daysUntil <= 1 ? 'var(--color-expired-text)' : 'var(--color-expiring-text)',
                  }}
                >
                  {rescueLabel(item.daysUntil)}
                </span>
              </span>
              <button
                type="button"
                aria-pressed={on}
                aria-label={on ? `Show all picks, not just ${item.name}` : `Use the ${item.name}: show picks with it`}
                className="min-h-11 shrink-0 cursor-pointer rounded-full border-2 border-[var(--color-outline)] px-4 text-[13px] leading-[18px] font-extrabold text-[color:var(--color-text)] transition-transform duration-75 active:scale-[0.96] motion-reduce:transition-none"
                style={{
                  background: on ? 'var(--color-primary)' : 'var(--color-surface)',
                  ...(on && { color: 'var(--color-on-fill)' }),
                }}
                onClick={() => onUse(on ? null : item)}
              >
                {on ? 'Using' : 'Use this'}
              </button>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
