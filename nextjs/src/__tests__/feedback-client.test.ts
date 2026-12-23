/**
 * One cook path: `submitFeedback` posts thumbs + "would make again" to the AI
 * service's /v1/feedback and fails soft — a 404 (endpoint not shipped yet), a
 * network error or no session resolves false, never throws. The body matches
 * the service's `FeedbackRequest` (field `thumb`, extra keys forbidden), and
 * `feedback_submitted` is tracked only once the service accepted it.
 */
const getSession = jest.fn()
jest.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { getSession } }),
}))

const track = jest.fn()
jest.mock('@/lib/analytics/track', () => ({ track: (...a: unknown[]) => track(...a) }))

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
  it('posts the FeedbackRequest body with the bearer token, then tracks it', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 201 })
    await expect(submitFeedback(FEEDBACK)).resolves.toBe(true)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toMatch(/\/v1\/feedback$/)
    expect(init.method).toBe('POST')
    expect(init.headers.Authorization).toBe('Bearer tok')
    // Exactly the keys ai-service's FeedbackRequest accepts (extra="forbid").
    expect(JSON.parse(init.body)).toEqual({
      recipe_id: 'r1',
      thumb: 'up',
      would_make_again: true,
    })
    expect(track).toHaveBeenCalledWith('feedback_submitted', {
      recipe_id: 'r1',
      rating: 'up',
      would_make_again: true,
    })
  })

  it('a 404 resolves false and logs instead of throwing', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 404 })
    await expect(submitFeedback(FEEDBACK)).resolves.toBe(false)
    expect(console.warn).toHaveBeenCalled()
    expect(track).not.toHaveBeenCalled()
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

  it('a meal sends meal_id, and an unanswered field is left out', () => {
    expect(feedbackBody({ mealId: 'm1', rating: null, wouldMakeAgain: false, deducted: false })).toEqual({
      meal_id: 'm1',
      would_make_again: false,
    })
    expect(hasFeedback({ rating: null, wouldMakeAgain: false })).toBe(true)
  })

  it('a meal is tracked by meal_id, with no recipe_id', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 201 })
    await submitFeedback({ mealId: 'm1', rating: 'up', wouldMakeAgain: null, deducted: true })
    expect(track.mock.calls).toEqual([['feedback_submitted', { meal_id: 'm1', rating: 'up' }]])
    expect(Object.keys(track.mock.calls[0][1])).toEqual(['meal_id', 'rating'])
  })

  it('"would make again" with no thumb is tracked with no rating', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 201 })
    await submitFeedback({ ...FEEDBACK, rating: null, wouldMakeAgain: false })
    expect(track.mock.calls).toEqual([['feedback_submitted', { recipe_id: 'r1', would_make_again: false }]])
    expect(Object.keys(track.mock.calls[0][1])).toEqual(['recipe_id', 'would_make_again'])
  })

  it('a meal the service rejected is not tracked', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 500 })
    await submitFeedback({ mealId: 'm1', rating: 'up', wouldMakeAgain: true, deducted: false })
    expect(track).not.toHaveBeenCalled()
  })
})
