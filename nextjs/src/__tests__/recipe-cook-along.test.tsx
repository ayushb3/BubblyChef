/**
 * One cook path (Kitchen Answers PRD): the single-recipe cook-along end to end.
 *
 * Covers:
 *  - The first step is the pantry check: have / swap / missing from the cook match
 *  - Missing items go on the grocery list in one tap
 *  - Steps run in order, then Finish → "Update my pantry" runs the existing
 *    deduction (`confirmCook`) and lands on the feedback step
 *  - Feedback: thumbs + would-make-again are sent with `submitFeedback`, and
 *    Skip sends nothing; either way the cook closes as 'finished'
 *  - "Finish without updating pantry" skips the deduction but still asks
 *  - The header ✕ abandons: no deduction, no feedback, session cleared
 *  - A failed cook match never blocks starting
 */

import React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

jest.mock('framer-motion', () => ({
  motion: {
    div: ({ children, ...rest }: React.HTMLAttributes<HTMLDivElement>) => <div {...rest}>{children}</div>,
    button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) => <button {...rest}>{children}</button>,
    span: ({ children, ...rest }: React.HTMLAttributes<HTMLSpanElement>) => <span {...rest}>{children}</span>,
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useReducedMotion: () => false,
}))

jest.mock('@/lib/motion', () => ({
  useSteppedFrame: () => 0,
  useMotionConfig: () => ({ reduced: true, springs: { soft: {}, snappy: {}, pop: {}, page: {} } }),
  springs: { soft: {}, snappy: {}, pop: {}, page: {} },
  heartPopVariants: {},
}))

const push = jest.fn()
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: jest.fn(), back: jest.fn() }),
}))

jest.mock('@/lib/api/chat', () => ({ streamChatMessage: jest.fn() }))

jest.mock('@/lib/api/recipes', () => ({
  ensureSteps: jest.fn(() => new Promise(() => {})),
  cookRecipe: jest.fn(),
  confirmCook: jest.fn(),
  promoteRecipeDraft: jest.fn(),
}))

jest.mock('@/lib/api/feedback', () => ({
  submitFeedback: jest.fn(() => Promise.resolve(false)),
}))

const track = jest.fn()
jest.mock('@/lib/analytics/track', () => ({ track: (...a: unknown[]) => track(...a) }))

jest.mock('@/hooks/useGroceryCount', () => ({
  fetchUserId: jest.fn(() => Promise.resolve('user-1')),
}))

jest.mock('@/lib/grocery-store', () => ({
  addMissingToGroceryList: jest.fn(),
}))

import RecipeCookAlong from '@/components/cook/RecipeCookAlong'
import type { Recipe } from '@/components/recipes/RecipePage'
import type { CookProposal } from '@/types/recipes'
import { cookRecipe, confirmCook } from '@/lib/api/recipes'
import { submitFeedback } from '@/lib/api/feedback'
import { addMissingToGroceryList } from '@/lib/grocery-store'
import { getActiveCookSession, startGuidedCookSession } from '@/lib/cook-session'
import { CookingTimersProvider } from '@/lib/useCookingTimers'

const cookRecipeMock = cookRecipe as jest.Mock
const confirmCookMock = confirmCook as jest.Mock
const submitFeedbackMock = submitFeedback as jest.Mock
const addMissingMock = addMissingToGroceryList as jest.Mock

const RECIPE: Recipe = {
  id: 'r1',
  user_id: 'u1',
  title: 'Tomato Pasta',
  description: null,
  ingredients: [
    { name: 'pasta', quantity: 200, unit: 'g' },
    { name: 'canned tomatoes', quantity: 400, unit: 'g' },
    { name: 'cream', quantity: 100, unit: 'ml' },
  ],
  instructions: ['Boil the pasta.', 'Stir in the tomatoes.'],
  created_at: '2026-01-01T00:00:00Z',
} as unknown as Recipe

