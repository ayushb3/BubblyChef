/**
 * @jest-environment node
 *
 * Issue #956: plant milks are drinks kept in the fridge, and a milk added by
 * hand with no location is not put on the shelves.
 */
import { GET as searchFoodsRoute } from '@/app/api/foods/search/route'
import { POST as addOne } from '@/app/api/pantry/route'
import { POST as addBulk } from '@/app/api/pantry/bulk/route'
import { milkKind } from '@/lib/milk'
import { requireAuth } from '@/lib/response-helpers'
import { estimateExpiry, estimateCategory, normalizeBaseUnit } from '@/lib/api/ai-proxy'

jest.mock('@/lib/response-helpers', () => ({
  requireAuth: jest.fn(),
  errorResponse: (message: string, status = 500) =>
    new Response(JSON.stringify({ error: message }), { status }),
}))
jest.mock('@/lib/pantry-helpers', () => ({ enrichPantryItem: (row: unknown) => row }))
jest.mock('@/lib/bubbles', () => ({ awardBubbles: jest.fn() }))
jest.mock('@/lib/api/ai-proxy', () => ({
  estimateExpiry: jest.fn(),
  estimateCategory: jest.fn(),
  normalizeBaseUnit: jest.fn(),
}))

beforeEach(() => {
  jest.clearAllMocks()
  ;(estimateCategory as jest.Mock).mockResolvedValue('beverages')
  ;(estimateExpiry as jest.Mock).mockResolvedValue('2027-01-01')
  ;(normalizeBaseUnit as jest.Mock).mockResolvedValue({ quantity_base: null, unit_base: null })
})

const post = (body: unknown) =>
  new Request('http://localhost/api/pantry', { method: 'POST', body: JSON.stringify(body) })

describe('milkKind', () => {
  it.each(['soy milk', 'Unsweetened Soy Milk', 'soymilk', 'Almond Milk, Vanilla', 'Oat Milk 64 oz', 'rice milk', 'cashew milk', 'unsweetened coconut milk'])(
    '%s is a plant milk',
    (name) => expect(milkKind(name)).toBe('plant'),
  )
  it.each(['milk', 'Whole Milk', '2% milk', 'Milk 2%', 'chocolate milk'])('%s is a dairy milk', (name) =>
    expect(milkKind(name)).toBe('dairy'),
  )
  it.each(['milk chocolate', 'almond milk chocolate', 'milk powder', 'dry milk', 'sweetened condensed milk', 'evaporated milk', 'canned coconut milk', 'coconut milk', 'buttermilk', 'oat milk creamer'])(
    '%s is left alone',
    (name) => expect(milkKind(name)).toBeNull(),
  )
})

describe('GET /api/foods/search', () => {
  const entry = (canonical: string, category: string, default_location: string, expiry_days: number) => ({
    canonical,
    category,
    default_location,
    expiry_days,
  })

  it('returns plant milks as fridge drinks and leaves other foods as stored', async () => {
    const rows = [
      entry('unsweetened soy milk', 'dry_goods', 'pantry', 365),
      entry('unsweetened oat milk', 'beverages', 'fridge', 30),
      entry('whole milk', 'dairy', 'fridge', 14),
      entry('coconut milk', 'dry_goods', 'pantry', 365),
    ]
    const supabase = {
      from: () => ({ select: () => ({ ilike: () => ({ limit: async () => ({ data: rows, error: null }) }) }) }),
    }
    ;(requireAuth as jest.Mock).mockResolvedValue([supabase, { id: 'u' }])

    const res = await searchFoodsRoute(new Request('http://localhost/api/foods/search?q=milk'))

    expect((await res.json()).results).toEqual([
      entry('unsweetened soy milk', 'beverages', 'fridge', 30),
      rows[1],
      rows[2],
      rows[3],
    ])
  })
})

describe.each([
  ['POST /api/pantry', addOne, (item: object) => item],
  ['POST /api/pantry/bulk', addBulk, (item: object) => ({ items: [item] })],
] as const)('%s with a hand-typed milk', (_label, route, wrap) => {
  async function stored(item: object) {
    let payload: unknown
    const supabase = {
      from: () => ({
        insert: (p: unknown) => {
          payload = p
          const data = Array.isArray(p) ? p.map((r, i) => ({ id: `${i}`, ...r })) : { id: '0', ...(p as object) }
          const result = { data, error: null }
          return { select: () => Object.assign(Promise.resolve(result), { single: async () => result }) }
        },
      }),
    }
    ;(requireAuth as jest.Mock).mockResolvedValue([supabase, { id: 'u' }])
    await route(post(wrap(item)))
    return (Array.isArray(payload) ? payload[0] : payload) as { location: string }
  }

  it.each(['soy milk', 'milk'])('stores %s in the fridge when no location is sent', async (name) => {
    expect((await stored({ name })).location).toBe('fridge')
    expect(estimateExpiry).toHaveBeenCalledWith(expect.objectContaining({ location: 'fridge' }))
  })

  it('keeps the location the client chose', async () => {
    expect((await stored({ name: 'soy milk', storage_location: 'pantry' })).location).toBe('pantry')
  })

  it('still puts other foods, and condensed milk, on the shelves', async () => {
    expect((await stored({ name: 'rice' })).location).toBe('pantry')
    expect((await stored({ name: 'condensed milk' })).location).toBe('pantry')
  })
})
