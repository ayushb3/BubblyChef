/** @jest-environment node */
/**
 * Over the AI limit, the service answers 429 with a plain string `detail`. Every
 * screen behind a Next.js proxy must get that sentence, not a generic failure.
 */
jest.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: { id: 'me' } }, error: null }),
      getSession: async () => ({ data: { session: { access_token: 't' } } }),
    },
  }),
}))

import { POST as generate } from '@/app/api/ai/recipes/generate/route'
import { POST as refine } from '@/app/api/ai/recipes/refine/route'
import { POST as sides } from '@/app/api/ai/meals/side-alternatives/route'
import { POST as expand } from '@/app/api/ai/meals/expand-dish/route'
import { GET as suggestions } from '@/app/api/ai/suggestions/route'
import { generateRecipe, refineRecipe } from '@/lib/api/recipes'
import { expandMealDish, fetchSideAlternatives } from '@/lib/api/meals'
import { fetchSuggestions } from '@/lib/api/suggestions'

const LIMIT = 'That was a lot at once. Give Bubbly a minute, then try again.'
const ROUTES: Record<string, (r: Request) => Promise<Response>> = {
  '/api/ai/recipes/generate': generate,
  '/api/ai/recipes/refine': refine,
  '/api/ai/meals/side-alternatives': sides,
  '/api/ai/meals/expand-dish': expand,
  '/api/ai/suggestions': suggestions,
}

const originalFetch = global.fetch
beforeEach(() => {
  // The browser's call runs the real proxy; the proxy's own call is refused.
  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const route = ROUTES[url.split('?')[0]]
    if (route) return route(new Request(`http://x${url}`, init))
    return Response.json({ detail: LIMIT }, { status: 429 })
  }) as unknown as typeof fetch
})
afterEach(() => {
  global.fetch = originalFetch
})

it.each<[string, () => Promise<unknown>]>([
  ['making a recipe', () => generateRecipe({} as never)],
  ['changing a recipe', () => refineRecipe({} as never)],
  ['meal sides', () => fetchSideAlternatives({ meal_id: 'm' })],
  ['building a dish', () => expandMealDish({} as never)],
  ["home's picks", () => (fetchSuggestions as (...a: never[]) => Promise<unknown>)()],
])('%s: the limit message comes through as written', async (_name, call) => {
  await expect(call()).rejects.toThrow(LIMIT)
})
