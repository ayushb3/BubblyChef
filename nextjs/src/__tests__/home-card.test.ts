/**
 * The Bubbles card picker (issue #755): pure, deterministic, clock injected.
 * One card at a time, the first case that matches wins. Cases 2b (empty pantry),
 * 3 (expiring food) and 4 (mealtime pills) moved to the home answer card and
 * rescue strip (Kitchen Answers PRD); see answer-card.test.ts.
 */
import { pickHomeCard, type HomeCardSnapshot } from '@/lib/kitchen/home-card'
import { SEASONAL_IDEAS, seasonalProduce, tipRotation } from '@/lib/kitchen/quiet-ideas'

// Thursday 1 October 2026, 18:30 local.
const at = (h: number, m = 0, day = 1) => new Date(2026, 9, day, h, m)
const TODAY = '2026-10-01'

const COOK = { kind: 'recipe' as const, id: 'r-lemon', title: 'Lemon pasta', step: 4, totalSteps: 7 }
const MEAL_COOK = { kind: 'meal' as const, id: 'm-1', title: 'Pasta night', step: 3, totalSteps: 9 }
const SCAN = { savedAt: '2026-10-01T16:00:00.000Z', itemCount: 6 }
const PLANNED = {
  v: 1 as const,
  mealId: 'm-1',
  title: 'Pasta night',
  servings: 2,
  serveAtMs: at(19, 0).getTime(),
  startAtMs: at(18, 15).getTime(),
  startDish: 'Rice',
}

function snap(over: Partial<HomeCardSnapshot> = {}): HomeCardSnapshot {
  return {
    now: at(15, 30), // quiet by default: between lunch and dinner
    cook: null,
    pending: null,
    planned: null,
    tip: 'Rinse rice until the water runs clear. It cooks up fluffier and less sticky.',
    tipTaps: 0,
    safeSeason: seasonalProduce(over.now ?? at(15, 30)),
    seen: {},
    dismissed: [],
    ...over,
  }
}

const labels = (c: NonNullable<ReturnType<typeof pickHomeCard>>) => [
  ...c.options.map((o) => o.label),
  c.primary.label,
]

