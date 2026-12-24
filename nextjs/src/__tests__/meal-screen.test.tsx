/**
 * Issue #652 — component tests for the full meal screen
 * (`app/meals/[id]/page.tsx`): the timeline recomputes after a side swap and
 * after a servings change, the side-count rule (Add only at one side, Remove
 * only at two, Remove confirms first), a too-soon serve-at time, and the
 * "estimates" note on a dish that still has no structured steps.
 */
import React from 'react'
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { Meal } from '@/types/meals'
import type { Recipe } from '@/components/recipes/RecipePage'
import type { Step } from '@/types/recipes'
// Real module, real localStorage (jsdom) — mirrors how the page itself reads
// and writes cook-along session state.
import {
  startMealCookSession,
  saveMealCookProgress,
  endMealCookSession,
  getActiveMealCookSession,
} from '@/lib/meal-cook-session'
import { dishStepSignaturesForMeal } from '@/lib/meal-dishes'

// Only the "Start over dismisses timers" test below exercises `dismiss` —
// every other test in this file never records a running step with a
// `timer_id`, so `mockDismiss` stays uncalled for them regardless of this
// mock being in place file-wide.
const mockDismiss = jest.fn()
jest.mock('@/lib/useCookingTimers', () => {
  const actual = jest.requireActual('@/lib/useCookingTimers')
  return {
    ...actual,
    useCookingTimers: () => ({
      timers: [],
      start: jest.fn(),
      pause: jest.fn(),
      resume: jest.fn(),
      dismiss: mockDismiss,
      extend: jest.fn(),
    }),
  }
})

// Stable references (not a fresh `jest.fn()` per render) — issue #654's S5
// tests below assert on `push` across a render whose own `useRouter()` call
// happens well after the click that triggers it.
const pushMock = jest.fn()
const replaceMock = jest.fn()
jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'meal-1' }),
  useRouter: () => ({ push: pushMock, replace: replaceMock, refresh: jest.fn() }),
}))

const fetchMeal = jest.fn()
const updateMeal = jest.fn()
const fetchSideAlternatives = jest.fn()
const expandMealDish = jest.fn()
jest.mock('@/lib/api/meals', () => ({
  fetchMeal: (...args: unknown[]) => fetchMeal(...args),
  updateMeal: (...args: unknown[]) => updateMeal(...args),
  fetchSideAlternatives: (...args: unknown[]) => fetchSideAlternatives(...args),
  expandMealDish: (...args: unknown[]) => expandMealDish(...args),
  // Real shape (lib/api/meals.ts), not a mock stub — the page's own
  // title-fallback logic is worth exercising through these tests too.
  toNewDishRecipePayload: (
    recipe: { title?: string; instructions?: string[]; steps?: Step[] | null; servings?: number | null },
    fallbackTitle: string,
  ) => ({
    title: recipe.title ?? fallbackTitle,
    description: null,
    ingredients: [],
    instructions: recipe.instructions ?? [],
    steps: recipe.steps ?? null,
    cuisine: null,
    meal_type: null,
    dietary_tags: [],
    difficulty: null,
    prep_time_minutes: null,
    cook_time_minutes: null,
    total_time_minutes: null,
    servings: recipe.servings ?? null,
  }),
}))

const ensureSteps = jest.fn()
jest.mock('@/lib/api/recipes', () => ({
  ensureSteps: (...args: unknown[]) => ensureSteps(...args),
}))

// eslint-disable-next-line @typescript-eslint/no-require-imports
const MealDetailPage = require('@/app/meals/[id]/page').default as () => React.JSX.Element

function step(text: string): Step {
  return {
    text,
    label: text,
    ongoing_label: null,
    duration_minutes: 5,
    duration_estimated: false,
    hands_on: true,
    depends_on: [],
    exclusive: [],
  }
}

const MAIN_RECIPE: Recipe = {
  id: 'r-main',
  user_id: 'user-1',
  title: 'Lemon chicken',
  ingredients: [{ name: 'chicken thighs', quantity: 2, unit: 'lb' }],
  instructions: ['Cook the chicken'],
  steps: [step('Cook the chicken')],
  servings: 2,
}
const SIDE1_RECIPE: Recipe = {
  id: 'r-side1',
  user_id: 'user-1',
  title: 'Green salad',
  ingredients: [{ name: 'lettuce', quantity: 1, unit: 'head' }],
  instructions: ['Toss the salad'],
  steps: [step('Toss the salad')],
  servings: 2,
}
const SIDE2_RECIPE: Recipe = {
  id: 'r-side2',
  user_id: 'user-1',
  title: 'Roast potatoes',
  ingredients: [],
  instructions: ['Roast the potatoes'],
  steps: [step('Roast the potatoes')],
  servings: 2,
}

