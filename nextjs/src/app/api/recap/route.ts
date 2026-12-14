import { NextResponse } from 'next/server'
import { requireAuth, errorResponse } from '@/lib/response-helpers'
import { resolveLedgerDate } from '@/lib/ledger-date'
import { addDaysToDateString } from '@/lib/date'
import { wastedItemsSince } from '@/lib/waste'
import {
  dishTitles,
  readLedgerWeek,
  recapWeek,
  worthShowing,
  type LedgerRow,
  type WeeklyRecap,
} from '@/lib/recap'

/**
 * GET /api/recap?tz=<IANA zone>: last week's recap, `{ recap: null }` when there is
 * none to show (past Wednesday, a quiet week, or no known time zone). Tables are only
 * read, through the caller's own RLS client. `resolveLedgerDate` can save the account's
 * time zone, exactly as `GET /api/bubbles` does on the same page. See `lib/recap.ts`.
 */
export async function GET(request: Request) {
  const auth = await requireAuth()
  if (auth instanceof NextResponse) return auth
  const [supabase, user] = auth

  const ledger = await resolveLedgerDate(user, new URL(request.url).searchParams.get('tz'))
  const week = ledger ? recapWeek(ledger.date) : null
  if (!ledger || !week) return NextResponse.json({ recap: null })

  // The keys carry the local date; `created_at` only bounds the read, a day wide so
  // no time zone can put a row outside it.
  const since = addDaysToDateString(week.start, -1)
  const { data: rows, error } = await supabase
    .from('bubble_events')
    .select('event_type, ref_key')
    .eq('user_id', user.id)
    .in('event_type', ['cook_confirm', 'rescue'])
    .gte('created_at', since)
  if (error) return errorResponse(error.message)

  const { cooked, rescued } = readLedgerWeek((rows ?? []) as LedgerRow[], week.start, week.end)
  if (!worthShowing({ cooks: cooked.length, rescued })) return NextResponse.json({ recap: null })

  const titlesOf = async (table: 'recipes' | 'meals', kind: 'recipe' | 'meal') => {
    const ids = [...new Set(cooked.filter((c) => c.kind === kind).map((c) => c.id))]
    if (ids.length === 0) return []
    const { data } = await supabase.from(table).select('id, title').eq('user_id', user.id).in('id', ids)
    return (data ?? []) as { id: string; title: string }[]
  }
  const [recipes, meals, waste] = await Promise.all([
    titlesOf('recipes', 'recipe'),
    titlesOf('meals', 'meal'),
    wastedItemsSince(supabase, user.id, since, ledger.offsetMinutes),
  ])

  const recap: WeeklyRecap = {
    ...week,
    cooks: cooked.length,
    dishes: dishTitles(cooked, new Map([...recipes, ...meals].map((r) => [r.id, r.title]))),
    rescued,
    wasted: waste.filter((w) => w.date >= week.start && w.date <= week.end).length,
  }
  return NextResponse.json({ recap })
}
