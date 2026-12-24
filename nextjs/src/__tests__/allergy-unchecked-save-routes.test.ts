/**
 * @jest-environment node
 *
 * Issue #968: `allergies_unchecked` is not a recipes column, so a save that
 * carries it must not pass it on (an unknown key would fail the write).
 */
const written: Array<Record<string, unknown>> = []

jest.mock('@/lib/response-helpers', () => ({
  requireAuth: jest.fn(),
  errorResponse: (message: string, status = 500) =>
    new Response(JSON.stringify({ error: message }), { status }),
  notFound: () => new Response('{}', { status: 404 }),
}))
jest.mock('@/lib/bubbles', () => ({ awardBubbles: jest.fn() }))

import { requireAuth } from '@/lib/response-helpers'

function supabase() {
  const chain: Record<string, unknown> = {}
  for (const name of ['select', 'eq']) chain[name] = () => chain
  chain.single = async () => ({ data: { id: 'r1', is_draft: true }, error: null })
  for (const name of ['insert', 'update']) {
    chain[name] = (row: Record<string, unknown>) => {
      written.push(row)
      return chain
    }
  }
  return { from: () => chain }
}

const body = JSON.stringify({ title: 'Rice Bowl', allergies_unchecked: true, diet_unchecked: true })
const request = (method: string) => new Request('http://localhost/api/recipes', { method, body })

beforeEach(() => {
  written.length = 0
  ;(requireAuth as jest.Mock).mockResolvedValue([supabase(), { id: 'user-1' }])
})

it('saving a new recipe writes no flag', async () => {
  const { POST } = await import('@/app/api/recipes/route')
  await POST(request('POST'))
  expect(written).toHaveLength(1)
  expect(written[0]).not.toHaveProperty('allergies_unchecked')
  expect(written[0]).not.toHaveProperty('diet_unchecked')
})

it('saving a refined recipe writes no flag', async () => {
  const { PUT } = await import('@/app/api/recipes/[id]/route')
  await PUT(request('PUT'), { params: Promise.resolve({ id: 'r1' }) })
  expect(written).toHaveLength(1)
  expect(written[0]).not.toHaveProperty('allergies_unchecked')
  expect(written[0]).not.toHaveProperty('diet_unchecked')
})
