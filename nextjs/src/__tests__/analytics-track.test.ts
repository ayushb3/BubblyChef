import posthog from 'posthog-js'
import {
  __resetAnalyticsForTests,
  identifyUser,
  initAnalytics,
  isAnalyticsEnabled,
  track,
} from '@/lib/analytics/track'
import { endCookSession, startCookSession } from '@/lib/cook-session'
import { endMealCookSession, startMealCookSession } from '@/lib/meal-cook-session'

jest.mock('posthog-js', () => ({
  __esModule: true,
  default: {
    init: jest.fn(),
    capture: jest.fn(),
    identify: jest.fn(),
    reset: jest.fn(),
  },
}))

const mocked = posthog as unknown as Record<'init' | 'capture' | 'identify' | 'reset', jest.Mock>
const ORIGINAL_KEY = process.env.NEXT_PUBLIC_POSTHOG_KEY

beforeEach(() => {
  jest.clearAllMocks()
  __resetAnalyticsForTests()
  delete process.env.NEXT_PUBLIC_POSTHOG_KEY
  window.localStorage.clear()
})

afterAll(() => {
  if (ORIGINAL_KEY === undefined) delete process.env.NEXT_PUBLIC_POSTHOG_KEY
  else process.env.NEXT_PUBLIC_POSTHOG_KEY = ORIGINAL_KEY
})

describe('analytics with no key (local dev, tests, CI)', () => {
  it('never starts PostHog and every call is a silent no-op', () => {
    initAnalytics()
    expect(isAnalyticsEnabled()).toBe(false)
    expect(mocked.init).not.toHaveBeenCalled()

    track('cook_started', { kind: 'recipe', target_id: 'r1' })
    identifyUser('u1', true)
    startCookSession('r1')
    endCookSession('r1')

    expect(mocked.capture).not.toHaveBeenCalled()
    expect(mocked.identify).not.toHaveBeenCalled()
  })
})

describe('analytics with a key', () => {
  beforeEach(() => {
    process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_test'
    initAnalytics()
  })

  it('starts PostHog without autocapture or session recording', () => {
    expect(isAnalyticsEnabled()).toBe(true)
    expect(mocked.init).toHaveBeenCalledWith(
      'phc_test',
      expect.objectContaining({ autocapture: false, disable_session_recording: true }),
    )
  })

  it('sends the event with exactly its props', () => {
    track('pick_tapped', { recipe_id: 'r9', position: 1 })
    expect(mocked.capture).toHaveBeenCalledWith('pick_tapped', { recipe_id: 'r9', position: 1 })
  })

  it('identifies by user id and guest flag only', () => {
    identifyUser('u1', true)
    expect(mocked.identify).toHaveBeenCalledWith('u1', { is_guest: true })
  })

  it('never throws into the caller when PostHog does', () => {
    mocked.capture.mockImplementationOnce(() => {
      throw new Error('network')
    })
    expect(() => track('cook_abandoned', { kind: 'meal', target_id: 'm1' })).not.toThrow()
  })

  it('a recipe cook sends cook_started and cook_finished', () => {
    startCookSession('r1')
    endCookSession('r1')
    expect(mocked.capture.mock.calls).toEqual([
      ['cook_started', { kind: 'recipe', target_id: 'r1' }],
      ['cook_finished', { kind: 'recipe', target_id: 'r1' }],
    ])
  })

  it('a meal cook sends cook_started and cook_finished', () => {
    startMealCookSession('m1', ['r1', 'r2'], 0, ['a', 'b'])
    endMealCookSession('m1')
    expect(mocked.capture.mock.calls).toEqual([
      ['cook_started', { kind: 'meal', target_id: 'm1' }],
      ['cook_finished', { kind: 'meal', target_id: 'm1' }],
    ])
  })

  it('a meal cook stopped mid-way sends cook_abandoned, not cook_finished', () => {
    startMealCookSession('m1', ['r1', 'r2'], 0, ['a', 'b'])
    endMealCookSession('m1', 'abandoned')
    expect(mocked.capture.mock.calls).toEqual([
      ['cook_started', { kind: 'meal', target_id: 'm1' }],
      ['cook_abandoned', { kind: 'meal', target_id: 'm1' }],
    ])
  })
})
