/**
 * The Bubbles card picker (issue #755, Goal 2 of the signature PRD).
 *
 * Under the kitchen scene one card says the single most useful thing right now.
 * `pickHomeCard` takes a snapshot of everything it depends on and returns at most
 * one card; the first case that matches wins:
 *
 *   1. something in progress: a cook left mid-recipe (never capped: it is the way
 *      back to the cook, issue #848), then scanned groceries not put away
 *   2. tonight's planned meal (a saved meal set to Serve at today)
 *   5. a quiet moment: a tip, alternating by day with a seasonal idea (only one the
 *      saved allergies allow, #976)
 *
 * Cases 2b (an empty pantry), 3 (food that expires today or tomorrow) and 4
 * (mealtime starter pills) are gone (Kitchen Answers PRD): the home answer card
 * now answers "what to cook" and asks for food when the pantry is empty, and the
 * rescue strip under it owns expiring food. The numbering is kept so the issue
 * history still reads.
 *
 * Pure and deterministic: no clock read (`now` is in the snapshot), no storage,
 * nothing fetched. The seen and dismissed records come in as plain data
 * (`home-card-store.ts` keeps them), and a pill is a link to the existing chat
 * seeds (`chat-seed.ts`), so every answer is a href or a named action the card's
 * component wires.
 *
 * Two rules decide whether a matching case is allowed to show:
 *  - once a day: a nudge is counted per fingerprint per local day. A fingerprint
 *    already shown today is skipped, so a later visit that day falls through to
 *    the next case. (A nudge stays up for the visit it first appears on because
 *    the caller reads `seen` once, at the start of the visit.) Case 5, the empty-pantry prompt and a cook in progress are never capped.
 *  - Not now: a dismissed fingerprint stays away until it changes, a different
 *    item, step, scan or meal. It applies to every case, case 5 included.
 *
 * A fingerprint names the thing the nudge is about, so "the same nudge" is exactly
 * "the same thing": `cook:recipe:<id>:<step>`, `scan:<savedAt>`,
 * `planned:<mealId>:<serveAt>`. A nudge with nothing in it that can change carries
 * the local day instead, so Not now lasts for that day and not forever:
 * `quiet:tip:<day>:<text>`, `quiet:season:<day>:<produce>`.
 */
import { planDinnerHref, tipChatHref } from '@/lib/chat-seed'
import { localDay } from '@/lib/kitchen/home-card-store'
import { isPlannedForToday, type PlannedTonight } from '@/lib/kitchen/planned-tonight'
import { dayOfYear, seasonalProduce, tipRotation } from '@/lib/kitchen/quiet-ideas'

export type HomeCardKind = 'cook' | 'scan' | 'planned' | 'quiet'

/** What a button does when it is not a link: the card's component wires these. */
export type HomeCardActionId =
  | 'finish-cook'
  | 'put-away'
  | 'discard-scan'
  | 'move-tomorrow'
  | 'another-tip'

export interface HomeCardAction {
  label: string
  /** A chat seed or a route: the button is a link. */
  href?: string
  /** Otherwise the button runs this. */
  action?: HomeCardActionId
}

export interface HomeCard {
  kind: HomeCardKind
  /** Names the thing the nudge is about: the unit of the once-a-day cap and of Not now. */
  fingerprint: string
  message: string
  /** The outlined keycaps above the divider, in order. */
  options: HomeCardAction[]
  /** The filled keycap below it. */
  primary: HomeCardAction
}

/** A cook left mid-recipe: a guided recipe cook or a meal cook-along, ready to say. */
export interface CookResume {
  kind: 'recipe' | 'meal'
  id: string
  /** The recipe's or meal's title. */
  title: string
  /** The step the user was on, counting from 1. */
  step: number
  /** How many steps there are; 0 when unknown. */
  totalSteps: number
}

/** Scanned groceries that have not been put away yet. */
export interface PendingScan {
  /** When the scan was parsed: identifies it. */
  savedAt: string
  /** How many items the scan holds. */
  itemCount: number
}

export interface HomeCardSnapshot {
  /** The local time. Injected: the picker never reads a clock. */
  now: Date
  cook: CookResume | null
  pending: PendingScan | null
  planned: PlannedTonight | null
  /** Today's tip from the daily-tip endpoint, or `null` when it could not be had. */
  tip: string | null
  /** Tips to step through after it, from the same answer (#976). */
  moreTips?: readonly string[]
  /**
   * The seasonal food checked against the saved allergies and safe to suggest, or null.
   * Any other food in season stays off the card: a tip shows instead (#976).
   */
  safeSeason?: string | null
  /** How many times "Another tip" was tapped this visit. */
  tipTaps: number
  /** fingerprint -> the local day it was first shown. */
  seen: Readonly<Record<string, string>>
  /** Fingerprints sent away with Not now. */
  dismissed: readonly string[]
}

// ---- small copy helpers ---------------------------------------------------

// A dish name goes into card copy exactly as written ("Back to the Salmon Avocado
// Toast?"). Lower-casing only its first letter read wrong mid-sentence, and
// lower-casing all of it breaks proper nouns ("Thai", "Caesar"): issue #838.

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']

function servingsWord(n: number): string {
  return Number.isInteger(n) && n >= 1 && n < NUMBER_WORDS.length ? NUMBER_WORDS[n] : String(n)
}

