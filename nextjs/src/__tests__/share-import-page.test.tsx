/**
 * Kitchen Answers PRD, "Import": the /share handler Android opens from the
 * share sheet. It lands a saved import on the recipe, and on a failure shows
 * why and keeps the link so the user can retry.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import ShareImport from '@/components/share/ShareImport'

const replace = jest.fn()
// Stable across renders, like Next's own router.
const router = { replace, push: jest.fn() }
let query = new URLSearchParams()
jest.mock('next/navigation', () => ({
  useRouter: () => router,
  useSearchParams: () => query,
}))

const importRecipeFromLink = jest.fn()
const saveImportedRecipe = jest.fn()
jest.mock('@/lib/api/recipes', () => {
  const actual = jest.requireActual('@/lib/api/recipes')
  return {
    ...actual,
    importRecipeFromLink: (...a: unknown[]) => importRecipeFromLink(...a),
    saveImportedRecipe: (...a: unknown[]) => saveImportedRecipe(...a),
  }
})

const track = jest.fn()
jest.mock('@/lib/analytics/track', () => ({ track: (...a: unknown[]) => track(...a) }))

jest.mock('@/components/ui/BubblesMascot', () => ({
  __esModule: true,
  default: () => null,
}))

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { RecipeImportFailure } = jest.requireActual('@/lib/api/recipes')

const TIKTOK = 'https://vm.tiktok.com/ZMabc123/'

beforeEach(() => {
  jest.clearAllMocks()
  importRecipeFromLink.mockReset()
  saveImportedRecipe.mockReset()
  query = new URLSearchParams()
})

it('imports the link from TikTok-style shared text and lands on the saved recipe', async () => {
  query = new URLSearchParams({ text: `So good ${TIKTOK}` })
  importRecipeFromLink.mockResolvedValue({ title: 'Crispy Rice', source_platform: 'tiktok' })
  saveImportedRecipe.mockResolvedValue({ status: 'saved', id: 'r42' })

  render(<ShareImport />)

  expect(screen.getByText(/Saving your recipe from TikTok/)).toBeInTheDocument()
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/recipes/r42?saved=new'))
  expect(importRecipeFromLink).toHaveBeenCalledTimes(1)
  expect(importRecipeFromLink.mock.calls[0][0]).toBe(TIKTOK)
  expect(saveImportedRecipe).toHaveBeenCalledWith(
    { title: 'Crispy Rice', source_platform: 'tiktok' },
    TIKTOK,
  )
  expect(track).toHaveBeenCalledWith('recipe_imported', {
    entry: 'share',
    source_platform: 'tiktok',
    already_saved: false,
  })
})

it('a failed import shows the reason, keeps the link, and retries from the field', async () => {
  query = new URLSearchParams({ url: TIKTOK })
  importRecipeFromLink.mockRejectedValueOnce(new RecipeImportFailure('not_a_recipe'))

  render(<ShareImport />)

  expect(await screen.findByText("That didn't import")).toBeInTheDocument()
  expect(screen.getByText("We couldn't find a recipe in that link.")).toBeInTheDocument()
  const field = screen.getByLabelText('Recipe link') as HTMLInputElement
  expect(field.value).toBe(TIKTOK)
  expect(replace).not.toHaveBeenCalled()
  expect(track).toHaveBeenCalledWith('recipe_import_failed', { entry: 'share', reason: 'not_a_recipe' })

  importRecipeFromLink.mockResolvedValueOnce({ title: 'Crispy Rice', source_platform: 'tiktok' })
  saveImportedRecipe.mockResolvedValueOnce({ status: 'already_saved', id: 'old' })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  })
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/recipes/old?saved=existing'))
})

it('a share with no link asks for one and imports what is pasted', async () => {
  query = new URLSearchParams({ title: 'Crispy rice salad', text: 'so good' })
  importRecipeFromLink.mockResolvedValue({ title: 'Pasta', source_platform: 'web' })
  saveImportedRecipe.mockResolvedValue({ status: 'saved', id: 'p1' })

  render(<ShareImport />)

  expect(screen.getByText("We couldn't find a link in that share")).toBeInTheDocument()
  expect(importRecipeFromLink).not.toHaveBeenCalled()
  expect(track).toHaveBeenCalledWith('recipe_import_failed', { entry: 'share', reason: 'no_link' })

  fireEvent.change(screen.getByLabelText('Recipe link'), {
    target: { value: 'https://example.com/pasta' },
  })
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
  })
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/recipes/p1?saved=new'))
})

it('a pasted value that is not a link says so without calling the server', async () => {
  render(<ShareImport />)
  fireEvent.change(screen.getByLabelText('Recipe link'), { target: { value: 'pasta please' } })
  fireEvent.click(screen.getByRole('button', { name: 'Import' }))
  expect(await screen.findByText("That doesn't look like a valid URL.")).toBeInTheDocument()
  expect(importRecipeFromLink).not.toHaveBeenCalled()
})
