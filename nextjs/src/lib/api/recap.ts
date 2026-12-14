'use client'

/** Last week's recap: `GET /api/recap` (`lib/recap.ts` says what counts). */
import { useQuery } from '@tanstack/react-query'
import { clientTimeZone } from '@/lib/date'
import type { WeeklyRecap } from '@/lib/recap'

/** Throws on a non-OK response; the card then simply isn't there. */
export async function fetchRecap(): Promise<WeeklyRecap | null> {
  const params = new URLSearchParams()
  const tz = clientTimeZone()
  if (tz) params.set('tz', tz)
  const res = await fetch(`/api/recap?${params}`)
  if (!res.ok) throw new Error(`Recap fetch failed: ${res.status}`)
  const body = (await res.json()) as { recap?: WeeklyRecap | null }
  return body.recap && typeof body.recap.week === 'string' ? body.recap : null
}

/** A finished week does not change, so an hour is plenty fresh. */
export function useRecap() {
  return useQuery({ queryKey: ['recap'], queryFn: fetchRecap, staleTime: 60 * 60_000, retry: false })
}
