/** @jest-environment node */
/** A 429 from the chat stream reaches `onError` as the AI service's own words. */
import { CHAT_RATE_LIMITED_ERROR, streamChatMessage } from '@/lib/api/chat'

jest.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) },
  }),
}))

const originalFetch = global.fetch
afterEach(() => {
  global.fetch = originalFetch
})

async function errorFor(response: Response): Promise<Error> {
  global.fetch = jest.fn(async () => response) as unknown as typeof fetch
  const onError = jest.fn()
  await streamChatMessage({ message: 'hi' } as never, jest.fn(), jest.fn(), onError)
  expect(onError).toHaveBeenCalledTimes(1)
  return onError.mock.calls[0][0]
}

it('uses the detail line', async () => {
  const err = await errorFor(new Response(JSON.stringify({ detail: 'Give Bubbly a minute.' }), { status: 429 }))
  expect(err.name).toBe(CHAT_RATE_LIMITED_ERROR)
  expect(err.message).toBe('Give Bubbly a minute.')
})

it('has words of its own for a 429 page that is not ours', async () => {
  const err = await errorFor(new Response('<html>', { status: 429 }))
  expect(err.name).toBe(CHAT_RATE_LIMITED_ERROR)
  expect(err.message).toMatch(/Try again/)
})
