/**
 * One cook path: the library's cook-along keeps going after the deduction lands.
 * Found by the verify walk: RecipeBook called `onMutate` the moment the pantry
 * was deducted, the loader swapped the book for its loading state, and the
 * cook-along vanished before the feedback step. The refresh now waits until
 * the cook-along closes.
 */
import React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

jest.mock('framer-motion', () => {
  function passthrough(Tag: string) {
    function MotionStub({ children, ...rest }: React.HTMLAttributes<HTMLElement>) {
      const { initial: _i, animate: _a, transition: _t, exit: _e, ...safe } = rest as Record<string, unknown>
      return React.createElement(Tag, safe, children)
    }
    MotionStub.displayName = `motion.${Tag}`
    return MotionStub
  }
  const motion = new Proxy({}, { get: (_target, tag: string) => passthrough(tag) })
  return {
    motion,
    AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    useAnimation: () => ({ start: jest.fn().mockResolvedValue(undefined) }),
    useReducedMotion: () => false,
  }
})

jest.mock('@/lib/motion', () => ({
  // BubblesMascot's thinking flip-book (#887) reads this; a fixed frame keeps these tests timer-free.
  useSteppedFrame: () => 0,
  useMotionConfig: () => ({ reduced: false, springs: { soft: {}, snappy: {}, pop: {}, page: {} } }),
  springs: { soft: {}, snappy: {}, pop: {}, page: {} },
  heartPopVariants: {},
}))

jest.mock('@/lib/api/chat', () => ({ streamChatMessage: jest.fn() }))
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn(), replace: jest.fn() }) }))
jest.mock('@phosphor-icons/react', () => ({
  Heart: () => <span data-testid="icon-heart" />,
  DotsThree: () => <span data-testid="icon-dots" />,
}))

const confirmCook = jest.fn()
jest.mock('@/lib/api/recipes', () => ({
  cookRecipe: jest.fn(() =>
    Promise.resolve({
      recipe_id: 'r1',
      recipe_title: 'Pasta',
      matches: [
        {
          ingredient_name: 'pasta', ingredient_qty: 200, ingredient_unit: 'g',
          pantry_item_id: 'p1', pantry_item_name: 'pasta', pantry_qty_available: 500,
          deduct_qty: 200, base_unit: 'g', status: 'ready', shortfall: null,
          match_type: 'exact', substitution_note: null,
        },
      ],
      missing: [],
      unit_conflicts: [],
    }),
  ),
  confirmCook: (...args: unknown[]) => confirmCook(...args),
  ensureSteps: jest.fn(() => new Promise(() => {})),
}))
jest.mock('@/lib/api/feedback', () => ({ submitFeedback: jest.fn(() => Promise.resolve(false)) }))

import RecipeBook from '@/components/recipes/RecipeBook'
import type { Recipe } from '@/components/recipes/RecipePage'

const RECIPE = {
  id: 'r1',
  user_id: 'u1',
  title: 'Pasta',
  description: null,
  ingredients: [{ name: 'pasta', quantity: 200, unit: 'g' }],
  instructions: ['Boil the pasta.'],
  servings: 2,
} as unknown as Recipe

function Wrapper({ children }: { children: React.ReactNode }) {
  const [client] = React.useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }))
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

beforeEach(() => {
  jest.clearAllMocks()
  window.localStorage.clear()
  window.sessionStorage.clear()
  confirmCook.mockResolvedValue({ success: true, deductions_applied: 1, deductions_requested: 1, deductions_skipped: [] })
})

it('refreshes the library only after the cook-along closes, so feedback is reached', async () => {
  const onMutate = jest.fn()
  render(<RecipeBook recipes={[RECIPE]} onMutate={onMutate} />, { wrapper: Wrapper })

  fireEvent.click(screen.getByRole('button', { name: /open recipe: pasta/i }))
  fireEvent.click(screen.getByRole('button', { name: 'Cook this recipe' }))
  await screen.findByTestId('cook-pantry-check')
  fireEvent.click(screen.getByTestId('guided-cook-next'))
  fireEvent.click(screen.getByTestId('guided-cook-next'))
  fireEvent.click(await screen.findByTestId('guided-cook-deduct'))
  fireEvent.click(await screen.findByRole('button', { name: /yes, i cooked this/i }))

  await waitFor(() => expect(confirmCook).toHaveBeenCalledTimes(1))
  expect(await screen.findByTestId('cook-feedback', {}, { timeout: 3000 })).toBeInTheDocument()
  expect(onMutate).not.toHaveBeenCalled()

  fireEvent.click(screen.getByTestId('cook-feedback-skip'))
  expect(onMutate).toHaveBeenCalledTimes(1)
  expect(screen.queryByTestId('guided-cook-flow')).not.toBeInTheDocument()
})