function baseMeal(overrides: Partial<Meal> = {}): Meal {
  return {
    id: 'meal-1',
    user_id: 'user-1',
    title: 'Weeknight dinner',
    description: null,
    servings: 2,
    constraints: { kitchen_limits: [], exclusive_tags: [], recipe_constraints: {} },
    is_draft: false,
    source_type: 'chat',
    last_cooked_at: null,
    times_cooked: 0,
    created_at: 't',
    updated_at: 't',
    dishes: [
      { role: 'main', position: 0, recipe: MAIN_RECIPE },
      { role: 'side', position: 1, recipe: SIDE1_RECIPE },
      { role: 'side', position: 2, recipe: SIDE2_RECIPE },
    ],
    ...overrides,
  }
}

function renderPage() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <MealDetailPage />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  jest.clearAllMocks()
  ensureSteps.mockResolvedValue({ recipe_id: 'x', steps: [], derived: false })
})

afterEach(() => {
  jest.useRealTimers()
})

describe('meal screen — timeline recomputation (issue #652)', () => {
  it('updates the timeline after swapping a side', async () => {
    const TWO_SIDES = baseMeal()
    const AFTER_SWAP = baseMeal({
      dishes: [
        TWO_SIDES.dishes[0],
        {
          role: 'side',
          position: 1,
          recipe: { ...SIDE1_RECIPE, id: 'r-new', title: 'Charred broccolini', instructions: ['Char it'], steps: [step('Char it')] },
        },
        TWO_SIDES.dishes[2],
      ],
    })
    fetchMeal.mockResolvedValueOnce(TWO_SIDES)
    fetchMeal.mockResolvedValueOnce(AFTER_SWAP)
    fetchSideAlternatives.mockResolvedValue([
      { role: 'side', name: 'Charred broccolini', blurb: 'Smoky.', key_ingredients: ['broccolini'], est_total_minutes: 10, est_hands_on_minutes: 5 },
    ])
    expandMealDish.mockResolvedValue({
      proposal_type: 'meal_dish',
      role: 'side',
      position: 1,
      recipe: { title: 'Charred broccolini', instructions: ['Char it'], steps: [step('Char it')], servings: 2 },
    })
    updateMeal.mockResolvedValue(AFTER_SWAP)

    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })

    fireEvent.click(screen.getAllByRole('button', { name: 'Swap' })[0])
    await screen.findByTestId('side-alternatives-row')
    // The alternative cards are `role="listitem"` (SideAlternativesRow: "a
    // horizontal scroll of three mini cards" — `role="list"` of `role=
    // "listitem"` buttons), not `role="button"`.
    const pick = await screen.findByRole('listitem', { name: 'Pick Charred broccolini' })
    fireEvent.click(pick)

    await waitFor(() =>
      expect(updateMeal).toHaveBeenCalledWith('meal-1', {
        replace_dish: {
          position: 1,
          recipe: expect.objectContaining({ title: 'Charred broccolini' }),
          expected_recipe_id: 'r-side1',
        },
      }),
    )

    await waitFor(() => expect(screen.queryByText('Green salad')).not.toBeInTheDocument())
    expect(screen.getAllByText('Charred broccolini').length).toBeGreaterThan(0)
  })

  it('recomputes without going stale after a servings change', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    updateMeal.mockResolvedValue(baseMeal({ servings: 3 }))

    renderPage()
    await screen.findByText(/Timeline —/)
    const before = screen.getByText(/Timeline —/).textContent

    fireEvent.click(screen.getByRole('button', { name: 'Increase servings' }))

    await waitFor(() => expect(updateMeal).toHaveBeenCalledWith('meal-1', { servings: 3 }))
    // Same dishes/steps, so the same total — proving the table re-rendered
    // from the fresh query data rather than freezing on the first render.
    await waitFor(() => expect(screen.getByText(/Timeline —/).textContent).toBe(before))
  })
})

