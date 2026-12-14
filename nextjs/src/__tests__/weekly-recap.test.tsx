/** The weekly recap (Kitchen Answers PRD, week 6): the sums, the route and the card. */
import React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import WeeklyRecapCard from '@/components/kitchen/WeeklyRecapCard'
import { dishTitles, readLedgerWeek, recapWeek, worthShowing, type WeeklyRecap } from '@/lib/recap'

const START = '2026-12-07'
const END = '2026-12-13'

describe('recapWeek', () => {
  it.each([
    ['2026-12-14', { week: '2026-W50', start: START, end: END }], // Monday
    ['2026-12-16', { week: '2026-W50', start: START, end: END }], // Wednesday
    ['2026-12-17', null], // Thursday
    ['2026-12-13', null], // Sunday: the week is not over
    ['2027-01-04', { week: '2026-W53', start: '2026-12-28', end: '2027-01-03' }], // across the year
  ])('%s', (today, expected) => {
    expect(recapWeek(today)).toEqual(expected)
  })
})

describe('readLedgerWeek', () => {
  it('counts by the local date in the key, edges included, and tells meals from recipes', () => {
    const rows = [
      { event_type: 'cook_confirm', ref_key: `r1:${START}` },
      { event_type: 'cook_confirm', ref_key: `meal:m1:${END}` },
      { event_type: 'cook_confirm', ref_key: 'r2:2026-12-06' },
      { event_type: 'cook_confirm', ref_key: 'r2:2026-12-14' },
      { event_type: 'rescue', ref_key: `p1:${END}` },
      { event_type: 'rescue', ref_key: 'junk' },
    ]
    expect(readLedgerWeek(rows, START, END)).toEqual({
      cooked: [{ kind: 'recipe', id: 'r1' }, { kind: 'meal', id: 'm1' }],
      rescued: 1,
    })
  })

  it('names the most cooked first, and skips a recipe that is gone', () => {
    const cooked = ['a', 'b', 'b', 'gone'].map((id) => ({ kind: 'recipe' as const, id }))
    expect(dishTitles(cooked, new Map([['a', 'Dal'], ['b', 'Ramen']]))).toEqual(['Ramen', 'Dal'])
  })

  it('a quiet week has no recap', () => {
    expect(worthShowing({ cooks: 0, rescued: 0 })).toBe(false)
    expect(worthShowing({ cooks: 0, rescued: 1 })).toBe(true)
  })
})

describe('the card', () => {
  const RECAP: WeeklyRecap = {
    week: '2026-W50', start: START, end: END, cooks: 4, dishes: ['Ramen', 'Dal'], rescued: 1, wasted: 2,
  }
  const originalFetch = global.fetch
  let answer: () => unknown
  beforeEach(() => {
    window.localStorage.clear()
    global.fetch = jest.fn(async () => ({ ok: true, status: 200, json: async () => answer() })) as unknown as typeof fetch
  })
  afterEach(() => {
    global.fetch = originalFetch
  })
  const draw = () =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <WeeklyRecapCard />
      </QueryClientProvider>,
    )

  it('shows the week, and once put away stays away for that week only', async () => {
    answer = () => ({ recap: RECAP })
    const first = draw()
    const card = await screen.findByTestId('weekly-recap')
    expect(card).toHaveTextContent('4times cooked')
    expect(card).toHaveTextContent('1food rescued')
    expect(card).toHaveTextContent('2went to waste')
    expect(card).toHaveTextContent('You made Ramen, Dal')
    fireEvent.click(screen.getByRole('button', { name: 'Nice' }))
    expect(screen.queryByTestId('weekly-recap')).toBeNull()
    first.unmount()

    const second = draw()
    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(2))
    expect(screen.queryByTestId('weekly-recap')).toBeNull()
    second.unmount()

    answer = () => ({ recap: { ...RECAP, week: '2026-W51' } })
    draw()
    expect(await screen.findByTestId('weekly-recap')).toBeInTheDocument()
  })

  it.each([
    ['wasted', 'waste'],
    ['rescued', 'foods rescued'],
    ['cooks', 'times cooked'],
  ])('leaves out %s at zero', async (key, words) => {
    answer = () => ({ recap: { ...RECAP, [key]: 0 } })
    draw()
    expect(await screen.findByTestId('weekly-recap')).not.toHaveTextContent(words)
    expect(screen.getAllByRole('listitem')).toHaveLength(2)
  })

  it('renders nothing with no recap', async () => {
    answer = () => ({ recap: null })
    draw()
    await waitFor(() => expect(global.fetch).toHaveBeenCalled())
    expect(screen.queryByTestId('weekly-recap')).toBeNull()
  })
})
