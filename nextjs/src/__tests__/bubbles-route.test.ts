/**
 * @jest-environment node
 *
 * Tests for `GET /api/bubbles` (issue #520): awards the daily visit, then
 * returns the balance (0 when the user has no row) and recent events.
 *
 * Issue #524 extends this route with a lazy weekly rescue-streak settlement,
 * so the mock Supabase client below needs to answer a few more tables
 * (`bubble_events` queried a second time for the settlement window,
 * `pantry_events` and `pantry_items` for waste) on top of the original
 * `bubble_balances` + `bubble_events` (recent) pair. `chain()` builds a
 * generic chainable/thenable query builder so every test doesn't have to
 * hand-wire each new method call.
 */

/**
 * The account's stored ledger time zone (#550) — server-owned `app_metadata`,
 * not a per-request client value. UTC here so `today` below is also the
 * local date.
 */
function userInZone(timeZone: string | null, setAt = '2026-01-01T00:00:00.000Z') {
  return {
    id: 'user-1',
    app_metadata: timeZone ? { ledger_tz: timeZone, ledger_tz_set_at: setAt } : {},
  }
}
const mockUser = userInZone('UTC')

/**
 * The pinned "now" for this file. The route reads the real clock (it only
 * accepts a `date` within a day of the server's own date), and the streak
 * fixtures below are all built relative to `today` — so an unpinned clock made
 * results depend on the weekday the suite ran (it broke on Monday 2026-12-07
 * UTC, when "yesterday" was the last day of the week under test). A fixed
 * mid-week midday keeps every fixture away from a week boundary; the
 * boundary cases are pinned explicitly in the 'week boundary' describe.
 */
const PINNED_NOW = '2026-12-02T12:00:00.000Z' // Wednesday

/** Fakes only `Date` — timers/microtasks stay real so awaits behave normally. */
const DATE_ONLY_FAKE = [
  'nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout',
  'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime',
  'requestAnimationFrame', 'cancelAnimationFrame', 'requestIdleCallback',
  'cancelIdleCallback',
] as const

/** Today's UTC date as YYYY-MM-DD (of the frozen clock) — the route accepts anything within a day of this. */
let today = PINNED_NOW.slice(0, 10)

/** Freeze `Date` at `iso` and keep `today` in step with it, so helpers that read `today` never see a stale day. */
function freezeNow(iso: string) {
  jest.useFakeTimers({ now: new Date(iso), doNotFake: [...DATE_ONLY_FAKE] })
  today = iso.slice(0, 10)
}

const upsertMock = jest.fn(() => ({
  select: async () => ({ data: [{ id: 'evt-1' }], error: null }),
}))

jest.mock('@supabase/supabase-js', () => ({
  createClient: () => ({ from: () => ({ upsert: upsertMock }) }),
}))

jest.mock('@/lib/response-helpers', () => ({
  requireAuth: jest.fn(),
  errorResponse: (message: string, status = 500) =>
    new Response(JSON.stringify({ error: message }), { status }),
}))

import { requireAuth } from '@/lib/response-helpers'
import { isoWeekKey, weekRange } from '@/lib/streak'
import { addDaysToDateString } from '@/lib/date'

const mockRequireAuth = requireAuth as jest.Mock

/**
 * An ISO timestamp safely inside the most recently COMPLETED Mon-Sun week
 * relative to `today`, regardless of what weekday `today` happens to be —
 * a fixed "N days ago" offset can land in the wrong completed week when
 * `today` is close to a Monday.
 */
function withinLastCompletedWeek(): string {
  const lastCompletedWeekKey = isoWeekKey(addDaysToDateString(today, -7))
  const { start } = weekRange(lastCompletedWeekKey)
  return new Date(`${addDaysToDateString(start, 2)}T12:00:00Z`).toISOString()
}

/** A query-builder stub: every chainable method returns itself, and it resolves `{ data, error: null }` whether awaited directly or after `.limit()`/`.maybeSingle()`. */
function chain(data: unknown) {
  const obj: Record<string, unknown> = {}
  const chainable = ['select', 'eq', 'gte', 'gt', 'lt', 'order', 'in', 'or']
  for (const method of chainable) {
    obj[method] = () => obj
  }
  obj.limit = async () => ({ data, error: null })
  obj.maybeSingle = async () => ({ data, error: null })
  obj.then = (resolve: (v: { data: unknown; error: null }) => void) => resolve({ data, error: null })
  return obj
}