describe('meal screen — side-count rule (issue #652)', () => {
  it('shows Remove (not Add) when the meal has two sides, and Remove asks for confirmation', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })

    expect(screen.queryByRole('button', { name: '+ Add a side' })).not.toBeInTheDocument()
    const removeButtons = screen.getAllByRole('button', { name: 'Remove' })
    expect(removeButtons.length).toBe(2)

    fireEvent.click(removeButtons[0])
    expect(screen.getByRole('alertdialog')).toHaveTextContent('Remove this side?')
    expect(updateMeal).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('confirming Remove calls the remove_side op and refetches', async () => {
    const TWO_SIDES = baseMeal()
    const ONE_SIDE = baseMeal({ dishes: [TWO_SIDES.dishes[0], TWO_SIDES.dishes[1]] })
    fetchMeal.mockResolvedValueOnce(TWO_SIDES)
    fetchMeal.mockResolvedValueOnce(ONE_SIDE)
    updateMeal.mockResolvedValue(ONE_SIDE)

    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })

    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[1])
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' }))

    await waitFor(() =>
      expect(updateMeal).toHaveBeenCalledWith('meal-1', {
        remove_side: { position: 2, expected_recipe_id: 'r-side2' },
      }),
    )
    await waitFor(() => expect(screen.queryByText('Roast potatoes')).not.toBeInTheDocument())
  })

  it('shows Add (not Remove) when the meal has only one side', async () => {
    fetchMeal.mockResolvedValue(baseMeal({ dishes: [baseMeal().dishes[0], baseMeal().dishes[1]] }))
    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })

    expect(screen.queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '+ Add a side' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Swap' })).toBeInTheDocument()
  })

  it('offers Add on a main with no side (issue #758), and nothing to Swap or Remove', async () => {
    fetchMeal.mockResolvedValue(baseMeal({ dishes: [baseMeal().dishes[0]] }))
    renderPage()
    expect(await screen.findByRole('button', { name: '+ Add a side' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Remove' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Swap' })).not.toBeInTheDocument()
  })
})

describe('meal screen — serve-at (issue #652)', () => {
  it('shows the too-late message and an "Use <earliest>" button for a serve-at time that has already passed', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-09-29T18:00:00'))
    fetchMeal.mockResolvedValue(baseMeal())

    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })

    fireEvent.click(screen.getByRole('radio', { name: 'Serve at' }))
    // Same-day, later than now, but sooner than the meal's total (15 min) —
    // a time *earlier* than now would now roll over to tomorrow instead
    // (issue #652 review, serve-at past midnight), so this test needs a
    // same-day too-soon time instead.
    fireEvent.change(screen.getByLabelText('Serve at time'), { target: { value: '18:05' } })

    expect(await screen.findByTestId('serve-at-too-late')).toHaveTextContent("That's too soon")
    expect(screen.getByRole('button', { name: /^Use / })).toBeInTheDocument()
  })
})

describe('meal screen — concurrent dish ops (issue #652 review)', () => {
  it('an open remove confirm is locked once a swap starts on the other side (PR #660 review)', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    fetchSideAlternatives.mockResolvedValue([
      { role: 'side', name: 'Charred broccolini', blurb: 'Smoky.', key_ingredients: ['broccolini'],
        est_total_minutes: 10, est_hands_on_minutes: 5 },
    ])
    expandMealDish.mockReturnValue(new Promise(() => {}))

    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })

    // Open the remove confirm on the second side, then start a swap on the first.
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[1])
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(screen.getAllByRole('button', { name: 'Swap' })[0])
    fireEvent.click(await screen.findByRole('listitem', { name: 'Pick Charred broccolini' }))

    const confirm = within(dialog).getByRole('button', { name: 'Remove' })
    await waitFor(() => expect(confirm).toBeDisabled())
    fireEvent.click(confirm)
    expect(updateMeal).not.toHaveBeenCalled()
  })

  it('locks Swap, Remove and Add on every dish, and no-ops the row Cancel, while a pick is persisting', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    fetchSideAlternatives.mockResolvedValue([
      {
        role: 'side',
        name: 'Charred broccolini',
        blurb: 'Smoky.',
        key_ingredients: ['broccolini'],
        est_total_minutes: 10,
        est_hands_on_minutes: 5,
      },
    ])
    let resolveExpand: (value: unknown) => void = () => {}
    expandMealDish.mockReturnValue(
      new Promise((resolve) => {
        resolveExpand = resolve
      }),
    )

    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })

    fireEvent.click(screen.getAllByRole('button', { name: 'Swap' })[0])
    const pick = await screen.findByRole('listitem', { name: 'Pick Charred broccolini' })
    fireEvent.click(pick)

    // Mid-expand: every dish's Swap/Remove is locked (there are two of each —
    // one per side), not just the row the pick came from.
    await waitFor(() => {
      for (const btn of screen.getAllByRole('button', { name: 'Swap' })) expect(btn).toBeDisabled()
    })
    for (const btn of screen.getAllByRole('button', { name: 'Remove' })) expect(btn).toBeDisabled()

    // The row's own Cancel can't abort a mutation already in flight — it
    // no-ops rather than abandoning it, so the row stays put.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel choosing an alternative' }))
    expect(screen.getByTestId('side-alternatives-row')).toBeInTheDocument()

    updateMeal.mockResolvedValue(baseMeal())
    resolveExpand({
      proposal_type: 'meal_dish',
      role: 'side',
      position: 1,
      recipe: {
        title: 'Charred broccolini',
        instructions: ['Char it'],
        steps: [step('Char it')],
        servings: 2,
      },
    })

    await waitFor(() => expect(updateMeal).toHaveBeenCalled())
    await waitFor(() => expect(screen.queryByTestId('side-alternatives-row')).not.toBeInTheDocument())
    for (const btn of screen.getAllByRole('button', { name: 'Swap' })) expect(btn).not.toBeDisabled()
  })
})