function match(over: Partial<CookProposal['matches'][number]>): CookProposal['matches'][number] {
  return {
    ingredient_name: 'x',
    ingredient_qty: null,
    ingredient_unit: null,
    pantry_item_id: null,
    pantry_item_name: null,
    pantry_qty_available: null,
    deduct_qty: null,
    base_unit: null,
    status: 'ready',
    shortfall: null,
    match_type: 'exact',
    substitution_note: null,
    ...over,
  }
}

const PROPOSAL: CookProposal = {
  recipe_id: 'r1',
  recipe_title: 'Tomato Pasta',
  matches: [
    match({ ingredient_name: 'pasta', pantry_item_id: 'p1', pantry_item_name: 'pasta', deduct_qty: 200, base_unit: 'g', pantry_qty_available: 500 }),
    match({
      ingredient_name: 'canned tomatoes',
      pantry_item_id: 'p2',
      pantry_item_name: 'passata',
      deduct_qty: 400,
      base_unit: 'g',
      pantry_qty_available: 700,
      status: 'substitute',
      match_type: 'substitute',
      substitution_note: 'Passata works the same here.',
    }),
    match({ ingredient_name: 'cream', status: 'missing', match_type: 'none' }),
  ],
  missing: ['cream'],
  unit_conflicts: [],
}

function renderCook(onClose = jest.fn()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const utils = render(
    <QueryClientProvider client={qc}>
      <CookingTimersProvider>
        <RecipeCookAlong recipe={RECIPE} onClose={onClose} />
      </CookingTimersProvider>
    </QueryClientProvider>,
  )
  return { ...utils, onClose }
}

async function cookThroughSteps() {
  fireEvent.click(screen.getByTestId('guided-cook-next')) // Start cooking →
  expect(screen.getByTestId('guided-cook-step-1')).toBeInTheDocument()
  fireEvent.click(screen.getByTestId('guided-cook-next'))
  expect(screen.getByTestId('guided-cook-step-2')).toBeInTheDocument()
  fireEvent.click(screen.getByTestId('guided-cook-next')) // Finish cooking
  expect(await screen.findByTestId('guided-cook-done')).toBeInTheDocument()
}

beforeEach(() => {
  jest.clearAllMocks()
  window.localStorage.clear()
  cookRecipeMock.mockResolvedValue(PROPOSAL)
  confirmCookMock.mockResolvedValue({ success: true, deductions_applied: 2, deductions_requested: 2, deductions_skipped: [] })
})

describe('RecipeCookAlong — pantry check first', () => {
  it('opens on the pantry check with have / swap / missing', async () => {
    renderCook()
    expect(screen.getByTestId('guided-cook-prep')).toHaveTextContent('pantry check')
    expect(await screen.findByTestId('cook-pantry-check-have')).toHaveTextContent('pasta')
    expect(screen.getByTestId('cook-pantry-check-swap')).toHaveTextContent('canned tomatoes → passata')
    expect(screen.getByTestId('cook-pantry-check-missing')).toHaveTextContent('cream')
    expect(screen.getByTestId('guided-cook-next')).toHaveTextContent('Start cooking')
  })

  it('puts the missing items on the grocery list in one tap', async () => {
    renderCook()
    fireEvent.click(await screen.findByTestId('cook-pantry-check-add'))
    expect(await screen.findByTestId('cook-pantry-check-added')).toHaveTextContent('Added 1')
    expect(addMissingMock).toHaveBeenCalledWith('user-1', ['cream'])
  })

  it('still lets you start when the pantry check fails', async () => {
    cookRecipeMock.mockRejectedValueOnce(new Error('AI down'))
    renderCook()
    expect(await screen.findByTestId('cook-pantry-check-error')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('guided-cook-next'))
    expect(screen.getByTestId('guided-cook-step-1')).toBeInTheDocument()
  })
})

