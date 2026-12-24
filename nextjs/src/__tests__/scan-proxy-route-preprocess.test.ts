/**
 * @jest-environment node
 *
 * The `/api/ai/scan` proxy adds no preprocessing setting of its own, so the AI
 * service's default (no preprocessing) applies to a normal scan. A value the
 * caller does send is passed on (issue #965).
 */
import { POST } from '@/app/api/ai/scan/route'

const mockAiProxyFetch = jest.fn()
jest.mock('@/lib/api/ai-proxy', () => ({
  aiProxyFetch: (...args: unknown[]) => mockAiProxyFetch(...args),
}))

async function forwardedQuery(fields: Record<string, string> = {}): Promise<URLSearchParams> {
  const form = new FormData()
  form.append('file', new File(['x'], 'receipt.png', { type: 'image/png' }))
  for (const [name, value] of Object.entries(fields)) form.append(name, value)
  mockAiProxyFetch.mockResolvedValue(new Response('{}', { status: 200 }))

  await POST(new Request('http://localhost/api/ai/scan', { method: 'POST', body: form }))

  const url = new URL(mockAiProxyFetch.mock.calls[0][0] as string, 'http://ai.test')
  expect(url.pathname).toBe('/v1/scan/receipt')
  return url.searchParams
}

afterEach(() => jest.clearAllMocks())

it('a normal scan sends the AI service no preprocessing settings', async () => {
  const query = await forwardedQuery()
  expect([...query.keys()]).toEqual([])
})

it.each(['true', 'false'])('passes on an explicit preprocess=%s', async (value) => {
  const query = await forwardedQuery({ preprocess: value })
  expect(query.get('preprocess')).toBe(value)
  expect(query.has('preprocess_mode')).toBe(false)
})

it('passes on an explicit preprocess_mode', async () => {
  const query = await forwardedQuery({ preprocess: 'true', preprocess_mode: 'light' })
  expect(query.get('preprocess_mode')).toBe('light')
})