describe('meal screen — remove via mutation (issue #652 review)', () => {
  it('shows a pending state while removing, then surfaces the server error instead of an unhandled rejection', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    let rejectRemove: (err: unknown) => void = () => {}
    updateMeal.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectRemove = reject
      }),
    )

    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })

    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[1])
    const dialog = screen.getByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove' }))

    expect(await within(dialog).findByRole('button', { name: 'Removing…' })).toBeDisabled()
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled()

    rejectRemove(new Error('That side changed since you loaded this meal.'))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'That side changed since you loaded this meal.',
    )
    // The dialog stays open with the error surfaced — nothing unhandled, and
    // the meal (both sides) is still on screen.
    expect(screen.getByRole('alertdialog')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Roast potatoes', level: 3 })).toBeInTheDocument()
  })
})

describe('meal screen — missing-steps upgrade refetch (issue #652 review)', () => {
  function mealMissingSideSteps(): Meal {
    const m = baseMeal()
    return baseMeal({
      dishes: [m.dishes[0], m.dishes[1], { role: 'side', position: 2, recipe: { ...SIDE2_RECIPE, steps: null } }],
    })
  }

  it('invalidates and refetches the meal after ensureSteps derives new steps', async () => {
    fetchMeal.mockResolvedValueOnce(mealMissingSideSteps())
    fetchMeal.mockResolvedValueOnce(baseMeal())
    ensureSteps.mockResolvedValue({ recipe_id: 'r-side2', steps: [step('Roast the potatoes')], derived: true })

    renderPage()
    await screen.findByRole('heading', { name: 'Roast potatoes', level: 3 })

    await waitFor(() => expect(ensureSteps).toHaveBeenCalledWith('r-side2'))
    await waitFor(() => expect(fetchMeal).toHaveBeenCalledTimes(2))

    const potatoesCard = await screen.findByRole('region', { name: 'Roast potatoes — Side' })
    await waitFor(() =>
      expect(within(potatoesCard).queryByTestId('meal-dish-steps-estimated')).not.toBeInTheDocument(),
    )
  })

  it('still refetches under React 18 StrictMode double-invoke', async () => {
    fetchMeal.mockResolvedValue(mealMissingSideSteps())
    ensureSteps.mockResolvedValue({ recipe_id: 'r-side2', steps: [step('Roast the potatoes')], derived: true })

    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <React.StrictMode>
        <QueryClientProvider client={client}>
          <MealDetailPage />
        </QueryClientProvider>
      </React.StrictMode>,
    )

    await screen.findByRole('heading', { name: 'Roast potatoes', level: 3 })
    await waitFor(() => expect(ensureSteps).toHaveBeenCalledWith('r-side2'))
    // StrictMode's synthetic mount → effect → cleanup → effect again runs the
    // cleanup before `ensureSteps` ever resolves — a `cancelled` gate on the
    // invalidation would have swallowed it. `attemptedStepsRef` (a ref, not
    // reset by the double-invoke) is what actually stops a second call.
    await waitFor(() => expect(fetchMeal.mock.calls.length).toBeGreaterThanOrEqual(2))
  })
})

describe('meal screen — serve-at past midnight (issue #652 review)', () => {
  it('rolls "Use <earliest>" over to tomorrow and clears the too-late state', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-09-29T23:00:00'))
    const longStep = step('Slow roast it')
    longStep.duration_minutes = 60
    const LONG_MAIN: Recipe = {
      id: 'r-main-long',
      user_id: 'user-1',
      title: 'Slow roast',
      ingredients: [],
      instructions: ['Slow roast it'],
      steps: [longStep],
      servings: 2,
    }
    fetchMeal.mockResolvedValue(baseMeal({ dishes: [{ role: 'main', position: 0, recipe: LONG_MAIN }] }))

    renderPage()
    await screen.findByRole('heading', { name: 'Slow roast', level: 3 })

    fireEvent.click(screen.getByRole('radio', { name: 'Serve at' }))
    fireEvent.change(screen.getByLabelText('Serve at time'), { target: { value: '23:10' } })

    expect(await screen.findByTestId('serve-at-too-late')).toHaveTextContent("That's too soon")
    const useButton = screen.getByRole('button', { name: /^Use / })
    expect(useButton).toHaveTextContent('12:00 AM')

    fireEvent.click(useButton)

    await waitFor(() => expect(screen.queryByTestId('serve-at-too-late')).not.toBeInTheDocument())
  })
})

