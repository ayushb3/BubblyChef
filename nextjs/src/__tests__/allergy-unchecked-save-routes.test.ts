/**
 * @jest-environment node
 *
 * Issue #976: "couldn't check your saved allergies / diet" is kept with a saved recipe
 * or meal dish, whether or not the database has the columns yet (migration 00024).
 * Before it (#968), the same saves dropped the flag.
 */
const awarded = jest.fn()
jest.mock('@/lib/response-helpers', () => ({
  requireAuth: jest.fn(),
  errorResponse: (message: string, status = 500) =>
    new Response(JSON.stringify({ error: message }), { status }),
  notFound: () => new Response('{}', { status: 404 }),
}))
jest.mock('@/lib/bubbles', () => ({ awardBubbles: (...args: unknown[]) => awarded(...args) }))

import { requireAuth } from '@/lib/response-helpers'
import { addSide, replaceDish } from '@/lib/meal-helpers'

type Row = Record<string, unknown>
type DbError = { code: string; message: string }

/** Every write to `recipes`, in order. */
const written: Row[] = []

const MISSING: Array<[string, DbError]> = [
  ['PostgREST', { code: 'PGRST204', message: "Could not find the 'allergies_unchecked' column of 'recipes' in the schema cache" }],
  ['Postgres', { code: '42703', message: 'column "diet_unchecked" of relation "recipes" does not exist' }],
]

/** `refuse` answers a recipes write that names a flag with this error. */
function supabase(refuse?: DbError) {
  return {
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      let answer: { data: unknown; error: DbError | null } = {
        data: table === 'meal_dishes'
          ? [{ id: 'd1', position: 1, role: 'side', recipe_id: 'old', recipes: { is_draft: false } }]
          : { id: 'r1', is_draft: true },
        error: null,
      }
      for (const name of ['select', 'eq', 'order', 'delete']) chain[name] = () => chain
      chain.single = async () => answer
      chain.maybeSingle = async () => ({ data: null, error: null })
      chain.then = (resolve: (a: unknown) => unknown) => Promise.resolve(answer).then(resolve)
      for (const name of ['insert', 'update']) {
        chain[name] = (row: Row) => {
          if (table === 'recipes') {
            written.push(row)
            if (refuse && ('allergies_unchecked' in row || 'diet_unchecked' in row)) {
              answer = { data: null, error: refuse }
            }
          }
          return chain
        }
      }
      return chain
    },
  }
}

function signIn(refuse?: DbError) {
  const client = supabase(refuse)
  ;(requireAuth as jest.Mock).mockResolvedValue([client, { id: 'user-1' }])
  return client as never
}

const BOTH = { allergies_unchecked: true, diet_unchecked: true }
const recipe = { title: 'Rice Bowl', ...BOTH }
const post = (url: string, method: string, body: unknown) =>
  new Request(`http://localhost${url}`, { method, body: JSON.stringify(body) })

/** Each way a recipes row is written from the app; resolves to whether it succeeded. */
const SAVES: Record<string, (body: Row, refuse?: DbError) => Promise<boolean>> = {
  'a new recipe': async (body, refuse) => {
    signIn(refuse)
    const { POST } = await import('@/app/api/recipes/route')
    return (await POST(post('/api/recipes', 'POST', body))).ok
  },
  'a refined recipe': async (body, refuse) => {
    signIn(refuse)
    const { PUT } = await import('@/app/api/recipes/[id]/route')
    return (await PUT(post('/api/recipes/r1', 'PUT', body), { params: Promise.resolve({ id: 'r1' }) })).ok
  },
  'a new meal': async (body, refuse) => {
    signIn(refuse)
    const { POST } = await import('@/app/api/meals/route')
    const dishes = [{ role: 'main', position: 0, recipe: body }]
    return (await POST(post('/api/meals', 'POST', { title: 'Dinner', servings: 2, dishes }))).ok
  },
  'a swapped side': async (body, refuse) =>
    'ok' in (await replaceDish(signIn(refuse), 'user-1', 'm1', false, 2, { position: 1, recipe: body as never })),
  'an added side': async (body, refuse) =>
    'ok' in (await addSide(signIn(refuse), 'user-1', 'm1', false, 2, { recipe: body as never })),
}

beforeEach(() => {
  written.length = 0
  awarded.mockClear()
  jest.spyOn(console, 'warn').mockImplementation(() => undefined)
})
afterEach(() => jest.restoreAllMocks())

describe.each(Object.entries(SAVES))('%s', (_, save) => {
  it('keeps both flags', async () => {
    expect(await save(recipe)).toBe(true)
    expect(written).toEqual([expect.objectContaining(BOTH)])
  })

  it.each(MISSING)('is still saved before the migration (%s error)', async (_name, error) => {
    expect(await save(recipe, error)).toBe(true)
    expect(written).toHaveLength(2)
    expect(written[1]).toMatchObject({ title: 'Rice Bowl' })
    expect(written[1]).not.toHaveProperty('allergies_unchecked')
    expect(written[1]).not.toHaveProperty('diet_unchecked')
  })

  it.each([
    ['another column', { code: 'PGRST204', message: "Could not find the 'cuisine' column of 'recipes' in the schema cache" }],
    ['another error', { code: '23514', message: 'violates check "allergies_unchecked"' }],
  ])('does not try again for %s', async (_name, error) => {
    expect(await save(recipe, error)).toBe(false)
    expect(written).toHaveLength(1)
  })

  it('writes no flag when the body has none, or nonsense', async () => {
    await save({ title: 'Rice Bowl' })
    await save({ title: 'Rice Bowl', allergies_unchecked: 'false', diet_unchecked: 1 })
    expect(written).toHaveLength(2)
    for (const row of written) {
      expect(row).not.toHaveProperty('allergies_unchecked')
      expect(row).not.toHaveProperty('diet_unchecked')
    }
  })
})

describe('what clears the warning', () => {
  const put = SAVES['a refined recipe']

  it('an edit, a favourite or a promoted draft leaves it alone', async () => {
    for (const body of [{ title: 'Other', ingredients: ['tofu'] }, { is_favorite: true }, { is_draft: false }]) {
      await put(body)
    }
    for (const row of written) expect(Object.keys(row).join()).not.toContain('unchecked')
  })

  it('a refine that read the profile clears it, each flag on its own', async () => {
    await put({ title: 'Satay', allergies_unchecked: false })
    await put({ title: 'Satay', allergies_unchecked: false, diet_unchecked: true })
    expect(written[0]).toMatchObject({ allergies_unchecked: false })
    expect(written[0]).not.toHaveProperty('diet_unchecked')
    expect(written[1]).toMatchObject({ allergies_unchecked: false, diet_unchecked: true })
  })
})
