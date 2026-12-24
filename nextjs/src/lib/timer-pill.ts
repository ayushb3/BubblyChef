import type { CookingTimer } from '@/lib/useCookingTimers'

const RANK: Record<CookingTimer['status'], number> = { completed: 0, running: 1, paused: 2 }

/** Most urgent first: finished, then running by time left, then paused by time left. */
export function byUrgency(timers: CookingTimer[]): CookingTimer[] {
  return [...timers].sort(
    (a, b) => RANK[a.status] - RANK[b.status] || a.remainingSeconds - b.remainingSeconds,
  )
}

/**
 * The time left in words, to the minute. The pill is a focusable button whose
 * name a screen reader may re-read whenever it changes, so it must not change
 * every second.
 */
export function spokenTimeLeft(timer: CookingTimer): string {
  if (timer.status === 'completed') return 'finished'
  const minutes = Math.ceil(timer.remainingSeconds / 60)
  const left =
    timer.remainingSeconds < 60
      ? 'less than a minute left'
      : `about ${minutes} minute${minutes === 1 ? '' : 's'} left`
  return timer.status === 'paused' ? `paused, ${left}` : left
}