describe('meal screen — retry after a failed pick (issue #652 review, nit)', () => {
  it('retries the picked card rather than re-fetching alternatives', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    fetchSideAlternatives.mockResolvedValue([
      {
        role: 'side',
        name: 'Charred broccolini',
        blurb: 'Smoky.',
        key_ingredients: ['broccolini'],
        est_total_minutes: 10,
        est_hands_on_minutes: 5,
      },
    ])
    expandMealDish.mockRejectedValueOnce(new Error('AI service unavailable'))
    expandMealDish.mockResolvedValueOnce({
      proposal_type: 'meal_dish',
      role: 'side',
      position: 1,
      recipe: {
        title: 'Charred broccolini',
        instructions: ['Char it'],
        steps: [step('Char it')],
        servings: 2,
      },
    })
    updateMeal.mockResolvedValue(baseMeal())

    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })

    fireEvent.click(screen.getAllByRole('button', { name: 'Swap' })[0])
    const pick = await screen.findByRole('listitem', { name: 'Pick Charred broccolini' })
    fireEvent.click(pick)

    expect(await screen.findByRole('alert')).toHaveTextContent('AI service unavailable')
    expect(fetchSideAlternatives).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    await waitFor(() => expect(updateMeal).toHaveBeenCalled())
    // Still just the one alternatives fetch — Retry re-attempted the picked
    // card (a second expand-dish call), not a fresh alternatives list.
    expect(fetchSideAlternatives).toHaveBeenCalledTimes(1)
    expect(expandMealDish).toHaveBeenCalledTimes(2)
  })
})

describe('meal screen — degraded dish note (issue #652)', () => {
  it('shows the estimates note on a dish that still has no structured steps', async () => {
    const meal = baseMeal({
      dishes: [
        baseMeal().dishes[0],
        baseMeal().dishes[1],
        { role: 'side', position: 2, recipe: { ...SIDE2_RECIPE, steps: null } },
      ],
    })
    fetchMeal.mockResolvedValue(meal)
    ensureSteps.mockRejectedValue(new Error('AI service unavailable'))

    renderPage()
    await screen.findByRole('heading', { name: 'Roast potatoes', level: 3 })

    await waitFor(() => expect(ensureSteps).toHaveBeenCalledWith('r-side2'))

    const potatoesCard = screen.getByRole('region', { name: 'Roast potatoes — Side' })
    expect(within(potatoesCard).getByTestId('meal-dish-steps-estimated')).toHaveTextContent(
      'Times for this dish are estimates.',
    )

    // The other dishes already had steps — no note on those.
    const saladCard = screen.getByRole('region', { name: 'Green salad — Side' })
    expect(within(saladCard).queryByTestId('meal-dish-steps-estimated')).not.toBeInTheDocument()
  })
})

