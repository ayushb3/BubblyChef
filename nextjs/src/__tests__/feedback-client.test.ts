/**
 * One cook path: `submitFeedback` posts thumbs + "would make again" to the AI
 * service's /v1/feedback and fails soft — a 404 (endpoint not shipped yet), a
 * network error or no session resolves false, never throws.
 */
const getSession = jest.fn()
jest.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { getSession } }),
}))

import { feedbackBody, hasFeedback, submitFeedback } from '@/lib/api/feedback'

const fetchMock = jest.fn()
beforeEach(() => {
  jest.clearAllMocks()
  global.fetch = fetchMock as unknown as typeof fetch
  getSession.mockResolvedValue({ data: { session: { access_token: 'tok' } } })
  jest.spyOn(console, 'warn').mockImplementation(() => {})
})

const FEEDBACK = { recipeId: 'r1', rating: 'up' as const, wouldMakeAgain: true, deducted: true }

describe('submitFeedback', () => {
  it('posts the snake_case body with the bearer token', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 201 })
    await expect(submitFeedback(FEEDBACK)).resolves.toBe(true)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toMatch(/\/v1\/feedback$/)
    expect(init.method).toBe('POST')
    expect(init.headers.Authorization).toBe('Bearer tok')
    expect(JSON.parse(init.body)).toEqual({
      recipe_id: 'r1',
      meal_id: null,
      rating: 'up',
      would_make_again: true,
      deducted: true,
    })
  })

  it('a 404 resolves false and logs instead of throwing', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404 })
    await expect(submitFeedback(FEEDBACK)).resolves.toBe(false)
    expect(console.warn).toHaveBeenCalled()
  })

  it('a network error resolves false', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(submitFeedback(FEEDBACK)).resolves.toBe(false)
  })

  it('no session: nothing is sent', async () => {
    getSession.mockResolvedValue({ data: { session: null } })
    await expect(submitFeedback(FEEDBACK)).resolves.toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('an empty answer is a skip: nothing is sent', async () => {
    await expect(submitFeedback({ ...FEEDBACK, rating: null, wouldMakeAgain: null })).resolves.toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('a meal sends meal_id', () => {
    expect(feedbackBody({ mealId: 'm1', rating: null, wouldMakeAgain: false, deducted: false })).toEqual({
      recipe_id: null,
      meal_id: 'm1',
      rating: null,
      would_make_again: false,
      deducted: false,
    })
    expect(hasFeedback({ rating: null, wouldMakeAgain: false })).toBe(true)
  })
})