/**
 * A Supabase stub covering every table the route (and its settlement/waste
 * helpers) can touch. `tableData` overrides specific tables; anything not
 * listed resolves to an empty array, which the settlement path treats as
 * "no activity, no waste" — a clean baseline for tests that aren't
 * exercising the streak itself.
 */
function makeSupabase(tableData: Record<string, unknown> = {}) {
  return {
    from: (table: string) => chain(tableData[table] ?? []),
  }
}

describe('GET /api/bubbles', () => {
  beforeEach(() => {
    freezeNow(PINNED_NOW)
    jest.clearAllMocks()
    upsertMock.mockImplementation(() => ({
      select: async () => ({ data: [{ id: 'evt-1' }], error: null }),
    }))
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  it('does not need a date query param: the server owns the local date (#550)', async () => {
    mockRequireAuth.mockResolvedValue([makeSupabase(), mockUser])

    const { GET } = await import('@/app/api/bubbles/route')
    const res = await GET(new Request('http://localhost/api/bubbles'))

    expect(res.status).toBe(200)
    expect(upsertMock).toHaveBeenCalledWith(
      expect.objectContaining({ event_type: 'daily_visit', ref_key: today }),
      expect.anything(),
    )
  })

  it('returns balance 0 when the user has no bubble_balances row', async () => {
    const supabase = makeSupabase()
    mockRequireAuth.mockResolvedValue([supabase, mockUser])

    const { GET } = await import('@/app/api/bubbles/route')
    const res = await GET(new Request(`http://localhost/api/bubbles?date=${today}`))
    const data = await res.json()

    expect(res.status).toBe(200)
    expect(data).toEqual({ balance: 0, recent: [], streak_weeks: 0, wasted_this_week: false })
    expect(upsertMock).toHaveBeenCalled()
  })

  it('returns the balance and recent events when present', async () => {
    const recentEvents = [{ id: 'evt-1', event_type: 'pantry_add', amount: 2 }]
    const supabase = {
      from: (table: string) => {
        if (table === 'bubble_balances') {
          return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { balance: 42 } }) }) }) }
        }
        if (table === 'bubble_events') {
          // Serves both the "recent" query (order().limit()) and the
          // settlement window query (gte(), awaited directly).
          const obj: Record<string, unknown> = {}
          obj.select = () => obj
          obj.eq = () => obj
          obj.gte = () => obj
          obj.order = () => obj
          obj.limit = async () => ({ data: recentEvents })
          obj.then = (resolve: (v: { data: unknown; error: null }) => void) =>
            resolve({ data: [], error: null })
          return obj
        }
        return chain([])
      },
    }
    mockRequireAuth.mockResolvedValue([supabase, mockUser])

    const { GET } = await import('@/app/api/bubbles/route')
    const res = await GET(new Request(`http://localhost/api/bubbles?date=${today}`))
    const data = await res.json()

    expect(res.status).toBe(200)
    expect(data.balance).toBe(42)
    expect(data.recent).toEqual(recentEvents)
  })

  it('ignores a client date that is not the local date, returning the balance and keying on the server date (#550)', async () => {
    mockRequireAuth.mockResolvedValue([makeSupabase(), mockUser])

    const { GET } = await import('@/app/api/bubbles/route')
    const res = await GET(new Request('http://localhost/api/bubbles?date=2020-01-01'))

    expect(res.status).toBe(200)
    expect(upsertMock).toHaveBeenCalledWith(
      expect.objectContaining({ event_type: 'daily_visit', ref_key: today }),
      expect.anything(),
    )
    expect(upsertMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ ref_key: '2020-01-01' }),
      expect.anything(),
    )
  })

  it('awards the daily_visit event keyed on the date for a valid date', async () => {
    const supabase = makeSupabase()
    mockRequireAuth.mockResolvedValue([supabase, mockUser])

    const { GET } = await import('@/app/api/bubbles/route')
    const res = await GET(new Request(`http://localhost/api/bubbles?date=${today}`))

    expect(res.status).toBe(200)
    expect(upsertMock).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: mockUser.id,
        event_type: 'daily_visit',
        ref_key: today,
      }),
      expect.objectContaining({ onConflict: 'user_id,event_type,ref_key', ignoreDuplicates: true }),
    )
  })

  describe('weekly streak settlement (#524)', () => {
    it('reports a 0 streak and no waste for a brand new, idle account', async () => {
      const supabase = makeSupabase()
      mockRequireAuth.mockResolvedValue([supabase, mockUser])

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(new Request(`http://localhost/api/bubbles?date=${today}`))
      const data = await res.json()

      expect(data.streak_weeks).toBe(0)
      expect(data.wasted_this_week).toBe(false)
    })

    it('awards weekly_streak for a completed clean week and reports the streak', async () => {
      // A single bubble_event inside last week makes it both active and
      // unsettled — the route should award it and report streak 1.
      const lastWeekTimestamp = withinLastCompletedWeek()
      const supabase = makeSupabase({
        bubble_events: [{ event_type: 'pantry_add', ref_key: 'item-1', created_at: lastWeekTimestamp }],
      })
      mockRequireAuth.mockResolvedValue([supabase, mockUser])

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(new Request(`http://localhost/api/bubbles?date=${today}`))
      const data = await res.json()

      expect(data.streak_weeks).toBe(1)
      expect(upsertMock).toHaveBeenCalledWith(
        expect.objectContaining({ user_id: mockUser.id, event_type: 'weekly_streak' }),
        expect.anything(),
      )
    })

    it('does not award or count a week with a tossed pantry_event as clean', async () => {
      const lastWeekTimestamp = withinLastCompletedWeek()
      const supabase = makeSupabase({
        bubble_events: [{ event_type: 'pantry_add', ref_key: 'item-1', created_at: lastWeekTimestamp }],
        pantry_events: [{ item_name: 'Milk', created_at: lastWeekTimestamp }],
      })
      mockRequireAuth.mockResolvedValue([supabase, mockUser])

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(new Request(`http://localhost/api/bubbles?date=${today}`))
      const data = await res.json()

      expect(data.streak_weeks).toBe(0)
      expect(upsertMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ event_type: 'weekly_streak' }),
        expect.anything(),
      )
    })

    it('buckets a tossed item by the CLIENT local date, not the raw UTC date, so a Sunday-evening-local toss still zeroes last week\'s streak (issue #524 review)', async () => {
      // A timestamp just after midnight UTC on the first day of the CURRENT
      // week — under naive UTC bucketing this lands in the new
      // (in-progress) week and the just-ended week reads clean. At
      // UTC-7 it's still Sunday evening local, i.e. inside the week that
      // just completed.
      const currentWeekKey = isoWeekKey(today)
      const { start: currentWeekStart } = weekRange(currentWeekKey)
      const boundaryTimestamp = `${currentWeekStart}T02:00:00Z`

      const lastWeekTimestamp = withinLastCompletedWeek()
      const supabase = makeSupabase({
        bubble_events: [{ event_type: 'pantry_add', ref_key: 'item-1', created_at: lastWeekTimestamp }],
        pantry_events: [{ item_name: 'Milk', created_at: boundaryTimestamp }],
      })
      // The offset now comes from the account's stored zone (#550), not a
      // query param: a fixed UTC-7 zone, no `date` sent (the server derives it).
      mockRequireAuth.mockResolvedValue([supabase, userInZone('Etc/GMT+7')])
      // Midday UTC, so the UTC-7 local date is also `today` whatever time of
      // day the suite happens to run.
      jest.useFakeTimers().setSystemTime(new Date(`${today}T12:00:00Z`))

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(new Request('http://localhost/api/bubbles'))
      jest.useRealTimers()
      const data = await res.json()

      expect(data.streak_weeks).toBe(0)
      expect(upsertMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ event_type: 'weekly_streak' }),
        expect.anything(),
      )
    })

    it('reports wasted_this_week from an expired, still-in-pantry item', async () => {
      const supabase = makeSupabase({
        pantry_items: [{ name: 'Yogurt', expiry_date: today, quantity: 1 }],
      })
      mockRequireAuth.mockResolvedValue([supabase, mockUser])

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(new Request(`http://localhost/api/bubbles?date=${today}`))
      const data = await res.json()

      expect(data.wasted_this_week).toBe(true)
    })

    it('a failed settlement does not write daily_visit, and the response still succeeds (re-review #4, issue #524/#570)', async () => {
      // The settlement's own Promise.all array is built synchronously, so
      // the very first `.from('bubble_events')` call throwing aborts that
      // whole array (the second settlement query is never even reached) and
      // lands in settlement's try/catch. The route's LATER "recent" read is
      // a separate `.from('bubble_events')` call, made only after
      // settlement has already returned — it must succeed.
      let failedOnce = false
      const supabase = {
        from: (table: string) => {
          if (table === 'bubble_events' && !failedOnce) {
            failedOnce = true
            throw new Error('db exploded')
          }
          return chain([])
        },
      }
      mockRequireAuth.mockResolvedValue([supabase, mockUser])

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(new Request(`http://localhost/api/bubbles?date=${today}`))
      const data = await res.json()

      expect(res.status).toBe(200)
      expect(data.streak_weeks).toBe(0)
      expect(upsertMock).not.toHaveBeenCalled()
      expect(upsertMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ event_type: 'daily_visit' }),
        expect.anything(),
      )
    })

    it('after a failed settlement, the next visit the same day still judges the week the failure never reached (re-review #4, issue #524/#570)', async () => {
      const lastWeekTimestamp = withinLastCompletedWeek()
      const bubbleEventsRows: Array<Record<string, unknown>> = [
        { event_type: 'pantry_add', ref_key: 'item-1', created_at: lastWeekTimestamp },
      ]
      let failNextBubbleEventsReads = true

      function makeFlakySupabase() {
        return {
          from: (table: string) => {
            if (table === 'bubble_events') {
              if (failNextBubbleEventsReads) {
                failNextBubbleEventsReads = false
                throw new Error('db exploded')
              }
              return chain(bubbleEventsRows)
            }
            return chain([])
          },
        }
      }

      // Simulate writes actually landing back in the table the next read sees.
      ;(upsertMock as unknown as jest.Mock).mockImplementation((row: Record<string, unknown>) => ({
        select: async () => {
          bubbleEventsRows.push(row)
          return { data: [{ id: 'evt-x' }], error: null }
        },
      }))

      const { GET } = await import('@/app/api/bubbles/route')

      // First visit: the settlement read throws, so nothing is written —
      // no daily_visit, no weekly_streak.
      mockRequireAuth.mockResolvedValue([makeFlakySupabase(), mockUser])
      const res1 = await GET(new Request(`http://localhost/api/bubbles?date=${today}`))
      expect(res1.status).toBe(200)
      expect(upsertMock).not.toHaveBeenCalled()

      // Second visit, same day: settlement succeeds this time. Because no
      // daily_visit was recorded by the failed first visit, the completed
      // week it would have judged is still a first judgment, not locked out.
      mockRequireAuth.mockResolvedValue([makeFlakySupabase(), mockUser])
      const res2 = await GET(new Request(`http://localhost/api/bubbles?date=${today}`))
      const data2 = await res2.json()

      expect(data2.streak_weeks).toBe(1)
      expect(upsertMock).toHaveBeenCalledWith(
        expect.objectContaining({ user_id: mockUser.id, event_type: 'weekly_streak' }),
        expect.anything(),
      )
      expect(upsertMock).toHaveBeenCalledWith(
        expect.objectContaining({ user_id: mockUser.id, event_type: 'daily_visit' }),
        expect.anything(),
      )
    })

    it('a week settled as wasted stays unpaid on a later visit after the expired item is deleted (regression, issue #524/#570)', async () => {
      // A `daily_visit` from yesterday stands in for "settlement already ran
      // once" — the last completed week had already ended by then, so it
      // was already judged (and, per this scenario, judged wasted: no
      // `weekly_streak` row exists for it). Today there's no waste at all
      // (`pantry_items`/`pantry_events` are both empty, as if the expired
      // item had since been deleted) — without the judge-once fix this
      // would now read clean and pay retroactively.
      const lastWeekTimestamp = withinLastCompletedWeek()
      // The first day AFTER that week ended (never inside it — "yesterday"
      // is the week's own last day when today is a Monday).
      const previousVisitDate = addDaysToDateString(
        weekRange(isoWeekKey(addDaysToDateString(today, -7))).end,
        1,
      )
      const supabase = makeSupabase({
        bubble_events: [
          { event_type: 'pantry_add', ref_key: 'item-1', created_at: lastWeekTimestamp },
          {
            event_type: 'daily_visit',
            ref_key: previousVisitDate,
            created_at: `${previousVisitDate}T12:00:00Z`,
          },
        ],
      })
      mockRequireAuth.mockResolvedValue([supabase, mockUser])

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(new Request(`http://localhost/api/bubbles?date=${today}`))
      const data = await res.json()

      expect(data.streak_weeks).toBe(0)
      expect(upsertMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ event_type: 'weekly_streak' }),
        expect.anything(),
      )
    })

    it('a week judged wasted on an earlier visit stays unpaid on a second visit the SAME day after the expired item is deleted (regression, re-review #6, issue #524/#570)', async () => {
      // `previousVisitDate` now includes TODAY's own `daily_visit` (a6d4b14,
      // re-review #6) — so this exercises the same-day case the earlier
      // "later visit" regression above doesn't: settle once today (wasted,
      // no award), write today's `daily_visit`, delete the expired item,
      // then settle again today. The week must still not be paid.
      const lastWeekTimestamp = withinLastCompletedWeek()
      const lastCompletedWeekKey = isoWeekKey(addDaysToDateString(today, -7))
      const { start: lastWeekStart } = weekRange(lastCompletedWeekKey)
      const expiredDate = addDaysToDateString(lastWeekStart, 2) // inside last completed week

      const bubbleEventsRows: Array<Record<string, unknown>> = [
        { event_type: 'pantry_add', ref_key: 'item-1', created_at: lastWeekTimestamp },
      ]
      const pantryItems: Array<Record<string, unknown>> = [
        { name: 'Yogurt', expiry_date: expiredDate, quantity: 1 },
      ]

      function makeSupabaseWithState() {
        return {
          from: (table: string) => {
            if (table === 'bubble_events') return chain(bubbleEventsRows)
            if (table === 'pantry_items') return chain(pantryItems)
            return chain([])
          },
        }
      }

      // Simulate writes actually landing back in the table the next read
      // sees. `awardBubbles` doesn't set `created_at` itself (the DB
      // default does) — synthesize one so a re-read of this row can be
      // bucketed back into a local date.
      ;(upsertMock as unknown as jest.Mock).mockImplementation((row: Record<string, unknown>) => ({
        select: async () => {
          bubbleEventsRows.push({ ...row, created_at: new Date().toISOString() })
          return { data: [{ id: 'evt-x' }], error: null }
        },
      }))

      const { GET } = await import('@/app/api/bubbles/route')

      // First visit today: the week is active but wasted — judged, not paid.
      mockRequireAuth.mockResolvedValue([makeSupabaseWithState(), mockUser])
      const res1 = await GET(new Request(`http://localhost/api/bubbles?date=${today}`))
      const data1 = await res1.json()
      expect(data1.streak_weeks).toBe(0)
      expect(upsertMock).toHaveBeenCalledWith(
        expect.objectContaining({ event_type: 'daily_visit' }),
        expect.anything(),
      )
      expect(upsertMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ event_type: 'weekly_streak' }),
        expect.anything(),
      )

      // The user deletes the expired item — the pantry now reads clean.
      pantryItems.length = 0

      // Second visit, same day: today's own `daily_visit` (written above) is
      // now `previousVisitDate`, so the already-judged week must not be
      // re-judged, even though it reads clean now.
      mockRequireAuth.mockResolvedValue([makeSupabaseWithState(), mockUser])
      const res2 = await GET(new Request(`http://localhost/api/bubbles?date=${today}`))
      const data2 = await res2.json()

      expect(data2.streak_weeks).toBe(0)
      expect(upsertMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ event_type: 'weekly_streak' }),
        expect.anything(),
      )
    })
  })
  /**
   * Week-boundary pins (regression for the 2026-12-07 CI failure). The weekly
   * streak logic is correct at the boundary; these lock that in with the
   * clock frozen on the boundary itself instead of whatever day CI runs.
   */
  describe('week boundary (Sunday late / Monday early, UTC)', () => {
    const MONDAY_EARLY = '2026-12-07T02:40:00.000Z'
    const SUNDAY_LATE = '2026-12-06T23:30:00.000Z'

    function lastWeekFor(day: string) {
      const key = isoWeekKey(addDaysToDateString(day, -7))
      const { start, end } = weekRange(key)
      return { start, end, activeAt: `${addDaysToDateString(start, 2)}T12:00:00Z` }
    }

    it('a Sunday visit (last day of the week) does not lock that week out: Monday judges it for the first time and pays it', async () => {
      freezeNow(MONDAY_EARLY)
      const day = MONDAY_EARLY.slice(0, 10)
      const { end, activeAt } = lastWeekFor(day)
      expect(end).toBe('2026-12-06')
      const supabase = makeSupabase({
        bubble_events: [
          { event_type: 'pantry_add', ref_key: 'item-1', created_at: activeAt },
          { event_type: 'daily_visit', ref_key: end, created_at: `${end}T20:00:00Z` },
        ],
      })
      mockRequireAuth.mockResolvedValue([supabase, mockUser])

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(new Request(`http://localhost/api/bubbles?date=${day}`))
      const data = await res.json()

      expect(data.streak_weeks).toBe(1)
      expect(upsertMock).toHaveBeenCalledWith(
        expect.objectContaining({ event_type: 'weekly_streak', ref_key: isoWeekKey(end) }),
        expect.anything(),
      )
    })

    it.each([
      ['Monday early', MONDAY_EARLY],
      ['Sunday late', SUNDAY_LATE],
    ])('%s: a wasted week judged on an earlier visit stays unpaid', async (_label, now) => {
      freezeNow(now)
      const day = now.slice(0, 10)
      const { end, activeAt } = lastWeekFor(day)
      const supabase = makeSupabase({
        bubble_events: [
          { event_type: 'pantry_add', ref_key: 'item-1', created_at: activeAt },
          {
            event_type: 'daily_visit',
            ref_key: addDaysToDateString(end, 1),
            created_at: `${addDaysToDateString(end, 1)}T01:00:00Z`,
          },
        ],
      })
      mockRequireAuth.mockResolvedValue([supabase, mockUser])

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(new Request(`http://localhost/api/bubbles?date=${day}`))
      const data = await res.json()

      expect(data.streak_weeks).toBe(0)
      expect(upsertMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ event_type: 'weekly_streak' }),
        expect.anything(),
      )
    })
  })
  /**
   * Issue #550: `daily_visit` is keyed on ONE exact local date the server
   * derives from the account's stored zone and its own clock. A `date` the
   * client supplies is only ever checked against it.
   */
  describe('one exact local date (#550)', () => {
    // 01:00Z on the 24th is 18:00 on the 23rd in Los Angeles (UTC-7).
    const NOW = '2026-09-24T01:00:00.000Z'
    // Set the day before: a claimed different zone is still inside the change cooldown.
    const LA = userInZone('America/Los_Angeles', '2026-09-22T12:00:00.000Z')

    afterEach(() => {
      jest.useRealTimers()
    })

    function dailyVisitRefs(): string[] {
      return (upsertMock.mock.calls as unknown as Array<[{ event_type: string; ref_key: string }]>)
        .filter((call) => call[0].event_type === 'daily_visit')
        .map((call) => call[0].ref_key)
    }

    it("keys daily_visit on the account's local date, not the server UTC date", async () => {
      jest.useFakeTimers().setSystemTime(new Date(NOW))
      mockRequireAuth.mockResolvedValue([makeSupabase(), LA])

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(new Request('http://localhost/api/bubbles?date=2026-09-23'))

      expect(res.status).toBe(200)
      expect(dailyVisitRefs()).toEqual(['2026-09-23'])
    })

    it("ignores tomorrow's date: a visit cannot be claimed ahead, and the tab still gets a 200", async () => {
      jest.useFakeTimers().setSystemTime(new Date(NOW))
      mockRequireAuth.mockResolvedValue([makeSupabase(), LA])

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(new Request('http://localhost/api/bubbles?date=2026-09-24'))

      expect(res.status).toBe(200)
      expect(dailyVisitRefs()).toEqual(['2026-09-23'])
    })

    it("ignores yesterday's date too: there is no client date to key on, so no +-1 window", async () => {
      jest.useFakeTimers().setSystemTime(new Date(NOW))
      mockRequireAuth.mockResolvedValue([makeSupabase(), LA])

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(new Request('http://localhost/api/bubbles?date=2026-09-22'))

      expect(res.status).toBe(200)
      expect(dailyVisitRefs()).toEqual(['2026-09-23'])
    })

    it('a pre-deploy tab whose clock is skewed past local midnight still gets today\'s balance, not a 400', async () => {
      jest.useFakeTimers().setSystemTime(new Date(NOW))
      const supabase = {
        from: (table: string) => {
          if (table === 'bubble_balances') {
            return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { balance: 42 } }) }) }) }
          }
          return chain([])
        },
      }
      mockRequireAuth.mockResolvedValue([supabase, LA])

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(new Request('http://localhost/api/bubbles?date=2026-09-25&tz_offset_minutes=840'))
      const data = await res.json()

      expect(res.status).toBe(200)
      expect(data.balance).toBe(42)
      expect(dailyVisitRefs()).toEqual(['2026-09-23'])
    })

    it('a spoofed time zone cannot claim the next day: the stored zone wins', async () => {
      // Kiritimati (UTC+14) is already on the 24th. Claiming it, and sending
      // the 24th, must not award the 24th.
      jest.useFakeTimers().setSystemTime(new Date(NOW))
      mockRequireAuth.mockResolvedValue([makeSupabase(), LA])

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(
        new Request('http://localhost/api/bubbles?tz=Pacific%2FKiritimati&date=2026-09-24'),
      )

      expect(res.status).toBe(200)
      expect(dailyVisitRefs()).toEqual(['2026-09-23'])
    })

    it('a spoofed tz_offset_minutes is ignored entirely', async () => {
      jest.useFakeTimers().setSystemTime(new Date(NOW))
      mockRequireAuth.mockResolvedValue([makeSupabase(), LA])

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(new Request('http://localhost/api/bubbles?tz_offset_minutes=840'))

      expect(res.status).toBe(200)
      expect(dailyVisitRefs()).toEqual(['2026-09-23'])
    })

    it('two visits either side of UTC midnight on one local day award one daily_visit', async () => {
      const { GET } = await import('@/app/api/bubbles/route')

      jest.useFakeTimers().setSystemTime(new Date('2026-09-23T23:50:00.000Z'))
      mockRequireAuth.mockResolvedValue([makeSupabase(), LA])
      await GET(new Request('http://localhost/api/bubbles'))

      jest.setSystemTime(new Date('2026-09-24T00:10:00.000Z'))
      mockRequireAuth.mockResolvedValue([makeSupabase(), LA])
      await GET(new Request('http://localhost/api/bubbles'))

      // Same ref_key both times: the ledger's unique constraint makes it one award.
      expect(dailyVisitRefs()).toEqual(['2026-09-23', '2026-09-23'])
    })

    it('the next real local day is a new key', async () => {
      const { GET } = await import('@/app/api/bubbles/route')

      jest.useFakeTimers().setSystemTime(new Date('2026-09-24T06:30:00.000Z'))
      mockRequireAuth.mockResolvedValue([makeSupabase(), LA])
      await GET(new Request('http://localhost/api/bubbles'))

      jest.setSystemTime(new Date('2026-09-24T07:30:00.000Z'))
      mockRequireAuth.mockResolvedValue([makeSupabase(), LA])
      await GET(new Request('http://localhost/api/bubbles'))

      expect(dailyVisitRefs()).toEqual(['2026-09-23', '2026-09-24'])
    })

    it('with no stored zone and none sent (a stale tab), returns the balance but awards nothing', async () => {
      mockRequireAuth.mockResolvedValue([makeSupabase(), userInZone(null)])

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(new Request(`http://localhost/api/bubbles?date=${today}`))
      const data = await res.json()

      expect(res.status).toBe(200)
      expect(data.balance).toBe(0)
      expect(upsertMock).not.toHaveBeenCalled()
    })

    it('reports streak_weeks as null (not 0) when there is no trustworthy date: not computed is not a lost streak', async () => {
      mockRequireAuth.mockResolvedValue([makeSupabase(), userInZone(null)])

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(new Request('http://localhost/api/bubbles'))
      const data = await res.json()

      expect(data.streak_weeks).toBeNull()
      expect(data.wasted_this_week).toBe(false)
    })

    it('reports a real number (0 for an idle account) when the zone is known', async () => {
      mockRequireAuth.mockResolvedValue([makeSupabase(), mockUser])

      const { GET } = await import('@/app/api/bubbles/route')
      const res = await GET(new Request('http://localhost/api/bubbles'))
      const data = await res.json()

      expect(data.streak_weeks).toBe(0)
    })
  })
})