describe('meal screen — cook-along entry (issue #653)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('shows Start cooking with no active session; starting one persists it (no redirect)', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })

    expect(screen.queryByTestId('meal-cook-resume-banner')).not.toBeInTheDocument()
    expect(screen.queryByTestId('meal-cook-stale-banner')).not.toBeInTheDocument()
    const startButton = screen.getByRole('button', { name: /Start cooking/ })

    fireEvent.click(startButton)
    expect(getActiveMealCookSession('meal-1')).not.toBeNull()
  })

  it('shows a Resume banner (not a redirect) for a non-stale active session', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    startMealCookSession(
      'meal-1',
      ['r-main', 'r-side1', 'r-side2'],
      Date.now(),
      dishStepSignaturesForMeal(baseMeal()),
    )

    renderPage()
    await screen.findByTestId('meal-cook-resume-banner')
    expect(screen.queryByRole('button', { name: /Start cooking/ })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Resume' }))
    // Resuming doesn't clear or restart the session — it's still there for the cook route to pick up.
    expect(getActiveMealCookSession('meal-1')).not.toBeNull()
  })

  it('Stop on the Resume banner abandons the cook: session ended, Start cooking back (one cook path)', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    startMealCookSession(
      'meal-1',
      ['r-main', 'r-side1', 'r-side2'],
      Date.now(),
      dishStepSignaturesForMeal(baseMeal()),
    )

    renderPage()
    await screen.findByTestId('meal-cook-resume-banner')
    fireEvent.click(screen.getByTestId('meal-cook-resume-stop'))

    expect(getActiveMealCookSession('meal-1')).toBeNull()
    await waitFor(() => expect(screen.queryByTestId('meal-cook-resume-banner')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: /Start cooking/ })).toBeInTheDocument()
  })

  it('an ended session cannot be resumed — Start cooking shows again, not the banner', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    startMealCookSession(
      'meal-1',
      ['r-main', 'r-side1', 'r-side2'],
      Date.now(),
      dishStepSignaturesForMeal(baseMeal()),
    )
    endMealCookSession('meal-1')

    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })
    expect(screen.queryByTestId('meal-cook-resume-banner')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Start cooking/ })).toBeInTheDocument()
  })

  it('shows the stale notice, not Resume, once the meal changed dish ids since the session started', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    startMealCookSession('meal-1', ['some-other-recipe'], Date.now(), ['1:x'])

    renderPage()
    await screen.findByTestId('meal-cook-stale-banner')
    expect(screen.queryByTestId('meal-cook-resume-banner')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Start over' }))
    // Starting over replaces the stale session with a fresh one for the current dishes.
    expect(getActiveMealCookSession('meal-1')?.dish_ids).toEqual(['r-main', 'r-side1', 'r-side2'])
  })

  it('Start over dismisses the stale session\'s running dock timers before clearing it', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    const stale = startMealCookSession('meal-1', ['some-other-recipe'], Date.now(), ['1:x'])
    saveMealCookProgress({
      ...stale,
      steps: {
        'some-other-recipe:0': {
          status: 'running',
          started_at_minutes: 0,
          extra_minutes: 0,
          timer_id: 'timer-42',
        },
      },
    })

    renderPage()
    await screen.findByTestId('meal-cook-stale-banner')

    fireEvent.click(screen.getByRole('button', { name: 'Start over' }))

    expect(mockDismiss).toHaveBeenCalledWith('timer-42')
    expect(getActiveMealCookSession('meal-1')?.dish_ids).toEqual(['r-main', 'r-side1', 'r-side2'])
  })

  it('Start cooking stays disabled until the ensureSteps-triggered refetch has actually landed (review round 1, S4)', async () => {
    const m = baseMeal()
    const missingSteps = baseMeal({
      dishes: [m.dishes[0], m.dishes[1], { role: 'side', position: 2, recipe: { ...SIDE2_RECIPE, steps: null } }],
    })
    let resolveRefetch!: (v: Meal) => void
    fetchMeal.mockResolvedValueOnce(missingSteps)
    fetchMeal.mockImplementationOnce(() => new Promise<Meal>((resolve) => { resolveRefetch = resolve }))
    let resolveEnsure!: (v: { recipe_id: string; steps: Step[]; derived: boolean }) => void
    ensureSteps.mockReturnValue(
      new Promise((resolve) => {
        resolveEnsure = resolve
      }),
    )

    renderPage()
    await screen.findByRole('heading', { name: 'Roast potatoes', level: 3 })
    await waitFor(() => expect(ensureSteps).toHaveBeenCalledWith('r-side2'))

    const startButton = () => screen.getByRole('button', { name: /Start cooking/ })
    expect(startButton()).toBeDisabled()

    // ensureSteps resolves with a derived step, which kicks off a refetch —
    // Start cooking must stay disabled through that refetch too, not just
    // while ensureSteps itself was in flight.
    await act(async () => {
      resolveEnsure({ recipe_id: 'r-side2', steps: [step('Roast the potatoes')], derived: true })
    })
    expect(startButton()).toBeDisabled()

    await act(async () => {
      resolveRefetch(baseMeal())
    })
    await waitFor(() => expect(startButton()).not.toBeDisabled())
  })
})

describe('meal screen — finish banner (issue #654 §5)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('a finished session shows the finish banner (Update pantry), not Resume', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    const session = startMealCookSession(
      'meal-1',
      ['r-main', 'r-side1', 'r-side2'],
      Date.now(),
      dishStepSignaturesForMeal(baseMeal()),
    )
    saveMealCookProgress({
      ...session,
      steps: {
        'r-main:0': { status: 'done', started_at_minutes: 0, extra_minutes: 0 },
        'r-side1:0': { status: 'done', started_at_minutes: 0, extra_minutes: 0 },
        'r-side2:0': { status: 'skipped', started_at_minutes: 0, extra_minutes: 0 },
      },
    })

    renderPage()
    await screen.findByTestId('meal-cook-finish-banner')
    expect(screen.queryByTestId('meal-cook-resume-banner')).not.toBeInTheDocument()
    expect(screen.getByTestId('meal-cook-finish-banner')).toHaveTextContent("Dinner's done")
    expect(screen.getByRole('button', { name: 'Update pantry' })).toBeInTheDocument()
  })

  it('Skip ends the session and brings back Start cooking', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    const session = startMealCookSession(
      'meal-1',
      ['r-main', 'r-side1', 'r-side2'],
      Date.now(),
      dishStepSignaturesForMeal(baseMeal()),
    )
    saveMealCookProgress({
      ...session,
      steps: {
        'r-main:0': { status: 'done', started_at_minutes: 0, extra_minutes: 0 },
        'r-side1:0': { status: 'done', started_at_minutes: 0, extra_minutes: 0 },
        'r-side2:0': { status: 'done', started_at_minutes: 0, extra_minutes: 0 },
      },
    })

    renderPage()
    await screen.findByTestId('meal-cook-finish-banner')

    fireEvent.click(screen.getByRole('button', { name: 'Skip' }))

    await waitFor(() => expect(screen.queryByTestId('meal-cook-finish-banner')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: /Start cooking/ })).toBeInTheDocument()
    expect(getActiveMealCookSession('meal-1')).toBeNull()
  })

  it('stale wins over finished, and the stale notice explains the pantry was not updated', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    // Same dish ids as the current meal (so the step keys still line up and
    // every one can be recorded done), but a mismatched step-signature list —
    // stale on its own terms, entirely independent of whether every step is
    // done or skipped.
    const session = startMealCookSession('meal-1', ['r-main', 'r-side1', 'r-side2'], Date.now(), [
      'stale-signature',
    ])
    saveMealCookProgress({
      ...session,
      steps: {
        'r-main:0': { status: 'done', started_at_minutes: 0, extra_minutes: 0 },
        'r-side1:0': { status: 'done', started_at_minutes: 0, extra_minutes: 0 },
        'r-side2:0': { status: 'done', started_at_minutes: 0, extra_minutes: 0 },
      },
    })

    renderPage()
    await screen.findByTestId('meal-cook-stale-banner')
    expect(screen.queryByTestId('meal-cook-finish-banner')).not.toBeInTheDocument()
    expect(screen.getByTestId('meal-cook-stale-banner')).toHaveTextContent(/wasn.t updated for that cook/i)
  })
})

