/**
 * The home answer card's picks (Kitchen Answers PRD, "The answer card"):
 * `GET /v1/suggestions` through the Next.js proxy `/api/ai/suggestions`.
 * Contract: docs/plans/2026-12-03-kitchen-answers-endpoints-api.md.
 */
import { keepPreviousData, useQuery } from '@tanstack/react-query'
import { tzOffsetMinutes } from '@/lib/api/dashboard'

export type MealWindow = 'breakfast' | 'lunch' | 'dinner' | 'late_snack'
export type SuggestionsState = 'ok' | 'few_saved' | 'empty_pantry'
export type PickKind = 'saved' | 'imported' | 'generated'

export interface SuggestionPick {
  kind: PickKind
  generated: boolean
  /** Null for a generated idea: it is not a saved recipe yet. */
  recipe_id: string | null
  title: string
  /** A few words on why it was picked ("uses your spinach"). */
  why: string
  total_time_minutes: number | null
  /** Pantry items the pick uses, most urgent first (saved picks only). */
  uses: string[]
  missing_count: number | null
  /** A generated idea's ingredients (empty for saved picks). */
  ingredients: string[]
}

export interface Suggestions {
  state: SuggestionsState
  window: MealWindow
  window_date: string
  variant: number
  generated_at: string
  picks: SuggestionPick[]
}

/** The browser's IANA zone, or null where Intl cannot say. */
function browserTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null
  } catch {
    return null
  }
}

/** Throws on a non-OK response; the card shows its calm error state. */
export async function fetchSuggestions(variant = 0): Promise<Suggestions> {
  const params = new URLSearchParams({ variant: String(variant) })
  const tz = browserTimeZone()
  if (tz) params.set('tz', tz)
  else params.set('tz_offset_minutes', String(tzOffsetMinutes()))
  const res = await fetch(`/api/ai/suggestions?${params}`)
  if (!res.ok) {
    const err = await res.json().catch(() => ({}))
    throw new Error(err.error ?? `Suggestions fetch failed: ${res.status}`)
  }
  return normalizeSuggestions(await res.json())
}

const STATES: readonly SuggestionsState[] = ['ok', 'few_saved', 'empty_pantry']

/**
 * Guards the card against a body that is not the contract (a proxy error page,
 * an older service): an unknown state throws (the card's error state), and
 * missing lists read as empty, so the card never crashes on `.length`.
 */
export function normalizeSuggestions(raw: unknown): Suggestions {
  const body = (raw ?? {}) as Partial<Suggestions>
  if (!STATES.includes(body.state as SuggestionsState)) {
    throw new Error('Suggestions response was not understood')
  }
  const picks = Array.isArray(body.picks) ? body.picks : []
  return {
    state: body.state as SuggestionsState,
    window: (body.window ?? 'dinner') as MealWindow,
    window_date: body.window_date ?? '',
    variant: body.variant ?? 0,
    generated_at: body.generated_at ?? '',
    picks: picks
      .filter((p): p is SuggestionPick => !!p && typeof p.title === 'string')
      .map((p) => ({
        ...p,
        why: p.why ?? '',
        uses: Array.isArray(p.uses) ? p.uses : [],
        ingredients: Array.isArray(p.ingredients) ? p.ingredients : [],
      })),
  }
}

/** The query key root: invalidate it when the pantry changes. */
export const SUGGESTIONS_KEY = ['suggestions'] as const

/**
 * The picks for `variant`. Picks are fixed per meal window on the server, so a
 * long stale time is fine; the previous variant's picks stay up while "show me
 * others" loads, so the card never blanks.
 */
export function useSuggestions(variant: number) {
  return useQuery({
    queryKey: [...SUGGESTIONS_KEY, variant],
    queryFn: () => fetchSuggestions(variant),
    staleTime: 10 * 60 * 1000,
    placeholderData: keepPreviousData,
    retry: 1,
  })
}
