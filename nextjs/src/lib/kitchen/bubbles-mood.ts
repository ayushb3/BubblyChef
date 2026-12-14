/**
 * How the pixel Bubbles feels about the pantry (Kitchen Answers PRD,
 * "Personality"): nervous while food is about to go off, happy right after a
 * rescue, calm otherwise. Where it stands is `bubbles-spot.ts`'s job.
 *
 * A rescue is the ledger's own `rescue` event (using or cooking food with 0-3
 * days left, #524), so Bubbles is only relieved about what really earned it. The
 * newest one already celebrated is remembered on this device: each rescue is
 * celebrated once, on the first home visit after it.
 */
import type { BubbleEvent } from '@/lib/api/bubbles'
import type { BubblesSpot } from '@/lib/kitchen/bubbles-spot'
import type { RescueItem } from '@/lib/kitchen/answer-card'

export type BubblesMood = 'calm' | 'nervous' | 'happy'

/** Nervous at this many days left or fewer: today and tomorrow. */
export const NERVOUS_DAYS = 1

export interface BubblesMoodInput {
  /** A rescue is being celebrated right now. */
  rescued: boolean
  spot: BubblesSpot
  /** The rescue strip's items: in date, and empty when expiry priority is Off. */
  rescue: readonly RescueItem[]
}

/**
 * Happy first. Nervous only at the fridge, where it is looking at the food: at the
 * stove or the door it has a job to do.
 */
export function pickBubblesMood({ rescued, spot, rescue }: BubblesMoodInput): BubblesMood {
  if (rescued) return 'happy'
  if (spot === 'fridge' && rescue.some((r) => r.daysUntil <= NERVOUS_DAYS)) return 'nervous'
  return 'calm'
}

/** The relieved line under the wall. */
export function rescueLine(count: number): string {
  return count === 1
    ? 'Phew! You rescued some food in time.'
    : `Phew! You rescued ${count} foods in time.`
}

/** A rescue older than this is old news: no celebration on a visit days later. */
export const FRESH_RESCUE_MS = 30 * 60_000

const STORAGE_KEY = 'bubbly-last-rescue-celebrated'

/**
 * How many rescues in `recent` are fresh and not celebrated yet, marking them
 * celebrated. With storage blocked it answers 0: no party beats one on every read.
 */
export function takeFreshRescues(recent: readonly BubbleEvent[], now: number): number {
  const rescues = recent
    .filter((e) => e.event_type === 'rescue')
    .map((e) => Date.parse(e.created_at))
    .filter((t) => !Number.isNaN(t))
  if (rescues.length === 0) return 0
  try {
    const last = Number(localStorage.getItem(STORAGE_KEY)) || 0
    const fresh = rescues.filter((t) => t > last && now - t <= FRESH_RESCUE_MS)
    if (fresh.length === 0) return 0
    localStorage.setItem(STORAGE_KEY, String(Math.max(...fresh)))
    return fresh.length
  } catch {
    return 0
  }
}
