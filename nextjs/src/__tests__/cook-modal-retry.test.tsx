/**
 * Issue #966: a cook confirm whose reply is lost. The sheet offers the retry, and every
 * retry of that cook (from the same sheet, a reopened one, or after a reload) names
 * the same cook to the server, while the next cook gets a new name.
 */
import React from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import CookModal from '@/components/recipes/CookModal'
import { isCookSessionEnded, startCookSession, startGuidedCookSession } from '@/lib/cook-session'

jest.mock('@/lib/ask-bubbles', () => ({ openAskBubbles: jest.fn() }))

const PROPOSAL = {
  recipe_id: 'r1',
  recipe_title: 'Toast',
  matches: [
    {
      ingredient_name: 'butter', ingredient_qty: 20, ingredient_unit: 'g', pantry_item_id: 'p-butter',
      pantry_item_name: 'Butter', pantry_qty_available: 200, deduct_qty: 20, base_unit: 'g',
      status: 'ready', shortfall: null, match_type: 'exact', substitution_note: null,
    },
  ],
  missing: [], unit_conflicts: [], compound_suggestions: [],
}

type Reply = 'lost' | 'saving' | 'ok' | number
let replies: Reply[]
let sent: Array<{ cook_ref?: string; deductions: unknown[] }>

function json(status: number, body: unknown) {
  return { ok: status < 400, status, json: async () => body }
}

beforeEach(() => {
  window.localStorage.clear()
  replies = []
  sent = []
  global.fetch = jest.fn(async (url: string, init: RequestInit) => {
    if (!url.endsWith('/confirm')) return json(200, PROPOSAL)
    sent.push(JSON.parse(String(init.body)))
    const reply = replies.shift() ?? 'ok'
    if (reply === 'lost') throw new TypeError('Failed to fetch')
    if (reply === 'saving') {
      return json(409, { error: { error_kind: 'confirm_in_progress', message: 'still saving' } })
    }
    if (typeof reply === 'number') return json(reply, { error: 'Failed to confirm cook: PGRST301' })
    return json(200, { success: true, deductions_skipped: [] })
  }) as unknown as typeof fetch
})
afterEach(() => jest.useRealTimers())

function open(recipeId = 'r1') {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CookModal recipeId={recipeId} recipeTitle="Toast" onClose={jest.fn()} onCooked={jest.fn()} />
    </QueryClientProvider>,
  )
}
const confirm = async () => fireEvent.click(await screen.findByRole('button', { name: /yes, i cooked this/i }))
const tryAgain = async () => fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
const saved = () => screen.findByText(/pantry updated/i)
const refs = () => sent.map((body) => body.cook_ref)

it('Try again sends the same cook and the same amounts, then succeeds', async () => {
  replies = ['lost']
  open()
  await confirm()
  expect(await screen.findByRole('alert')).toHaveTextContent("it won't count twice")
  await tryAgain()
  await saved()
  expect(sent).toHaveLength(2)
  expect(sent[0].cook_ref).toEqual(expect.any(String))
  expect(sent[1]).toEqual(sent[0])
})

it('never shows the raw server message', async () => {
  replies = [500]
  open()
  await confirm()
  expect(await screen.findByRole('alert')).not.toHaveTextContent('PGRST')
})

it.each([
  ['closing and reopening the sheet', () => undefined],
  // The guided cook is still on record after a reload, so it resumes without a fresh start.
  ['a reload in the middle of a guided cook', () => startGuidedCookSession('r1')],
])('names the same cook after %s', async (_what, before) => {
  before()
  replies = ['lost']
  open()
  await confirm()
  await screen.findByRole('alert')
  cleanup()
  open()
  await confirm()
  await saved()
  expect(refs()[0]).toEqual(expect.any(String))
  expect(refs()[1]).toBe(refs()[0])
})

it('the next cook of the recipe is a new one', async () => {
  open()
  await confirm()
  await saved()
  cleanup()
  startCookSession('r1')
  open()
  await confirm()
  await saved()
  expect(new Set(refs()).size).toBe(2)
})

it('starting over after a cook that never confirmed is a new one too', async () => {
  replies = ['lost']
  open()
  await confirm()
  await screen.findByRole('alert')
  cleanup()
  startGuidedCookSession('r1')
  open()
  await confirm()
  await saved()
  expect(new Set(refs()).size).toBe(2)
})

it('an unconfirmed cook is forgotten after half a day', async () => {
  replies = ['lost']
  open()
  await confirm()
  await screen.findByRole('alert')
  cleanup()
  const later = Date.now() + 13 * 60 * 60 * 1000
  const now = jest.spyOn(Date, 'now').mockReturnValue(later)
  open()
  await confirm()
  await saved()
  now.mockRestore()
  expect(new Set(refs()).size).toBe(2)
})

it('each recipe has its own', async () => {
  replies = ['lost', 'lost']
  open('r1')
  await confirm()
  await screen.findByRole('alert')
  cleanup()
  open('r2')
  await confirm()
  await screen.findByRole('alert')
  expect(new Set(refs()).size).toBe(2)
})

describe('while an earlier try is still being saved', () => {
  it('waits, asks again by itself, and succeeds', async () => {
    replies = ['saving']
    open()
    await screen.findByRole('button', { name: /yes, i cooked this/i })
    jest.useFakeTimers()
    await confirm()
    await waitFor(() => expect(sent).toHaveLength(1))
    expect(screen.getByRole('button', { name: 'Saving...' })).toBeDisabled()
    await act(async () => { await jest.advanceTimersByTimeAsync(2000) })
    expect(sent).toHaveLength(2)
    expect(refs()[1]).toBe(refs()[0])
    expect(await saved()).toBeInTheDocument()
    expect(isCookSessionEnded('r1')).toBe(true)
  })

  it('still saving after that: says so plainly and leaves the retry to the user', async () => {
    replies = ['saving', 'saving']
    open()
    await screen.findByRole('button', { name: /yes, i cooked this/i })
    jest.useFakeTimers()
    await confirm()
    await waitFor(() => expect(sent).toHaveLength(1))
    await act(async () => { await jest.advanceTimersByTimeAsync(2000) })
    expect(screen.getByRole('alert')).toHaveTextContent("it won't count twice")
    expect(isCookSessionEnded('r1')).toBe(false)
    await tryAgain()
    expect(await saved()).toBeInTheDocument()
    expect(new Set(refs()).size).toBe(1)
  })
})