/** "7:00", "6:15": the clock the board shows, 12-hour with no am or pm. */
function clock(ms: number): string {
  const d = new Date(ms)
  return `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')}`
}

/** What to call a meal served at `ms`, by the hour. */
function mealWord(ms: number): 'Breakfast' | 'Lunch' | 'Dinner' {
  const h = new Date(ms).getHours()
  if (h >= 5 && h < 11) return 'Breakfast'
  if (h >= 11 && h < 16) return 'Lunch'
  return 'Dinner'
}

// ---- the cases ------------------------------------------------------------

function cookCard(cook: CookResume): HomeCard {
  const title = cook.title.trim()
  return {
    kind: 'cook',
    fingerprint: `cook:${cook.kind}:${cook.id}:${cook.step}`,
    message:
      cook.totalSteps > 0
        ? `Back to the ${title}? You were on step ${cook.step} of ${cook.totalSteps}.`
        : `Back to the ${title}?`,
    options: [{ label: 'I finished it', action: 'finish-cook' }],
    primary: {
      label: `Pick up at step ${cook.step}`,
      href: cook.kind === 'meal' ? `/meals/${cook.id}/cook` : `/recipes?resume=${cook.id}`,
    },
  }
}

function scanCard(pending: PendingScan): HomeCard {
  const n = pending.itemCount
  return {
    kind: 'scan',
    fingerprint: `scan:${pending.savedAt}`,
    message: `Shopping is waiting at the door. ${n} ${n === 1 ? 'item' : 'items'} to put away.`,
    options: [{ label: 'Discard the scan', action: 'discard-scan' }],
    primary: { label: 'Put it away', action: 'put-away' },
  }
}

/** Grace after the serve time during which tonight's meal is still "tonight". */
const PLANNED_GRACE_MS = 60 * 60_000

function plannedCard(planned: PlannedTonight, now: Date): HomeCard {
  const start =
    planned.startAtMs <= now.getTime() ? 'now' : `at ${clock(planned.startAtMs)}`
  const what = planned.startDish ? `Start the ${planned.startDish.trim()}` : 'Start cooking'
  return {
    kind: 'planned',
    fingerprint: `planned:${planned.mealId}:${planned.serveAtMs}`,
    message: `${mealWord(planned.serveAtMs)} for ${servingsWord(planned.servings)} at ${clock(planned.serveAtMs)}. ${what} ${start} and everything lands together.`,
    options: [{ label: 'Move it to tomorrow', action: 'move-tomorrow' }],
    primary: { label: 'Show the timeline', href: `/meals/${planned.mealId}` },
  }
}

function quietCard(s: HomeCardSnapshot): HomeCard {
  const produce = seasonalProduce(s.now)
  const showTip =
    s.tipTaps > 0 || dayOfYear(s.now) % 2 === 0 || produce !== s.safeSeason
  if (showTip) {
    const tips = tipRotation(s.tip, s.now, s.moreTips)
    const text = tips[s.tipTaps % tips.length]
    return {
      kind: 'quiet',
      fingerprint: `quiet:tip:${localDay(s.now)}:${text}`,
      message: `Tip: ${text}`,
      options: [{ label: 'Another tip', action: 'another-tip' }],
      primary: { label: 'Show me how', href: tipChatHref(text) },
    }
  }
  return {
    kind: 'quiet',
    fingerprint: `quiet:season:${localDay(s.now)}:${produce}`,
    message: `In season right now: ${produce}. Want an idea for tonight?`,
    options: [{ label: 'Another tip', action: 'another-tip' }],
    primary: { label: 'Show me how', href: planDinnerHref([produce]) },
  }
}

// ---- the picker -----------------------------------------------------------

/**
 * The card for `snapshot`, or `null` when none applies (only when the quiet moment
 * itself was dismissed). See the module comment for the cases and the two rules.
 */
export function pickHomeCard(snapshot: HomeCardSnapshot): HomeCard | null {
  const today = localDay(snapshot.now)
  const dismissed = new Set(snapshot.dismissed)
  const allowed = (card: HomeCard, capped: boolean): boolean =>
    !dismissed.has(card.fingerprint) && !(capped && snapshot.seen[card.fingerprint] === today)

  const candidates: { build: () => HomeCard | null; capped: boolean }[] = [
    // Not capped to once a day (issue #848): a cook in progress is state, not a
    // nudge, and this card is the way back to it from Home. It stays on every visit
    // while the session is on record; Not now (or the cross) still sends it away
    // until the step changes.
    { build: () => (snapshot.cook ? cookCard(snapshot.cook) : null), capped: false },
    { build: () => (snapshot.pending ? scanCard(snapshot.pending) : null), capped: true },
    {
      build: () =>
        snapshot.planned &&
        isPlannedForToday(snapshot.planned, snapshot.now) &&
        snapshot.now.getTime() <= snapshot.planned.serveAtMs + PLANNED_GRACE_MS
          ? plannedCard(snapshot.planned, snapshot.now)
          : null,
      capped: true,
    },
  ]

  for (const { build, capped } of candidates) {
    const card = build()
    if (card && allowed(card, capped)) return card
  }

  // The quiet moment fills every gap and is never capped; only a Not now can hide it.
  const quiet = quietCard(snapshot)
  return allowed(quiet, false) ? quiet : null
}
