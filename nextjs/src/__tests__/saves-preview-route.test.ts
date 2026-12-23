/** @jest-environment node */
import { NextResponse } from 'next/server'
import { POST } from '@/app/api/recipes/import/preview/route'

const mockAiProxyFetch = jest.fn()
jest.mock('@/lib/api/ai-proxy', () => ({
  aiProxyFetch: (...args: unknown[]) => mockAiProxyFetch(...args),
}))

const ID = '7000000000000000001'
const req = (body: unknown) =>
  new Request('http://localhost/api/recipes/import/preview', {
    method: 'POST',
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })

afterEach(() => jest.clearAllMocks())

it('forwards the ids only and returns the previews', async () => {
  const previews = [{ video_id: ID, caption: 'Soup', author: 'made_up' }]
  mockAiProxyFetch.mockResolvedValue(Response.json({ previews }))
  const res = await POST(req({ video_ids: [ID], extra: 'x' }))
  expect(await res.json()).toEqual({ previews })
  const [path, init] = mockAiProxyFetch.mock.calls[0]
  expect(path).toBe('/v1/import/preview')
  expect(JSON.parse(init.body)).toEqual({ video_ids: [ID] })
})

it.each([
  ['not JSON', '{'],
  ['null', 'null'],
  ['no ids', { video_ids: [] }],
  ['11 ids', { video_ids: Array(11).fill(ID) }],
  ['a link', { video_ids: ['https://x.test'] }],
])('rejects %s without calling the AI service', async (_label, body) => {
  expect((await POST(req(body))).status).toBe(400)
  expect(mockAiProxyFetch).not.toHaveBeenCalled()
})

it('passes a 401 through', async () => {
  mockAiProxyFetch.mockResolvedValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }))
  expect((await POST(req({ video_ids: [ID] }))).status).toBe(401)
})

it.each([
  [429, 'slow down', 429, 'rate_limited'],
  [502, '<html>bad gateway</html>', 502, 'fetch_failed'],
  [200, '<html>ok?</html>', 502, 'fetch_failed'],
])('maps an AI answer of %i %s', async (status, text, expected, reason) => {
  mockAiProxyFetch.mockResolvedValue(new Response(text, { status }))
  const res = await POST(req({ video_ids: [ID] }))
  expect(res.status).toBe(expected)
  expect((await res.json()).reason).toBe(reason)
})

it('is a 503 when the AI service is down', async () => {
  mockAiProxyFetch.mockRejectedValue(new TypeError('ECONNREFUSED'))
  const res = await POST(req({ video_ids: [ID] }))
  expect(res.status).toBe(503)
  expect(JSON.stringify(await res.json())).not.toContain('ECONNREFUSED')
})
