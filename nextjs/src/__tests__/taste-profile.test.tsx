/** "Bubbles thinks you like..." on the profile (Kitchen Answers PRD, week 3). */

import React from 'react'
import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import TasteProfile from '@/components/profile/TasteProfile'
import { SUGGESTIONS_KEY } from '@/lib/api/suggestions'

const thai = { kind: 'cuisine', key: 'thai', label: 'Thai', recipe_count: 3, boosted: false }
const onePan = { kind: 'style', key: 'one pan', label: 'one pan', recipe_count: 2, boosted: false }
const profile = { state: 'ok', likes: [thai, onePan], removed: [] as object[] }

const originalFetch = global.fetch
afterEach(() => {
  global.fetch = originalFetch
})

function mockFetch(get: object, put: { ok: boolean; body: object } = { ok: true, body: get }) {
  const mock = jest.fn(async (_url: string, init?: RequestInit) =>
    init?.method === 'PUT'
      ? { ok: put.ok, status: put.ok ? 200 : 500, json: async () => put.body }
      : { ok: true, status: 200, json: async () => get },
  )
  global.fetch = mock as unknown as typeof fetch
  return mock
}

function renderProfile() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  const invalidate = jest.spyOn(client, 'invalidateQueries')
  render(
    <QueryClientProvider client={client}>
      <TasteProfile />
    </QueryClientProvider>,
  )
  return { invalidate }
}

const sentEdit = (mock: jest.Mock) => {
  const call = mock.mock.calls.find(([, init]) => init?.method === 'PUT')
  return call && JSON.parse(call[1].body)
}

describe('TasteProfile', () => {
  it('groups likes and hides empty groups', async () => {
    mockFetch(profile)
    renderProfile()
    expect(await screen.findByRole('list', { name: 'Cuisines' })).toHaveTextContent('Thai')
    expect(screen.getByRole('list', { name: 'Styles' })).toHaveTextContent('one pan')
    expect(screen.queryByRole('list', { name: 'Ingredients' })).not.toBeInTheDocument()
  })

  it('says it is still learning when there is nothing to show', async () => {
    mockFetch({ state: 'learning', likes: [], removed: [] })
    renderProfile()
    expect(await screen.findByText(/still learning/)).toBeInTheDocument()
  })

  it('removing sends the edit, shows the reply and refreshes the home picks', async () => {
    const mock = mockFetch(profile, {
      ok: true,
      body: { state: 'ok', likes: [onePan], removed: [thai] },
    })
    const { invalidate } = renderProfile()
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Thai' }))
    expect(await screen.findByRole('button', { name: 'Put back Thai' })).toBeInTheDocument()
    expect(screen.queryByRole('list', { name: 'Cuisines' })).not.toBeInTheDocument()
    expect(sentEdit(mock)).toEqual({ kind: 'cuisine', key: 'thai', action: 'remove' })
    expect(invalidate).toHaveBeenCalledWith({ queryKey: SUGGESTIONS_KEY })
  })

  it('the star boosts, and clears a boost', async () => {
    const boosted = { ...profile, likes: [{ ...thai, boosted: true }] }
    const mock = mockFetch(boosted)
    renderProfile()
    const star = await screen.findByRole('button', { name: 'More Thai' })
    expect(star).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(star)
    await waitFor(() => expect(sentEdit(mock)).toMatchObject({ action: 'clear' }))
  })

  it('keeps the list and says so when an edit fails', async () => {
    mockFetch(profile, { ok: false, body: { error: 'nope' } })
    renderProfile()
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Thai' }))
    expect(await screen.findByText(/Could not save that/)).toBeInTheDocument()
    expect(screen.getByRole('list', { name: 'Cuisines' })).toHaveTextContent('Thai')
  })
})