describe('each case alone', () => {
  it('1. a cook left mid-recipe', () => {
    const card = pickHomeCard(snap({ cook: COOK }))!
    expect(card.kind).toBe('cook')
    expect(card.message).toBe('Back to the Lemon pasta? You were on step 4 of 7.')
    expect(labels(card)).toEqual(['I finished it', 'Pick up at step 4'])
    expect(card.options[0].action).toBe('finish-cook')
    expect(card.primary.href).toBe('/recipes?resume=r-lemon')
  })

  it('1. a meal cook picks up on the cook-along route', () => {
    const card = pickHomeCard(snap({ cook: MEAL_COOK }))!
    expect(card.primary.href).toBe('/meals/m-1/cook')
    expect(card.message).toBe('Back to the Pasta night? You were on step 3 of 9.')
  })

  it('1. a dish name keeps its own casing in the cook card (issue #838)', () => {
    const card = pickHomeCard(snap({ cook: { ...COOK, title: 'Salmon Avocado Toast' } }))!
    expect(card.message).toBe('Back to the Salmon Avocado Toast? You were on step 4 of 7.')
    const bare = pickHomeCard(snap({ cook: { ...COOK, title: 'Thai Green Curry', totalSteps: 0 } }))!
    expect(bare.message).toBe('Back to the Thai Green Curry?')
  })

  it('2. a dish name keeps its own casing in the planned card (issue #838)', () => {
    const card = pickHomeCard(
      snap({ now: at(15, 30), planned: { ...PLANNED, startDish: 'Hearty Tomato Garlic Noodles' } }),
    )!
    expect(card.message).toContain('Start the Hearty Tomato Garlic Noodles at 6:15')
  })

  it('1. scanned groceries not put away', () => {
    const card = pickHomeCard(snap({ pending: SCAN }))!
    expect(card.kind).toBe('scan')
    expect(card.message).toBe('Shopping is waiting at the door. 6 items to put away.')
    expect(labels(card)).toEqual(['Discard the scan', 'Put it away'])
    expect(card.options[0].action).toBe('discard-scan')
    expect(card.primary.action).toBe('put-away')
  })

  it('1. one scanned item reads singular', () => {
    const card = pickHomeCard(snap({ pending: { ...SCAN, itemCount: 1 } }))!
    expect(card.message).toBe('Shopping is waiting at the door. 1 item to put away.')
  })

  it("2. tonight's planned meal", () => {
    const card = pickHomeCard(snap({ now: at(15, 30), planned: PLANNED }))!
    expect(card.kind).toBe('planned')
    expect(card.message).toBe(
      'Dinner for two at 7:00. Start the Rice at 6:15 and everything lands together.',
    )
    expect(labels(card)).toEqual(['Move it to tomorrow', 'Show the timeline'])
    expect(card.options[0].action).toBe('move-tomorrow')
    expect(card.primary.href).toBe('/meals/m-1')
  })

  it('2. the start time has passed: start now', () => {
    const card = pickHomeCard(snap({ now: at(18, 30), planned: PLANNED }))!
    expect(card.message).toBe(
      'Dinner for two at 7:00. Start the Rice now and everything lands together.',
    )
  })

  it('2. no start dish known: start cooking', () => {
    const card = pickHomeCard(snap({ planned: { ...PLANNED, startDish: null } }))!
    expect(card.message).toBe(
      'Dinner for two at 7:00. Start cooking at 6:15 and everything lands together.',
    )
  })

  it('2. a lunch meal for one', () => {
    const card = pickHomeCard(
      snap({
        now: at(9, 0),
        planned: { ...PLANNED, servings: 1, serveAtMs: at(12, 30).getTime(), startAtMs: at(11, 45).getTime() },
      }),
    )!
    expect(card.message).toMatch(/^Lunch for one at 12:30\./)
  })

  it('a mealtime with nothing in progress is a quiet moment now (the answer card owns mealtimes)', () => {
    expect(pickHomeCard(snap({ now: at(18, 30) }))!.kind).toBe('quiet')
    expect(pickHomeCard(snap({ now: at(8, 0) }))!.kind).toBe('quiet')
  })

  it('5. a quiet moment: the daily tip', () => {
    // 1 October is day 274 of 2026 (even): a tip.
    const card = pickHomeCard(snap({ now: at(15, 30) }))!
    expect(card.kind).toBe('quiet')
    expect(card.message).toBe(
      'Tip: Rinse rice until the water runs clear. It cooks up fluffier and less sticky.',
    )
    expect(labels(card)).toEqual(['Another tip', 'Show me how'])
    expect(card.options[0].action).toBe('another-tip')
    expect(card.primary.href).toBe(
      `/chat?tip=${encodeURIComponent(
        'Rinse rice until the water runs clear. It cooks up fluffier and less sticky.',
      ).replace(/%20/g, '+')}`,
    )
  })

  it('5. the next day is a seasonal idea', () => {
    const card = pickHomeCard(snap({ now: at(15, 30, 2) }))!
    expect(card.kind).toBe('quiet')
    expect(card.fingerprint).toMatch(/^quiet:season:/)
    expect(card.message).toMatch(/^In season right now: .+\. Want an idea for tonight\?$/)
    expect(labels(card)).toEqual(['Another tip', 'Show me how'])
    expect(card.primary.href).toMatch(/^\/chat\?plan=dinner&with=/)
  })

  it('5. Another tip moves on through the tips, from either kind of day', () => {
    const first = pickHomeCard(snap({ now: at(15, 30, 2), tipTaps: 1 }))!
    expect(first.fingerprint).toMatch(/^quiet:tip:/)
    const second = pickHomeCard(snap({ now: at(15, 30, 2), tipTaps: 2 }))!
    expect(second.message).not.toBe(first.message)
  })

  it('5. no daily tip to hand: a fallback tip still fills the card', () => {
    const card = pickHomeCard(snap({ tip: null }))!
    expect(card.kind).toBe('quiet')
    expect(card.message).toMatch(/^Tip: .+/)
  })

  it('5. a seasonal food that is not known to be safe gives a tip instead (#976)', () => {
    // An allergen, allergies that couldn't be read, or a check made for another food.
    for (const safeSeason of [null, undefined, 'something else']) {
      const card = pickHomeCard(snap({ now: at(15, 30, 2), safeSeason }))!
      expect(card.fingerprint).toMatch(/^quiet:tip:/)
    }
  })

  it('5. Another tip steps through the tips the server sent (#976)', () => {
    const tips = [0, 1, 2, 3].map(
      (tipTaps) => pickHomeCard(snap({ tip: 'One', moreTips: ['Two', 'One', 'Three'], tipTaps }))!.message,
    )
    expect(tips).toEqual(['Tip: One', 'Tip: Two', 'Tip: Three', 'Tip: One'])
  })

  it('5. the fallback tips, shown unchecked, name no food (#976)', () => {
    const text = tipRotation(null, at(15, 30)).join(' ')
    expect(text).not.toMatch(/meat|herbs|olive oil|spices|pasta|onions/i)
  })

  it('every month has seasonal produce', () => {
    for (let month = 0; month < 12; month++) {
      expect(SEASONAL_IDEAS[month].length).toBeGreaterThanOrEqual(3)
    }
  })
})

