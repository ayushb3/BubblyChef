'use client'

/**
 * What bubbles are for (Kitchen Answers PRD, "explain how bubbles are earned and
 * spent the first time they appear"):
 *
 *  - `BubblesGuideSheet`: how they are earned and what they unlock. The numbers
 *    come from the award and milestone tables themselves.
 *  - `BubblesGuideCard`: the one-time card on home, once there is a balance to
 *    explain. Opening it or dismissing it is the one time, per browser.
 *  - `BubblesGuideButton`: the same sheet from Profile, any time.
 */
import { useEffect, useState } from 'react'
import PixelSheet from '@/components/ui/PixelSheet'
import { KEYCAP_LINK } from '@/components/recipes/recipe-card/parts'
import { BUBBLE_AMOUNTS } from '@/lib/bubble-amounts'
import { DECORATION_MILESTONES } from '@/lib/kitchen/milestones'
import { KITCHEN_THEMES } from '@/lib/kitchen/themes'

const EARN: readonly (readonly [label: string, amount: number])[] = [
  ['A week with no food wasted', BUBBLE_AMOUNTS.weekly_streak],
  ['Cook a recipe', BUBBLE_AMOUNTS.cook_confirm],
  ['Use food that is about to expire', BUBBLE_AMOUNTS.rescue],
  ['Put a receipt scan away', BUBBLE_AMOUNTS.scan_confirm],
  ['Save a recipe', BUBBLE_AMOUNTS.recipe_save],
  ['Add food by hand', BUBBLE_AMOUNTS.pantry_add],
  ['Visit your kitchen', BUBBLE_AMOUNTS.daily_visit],
]

const FIRST_DECORATION = Math.min(...DECORATION_MILESTONES.map((m) => m.threshold))
const FIRST_THEME = Math.min(...KITCHEN_THEMES.map((t) => t.threshold).filter((t) => t > 0))

const KEY = `${KEYCAP_LINK} cursor-pointer`

export function BubblesGuideSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <PixelSheet open={open} onClose={onClose} title="What bubbles are for" testId="bubbles-guide">
      <div className="flex flex-col gap-4 pb-4 text-sm leading-5 text-[color:var(--color-text)]">
        <section aria-labelledby="bubbles-guide-earn">
          <h3 id="bubbles-guide-earn" className="pb-2 font-extrabold">
            How you earn them
          </h3>
          <ul className="flex flex-col gap-1.5">
            {EARN.map(([label, amount]) => (
              <li key={label} className="flex items-baseline justify-between gap-3">
                <span>{label}</span>
                <span className="font-pixel shrink-0 font-bold tabular-nums">+{amount}</span>
              </li>
            ))}
          </ul>
        </section>
        <section aria-labelledby="bubbles-guide-unlock">
          <h3 id="bubbles-guide-unlock" className="pb-2 font-extrabold">
            What they unlock
          </h3>
          <p>
            At {FIRST_DECORATION} bubbles you pick your first kitchen decoration, and at {FIRST_THEME}{' '}
            a new kitchen theme. More follow as you go.
          </p>
          <p className="pt-2">You never spend them, and nothing takes them away.</p>
        </section>
      </div>
    </PixelSheet>
  )
}

const SEEN_KEY = 'bubbly-bubbles-guide-seen'

function guideSeen(): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) !== null
  } catch {
    // Storage blocked: "seen", or the card would come back on every visit.
    return true
  }
}

function markGuideSeen(): void {
  try {
    localStorage.setItem(SEEN_KEY, '1')
  } catch {
    // Storage unavailable: nothing to remember it in.
  }
}

/** `balance` is null until it is known; there is nothing to explain at 0. */
export function BubblesGuideCard({ balance }: { balance: number | null }) {
  const [due, setDue] = useState(false)
  const [open, setOpen] = useState(false)
  const hasBubbles = balance !== null && balance > 0

  useEffect(() => {
    // Local storage is not readable on the server, so the card is decided after mount.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (hasBubbles && !guideSeen()) setDue(true)
  }, [hasBubbles])

  const answer = (show: boolean) => {
    markGuideSeen()
    setDue(false)
    setOpen(show)
  }

  return (
    <>
      {due && hasBubbles && (
        <div
          role="status"
          data-testid="bubbles-guide-card"
          className="mb-3 flex w-full flex-col gap-3 rounded-2xl border-2 border-[var(--color-border)] bg-[var(--color-surface)] p-4"
        >
          <p className="text-sm leading-5 font-semibold text-[color:var(--color-text)]">
            You have {balance} {balance === 1 ? 'bubble' : 'bubbles'}. Looking after your food earns
            more, and they unlock things for your kitchen.
          </p>
          <div className="flex flex-wrap gap-2">
            <button type="button" className={KEY} onClick={() => answer(true)}>
              How it works
            </button>
            <button type="button" className={KEY} onClick={() => answer(false)}>
              Got it
            </button>
          </div>
        </div>
      )}
      <BubblesGuideSheet open={open} onClose={() => setOpen(false)} />
    </>
  )
}

export function BubblesGuideButton() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <button type="button" className={`${KEY} w-full`} onClick={() => setOpen(true)}>
        What bubbles are for
      </button>
      <BubblesGuideSheet open={open} onClose={() => setOpen(false)} />
    </>
  )
}
