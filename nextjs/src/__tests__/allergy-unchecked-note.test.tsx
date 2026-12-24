/**
 * Issue #968: a suggestion made while the saved allergies couldn't be read says
 * so on its card, live and after a reload, and never otherwise. Issue #976: the
 * same for the saved diet, in one sentence that names only what is missing.
 */
import React, { type ComponentProps } from 'react'
import { render, renderHook, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import MessageRenderer from '@/components/ask/MessageRenderer'
import AnswerCard from '@/components/kitchen/AnswerCard'
import SideAlternativesRow from '@/components/meal/SideAlternativesRow'
import RecipeRefinementModal from '@/components/recipes/RecipeRefinementModal'
import { buildRestoredThread } from '@/lib/chat-restore'
import { fetchSideAlternatives, toNewDishRecipePayload } from '@/lib/api/meals'
import { useSuggestions } from '@/lib/api/suggestions'
import { buildCreateMealPayload, fixedMainPayload } from '@/lib/meal-chat-helpers'
import { normalizeConstraints } from '@/lib/meal-helpers'
import type { ConversationHistoryTurn, MealProposal } from '@/types/chat'

jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}))
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => undefined }))
jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), refresh: jest.fn() }),
}))

const NOTE = "I couldn't check your saved allergies just now, so check the ingredients before you eat."
const DIET_NOTE = "I couldn't check your saved diet just now, so check the ingredients before you eat."
const BOTH_NOTE = "I couldn't check your saved allergies or diet just now, so check the ingredients before you eat."
const notes = () => screen.queryAllByText(NOTE)
const flag = (on: boolean) => (on ? { allergies_unchecked: true } : {})
/** `turn` (built unflagged) with the diet's flag, and the allergies' too when `both`. */
function withDiet<T extends object>(source: T, both: boolean): T {
  return { ...source, diet_unchecked: true, ...flag(both) }
}

const fetchMock = jest.fn()
beforeEach(() => {
  global.fetch = fetchMock as unknown as typeof fetch
})
afterEach(() => jest.clearAllMocks())
const answer = (body: unknown) => ({ ok: true, status: 200, json: async () => body })

const option = (id: string) => ({
  option_id: id,
  title: `Dinner ${id}`,
  blurb: '',
  dishes: [{ role: 'main', name: `Main ${id}`, key_ingredients: [], est_total_minutes: null, est_hands_on_minutes: null }],
  est_total_minutes: null,
  est_hands_on_minutes: null,
  coverage: null,
  rescues: [],
})
const constraints = { kitchen_limits: [], exclusive_tags: [], recipe_constraints: {} }

const TURNS: Record<string, (on: boolean) => Partial<ConversationHistoryTurn> & { intent: string }> = {
  'recipe card': (on) => ({
    intent: 'recipe_card',
    proposal: { recipe: { title: 'Rice Bowl', ...flag(on) } } as ConversationHistoryTurn['proposal'],
  }),
  'meal options (once for the set)': (on) => ({
    intent: 'meal_plan',
    proposal: {
      proposal_type: 'meal_options',
      options: [option('a'), option('b'), option('c')],
      servings: 2,
      constraints,
      ...flag(on),
    } as unknown as ConversationHistoryTurn['proposal'],
  }),
  'meal proposal': (on) => ({
    intent: 'meal_plan',
    proposal: {
      proposal_type: 'meal',
      title: 'Dinner',
      servings: 2,
      constraints,
      dishes: [{ role: 'main', position: 0, recipe: { title: 'Rice Bowl' } }],
      missing_ingredients: [],
      ...flag(on),
    } as unknown as ConversationHistoryTurn['proposal'],
  }),
  'brainstorm ideas': (on) => ({
    intent: 'recipe_brainstorm',
    metadata: { brainstorm_ideas: ['Rice Bowl', 'Fried Rice'], allergies_unchecked: on },
  }),
}

