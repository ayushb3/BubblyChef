'use client'

/**
 * The timers behind Ask Bubbles' header pill (issue #951): each one's step name
 * and time, with pause or resume, and stop. Drawn in flow under the header, so
 * the messages move down for it. Same store as the dock.
 */

import { Pause, Play, X } from '@phosphor-icons/react/dist/ssr'
import { useCookingTimers } from '@/lib/useCookingTimers'
import { byUrgency } from '@/lib/timer-pill'
import { formatDuration } from '@/lib/timers'

export const TIMER_CARD_ID = 'chat-timer-card'
export const TIMER_PILL_ID = 'chat-timer-pill'

const KEY =
  'flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-[var(--color-text)] hover:bg-[var(--color-border)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--color-text)]'

export default function TimerCard() {
  const { timers, pause, resume, dismiss } = useCookingTimers()

  const stop = (id: string) => {
    // The row goes, and focus with it: hand it to the pill, or to the chat
    // itself when this was the last timer and the pill goes too.
    const pill = document.getElementById(TIMER_PILL_ID)
    const next = timers.length > 1 ? pill : pill?.closest<HTMLElement>('[role="dialog"]')
    next?.focus({ preventScroll: true })
    dismiss(id)
  }

  return (
    <section
      id={TIMER_CARD_ID}
      aria-label="Timers"
      data-testid="chat-timer-card"
      className="mx-4 my-3 max-h-[28dvh] shrink-0 overflow-y-auto rounded-2xl border-2 border-[var(--color-border)] bg-[var(--color-surface)] py-1 pl-4 pr-1"
    >
      <ul>
        {byUrgency(timers).map((timer) => {
          const done = timer.status === 'completed'
          const paused = timer.status === 'paused'
          return (
            <li key={timer.id} className="flex min-h-[48px] items-center gap-2 text-[var(--color-text)]">
              <span className="min-w-0 flex-1 break-words text-sm font-bold leading-tight">
                {timer.label}
              </span>
              <span className="shrink-0 text-sm font-extrabold tabular-nums">
                {done ? 'Done' : `${paused ? 'Paused ' : ''}${formatDuration(timer.remainingSeconds)}`}
              </span>
              <span className="flex shrink-0">
                {!done && (
                  <button
                    type="button"
                    onClick={() => (paused ? resume(timer.id) : pause(timer.id))}
                    aria-label={`${paused ? 'Resume' : 'Pause'} ${timer.label} timer`}
                    className={KEY}
                  >
                    {paused ? <Play size={20} weight="fill" /> : <Pause size={20} weight="fill" />}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => stop(timer.id)}
                  aria-label={done ? `Clear ${timer.label} timer` : `Stop ${timer.label} timer`}
                  className={KEY}
                >
                  <X size={20} weight="bold" />
                </button>
              </span>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