describe('meal screen — another meal\'s cook (S5, issue #654 §5)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  it('shows an inline confirm on Start cooking when a DIFFERENT meal has the active cook', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    startMealCookSession('meal-2', ['r-other'], Date.now(), ['1:x'])

    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })
    expect(screen.queryByTestId('meal-cook-other-session-confirm')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Start cooking/ }))

    expect(screen.getByTestId('meal-cook-other-session-confirm')).toBeInTheDocument()
    // Nothing started for THIS meal yet — only the inline confirm shows.
    expect(getActiveMealCookSession('meal-1')).toBeNull()
  })

  it('Start anyway dismisses the other meal\'s running dock timer, then starts + navigates into this one', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    const other = startMealCookSession('meal-2', ['r-other'], Date.now(), ['1:x'])
    // A running step with a linked dock timer — starting a new session always
    // overwrites storage regardless of whether the timer was actually
    // dismissed, so without this the test can't distinguish "dismissed" from
    // "never even tried" (review S3).
    saveMealCookProgress({
      ...other,
      steps: {
        'r-other:0': {
          status: 'running',
          started_at_minutes: 0,
          extra_minutes: 0,
          timer_id: 'timer-other-1',
        },
      },
    })

    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })
    fireEvent.click(screen.getByRole('button', { name: /Start cooking/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Start anyway' }))

    expect(mockDismiss).toHaveBeenCalledWith('timer-other-1')
    expect(getActiveMealCookSession('meal-2')).toBeNull()
    expect(getActiveMealCookSession('meal-1')).not.toBeNull()
    expect(pushMock).toHaveBeenCalledWith('/meals/meal-1/cook')
  })

  it('Go to that meal navigates to the other meal and starts nothing', async () => {
    fetchMeal.mockResolvedValue(baseMeal())
    startMealCookSession('meal-2', ['r-other'], Date.now(), ['1:x'])

    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })
    fireEvent.click(screen.getByRole('button', { name: /Start cooking/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Go to that meal' }))

    expect(pushMock).toHaveBeenCalledWith('/meals/meal-2')
    expect(getActiveMealCookSession('meal-1')).toBeNull()
    expect(getActiveMealCookSession('meal-2')).not.toBeNull()
  })
})

