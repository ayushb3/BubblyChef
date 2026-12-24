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
/** Cooks the server has: a repeat of one answers `already_confirmed`. */
let savedRefs: Set<string>
let onDone: jest.Mock
let sent: Array<{ cook_ref?: string; deductions: unknown[] }>

function json(status: number, body: unknown) {
  return { ok: status < 400, status, json: async () => body }
}

beforeEach(() => {
  window.localStorage.clear()
  replies = []
  sent = []
  savedRefs = new Set()
  onDone = jest.fn()
  global.fetch = jest.fn(async (url: string, init: RequestInit) => {
    if (!url.endsWith('/confirm')) return json(200, PROPOSAL)
    sent.push(JSON.parse(String(init.body)))
    const reply = replies.shift() ?? 'ok'
    const { cook_ref } = sent[sent.length - 1]
    const already_confirmed = savedRefs.has(cook_ref!)
    if (reply === 'lost' || reply === 'ok') savedRefs.add(cook_ref!)
    if (reply === 'lost') throw new TypeError('Failed to fetch')
    if (reply === 'saving') {
      return json(409, { error: { error_kind: 'confirm_in_progress', message: 'still saving' } })
    }
    if (typeof reply === 'number') return json(reply, { error: 'Failed to confirm cook: PGRST301' })
    return json(200, { success: true, deductions_skipped: [], already_confirmed })
  }) as unknown as typeof fetch
})
afterEach(() => jest.useRealTimers())

function open(recipeId = 'r1') {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CookModal recipeId={recipeId} recipeTitle="Toast" onClose={jest.fn()} onCooked={jest.fn()} onDone={onDone} />
    </QueryClientProvider>,
  )
}
const confirm = async () => fireEvent.click(await screen.findByRole('button', { name: /yes, i cooked this/i }))
const tryAgain = async () => fireEvent.click(await screen.findByRole('button', { name: 'Try again' }))
const saved = () => screen.findByText(/pantry updated/i)
const alreadySaved = () => screen.findByText(/this cook was already saved/i)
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
  await alreadySaved()
  expect(refs()[0]).toEqual(expect.any(String))
  expect(refs()[1]).toBe(refs()[0])
})

describe('confirming from a new sheet a cook the server already has', () => {
  beforeEach(async () => {
    replies = ['lost']
    open()
    await confirm()
    await screen.findByRole('alert')
    cleanup()
  })

  it('says it was already saved, not "Pantry updated!", and Done moves on', async () => {
    open()
    await confirm()
    await alreadySaved()
    expect(screen.queryByText(/pantry updated/i)).not.toBeInTheDocument()
    expect(onDone).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(onDone).toHaveBeenCalledTimes(1)
    expect(isCookSessionEnded('r1')).toBe(true)
    expect(savedRefs.size).toBe(1)
  })

  it('Count another cook saves a second one, through a lost reply of its own', async () => {
    replies = ['ok', 'lost']
    open()
    await confirm()
    await alreadySaved()
    fireEvent.click(screen.getByRole('button', { name: 'Count another cook' }))
    await tryAgain()
    // This sheet made that cook's name, so its own retry is a plain success.
    await saved()
    expect(refs()[2]).not.toBe(refs()[1])
    expect(refs()[3]).toBe(refs()[2])
    expect(savedRefs.size).toBe(2)
  })

  it('still asks when the new sheet loses its first reply too', async () => {
    replies = ['lost']
    open()
    await confirm()
    await tryAgain()
    expect(await alreadySaved()).toBeInTheDocument()
  })

  it('closed before the answer came: the next sheet still asks', async () => {
    open()
    await confirm()
    cleanup()
    await waitFor(() => expect(sent).toHaveLength(2))
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    expect(isCookSessionEnded('r1')).toBe(false)
    open()
    await confirm()
    expect(await alreadySaved()).toBeInTheDocument()
  })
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
