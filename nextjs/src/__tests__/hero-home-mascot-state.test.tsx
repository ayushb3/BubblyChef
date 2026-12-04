/**
 * Bubbles' face on the home card (issues #525, #593, #755): worried when unused
 * expired food sits in the pantry, happy otherwise. The "expires today" (surprised)
 * and mealtime (thinking) cards moved to the answer card and rescue strip
 * (Kitchen Answers PRD), so those faces no longer come up here.
 */
import React from 'react'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import HeroHome from '@/components/dashboard/HeroHome'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}))

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 500, json: async () => body } as Response
}

interface MockItem {
  id: string
  name: string
  is_expired?: boolean
  quantity?: number
  days_until_expiry?: number | null
  is_expiring_soon?: boolean
  expiry_date?: string | null
}

function mockFetch(allItems: MockItem[]) {
  global.fetch = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/decorations')) return jsonResponse({ decorations: [], total: 0 })
    if (url.includes('/api/bubbles')) return jsonResponse({ balance: 0, recent: [] })
    if (url.includes('/api/ai/suggestions')) {
      return jsonResponse({
        state: allItems.length ? 'ok' : 'empty_pantry',
        window: 'lunch',
        window_date: '2026-09-23',
        variant: 0,
        generated_at: '2026-09-23T15:30:00Z',
        picks: [],
      })
    }
    if (url.includes('/api/pantry')) {
      return jsonResponse({ items: allItems, total_count: allItems.length })
    }
    if (url.includes('/api/ai/dashboard/daily')) {
      return jsonResponse({
        tip: { text: 'Taste as you cook.', category: 'technique' },
        suggestion: null,
        generated_at: '2026-09-20T08:00:00Z',
        source: 'ai',
      })
    }
    throw new Error(`Unexpected fetch: ${url}`)
  }) as unknown as typeof fetch
}

function renderHero(props: Partial<React.ComponentProps<typeof HeroHome>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <HeroHome displayName="ayush" {...props} />
    </QueryClientProvider>,
  )
}

/** Only `Date` is faked, so React Query and waitFor keep their timers. */
function fixClock(iso: string) {
  jest.useFakeTimers({
    now: new Date(iso),
    doNotFake: [
      'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate',
      'clearImmediate', 'requestAnimationFrame', 'cancelAnimationFrame', 'queueMicrotask',
      'nextTick', 'performance', 'hrtime', 'requestIdleCallback', 'cancelIdleCallback',
    ],
  })
}

const originalFetch = global.fetch
// 15:30: between lunch and dinner, so a card with nothing urgent is the quiet moment.
beforeEach(() => {
  window.localStorage.clear()
  fixClock('2026-09-23T15:30:00')
})
afterEach(() => {
  global.fetch = originalFetch
  jest.restoreAllMocks()
  jest.useRealTimers()
})

describe('Bubbles card mood (#525, #593)', () => {
  it('shows worried when the pantry has unused expired food', async () => {
    mockFetch([
      { id: 'p1', name: 'milk', is_expired: true, quantity: 1 },
    ])
    renderHero()

    const img = await screen.findByAltText('Bubbly worried')
    expect(img).toBeInTheDocument()
  })

  it('does not go worried when an expired item has been used up (quantity 0)', async () => {
    mockFetch([
      { id: 'p1', name: 'milk', is_expired: true, quantity: 0 },
    ])
    renderHero()

    const img = await screen.findByAltText('Bubbly happy')
    expect(img).toBeInTheDocument()
  })

  it('stays worried while food expires soon too', async () => {
    mockFetch([
      { id: 'p1', name: 'milk', is_expired: true, quantity: 1 },
      { id: 'p2', name: 'eggs', is_expired: false, quantity: 3, days_until_expiry: 0, expiry_date: '2026-09-23' },
    ])
    renderHero()

    expect(await screen.findByAltText('Bubbly worried')).toBeInTheDocument()
  })

  it('shows happy when the pantry is empty and nothing is expired or urgent', async () => {
    mockFetch([])
    renderHero()

    const img = await screen.findByAltText('Bubbly happy')
    expect(img).toBeInTheDocument()
  })

  it('is happy at a mealtime with food expiring today: the rescue strip says that now', async () => {
    fixClock('2026-09-23T18:30:00')
    mockFetch([{ id: 'p1', name: 'eggs', is_expired: false, quantity: 3, days_until_expiry: 0, expiry_date: '2026-09-23' }])
    renderHero()

    expect(await screen.findByAltText('Bubbly happy')).toBeInTheDocument()
    expect(screen.queryByAltText('Bubbly surprised')).not.toBeInTheDocument()
  })
})
