/**
 * The home answer card and rescue strip (Kitchen Answers PRD, "The answer card"
 * and "The rescue strip"): the pure parts, so they test without a DOM.
 *
 *  - `windowHeadline`: the headline follows the meal window the server picked
 *    (Decision 1's times live server-side, in `domain/meal_window.py`).
 *  - `rescueItems`: the 3 soonest-expiring items for the strip.
 *  - `picksUsing`: "use this" narrows the picks to the ones that use the item.
 *  - `pickAskMessage` / `moreIdeasMessage`: what Ask Bubbles is opened with.
 */
import type { MealWindow, SuggestionPick } from '@/lib/api/suggestions'
import { ingredientSeedMessage } from '@/lib/chat-seed'

const HEADLINES: Record<MealWindow, string> = {
  breakfast: 'Breakfast this morning',
  lunch: 'Lunch today',
  dinner: 'Dinner tonight',
  late_snack: 'A late snack',
}

/** The words for a window inside a sentence ("dinner tonight"). */
const IN_SENTENCE: Record<MealWindow, string> = {
  breakfast: 'breakfast this morning',
  lunch: 'lunch today',
  dinner: 'dinner tonight',
  late_snack: 'a late snack',
}

export function windowHeadline(window: MealWindow): string {
  return HEADLINES[window] ?? 'What to cook'
}

/** "Spinach omelette · 10 min" style meta; null when the time is unknown. */
export function pickMinutes(pick: Pick<SuggestionPick, 'total_time_minutes'>): string | null {
  const m = pick.total_time_minutes
  return m && m > 0 ? `${m} min` : null
}

/** The rescue strip's window: food expiring within this many days. */
export const RESCUE_DAYS = 7
/** How many items the strip shows. */
export const RESCUE_LIMIT = 3

export interface RescueSource {
  id: string
  name: string
  quantity: number
  days_until_expiry: number | null
  is_expired: boolean
}

export interface RescueItem {
  id: string
  name: string
  /** Whole days left; 0 is today. */
  daysUntil: number
}

/**
 * The 3 soonest-expiring items, soonest first, ties by name. Expired food is
 * left out (it can no longer be rescued, and the storage sheet already flags
 * it), as is anything used up or more than a week out. Several lots of the
 * same food count once, at their soonest date.
 */
export function rescueItems(items: readonly RescueSource[], limit = RESCUE_LIMIT): RescueItem[] {
  const byName = new Map<string, RescueItem>()
  for (const item of items) {
    const days = item.days_until_expiry
    if (days === null || days < 0 || item.is_expired || item.quantity <= 0) continue
    if (days > RESCUE_DAYS) continue
    const key = item.name.trim().toLowerCase()
    const seen = byName.get(key)
    if (!seen || days < seen.daysUntil) byName.set(key, { id: item.id, name: item.name.trim(), daysUntil: days })
  }
  return [...byName.values()]
    .sort((a, b) => a.daysUntil - b.daysUntil || a.name.localeCompare(b.name))
    .slice(0, limit)
}

/** "expires today", "expires tomorrow", "expires in 3 days". */
export function rescueLabel(daysUntil: number): string {
  if (daysUntil <= 0) return 'expires today'
  if (daysUntil === 1) return 'expires tomorrow'
  return `expires in ${daysUntil} days`
}

/** Lower-case words: "Baby Spinach!" -> ["baby", "spinach"]. */
function words(s: string): string[] {
  return s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
}

/**
 * The forms a word could be the plural of: itself, less an "s", less an "es".
 * No single stemming rule gets apples/apple, tomatoes/tomato and cheeses/cheese
 * all right, but comparing these small sets does.
 */
function forms(w: string): string[] {
  const out = [w]
  if (w.length > 2 && w.endsWith('s')) out.push(w.slice(0, -1))
  if (w.length > 3 && w.endsWith('es')) out.push(w.slice(0, -2))
  return out
}

/** Same word, allowing for a plural on either side. */
function sameWord(a: string, b: string): boolean {
  const fa = forms(a)
  return forms(b).some((f) => fa.includes(f))
}

/**
 * True when every word of `item` is a whole word of `text` ("baby spinach" uses
 * spinach, "eggs" uses egg). Whole words, so an egg never matches eggplant and
 * tea never matches steak.
 */
function mentions(text: string, item: string): boolean {
  const need = words(item)
  if (need.length === 0) return false
  const have = words(text)
  return need.every((w) => have.some((h) => sameWord(w, h)))
}

/** Either name covers the other: "baby spinach" and "spinach" are one food. */
function sameFood(food: string, item: string): boolean {
  return mentions(food, item) || mentions(item, food)
}

/**
 * The picks that use `item`: a saved pick by its `uses`, a generated idea by its
 * ingredients, and either by its title or "why" naming the food. Card order kept.
 */
export function picksUsing(picks: readonly SuggestionPick[], item: string): SuggestionPick[] {
  return picks.filter(
    (p) =>
      p.uses.some((u) => sameFood(u, item)) ||
      p.ingredients.some((i) => sameFood(i, item)) ||
      mentions(p.title, item) ||
      mentions(p.why, item),
  )
}

/** A generated idea is not a recipe yet: tapping it asks Bubbles for it. */
export function pickAskMessage(pick: Pick<SuggestionPick, 'title'>): string {
  return `Give me a recipe for ${pick.title.trim()}`
}

/**
 * "More ideas": with a rescue item chosen, the ingredient seed the chat backend
 * is tuned to ("with my spinach", see `chat-seed.ts`); otherwise ideas for the
 * meal window, without the picks already on the card.
 */
export function moreIdeasMessage(
  window: MealWindow | null,
  focusItem: string | null,
  shownTitles: readonly string[] = [],
): string {
  if (focusItem) return ingredientSeedMessage(focusItem)
  const when = window ? IN_SENTENCE[window] : 'today'
  const base = `More ideas for ${when}`
  return shownTitles.length > 0 ? `${base}, not ${shownTitles.join(', ')}` : base
}
