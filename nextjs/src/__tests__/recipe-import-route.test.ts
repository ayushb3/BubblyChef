/**
 * @jest-environment node
 *
 * Kitchen Answers PRD, "Import": POST /api/recipes/import proxies the AI
 * service's direct POST /v1/import and hands back the recipe plus its
 * source_platform; failures come back with a reason the UI can map.
 */
import { POST } from '@/app/api/recipes/import/route'

const mockAiProxyFetch = jest.fn()
jest.mock('@/lib/api/ai-proxy', () => ({
  aiProxyFetch: (...args: unknown[]) => mockAiProxyFetch(...args),
}))

function req(body: unknown): Request {
  return new Request('http://localhost/api/recipes/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

afterEach(() => jest.clearAllMocks())

it('posts the link to /v1/import and returns the recipe with source_platform', async () => {
  mockAiProxyFetch.mockResolvedValue(
    json(200, {
      recipe: { title: 'Crispy Rice', source_url: 'https://vm.tiktok.com/x/' },
      source_url: 'https://vm.tiktok.com/x/',
      source_platform: 'tiktok',
    }),
  )
  const res = await POST(req({ url: 'https://vm.tiktok.com/x/' }))
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({
    title: 'Crispy Rice',
    source_url: 'https://vm.tiktok.com/x/',
    source_platform: 'tiktok',
  })
  const [path, init] = mockAiProxyFetch.mock.calls[0]
  expect(path).toBe('/v1/import')
  expect(JSON.parse(init.body)).toEqual({ url: 'https://vm.tiktok.com/x/' })
})

it('passes a typed failure reason through', async () => {
  mockAiProxyFetch.mockResolvedValue(
    json(422, { detail: { message: 'No recipe', reason: 'not_a_recipe' } }),
  )
  const res = await POST(req({ url: 'https://youtu.be/dQw4w9WgXcQ' }))
  expect(res.status).toBe(422)
  expect((await res.json()).reason).toBe('not_a_recipe')
})

it('over the AI limit is a 429 with its own reason, not "could not reach that page"', async () => {
  mockAiProxyFetch.mockResolvedValue(json(429, { detail: 'That was a lot at once.' }))
  const res = await POST(req({ url: 'https://example.com/r' }))
  expect(res.status).toBe(429)
  expect((await res.json()).reason).toBe('rate_limited')
})

it('a request-validation 422 (not a link) is invalid_url', async () => {
  mockAiProxyFetch.mockResolvedValue(json(422, { detail: [{ loc: ['body', 'url'], msg: 'bad' }] }))
  const res = await POST(req({ url: 'nope' }))
  expect((await res.json()).reason).toBe('invalid_url')
})

it('the AI service being down is a 503 with fetch_failed, never the raw error', async () => {
  mockAiProxyFetch.mockRejectedValue(new TypeError('fetch failed: ECONNREFUSED 127.0.0.1:8888'))
  const res = await POST(req({ url: 'https://example.com/r' }))
  expect(res.status).toBe(503)
  const body = await res.json()
  expect(body.reason).toBe('fetch_failed')
  expect(JSON.stringify(body)).not.toContain('ECONNREFUSED')
})

it('a 200 with no recipe (HTML gateway page) is a 502, not an empty recipe', async () => {
  mockAiProxyFetch.mockResolvedValue(new Response('<html>oops</html>', { status: 200 }))
  const res = await POST(req({ url: 'https://example.com/r' }))
  expect(res.status).toBe(502)
  expect((await res.json()).reason).toBe('fetch_failed')
})

it('a missing url is a 400 without calling the AI service', async () => {
  const res = await POST(req({}))
  expect(res.status).toBe(400)
  expect(mockAiProxyFetch).not.toHaveBeenCalled()
})

it('an AI service without /v1/import (404) falls back to /v1/ingest', async () => {
  mockAiProxyFetch
    .mockResolvedValueOnce(json(404, { detail: 'Not Found' }))
    .mockResolvedValueOnce(json(200, { proposal: { recipe: { title: 'Old Path' } } }))
  const res = await POST(req({ url: 'https://example.com/r' }))
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ title: 'Old Path', source_platform: null })
  expect(mockAiProxyFetch.mock.calls[1][0]).toBe('/v1/ingest')
})

it('any other 404 (not FastAPI route-missing) fails instead of falling back', async () => {
  mockAiProxyFetch.mockResolvedValueOnce(new Response('<html>404</html>', { status: 404 }))
  const res = await POST(req({ url: 'https://example.com/r' }))
  expect(res.status).toBe(404)
  expect(mockAiProxyFetch).toHaveBeenCalledTimes(1)
})
