/**
 * @jest-environment node
 *
 * Issue #966: `POST /api/pantry/bulk` sent twice for the same put-away must stock the
 * pantry once. Runs the real route over tables that keep state.
 */
import { POST } from '@/app/api/pantry/bulk/route'
import { StatefulSupabase } from '@/test-utils/stateful-supabase'

const awards = new Set<string>()
jest.mock('@/lib/bubbles', () => ({
  // The real ledger: one row per (user, type, ref), a repeat pays nothing.
  awardBubbles: jest.fn(async (user: string, type: string, ref: string) => {
    awards.add(`${user} ${type} ${ref}`)
  }),
}))
jest.mock('@/lib/api/ai-proxy', () => ({
  estimateExpiry: jest.fn(async () => '2026-12-31'),
  estimateCategory: jest.fn(async () => 'other'),
  normalizeBaseUnit: jest.fn(async () => ({ quantity_base: null, unit_base: null })),
}))

let user = 'me'
let db: StatefulSupabase
jest.mock('@/lib/response-helpers', () => ({
  requireAuth: async () => [db.as(user), { id: user }],
  errorResponse: (message: string, status = 500) =>
    new Response(JSON.stringify({ error: message }), { status }),
}))

type Line = [ref: string, name: string]
const MILK: Line = ['line-1', 'Milk']
const EGGS: Line = ['line-2', 'Eggs']
const PEAS: Line = ['line-3', 'Peas']

function put(lines: Line[], operationId: string | null = 'shop-1') {
  return POST(
    new Request('http://localhost/api/pantry/bulk', {
      method: 'POST',
      body: JSON.stringify({
        ...(operationId === null ? {} : { operation_id: operationId }),
        items: lines.map(([item_ref, name]) => ({
          name,
          source: 'scan',
          ...(operationId === null ? {} : { item_ref }),
        })),
      }),
    }),
  )
}

const pantry = () => db.tables.pantry_items.map((row) => row.name).sort()
const awarded = (type: string) => [...awards].filter((award) => award.includes(` ${type} `)).length

/** What the "Used up" key does: an event, then the row goes. */
function useUp(name: string) {
  const row = db.tables.pantry_items.find((r) => r.name === name)!
  db.tables.pantry_events.push({ id: `event-${row.id}`, user_id: user, pantry_item_id: row.id })
  removeByHand(name)
}

function removeByHand(name: string) {
  db.tables.pantry_items = db.tables.pantry_items.filter((r) => r.name !== name)
}

function stopAt(table: string, when: 'before' | 'after') {
  db.onWrite = (t, w) => {
    if (t !== table || w !== when) return
    db.onWrite = null
    throw new Error('stopped')
  }
}

beforeEach(() => {
  user = 'me'
  db = new StatefulSupabase()
  awards.clear()
})
afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

it('a repeat after a lost reply adds nothing and still succeeds', async () => {
  expect((await put([MILK, EGGS])).status).toBe(201)
  const again = await put([MILK, EGGS])
  expect(again.status).toBe(201)
  expect(await again.json()).toMatchObject({ count: 0, already_added: 2 })
  expect(pantry()).toEqual(['Eggs', 'Milk'])
})

it('a second identical shop is added again', async () => {
  await put([MILK, EGGS], 'shop-1')
  await put([MILK, EGGS], 'shop-2')
  expect(pantry()).toEqual(['Eggs', 'Eggs', 'Milk', 'Milk'])
})

it('an older client that names nothing adds on every request, as before', async () => {
  await put([MILK], null)
  await put([MILK], null)
  expect(pantry()).toEqual(['Milk', 'Milk'])
  expect(db.tables.ingestion_logs).toEqual([])
})

it('a line answered Yes after the lost reply goes in; the rest do not go in twice', async () => {
  await put([MILK, EGGS])
  await put([MILK, EGGS, PEAS])
  expect(pantry()).toEqual(['Eggs', 'Milk', 'Peas'])
})

it('two lines of the same food in one shop are both added', async () => {
  await put([MILK, ['line-9', 'Milk']])
  expect(pantry()).toEqual(['Milk', 'Milk'])
})

it('a late repeat does not bring back what was used up or deleted since', async () => {
  await put([MILK, EGGS])
  useUp('Milk')
  removeByHand('Eggs')
  await put([MILK, EGGS])
  expect(pantry()).toEqual([])
})

it('a repeat leaves an item the user has edited since as they left it', async () => {
  await put([MILK])
  db.tables.pantry_items[0].quantity = 7
  await put([MILK])
  expect(db.tables.pantry_items).toEqual([expect.objectContaining({ name: 'Milk', quantity: 7 })])
})