describe('meal screen — add a side waiting states (issue #887)', () => {
  const ALTS = ['Charred broccolini', 'Garlic green beans', 'Roasted carrots'].map((name) => ({
    role: 'side',
    name,
    blurb: 'Quick.',
    key_ingredients: [name],
    est_total_minutes: 10,
    est_hands_on_minutes: 5,
  }))

  function oneSideMeal(): Meal {
    const m = baseMeal()
    return baseMeal({ dishes: [m.dishes[0], m.dishes[1]] })
  }

  it('shows skeleton alternatives while they load, then the real ones, with one request each', async () => {
    fetchMeal.mockResolvedValue(oneSideMeal())
    let resolveAlts: (v: unknown) => void = () => {}
    fetchSideAlternatives.mockReturnValue(new Promise((resolve) => { resolveAlts = resolve }))

    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })
    fireEvent.click(screen.getByRole('button', { name: '+ Add a side' }))

    expect(await screen.findAllByTestId('side-alternative-skeleton')).toHaveLength(3)
    expect(screen.getByRole('status')).toHaveTextContent('Bubbly is thinking of sides…')
    expect(fetchSideAlternatives).toHaveBeenCalledTimes(1)
    expect(expandMealDish).not.toHaveBeenCalled()

    await act(async () => {
      resolveAlts(ALTS)
    })
    expect(await screen.findAllByRole('listitem', { name: /^Pick / })).toHaveLength(3)
    expect(screen.queryByTestId('side-alternative-skeleton')).not.toBeInTheDocument()
    // Landing the alternatives made no further AI call and no write.
    expect(fetchSideAlternatives).toHaveBeenCalledTimes(1)
    expect(expandMealDish).not.toHaveBeenCalled()
    expect(updateMeal).not.toHaveBeenCalled()
  })

  it('the picked card works (others dim) while it expands, using exactly the existing two calls', async () => {
    fetchMeal.mockResolvedValue(oneSideMeal())
    fetchSideAlternatives.mockResolvedValue(ALTS)
    let resolveExpand: (v: unknown) => void = () => {}
    expandMealDish.mockReturnValue(new Promise((resolve) => { resolveExpand = resolve }))
    updateMeal.mockResolvedValue(baseMeal())

    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })
    fireEvent.click(screen.getByRole('button', { name: '+ Add a side' }))
    fireEvent.click(await screen.findByRole('listitem', { name: 'Pick Garlic green beans' }))

    const picked = await screen.findByRole('listitem', { name: /Building Garlic green beans/ })
    expect(within(picked).getByTestId('side-working')).toBeInTheDocument()
    for (const name of ['Pick Charred broccolini', 'Pick Roasted carrots']) {
      expect(screen.getByRole('listitem', { name })).toBeDisabled()
    }

    await act(async () => {
      resolveExpand({
        proposal_type: 'meal_dish',
        role: 'side',
        position: 2,
        recipe: { title: 'Garlic green beans', instructions: ['Sauté'], steps: [step('Sauté')], servings: 2 },
      })
    })
    await waitFor(() => expect(updateMeal).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByTestId('side-alternatives-row')).not.toBeInTheDocument())

    expect(fetchSideAlternatives).toHaveBeenCalledTimes(1)
    expect(expandMealDish).toHaveBeenCalledTimes(1)
  })
})

describe('meal screen — a dish built while allergies could not be checked (issue #968)', () => {
  const NOTE = "I couldn't check your saved allergies when I made this, so check the ingredients before you eat."

  async function swapSide(flags: { allergies_unchecked?: true; diet_unchecked?: true }) {
    const before = baseMeal()
    const after = baseMeal({
      dishes: [
        before.dishes[0],
        { role: 'side', position: 1, recipe: { ...SIDE1_RECIPE, id: 'r-new', title: 'Charred broccolini' } },
        before.dishes[2],
      ],
    })
    fetchMeal.mockResolvedValueOnce(before)
    fetchMeal.mockResolvedValue(after)
    fetchSideAlternatives.mockResolvedValue([
      { role: 'side', name: 'Charred broccolini', blurb: '', key_ingredients: [], est_total_minutes: 10, est_hands_on_minutes: 5 },
    ])
    expandMealDish.mockResolvedValue({
      proposal_type: 'meal_dish',
      role: 'side',
      position: 1,
      recipe: { title: 'Charred broccolini', ...flags },
    })
    updateMeal.mockResolvedValue(after)

    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })
    fireEvent.click(screen.getAllByRole('button', { name: 'Swap' })[0])
    fireEvent.click(await screen.findByRole('listitem', { name: 'Pick Charred broccolini' }))
    await screen.findByRole('heading', { name: 'Charred broccolini', level: 3 })
  }

  it('shows the note on that dish', async () => {
    await swapSide({ allergies_unchecked: true })
    expect(screen.getAllByText(NOTE)).toHaveLength(1)
    expect(JSON.stringify(updateMeal.mock.calls)).not.toContain('allergies_unchecked')
  })

  it('names the diet when only that could not be read (#976)', async () => {
    await swapSide({ diet_unchecked: true })
    expect(screen.getAllByText(NOTE.replace('allergies', 'diet'))).toHaveLength(1)
  })

  it('shows it for a dish whose saved recipe says so, after a reload (#976)', async () => {
    const meal = baseMeal()
    const side = meal.dishes[1]
    fetchMeal.mockResolvedValue({
      ...meal,
      dishes: [meal.dishes[0], { ...side, recipe: { ...side.recipe, allergies_unchecked: true } }, meal.dishes[2]],
    })
    renderPage()
    await screen.findByRole('heading', { name: 'Green salad', level: 3 })
    expect(screen.getAllByText(NOTE)).toHaveLength(1)
  })

  it('shows none when they were checked', async () => {
    await swapSide({})
    expect(screen.queryByText(/couldn't check/)).not.toBeInTheDocument()
  })
})
