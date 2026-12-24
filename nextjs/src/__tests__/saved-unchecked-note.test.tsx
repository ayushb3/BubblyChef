/** Issue #976: a saved recipe keeps saying what it was made without. */
import React from 'react'
import { act, render, renderHook, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import RecipePage from '@/app/recipes/[id]/page'
import PantryRecipeDetail from '@/components/recipes/PantryRecipeDetail'
import { useChatRecipeCards } from '@/components/ask/use-chat-recipe-cards'
import { toNewDishRecipePayload } from '@/lib/api/meals'
import { buildCreateMealPayload } from '@/lib/meal-chat-helpers'
import type { MealProposal } from '@/types/chat'

jest.mock('next/navigation', () => ({
  useParams: () => ({ id: 'r1' }),
  useRouter: () => ({ replace: jest.fn(), push: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/recipes/r1',
}))
jest.mock('@/hooks/useIngredientMatches', () => ({ useIngredientMatches: () => [] }))

const CASES: Array<[string, object, string | null]> = [
  ['allergies', { allergies_unchecked: true }, "I couldn't check your saved allergies when I made this, so check the ingredients before you eat."],
  ['diet', { diet_unchecked: true }, "I couldn't check your saved diet when I made this, so check the ingredients before you eat."],
  ['both', { allergies_unchecked: true, diet_unchecked: true }, "I couldn't check your saved allergies or diet when I made this, so check the ingredients before you eat."],
  ['neither', { allergies_unchecked: false, diet_unchecked: false }, null],
  ['no columns yet', {}, null],
]
const row = { id: 'r1', user_id: 'u1', title: 'Rice Bowl', ingredients: ['rice'], instructions: ['Boil.'], tags: [] }

const fetchMock = jest.fn()
beforeEach(() => {
  fetchMock.mockReset()
  global.fetch = fetchMock as unknown as typeof fetch
})
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
)

function expectNote(sentence: string | null) {
  const found = screen.queryAllByText(/couldn't check/)
  expect(found.map((el) => el.textContent)).toEqual(sentence ? [sentence] : [])
}

it.each(CASES)('the recipe page says so: %s', async (_name, flags, sentence) => {
  fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ ...row, ...flags }) })
  render(<RecipePage />, { wrapper })
  await screen.findByRole('heading', { name: 'Rice Bowl' })
  expectNote(sentence)
})

it.each(CASES)('the recipe opened in Saved says so: %s', (_name, flags, sentence) => {
  render(<PantryRecipeDetail recipe={{ ...row, ...flags }} />, { wrapper })
  expectNote(sentence)
})

describe('what is sent to be saved', () => {
  const recipe = { title: 'Rice Bowl', ingredients: [], instructions: [], allergies_unchecked: true }

  it.each([
    ['Save', false],
    ['Cook (a draft)', true],
  ])('a chat card: %s', async (_name, draft) => {
    fetchMock.mockResolvedValue({ ok: true, status: 201, json: async () => ({ id: 'r1' }) })
    const { result } = renderHook(() => useChatRecipeCards(), { wrapper })
    await act(async () => {
      if (draft) await result.current.ensureRecipeId('m1', recipe as never)
      else await result.current.handleSaveRecipe('m1', recipe as never)
    })
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body).toMatchObject({ allergies_unchecked: true, is_draft: draft })
    expect(body).not.toHaveProperty('diet_unchecked')
  })

  it('a dish swapped in', () => {
    expect(toNewDishRecipePayload(recipe as never, 'x')).toMatchObject({ allergies_unchecked: true })
    expect(toNewDishRecipePayload({ title: 'Slaw' } as never, 'x')).not.toHaveProperty('allergies_unchecked')
  })

  it("a meal: each dish's own flags, the copied main taking the meal's, a linked recipe untouched", () => {
    const dish = (role: string, position: number, extra: object) => ({
      role, position, recipe: { title: `Dish ${position}`, ...(extra as { recipe?: object }).recipe }, ...('recipe_id' in extra ? extra : {}),
    })
    const proposal = (dishes: unknown[]) =>
      ({ title: 'Dinner', servings: 2, constraints: {}, missing_ingredients: [], diet_unchecked: true, dishes }) as unknown as MealProposal
    const copied = buildCreateMealPayload(
      proposal([dish('main', 0, {}), dish('side', 1, { recipe: { allergies_unchecked: true } }), dish('side', 2, {})]),
      false,
    ).dishes.map((d) => [d.recipe?.allergies_unchecked, d.recipe?.diet_unchecked])
    expect(copied).toEqual([[undefined, true], [true, undefined], [undefined, undefined]])
    const linked = buildCreateMealPayload(proposal([dish('main', 0, { recipe_id: 'r9' })]), false).dishes[0]
    expect(linked).toEqual({ role: 'main', position: 0, recipe_id: 'r9' })
  })
})