/** The thread as a reload draws it, from the persisted turn. */
function renderRestored(turn: Partial<ConversationHistoryTurn>) {
  const { messages } = buildRestoredThread(
    [{ role: 'assistant', content: 'Here you go', created_at: '2026-12-23T12:00:00Z', ...turn } as ConversationHistoryTurn],
    'conv-968',
  )
  const props = new Proxy(
    { message: messages[0], isLastAssistant: true, isLastSettledAssistant: true, isStreaming: false },
    {
      get: (target, key) =>
        key in target ? target[key as keyof typeof target] : String(key).startsWith('on') ? jest.fn() : undefined,
      ownKeys: (target) => [
        ...Reflect.ownKeys(target),
        'onPickIdea',
        'onPickMealOption',
        'onSave',
        'onOpenMeal',
        'onSaveMeal',
        'onChipTap',
        'onChipAction',
      ],
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
    },
  ) as unknown as ComponentProps<typeof MessageRenderer>
  render(<MessageRenderer {...props} />)
}

describe.each(Object.keys(TURNS))('%s after a reload', (name) => {
  it('shows the note once when the saved allergies were not checked', () => {
    renderRestored(TURNS[name](true))
    expect(notes()).toHaveLength(1)
  })

  it('shows no note otherwise', () => {
    renderRestored(TURNS[name](false))
    expect(screen.queryByText(/couldn't check/)).not.toBeInTheDocument()
  })

  it.each([
    ['only the diet', false, DIET_NOTE],
    ['both', true, BOTH_NOTE],
  ])('names %s, in one sentence (#976)', (_, both, sentence) => {
    const turn = TURNS[name](false)
    const proposal = turn.proposal as { recipe?: object } | undefined
    renderRestored(
      turn.metadata
        ? { ...turn, metadata: withDiet(turn.metadata, both) }
        : proposal?.recipe
          ? { ...turn, proposal: { recipe: withDiet(proposal.recipe, both) } as typeof turn.proposal }
          : { ...turn, proposal: withDiet(turn.proposal as object, both) as typeof turn.proposal },
    )
    expect(screen.getAllByText(/couldn't check/)).toHaveLength(1)
    expect(screen.getByText(sentence)).toBeInTheDocument()
  })
})

describe('side alternatives', () => {
  async function renderRow(on: boolean, diet = false) {
    fetchMock.mockResolvedValue(
      answer({
        alternatives: [{ role: 'side', name: 'Slaw' }, { role: 'side', name: 'Salad' }],
        allergies_unchecked: on,
        diet_unchecked: diet,
      }),
    )
    const alternatives = await fetchSideAlternatives({ meal_id: 'm1' })
    render(
      <SideAlternativesRow
        state="ready"
        alternatives={alternatives as ComponentProps<typeof SideAlternativesRow>['alternatives']}
        onPick={jest.fn()}
        onRetry={jest.fn()}
        onCancel={jest.fn()}
      />,
    )
  }

  it('shows the note once for the row', async () => {
    await renderRow(true)
    expect(notes()).toHaveLength(1)
  })

  it('names the diet (#976)', async () => {
    await renderRow(false, true)
    expect(screen.getAllByText(DIET_NOTE)).toHaveLength(1)
  })

  it('shows none when they were checked', async () => {
    await renderRow(false)
    expect(notes()).toHaveLength(0)
  })
})

describe('refine modal', () => {
  async function refine(on: boolean, diet = false) {
    const recipe = { title: 'Satay', ingredients: [], instructions: [], ...flag(on) }
    fetchMock.mockResolvedValue(
      answer({ recipe: diet ? { ...recipe, diet_unchecked: true } : recipe }),
    )
    render(
      <RecipeRefinementModal isOpen onClose={jest.fn()} recipe={{ title: 'Satay' }} onSave={jest.fn()} />,
    )
    fireEvent.change(screen.getByLabelText('Refinement prompt'), { target: { value: 'spicier' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(screen.getByText(/1 refinement applied/i)).toBeInTheDocument())
  }

  it('shows the note on an unchecked refine', async () => {
    await refine(true)
    expect(notes()).toHaveLength(1)
  })

  it('names the diet (#976)', async () => {
    await refine(false, true)
    expect(screen.getAllByText(DIET_NOTE)).toHaveLength(1)
  })

  it('shows none on a checked one', async () => {
    await refine(false)
    expect(notes()).toHaveLength(0)
  })
})

describe('home picks', () => {
  const pick = { kind: 'generated', generated: true, recipe_id: null, title: 'Rice cakes', why: '', uses: [], ingredients: [] }

  const card = (on: boolean) => (
    <AnswerCard
      status="ready"
      window="dinner"
      state="ok"
      picks={[pick, { ...pick, title: 'Fried rice' }] as unknown as ComponentProps<typeof AnswerCard>['picks']}
      allergiesUnchecked={on}
      focusItem={null}
      loadingOthers={false}
      onPickOpen={jest.fn()}
      onShowOthers={jest.fn()}
      onMoreIdeas={jest.fn()}
      onClearFocus={jest.fn()}
      onScan={jest.fn()}
      onAddByHand={jest.fn()}
      onRetry={jest.fn()}
    />
  )

  it('shows the note once on the card', () => {
    render(card(true))
    expect(notes()).toHaveLength(1)
  })

  it('shows none when checked', () => {
    render(card(false))
    expect(notes()).toHaveLength(0)
  })

  async function asksAgainOnRemount(on: boolean) {
    fetchMock.mockResolvedValue(answer({ state: 'ok', picks: [pick], ...flag(on) }))
    const client = new QueryClient()
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    )
    const first = renderHook(() => useSuggestions(0), { wrapper })
    await waitFor(() => expect(first.result.current.data).toBeDefined())
    expect(Boolean(first.result.current.data?.allergies_unchecked)).toBe(on)
    first.unmount()
    renderHook(() => useSuggestions(0), { wrapper })
    await new Promise((resolve) => setTimeout(resolve, 20))
    client.clear()
    return fetchMock.mock.calls.length
  }

  it('asks again for an unchecked answer, once', async () => {
    expect(await asksAgainOnRemount(true)).toBe(2)
  })

  it('keeps a checked answer', async () => {
    expect(await asksAgainOnRemount(false)).toBe(1)
  })
})

describe('saving an unchecked suggestion', () => {
  const recipe = { title: 'Rice Bowl', ingredients: [], instructions: [], allergies_unchecked: true }
  const proposal = {
    proposal_type: 'meal',
    title: 'Dinner',
    servings: 2,
    constraints,
    dishes: [{ role: 'main', position: 0, recipe }],
    missing_ingredients: [],
    allergies_unchecked: true,
  } as unknown as MealProposal

  it('sends no flag with a saved meal, dish or fixed main', () => {
    for (const payload of [
      buildCreateMealPayload(proposal, false),
      toNewDishRecipePayload(recipe, 'Rice Bowl'),
      fixedMainPayload(recipe),
    ]) {
      expect(JSON.stringify(payload)).not.toContain('allergies_unchecked')
    }
  })
})

it('a meal whose diet was unread keeps saying so in its constraints, for a later side swap (#976)', () => {
  const proposal = {
    proposal_type: 'meal', title: 'Dinner', servings: 2, dishes: [], missing_ingredients: [],
    constraints: { ...constraints, diet_unchecked: true },
  } as unknown as MealProposal
  expect(normalizeConstraints(buildCreateMealPayload(proposal, false).constraints).diet_unchecked).toBe(true)
  expect(normalizeConstraints({ diet_unchecked: 'yes' })).not.toHaveProperty('diet_unchecked')
})

it('a card made without the diet says so when it becomes a meal (#976)', () => {
  expect(fixedMainPayload({ title: 'Rice Bowl', diet_unchecked: true } as never)).toHaveProperty('diet_unchecked', true)
  expect(fixedMainPayload({ title: 'Rice Bowl' } as never)).not.toHaveProperty('diet_unchecked')
})