describe('stopped half way', () => {
  it.each([
    ['pantry_items', 'before'],
    ['pantry_items', 'after'],
    ['ingestion_logs', 'before'],
    ['ingestion_logs', 'after'],
  ] as const)('at %s, %s the write: a repeat finishes it once', async (table, when) => {
    stopAt(table, when)
    // Thrown out of the route or turned into an error: either way the app sees a failure.
    const first = await put([MILK, EGGS]).then((res) => res.status, () => 500)
    expect(first).toBe(500)
    expect((await put([MILK, EGGS])).status).toBe(201)
    expect(pantry()).toEqual(['Eggs', 'Milk'])
    expect(awarded('pantry_add')).toBe(2)
    expect(awarded('scan_confirm')).toBe(1)
  })

  it('an item used up before the repeat does not come back', async () => {
    stopAt('ingestion_logs', 'before')
    await put([MILK, EGGS]).catch(() => null)
    useUp('Milk')
    await put([MILK, EGGS])
    expect(pantry()).toEqual(['Eggs'])
  })
})

it('two at once: both succeed, each item goes in once', async () => {
  const both = await Promise.all([put([MILK, EGGS]), put([MILK, EGGS])])
  expect(both.map((res) => res.status)).toEqual([201, 201])
  expect(pantry()).toEqual(['Eggs', 'Milk'])
  expect(awarded('pantry_add')).toBe(2)
})

it("another user's operation id is their own put-away, not a repeat of mine", async () => {
  await put([MILK])
  user = 'someone else'
  await put([MILK])
  expect(db.tables.pantry_items.map((row) => row.user_id)).toEqual(['me', 'someone else'])
  user = 'me'
  await put([MILK])
  expect(pantry()).toEqual(['Milk', 'Milk'])
})

it('bubbles are paid once, even when the repeat is the next day with one more line', async () => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout'], now: new Date('2026-12-24T23:59:00Z') })
  await put([MILK, EGGS])
  jest.setSystemTime(new Date('2026-12-25T00:01:00Z'))
  await put([MILK, EGGS, PEAS])
  expect(awarded('pantry_add')).toBe(3)
  expect(awarded('scan_confirm')).toBe(1)
})

// The ledger and the used-up log only back up the primary key: without them an add
// still works, and a repeat still adds nothing.
describe.each([
  [['ingestion_logs read']],
  [['pantry_events read']],
  [['ingestion_logs write']],
  [['ingestion_logs read', 'ingestion_logs write', 'pantry_events read']],
])('while %s fails', (broken) => {
  beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  it('a first add goes in, and its repeat adds nothing', async () => {
    broken.forEach((what) => db.broken.add(what))
    expect((await put([MILK, EGGS])).status).toBe(201)
    expect(pantry()).toEqual(['Eggs', 'Milk'])
    expect(await (await put([MILK, EGGS])).json()).toMatchObject({ count: 0, already_added: 2 })
    expect(pantry()).toEqual(['Eggs', 'Milk'])
    expect(awarded('pantry_add')).toBe(2)
    expect(console.error).toHaveBeenCalled()
  })

  it('a repeat of an add made before it broke adds nothing', async () => {
    await put([MILK, EGGS])
    broken.forEach((what) => db.broken.add(what))
    expect((await put([MILK, EGGS])).status).toBe(201)
    expect(pantry()).toEqual(['Eggs', 'Milk'])
  })
})

it.each(['ingestion_logs read', 'pantry_events read'])(
  'with only %s failing, a used-up item still stays gone',
  async (broken) => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    await put([MILK, EGGS])
    useUp('Milk')
    db.broken.add(broken)
    await put([MILK, EGGS])
    expect(pantry()).toEqual(['Eggs'])
  },
)

it('fails, and says so, when the items themselves cannot be written', async () => {
  db.broken.add('pantry_items write')
  expect((await put([MILK])).status).toBe(500)
  expect(pantry()).toEqual([])
})

it.each([
  ['a missing item_ref', { operation_id: 'shop-1', items: [{ name: 'Milk' }] }],
  ['two lines with one item_ref', { operation_id: 'shop-1', items: [{ name: 'Milk', item_ref: 'a' }, { name: 'Eggs', item_ref: 'a' }] }],
  ['an operation_id that is not text', { operation_id: 7, items: [{ name: 'Milk', item_ref: 'a' }] }],
  ['an endless operation_id', { operation_id: 'x'.repeat(301), items: [{ name: 'Milk', item_ref: 'a' }] }],
])('refuses %s', async (_what, body) => {
  const res = await POST(
    new Request('http://localhost/api/pantry/bulk', { method: 'POST', body: JSON.stringify(body) }),
  )
  expect(res.status).toBe(400)
  expect(pantry()).toEqual([])
})
