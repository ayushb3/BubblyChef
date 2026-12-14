/**
 * The home answer card and rescue strip (Kitchen Answers PRD): picks with their
 * "why" and generated label, open → recipe, "show me others", "use this",
 * more ideas → Ask Bubbles, the empty-pantry scan prompt, the skeleton and the
 * calm error state, and the pick_shown / pick_tapped events.
 */
import React from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import KitchenAnswers from '@/components/kitchen/KitchenAnswers'
import type { Suggestions } from '@/lib/api/suggestions'
import type { RescueItem } from '@/lib/kitchen/answer-card'
import { track } from '@/lib/analytics/track'

const push = jest.fn()
// Ask Bubbles opens in place now; record each open as the seed link it carries,
// so the assertions below read the same message they always did.
const mockOpenAsk = (c: { ask?: string }) => push(`/chat?${new URLSearchParams({ ask: c.ask ?? '' })}`)
jest.mock('@/lib/ask-bubbles', () => ({ openAskBubbles: (c: { ask?: string }) => mockOpenAsk(c) }))
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: jest.fn(), refresh: jest.fn() }),
}))
jest.mock('@/lib/analytics/track', () => ({ track: jest.fn() }))

const trackMock = track as jest.MockedFunction<typeof track>

function suggestions(over: Partial<Suggestions> = {}): Suggestions {
  return {
    state: 'ok',
    window: 'dinner',
    window_date: '2026-12-03',
    variant: 0,
    generated_at: '2026-12-03T18:00:00Z',
    picks: [
      {
        kind: 'imported', generated: false, recipe_id: 'r-spin', title: 'Creamy spinach pasta',
        why: 'uses your spinach', total_time_minutes: 20, uses: ['spinach', 'pasta'],
        missing_count: 1, ingredients: [],
      },
      {
        kind: 'saved', generated: false, recipe_id: 'r-rice', title: 'Egg fried rice',
        why: 'you have everything for it', total_time_minutes: 15, uses: ['rice', 'eggs'],
        missing_count: 0, ingredients: [],
      },
      {
        kind: 'generated', generated: true, recipe_id: null, title: 'Herb omelette',
        why: 'a quick idea', total_time_minutes: 10, uses: [], missing_count: null,
        ingredients: ['eggs', 'chives'],
      },
    ],
    ...over,
  }
}

function jsonResponse(body: unknown, ok = true): Response {
  return { ok, status: ok ? 200 : 502, json: async () => body } as Response
}

let responder: (variant: number, use: string | null) => Response | Promise<Response>
const calls: string[] = []
const originalFetch = global.fetch

beforeEach(() => {
  push.mockReset()
  trackMock.mockReset()
  calls.length = 0
  // Like the service: `use` gives only the picks that use the item, and echoes it.
  responder = (variant, use) => {
    const all = suggestions({ variant })
    if (!use) return jsonResponse(all)
    const picks = all.picks.filter((p) => [...p.uses, ...p.ingredients].includes(use))
    return jsonResponse({ ...all, use, picks })
  }
  global.fetch = jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    if (!url.includes('/api/ai/suggestions')) throw new Error(`Unexpected fetch: ${url}`)
    const params = new URL(url, 'http://x').searchParams
    return responder(Number(params.get('variant') ?? 0), params.get('use'))
  }) as unknown as typeof fetch
})
afterEach(() => {
  global.fetch = originalFetch
})

const SPINACH: RescueItem = { id: 'p1', name: 'spinach', daysUntil: 1 }
const CHIVES: RescueItem = { id: 'p2', name: 'chives', daysUntil: 2 }
const KALE: RescueItem = { id: 'p3', name: 'kale', daysUntil: 3 }

function renderCard(props: Partial<React.ComponentProps<typeof KitchenAnswers>> = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const onScan = jest.fn()
  const onAddByHand = jest.fn()
  render(
    <QueryClientProvider client={client}>
      <KitchenAnswers rescue={[]} onScan={onScan} onAddByHand={onAddByHand} {...props} />
    </QueryClientProvider>,
  )
  return { onScan, onAddByHand, client }
}