describe('RecipeCookAlong — finish, deduct, feedback', () => {
  it('finishing deducts through the existing confirm path, then asks for feedback', async () => {
    const { onClose } = renderCook()
    await screen.findByTestId('cook-pantry-check')
    await cookThroughSteps()

    fireEvent.click(screen.getByTestId('guided-cook-deduct'))
    fireEvent.click(await screen.findByRole('button', { name: /yes, i cooked this/i }))
    await waitFor(() =>
      expect(confirmCookMock).toHaveBeenCalledWith('r1', [
        { pantry_item_id: 'p1', deduct_qty: 200, base_unit: 'g' },
        { pantry_item_id: 'p2', deduct_qty: 400, base_unit: 'g' },
      ], expect.any(String)),
    )

    // The success pause hands off to feedback, not to chat.
    expect(await screen.findByTestId('cook-feedback', {}, { timeout: 3000 })).toHaveTextContent('Pantry updated!')
    expect(push).not.toHaveBeenCalled()

    const done = screen.getByTestId('cook-feedback-submit')
    expect(done).toBeDisabled()
    fireEvent.click(screen.getByTestId('cook-feedback-up'))
    fireEvent.click(screen.getByTestId('cook-feedback-again-yes'))
    fireEvent.click(done)

    expect(submitFeedbackMock).toHaveBeenCalledWith({
      recipeId: 'r1',
      rating: 'up',
      wouldMakeAgain: true,
      deducted: true,
    })
    expect(onClose).toHaveBeenCalledWith('finished')
  })

  it('Skip on the feedback step sends nothing and still finishes', async () => {
    const { onClose } = renderCook()
    await screen.findByTestId('cook-pantry-check')
    await cookThroughSteps()
    fireEvent.click(screen.getByTestId('guided-cook-exit')) // Finish without updating pantry
    expect(await screen.findByTestId('cook-feedback')).toHaveTextContent('Nicely done!')
    fireEvent.click(screen.getByTestId('cook-feedback-skip'))
    expect(confirmCookMock).not.toHaveBeenCalled()
    expect(submitFeedbackMock).not.toHaveBeenCalled()
    expect(onClose).toHaveBeenCalledWith('finished')
  })

  it('finishing without the pantry update still sends feedback, marked not deducted', async () => {
    renderCook()
    await screen.findByTestId('cook-pantry-check')
    await cookThroughSteps()
    expect(screen.getByTestId('guided-cook-exit')).toHaveTextContent('Finish without updating pantry')
    fireEvent.click(screen.getByTestId('guided-cook-exit'))
    fireEvent.click(await screen.findByTestId('cook-feedback-down'))
    fireEvent.click(screen.getByTestId('cook-feedback-submit'))
    expect(submitFeedbackMock).toHaveBeenCalledWith({
      recipeId: 'r1',
      rating: 'down',
      wouldMakeAgain: null,
      deducted: false,
    })
    // Reaching the end counts as a finished cook, pantry update or not.
    expect(track).toHaveBeenCalledWith('cook_finished', { kind: 'recipe', target_id: 'r1' })
    expect(track).not.toHaveBeenCalledWith('cook_abandoned', expect.anything())
  })

  it('cancelling the deduction sheet returns to the done screen', async () => {
    renderCook()
    await screen.findByTestId('cook-pantry-check')
    await cookThroughSteps()
    fireEvent.click(screen.getByTestId('guided-cook-deduct'))
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    expect(screen.getByTestId('guided-cook-done')).toBeInTheDocument()
    expect(confirmCookMock).not.toHaveBeenCalled()
  })
})

describe('RecipeCookAlong — abandon', () => {
  it('the header ✕ abandons mid-cook: no deduction, no feedback, session cleared', async () => {
    startGuidedCookSession('r1')
    const { onClose } = renderCook()
    await screen.findByTestId('cook-pantry-check')
    fireEvent.click(screen.getByTestId('guided-cook-next'))
    await act(async () => {})
    expect(getActiveCookSession('r1')).not.toBeNull()
    fireEvent.click(screen.getByTestId('guided-cook-exit-header'))
    expect(onClose).toHaveBeenCalledWith('abandoned')
    expect(getActiveCookSession('r1')).toBeNull()
    expect(confirmCookMock).not.toHaveBeenCalled()
    expect(screen.queryByTestId('cook-feedback')).not.toBeInTheDocument()
    expect(track).toHaveBeenCalledWith('cook_abandoned', { kind: 'recipe', target_id: 'r1' })
    expect(track).not.toHaveBeenCalledWith('cook_finished', expect.anything())
  })
})
