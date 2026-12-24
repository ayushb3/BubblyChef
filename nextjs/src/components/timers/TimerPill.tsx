'use client'

/**
 * The cooking timer in Ask Bubbles' header (issue #951), where the wordmark
 * usually is. The dock stays out of the chat; this reads the same store. It
 * shows the most urgent timer, and "+N" for the others. A finished one turns
 * pink with a bell. Tapping it opens `TimerCard` under the header.
 *
 * Starts and finishes are announced by the dock's live region, which stays
 * mounted; this only has a name, and one that changes by the minute.
 */

import { Bell, Pause, Timer } from '@phosphor-icons/react/dist/ssr'
import { byUrgency, spokenTimeLeft } from '@/lib/timer-pill'
import { formatDuration } from '@/lib/timers'
import type { CookingTimer } from '@/lib/useCookingTimers'
import { TIMER_CARD_ID, TIMER_PILL_ID } from './TimerCard'

interface TimerPillProps {
  /** At least one. */
  timers: CookingTimer[]
  expanded: boolean
  onClick: () => void
}

const ICON = { completed: Bell, paused: Pause, running: Timer } as const

export default function TimerPill({ timers, expanded, onClick }: TimerPillProps) {
  const [first, ...rest] = byUrgency(timers)
  const done = first.status === 'completed'
  const Icon = ICON[first.status]
  // "2:05:00 +2" needs the clock icon's room on a phone.
  const long = first.status === 'running' && first.remainingSeconds >= 3600
  const others = rest.length > 0 ? `, and ${rest.length} more` : ''
  return (
    <button
      type="button"
      id={TIMER_PILL_ID}
      onClick={onClick}
      aria-expanded={expanded}
      aria-controls={expanded ? TIMER_CARD_ID : undefined}
      aria-label={`${first.label} timer, ${spokenTimeLeft(first)}${others}`}
      data-testid="chat-timer-pill"
      data-status={first.status}
      // 44 px target around the 34 px pill; the margins keep the header's height.
      className="-my-1 flex h-11 max-w-full items-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--color-text)]"
    >
      <span
        className={`flex h-[34px] items-center gap-1 whitespace-nowrap rounded-full border-2 px-2.5 text-sm font-extrabold max-[374px]:px-1.5 tabular-nums ${
          done
            ? 'border-[var(--color-outline)] bg-[var(--color-primary)] text-[var(--color-on-fill)]'
            : 'border-[var(--color-timer-pill-edge)] bg-[var(--color-timer-pill)] text-[var(--color-timer-pill-text)]'
        }`}
      >
        <Icon size={16} weight={done || first.status === 'paused' ? 'fill' : 'bold'} className={`shrink-0 ${long ? 'max-[389px]:hidden' : ''}`} />
        <span>{done ? 'Done' : formatDuration(first.remainingSeconds)}</span>
        {rest.length > 0 && <span className="text-xs">+{rest.length}</span>}
      </span>
    </button>
  )
}
