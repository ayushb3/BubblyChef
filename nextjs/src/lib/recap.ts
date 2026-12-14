/**
 * The weekly recap (Kitchen Answers PRD, week 6): what you cooked and rescued in
 * the last completed Monday-Sunday week. Pure: the route reads the rows.
 *
 * Cooks and rescues come from the bubbles ledger, whose `ref_key` ends in the one
 * accepted local date (`lib/cook-awards.ts`), so a Sunday-night cook counts in its
 * own week whatever the UTC clock said:
 *   cook_confirm  `<recipe_id>:<date>` or `meal:<meal_id>:<date>`
 *   rescue        `<pantry_item_id>:<date>`
 * The ledger pays at most `RESCUE_CAP_PER_COOK` rescues a cook, so the rescue count
 * can be low after a big one, never high.
 *
 * Waste is left out on purpose (Ayush, 2026-12-14): the card is only good news.
 *
 * There is no "money saved": no price is stored anywhere, and a guess would be a
 * made-up number.
 */
import { addDaysToDateString } from '@/lib/date'
import { isoWeekKey, weekRange } from '@/lib/streak'

export interface WeeklyRecap {
  /** The ISO week it is about, e.g. "2026-W50": the unit of "seen". */
  week: string
  start: string
  end: string
  /** Times cooked; a recipe cooked on two days counts twice. */
  cooks: number
  /** The dishes, most cooked first, at most `MAX_DISHES`. */
  dishes: string[]
  rescued: number
}

export const MAX_DISHES = 3

/** The recap is up on Monday to Wednesday; after that the week is old news. */
export const RECAP_DAYS = 3

/** The week to recap on local day `today`, or null when it is past Wednesday. */
export function recapWeek(today: string): { week: string; start: string; end: string } | null {
  const thisWeek = weekRange(isoWeekKey(today))
  if (today > addDaysToDateString(thisWeek.start, RECAP_DAYS - 1)) return null
  const week = isoWeekKey(addDaysToDateString(thisWeek.start, -1))
  return { week, ...weekRange(week) }
}

export interface LedgerRow {
  event_type: string
  ref_key: string
}

export interface CookedRef {
  kind: 'recipe' | 'meal'
  id: string
}

const DATED_KEY = /^(.+):(\d{4}-\d{2}-\d{2})$/

/** The week's cooks (one per ledger row) and its rescue count. */
export function readLedgerWeek(
  rows: readonly LedgerRow[],
  start: string,
  end: string,
): { cooked: CookedRef[]; rescued: number } {
  const cooked: CookedRef[] = []
  let rescued = 0
  for (const row of rows) {
    const match = DATED_KEY.exec(row.ref_key)
    if (!match || match[2] < start || match[2] > end) continue
    if (row.event_type === 'rescue') rescued += 1
    if (row.event_type === 'cook_confirm') {
      const meal = match[1].startsWith('meal:')
      cooked.push({ kind: meal ? 'meal' : 'recipe', id: meal ? match[1].slice('meal:'.length) : match[1] })
    }
  }
  return { cooked, rescued }
}

/** Dish titles, most cooked first, then as first cooked. A deleted recipe has no title and is left out. */
export function dishTitles(cooked: readonly CookedRef[], titleById: ReadonlyMap<string, string>): string[] {
  const counts = new Map<string, number>()
  for (const { id } of cooked) {
    const title = titleById.get(id)
    if (title) counts.set(title, (counts.get(title) ?? 0) + 1)
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_DISHES)
    .map(([title]) => title)
}

/** A week with nothing cooked or rescued has no recap: the card is not for telling off. */
export function worthShowing(recap: Pick<WeeklyRecap, 'cooks' | 'rescued'>): boolean {
  return recap.cooks > 0 || recap.rescued > 0
}

/** Bubbles' one line about the week. */
export function recapLine(recap: Pick<WeeklyRecap, 'cooks' | 'rescued'>): string {
  if (recap.cooks >= 4) return 'What a week! That is a lot of home cooking.'
  if (recap.rescued > 0) return 'You caught food before it went off. Bubbles noticed.'
  return 'Your kitchen got some use. Same again this week?'
}