describe('the answer card', () => {
  it('shows a skeleton, then the window headline and 3 picks with their why', async () => {
    renderCard()
    expect(screen.getByTestId('answer-card-skeleton')).toBeInTheDocument()

    expect(await screen.findByRole('heading', { name: 'Dinner tonight' })).toBeInTheDocument()
    const picks = screen.getAllByTestId('answer-card-pick')
    expect(picks).toHaveLength(3)
    expect(picks[0]).toHaveTextContent('Creamy spinach pasta')
    expect(picks[0]).toHaveTextContent('uses your spinach · 20 min')
    // Only the generated idea is labelled.
    expect(within(picks[2]).getByTestId('pick-generated-label')).toHaveTextContent('New idea')
    expect(within(picks[0]).queryByTestId('pick-generated-label')).toBeNull()
    // The request carries the browser's zone and variant 0.
    expect(calls[0]).toMatch(/\/api\/ai\/suggestions\?variant=0&tz=/)
  })

  it('a saved pick links to its recipe and records pick_tapped', async () => {
    renderCard()
    const picks = await screen.findAllByTestId('answer-card-pick')
    expect(picks[1]).toHaveAttribute('href', '/recipes/r-rice')
    fireEvent.click(picks[1])
    expect(trackMock).toHaveBeenCalledWith('pick_tapped', { recipe_id: 'r-rice', position: 1 })
    // Instant feedback: the tapped row shows it is opening.
    expect(picks[1]).toHaveTextContent('…')
  })

  it('records pick_shown once per set, with the saved picks ids', async () => {
    renderCard()
    await screen.findAllByTestId('answer-card-pick')
    await waitFor(() =>
      expect(trackMock).toHaveBeenCalledWith('pick_shown', {
        pick_count: 3,
        recipe_ids: ['r-spin', 'r-rice'],
      }),
    )
    expect(trackMock.mock.calls.filter(([name]) => name === 'pick_shown')).toHaveLength(1)
  })

  it('a generated pick opens Ask Bubbles with it', async () => {
    renderCard()
    const picks = await screen.findAllByTestId('answer-card-pick')
    fireEvent.click(picks[2])
    expect(push).toHaveBeenCalledWith('/chat?ask=Give+me+a+recipe+for+Herb+omelette')
    expect(trackMock).not.toHaveBeenCalledWith('pick_tapped', expect.anything())
  })

  it('"Show me others" asks for the next variant and shows it', async () => {
    responder = (variant) =>
      jsonResponse(
        variant === 0
          ? suggestions()
          : suggestions({
              variant,
              generated_at: '2026-12-03T18:05:00Z',
              picks: [{ ...suggestions().picks[0], recipe_id: 'r-new', title: 'Tomato soup', uses: ['tomato'] }],
            }),
      )
    renderCard()
    await screen.findAllByTestId('answer-card-pick')
    fireEvent.click(screen.getByRole('button', { name: 'Show me others' }))
    expect(await screen.findByText('Tomato soup')).toBeInTheDocument()
    expect(calls.some((u) => u.includes('variant=1'))).toBe(true)
    await waitFor(() =>
      expect(trackMock).toHaveBeenCalledWith('pick_shown', { pick_count: 1, recipe_ids: ['r-new'] }),
    )
  })

  it('"More ideas" opens Ask Bubbles with the window and the picks shown', async () => {
    renderCard()
    await screen.findAllByTestId('answer-card-pick')
    fireEvent.click(screen.getByRole('button', { name: 'More ideas' }))
    const href = push.mock.calls[0][0] as string
    expect(new URL(href, 'http://x').searchParams.get('ask')).toBe(
      'More ideas for dinner tonight, not Creamy spinach pasta, Egg fried rice, Herb omelette',
    )
  })

  it('an empty pantry asks to scan or add food instead of picking', async () => {
    responder = () => jsonResponse(suggestions({ state: 'empty_pantry', picks: [] }))
    const { onScan, onAddByHand } = renderCard({ rescue: [SPINACH] })
    expect(await screen.findByTestId('answer-card-empty')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Your kitchen is empty' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /scan a receipt/i }))
    expect(onScan).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Add by hand' }))
    expect(onAddByHand).toHaveBeenCalled()
    expect(screen.queryByTestId('rescue-strip')).toBeNull()
    expect(trackMock).not.toHaveBeenCalledWith('pick_shown', expect.anything())
  })

  it('a failed fetch is a calm error with Try again', async () => {
    let fail = true
    responder = () => (fail ? jsonResponse({ error: 'down' }, false) : jsonResponse(suggestions()))
    renderCard()
    // The hook retries once before giving up.
    expect(
      await screen.findByTestId('answer-card-error', {}, { timeout: 5000 }),
    ).toHaveTextContent(/couldn.t gather ideas/i)
    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(await screen.findAllByTestId('answer-card-pick')).toHaveLength(3)
  })

  it('few saved recipes: shows what there is and nudges saving more', async () => {
    responder = () => jsonResponse(suggestions({ state: 'few_saved', picks: suggestions().picks.slice(2) }))
    renderCard()
    expect(await screen.findAllByTestId('answer-card-pick')).toHaveLength(1)
    expect(screen.getByText(/save a few recipes you love/i)).toBeInTheDocument()
  })
})

describe('the rescue strip', () => {
  it('lists the items, and "Use this" narrows the picks to the item', async () => {
    renderCard({ rescue: [SPINACH, CHIVES, KALE] })
    await screen.findAllByTestId('answer-card-pick')
    const strip = screen.getByTestId('rescue-strip')
    expect(within(strip).getAllByRole('listitem')).toHaveLength(3)
    expect(strip).toHaveTextContent('expires tomorrow')

    fireEvent.click(within(strip).getByRole('button', { name: /use the chives/i }))
    let picks = screen.getAllByTestId('answer-card-pick')
    expect(picks).toHaveLength(1)
    expect(picks[0]).toHaveTextContent('Herb omelette')
    expect(screen.getByText(/using your/i)).toHaveTextContent('Using your chives')

    // Tapping it again shows every pick.
    fireEvent.click(within(strip).getByRole('button', { name: /show all picks/i }))
    picks = screen.getAllByTestId('answer-card-pick')
    expect(picks).toHaveLength(3)
  })

  it('"Use this" shows a saved recipe that was not one of the 3 picks (#930)', async () => {
    const kaleSoup = {
      ...suggestions().picks[0], recipe_id: 'r-kale', title: 'Kale soup', why: 'uses your kale', uses: ['kale'],
    }
    responder = (variant, use) =>
      jsonResponse(use === 'kale' ? suggestions({ variant, use, picks: [kaleSoup] }) : suggestions({ variant }))
    renderCard({ rescue: [KALE] })
    await screen.findAllByTestId('answer-card-pick')
    fireEvent.click(screen.getByRole('button', { name: /use the kale/i }))
    // None of the picks in hand use it: loading, never "none of your recipes".
    expect(screen.getByTestId('answer-card-skeleton')).toBeInTheDocument()
    expect(screen.queryByTestId('answer-card-no-picks')).toBeNull()
    expect(await screen.findByText('Kale soup')).toBeInTheDocument()
    expect(screen.getAllByTestId('answer-card-pick')).toHaveLength(1)
  })

  it('a service without the filter still narrows the picks in hand', async () => {
    responder = (variant) => jsonResponse(suggestions({ variant }))
    renderCard({ rescue: [CHIVES] })
    await screen.findAllByTestId('answer-card-pick')
    fireEvent.click(screen.getByRole('button', { name: /use the chives/i }))
    await waitFor(() => expect(calls.some((u) => u.includes('use=chives'))).toBe(true))
    expect(screen.getAllByTestId('answer-card-pick')).toHaveLength(1)
  })

  it('leaving the item brings back the set that was up before it', async () => {
    renderCard({ rescue: [SPINACH] })
    await screen.findAllByTestId('answer-card-pick')
    fireEvent.click(screen.getByRole('button', { name: 'Show me others' }))
    await waitFor(() => expect(calls.at(-1)).toContain('variant=1'))
    await screen.findByRole('button', { name: 'Show me others' })
    fireEvent.click(screen.getByRole('button', { name: /use the spinach/i }))
    await waitFor(() => expect(calls.at(-1)).toMatch(/variant=0.*use=spinach|use=spinach.*variant=0/))
    const before = calls.length
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }))
    expect(screen.getAllByTestId('answer-card-pick')).toHaveLength(3)
    expect(calls).toHaveLength(before) // variant 1 is still in hand
  })

  it('an item no pick uses says so and points at Ask Bubbles with the item', async () => {
    renderCard({ rescue: [KALE] })
    await screen.findAllByTestId('answer-card-pick')
    fireEvent.click(screen.getByRole('button', { name: /use the kale/i }))
    expect(await screen.findByTestId('answer-card-no-picks')).toHaveTextContent(
      'None of your saved recipes fit your kale right now',
    )
    fireEvent.click(screen.getByRole('button', { name: 'More ideas' }))
    const href = push.mock.calls[0][0] as string
    expect(new URL(href, 'http://x').searchParams.get('ask')).toBe(
      'What can I make with my kale before they go bad?',
    )
  })

  it('a narrowed pick still reports its place on the full card', async () => {
    const RICE: RescueItem = { id: 'p4', name: 'rice', daysUntil: 2 }
    renderCard({ rescue: [RICE] })
    await screen.findAllByTestId('answer-card-pick')
    fireEvent.click(screen.getByRole('button', { name: /use the rice/i }))
    const picks = screen.getAllByTestId('answer-card-pick')
    expect(picks).toHaveLength(1)
    fireEvent.click(picks[0])
    expect(trackMock).toHaveBeenCalledWith('pick_tapped', { recipe_id: 'r-rice', position: 1 })
  })

  it('renders nothing with nothing to rescue', async () => {
    renderCard({ rescue: [] })
    await screen.findAllByTestId('answer-card-pick')
    expect(screen.queryByTestId('rescue-strip')).toBeNull()
  })
})
