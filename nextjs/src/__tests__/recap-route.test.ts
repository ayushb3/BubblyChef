/** @jest-environment node */
/** GET /api/recap: what it reads, and when there is nothing to say. */
jest.mock('@/lib/response-helpers', () => ({
  requireAuth: jest.fn(),
  errorResponse: (message: string, status = 500) => new Response(JSON.stringify({ error: message }), { status }),
}))
jest.mock('@/lib/ledger-date', () => ({ resolveLedgerDate: jest.fn() }))
jest.mock('@/lib/waste', () => ({ wastedItemsSince: jest.fn() }))

import { GET } from '@/app/api/recap/route'
import { requireAuth } from '@/lib/response-helpers'
import { resolveLedgerDate } from '@/lib/ledger-date'
import { wastedItemsSince } from '@/lib/waste'

type Result = { data: unknown; error: { message: string } | null }
const filters: [string, string, unknown][] = []

function client(tables: Record<string, Result>) {
  return {
    from: (table: string) => {
      const query: Record<string, unknown> = {
        then: (resolve: (r: Result) => unknown) => resolve(tables[table]),
      }
      for (const op of ['select', 'eq', 'in', 'gte']) {
        query[op] = (column: string, value: unknown) => {
          filters.push([table, `${op}:${column}`, value])
          return query
        }
      }
      return query
    },
  }
}

const get = () => GET(new Request('http://x/api/recap?tz=America/Los_Angeles')).then(async (r) => ({ status: r.status, body: await r.json() }))
const signIn = (tables: Record<string, Result>) =>
  (requireAuth as jest.Mock).mockResolvedValue([client(tables), { id: 'me' }])
const onDay = (date: string | null) =>
  (resolveLedgerDate as jest.Mock).mockResolvedValue(date && { date, timeZone: 'x', offsetMinutes: -480 })
const ok = (data: unknown): Result => ({ data, error: null })

beforeEach(() => {
  filters.length = 0
  ;(wastedItemsSince as jest.Mock).mockResolvedValue([
    { reason: 'tossed', date: '2026-12-13', itemName: 'milk' },
    { reason: 'tossed', date: '2026-12-14', itemName: 'this week, not last' },
  ])
})

it('sums last week from the ledger, with dish titles and that week’s waste', async () => {
  onDay('2026-12-14')
  signIn({
    bubble_events: ok([
      { event_type: 'cook_confirm', ref_key: 'r1:2026-12-08' },
      { event_type: 'cook_confirm', ref_key: 'meal:m1:2026-12-13' },
      { event_type: 'rescue', ref_key: 'p1:2026-12-08' },
    ]),
    recipes: ok([{ id: 'r1', title: 'Ramen' }]),
    meals: ok([{ id: 'm1', title: 'Roast' }]),
  })
  expect(await get()).toEqual({
    status: 200,
    body: {
      recap: {
        week: '2026-W50', start: '2026-12-07', end: '2026-12-13',
        cooks: 2, dishes: ['Ramen', 'Roast'], rescued: 1, wasted: 1,
      },
    },
  })
  // Read from a day early (no zone can miss a Monday row), then counted by local date.
  expect((wastedItemsSince as jest.Mock).mock.calls[0].slice(1)).toEqual(['me', '2026-12-06', -480])
  for (const table of ['bubble_events', 'recipes', 'meals']) {
    expect(filters).toContainEqual([table, 'eq:user_id', 'me'])
  }
})

it.each([['past Wednesday', '2026-12-17'], ['no known zone', null]])('%s: no recap, nothing read', async (_n, day) => {
  onDay(day)
  signIn({})
  expect((await get()).body).toEqual({ recap: null })
  expect(filters).toEqual([])
})

it('a failed read is an error, never a quiet week', async () => {
  onDay('2026-12-14')
  signIn({ bubble_events: { data: null, error: { message: 'down' } } })
  expect((await get()).status).toBe(500)
})
