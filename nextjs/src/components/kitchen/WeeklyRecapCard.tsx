'use client'

/**
 * Last week in your kitchen (Kitchen Answers PRD, week 6): dishes cooked, food
 * rescued, food wasted. On home from Monday to Wednesday until it is put away
 * (remembered per week on this device). Renders nothing while loading, on a
 * failure, or for a week with nothing to show, so it never holds up the home.
 */
import { useState, useSyncExternalStore } from 'react'
import PixelPanel from '@/components/ui/PixelPanel'
import BubblesMascot from '@/components/ui/BubblesMascot'
import { KEYCAP_LINK, TITLE_FONT } from '@/components/recipes/recipe-card/parts'
import { useRecap } from '@/lib/api/recap'
import { recapLine } from '@/lib/recap'

const SEEN_KEY = 'bubbly-recap-seen'

function seenWeek(): string | null {
  try {
    return localStorage.getItem(SEEN_KEY)
  } catch {
    return null
  }
}

const noSubscription = () => () => {}

function Stat({ value, label }: { value: number; label: string }) {
  return (
    <li className="flex min-w-0 flex-1 flex-col items-center rounded-2xl border-2 border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-2 text-center">
      <span className="text-2xl leading-7 font-extrabold text-[color:var(--color-text)] tabular-nums">{value}</span>
      <span className="text-[12px] leading-4 text-[color:var(--color-muted)]">{label}</span>
    </li>
  )
}

export default function WeeklyRecapCard() {
  const { data: recap } = useRecap()
  const stored = useSyncExternalStore(noSubscription, seenWeek, () => null)
  const [closed, setClosed] = useState<string | null>(null)

  if (!recap || stored === recap.week || closed === recap.week) return null

  const close = () => {
    setClosed(recap.week)
    try {
      localStorage.setItem(SEEN_KEY, recap.week)
    } catch {
      // Storage unavailable: it is put away for this visit only.
    }
  }

  return (
    <PixelPanel className="mx-4 mt-3" data-testid="weekly-recap">
      <section aria-labelledby="weekly-recap-title" className="flex flex-col gap-3">
        <div className="flex items-center gap-3">
          <BubblesMascot state="celebrate" size={44} animate={false} className="shrink-0" />
          <div className="min-w-0">
            <h2
              id="weekly-recap-title"
              className={`${TITLE_FONT} text-lg leading-6 font-bold text-[color:var(--color-text)]`}
            >
              Last week in your kitchen
            </h2>
            <p className="text-[13px] leading-[18px] text-[color:var(--color-muted)]">{recapLine(recap)}</p>
          </div>
        </div>
        <ul className="flex gap-2">
          {recap.cooks > 0 && <Stat value={recap.cooks} label={recap.cooks === 1 ? 'time cooked' : 'times cooked'} />}
          {recap.rescued > 0 && (
            <Stat value={recap.rescued} label={recap.rescued === 1 ? 'food rescued' : 'foods rescued'} />
          )}
          {recap.wasted > 0 && <Stat value={recap.wasted} label="went to waste" />}
        </ul>
        {recap.dishes.length > 0 && (
          <p className="text-sm leading-5 text-[color:var(--color-text)]">
            <span className="text-[color:var(--color-muted)]">You made </span>
            {recap.dishes.join(', ')}
          </p>
        )}
        <button type="button" className={`${KEYCAP_LINK} w-full cursor-pointer`} onClick={close}>
          Nice
        </button>
      </section>
    </PixelPanel>
  )
}