describe('precedence: the first case that matches wins', () => {
  const everything = (over: Partial<HomeCardSnapshot> = {}) =>
    snap({
      now: at(18, 30),
      cook: COOK,
      pending: SCAN,
      planned: PLANNED,
      ...over,
    })

  it('walks down the list as each case stops applying', () => {
    expect(pickHomeCard(everything())!.kind).toBe('cook')
    expect(pickHomeCard(everything({ cook: null }))!.kind).toBe('scan')
    expect(pickHomeCard(everything({ cook: null, pending: null }))!.kind).toBe('planned')
    expect(pickHomeCard(everything({ cook: null, pending: null, planned: null }))!.kind).toBe('quiet')
  })

  it('is deterministic: the same snapshot gives the same card', () => {
    expect(pickHomeCard(everything())).toEqual(pickHomeCard(everything()))
  })
})

describe("tonight's planned meal", () => {
  it('is only for today', () => {
    const tomorrow = new Date(2026, 9, 2, 19, 0).getTime()
    const yesterday = new Date(2026, 8, 30, 19, 0).getTime()
    expect(pickHomeCard(snap({ planned: { ...PLANNED, serveAtMs: tomorrow } }))!.kind).not.toBe('planned')
    expect(pickHomeCard(snap({ planned: { ...PLANNED, serveAtMs: yesterday } }))!.kind).not.toBe('planned')
  })

  it('is gone once dinner was more than an hour ago', () => {
    expect(pickHomeCard(snap({ now: at(19, 59), planned: PLANNED }))!.kind).toBe('planned')
    expect(pickHomeCard(snap({ now: at(20, 1), planned: PLANNED }))!.kind).not.toBe('planned')
  })
})

describe('once a day, per fingerprint', () => {
  it('a nudge already shown today falls through to the next case', () => {
    const first = pickHomeCard(snap({ now: at(18, 30), pending: SCAN }))!
    const later = pickHomeCard(snap({ now: at(18, 30), pending: SCAN, seen: { [first.fingerprint]: TODAY } }))!
    expect(later.kind).toBe('quiet')
  })

  it('a nudge shown on an earlier day is fresh again', () => {
    const first = pickHomeCard(snap({ pending: SCAN }))!
    const card = pickHomeCard(snap({ pending: SCAN, seen: { [first.fingerprint]: '2026-09-30' } }))!
    expect(card.kind).toBe('scan')
  })

  it('a changed fingerprint is a new nudge: a different scan shows again', () => {
    const first = pickHomeCard(snap({ pending: SCAN }))!
    const next = pickHomeCard(
      snap({
        pending: { ...SCAN, savedAt: '2026-10-01T17:00:00.000Z' },
        seen: { [first.fingerprint]: TODAY },
      }),
    )!
    expect(next.kind).toBe('scan')
    expect(next.fingerprint).not.toBe(first.fingerprint)
  })

  // Issue #848: a cook in progress is state, not a nudge. It is the way back to a
  // cook, so it stays on every visit while the session is on record (a Not now or
  // the cross still send it away, below).
  it('a cook in progress is never capped: it shows on every visit', () => {
    const first = pickHomeCard(snap({ now: at(18, 30), cook: COOK }))!
    const later = pickHomeCard(snap({ now: at(18, 30), cook: COOK, seen: { [first.fingerprint]: TODAY } }))!
    expect(later.kind).toBe('cook')
    expect(later.fingerprint).toBe(first.fingerprint)
  })

  it('there is no cook card without a cook session', () => {
    expect(pickHomeCard(snap({ now: at(18, 30), cook: null }))!.kind).not.toBe('cook')
  })

  it('fingerprints follow the thing: step, scan, meal', () => {
    const fp = (s: Partial<HomeCardSnapshot>) => pickHomeCard(snap(s))!.fingerprint
    expect(fp({ cook: COOK })).not.toBe(fp({ cook: { ...COOK, step: 5 } }))
    expect(fp({ pending: SCAN })).not.toBe(fp({ pending: { ...SCAN, savedAt: '2026-10-01T17:00:00.000Z' } }))
    expect(fp({ planned: PLANNED })).not.toBe(fp({ planned: { ...PLANNED, mealId: 'm-2' } }))
  })

  it('case 5 is never capped', () => {
    const first = pickHomeCard(snap({}))!
    const again = pickHomeCard(snap({ seen: { [first.fingerprint]: TODAY } }))!
    expect(again.kind).toBe('quiet')
    expect(again.fingerprint).toBe(first.fingerprint)
  })

  it('case 5 always fills when every other case has been used up', () => {
    const scan = pickHomeCard(snap({ now: at(18, 30), pending: SCAN }))!
    const card = pickHomeCard(
      snap({ now: at(18, 30), pending: SCAN, seen: { [scan.fingerprint]: TODAY } }),
    )!
    expect(card.kind).toBe('quiet')
  })
})

describe('Not now', () => {
  it('hides that fingerprint', () => {
    const first = pickHomeCard(snap({ cook: COOK }))!
    const next = pickHomeCard(snap({ now: at(18, 30), cook: COOK, dismissed: [first.fingerprint] }))!
    expect(next.kind).toBe('quiet')
  })

  it('stays hidden on later days while the fingerprint is the same', () => {
    const first = pickHomeCard(snap({ cook: COOK }))!
    const next = pickHomeCard(
      snap({ now: at(15, 30, 3), cook: COOK, dismissed: [first.fingerprint] }),
    )!
    expect(next.kind).not.toBe('cook')
  })

  it('shows again once the fingerprint changes: a different step or scan', () => {
    const cook = pickHomeCard(snap({ cook: COOK }))!
    expect(pickHomeCard(snap({ cook: { ...COOK, step: 6 }, dismissed: [cook.fingerprint] }))!.kind).toBe('cook')

    const scan = pickHomeCard(snap({ pending: SCAN }))!
    expect(
      pickHomeCard(snap({ pending: { ...SCAN, savedAt: '2026-10-01T17:30:00.000Z' }, dismissed: [scan.fingerprint] }))!
        .kind,
    ).toBe('scan')
  })

  it('a dismissed quiet card (tip or seasonal idea) is back the next day, not never', () => {
    const tip = pickHomeCard(snap({ now: at(15, 30) }))!
    expect(pickHomeCard(snap({ now: at(15, 30), dismissed: [tip.fingerprint] }))).toBeNull()
    expect(pickHomeCard(snap({ now: at(15, 30, 3), dismissed: [tip.fingerprint] }))!.kind).toBe('quiet')
    const season = pickHomeCard(snap({ now: at(15, 30, 2) }))!
    expect(pickHomeCard(snap({ now: at(15, 30, 2), dismissed: [season.fingerprint] }))).toBeNull()
    expect(pickHomeCard(snap({ now: at(15, 30, 4), dismissed: [season.fingerprint] }))!.kind).toBe('quiet')
  })

  it('dismissing the quiet card leaves no card at all', () => {
    const quiet = pickHomeCard(snap({}))!
    expect(pickHomeCard(snap({ dismissed: [quiet.fingerprint] }))).toBeNull()
  })

  it('a dismissed case does not stop a different case from showing', () => {
    const cook = pickHomeCard(snap({ cook: COOK }))!
    const card = pickHomeCard(snap({ cook: COOK, pending: SCAN, dismissed: [cook.fingerprint] }))!
    expect(card.kind).toBe('scan')
  })
})
