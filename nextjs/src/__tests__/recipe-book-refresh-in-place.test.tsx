/**
 * A refresh after a mutation keeps the book mounted: the open recipe stays open
 * and the list is swapped in when it arrives. The loading screen is for the
 * first load only.
 */
import React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => ({ get: () => null }),
}))

jest.mock('@/components/recipes/MealsList', () => ({ __esModule: true, default: () => null }))

jest.mock('@/components/cook/RecipeCookAlong', () => ({
  __esModule: true,
  default: (props: {
    recipe: { steps?: unknown[] }
    onStepsResolved: (steps: unknown[]) => void
    onCooked: () => void
    onClose: () => void
  }) => (
    <div>
      <span data-testid="cook-steps">{props.recipe.steps?.length ?? 0}</span>
      <button onClick={() => props.onStepsResolved([{ text: 'Old step' }])}>stub resolve steps</button>
      <button onClick={props.onClose}>stub close</button>
      <button
        onClick={() => {
          props.onCooked()
          props.onClose()
        }}
      >
        stub finish cook
      </button>
    </div>
  ),
}))

jest.mock('@/components/recipes/RecipeImportModal', () => ({
  __esModule: true,
  default: (props: { onImported: (r: unknown, url: string) => void }) => (
    <button onClick={() => props.onImported({ title: 'Soup', ingredients: ['water'], instructions: ['Boil.'] }, 'https://x.test')}>
      stub extract
    </button>
  ),
}))

// eslint-disable-next-line @typescript-eslint/no-require-imports
const RecipeBookLoader = require('@/components/recipes/RecipeBookLoader').default as () => React.JSX.Element

const recipe = (id: string, title: string) => ({
  id,
  user_id: 'u1',
  title,
  ingredients: ['water'],
  instructions: ['Simmer.'],
  servings: 2,
  times_cooked: 0,
})

const reply = (body: unknown, status = 200) => ({ ok: status < 300, status, json: async () => body })

let server: Array<ReturnType<typeof recipe>>
// How the list fetches made after the first load behave.
let refresh: 'ok' | 'fail' | 'hang'
let listFetches: number

beforeEach(() => {
  window.localStorage.clear()
  window.sessionStorage.clear()
  server = [recipe('r1', 'Stew'), recipe('r2', 'Curry')]
  refresh = 'ok'
  listFetches = 0
  global.fetch = jest.fn((url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const id = url.split('?')[0].split('/')[3]
    if (method === 'PUT') {
      server = server.map((r) => (r.id === id ? { ...r, ...JSON.parse(String(init?.body)) } : r))
      return Promise.resolve(reply({}))
    }
    if (method === 'DELETE') {
      server = server.filter((r) => r.id !== id)
      return Promise.resolve(reply({}))
    }
    if (method === 'POST') {
      server = [...server, recipe('r3', 'Soup')]
      return Promise.resolve(reply(recipe('r3', 'Soup'), 201))
    }
    if (url.startsWith('/api/recipes')) {
      listFetches += 1
      if (listFetches > 1 && refresh === 'fail') return Promise.resolve(reply({}, 500))
      if (listFetches > 1 && refresh === 'hang') return new Promise(() => {})
      return Promise.resolve(reply({ recipes: server, total_count: server.length }))
    }
    return Promise.resolve(reply({}))
  }) as unknown as typeof fetch
})

async function renderLoader() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <QueryClientProvider client={client}>
      <RecipeBookLoader />
    </QueryClientProvider>,
  )
  await screen.findByRole('button', { name: 'Open recipe: Stew' })
}

const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))

async function rename(from: string, to: string) {
  click(`More options for ${from}`)
  click(/Edit/)
  fireEvent.change(screen.getByDisplayValue(from), { target: { value: to } })
  click(/^save/i)
  await waitFor(() => expect(screen.queryByRole('button', { name: /^save/i })).not.toBeInTheDocument())
}

async function remove(title: string) {
  click(`More options for ${title}`)
  click(/Delete/)
  click(/^delete$/i)
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
}

const noLoadingScreen = () => expect(screen.queryByText(/Opening your recipe book/)).not.toBeInTheDocument()
const backToRecipes = () => screen.queryByRole('button', { name: /Back to recipes/ })

it('keeps the open recipe open through an edit and shows the new content', async () => {
  await renderLoader()
  click('Open recipe: Stew')
  await rename('Stew', 'Better Stew')
  noLoadingScreen()
  expect(await screen.findByText('Better Stew')).toBeInTheDocument()
  expect(backToRecipes()).toBeInTheDocument()
})

it('shows the new times cooked on the open recipe after a cook', async () => {
  await renderLoader()
  click('Open recipe: Stew')
  click('Cook this recipe')
  server = server.map((r) => (r.id === 'r1' ? { ...r, times_cooked: 3 } : r))
  click('stub finish cook')
  noLoadingScreen()
  expect(await screen.findByText(/cooked 3/i)).toBeInTheDocument()
  expect(backToRecipes()).toBeInTheDocument()
})

it('drops steps resolved before an edit', async () => {
  await renderLoader()
  click('Open recipe: Stew')
  click('Cook this recipe')
  click('stub resolve steps')
  expect(screen.getByTestId('cook-steps')).toHaveTextContent('1')
  click('stub close')
  await rename('Stew', 'Better Stew')
  click('Cook this recipe')
  expect(screen.getByTestId('cook-steps')).toHaveTextContent('0')
})

it('returns to the list on delete, without the deleted card, before the refresh lands', async () => {
  refresh = 'hang'
  await renderLoader()
  click('Open recipe: Stew')
  await remove('Stew')
  noLoadingScreen()
  expect(backToRecipes()).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Open recipe: Stew' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Open recipe: Curry' })).toBeInTheDocument()
})

it('keeps the list it has when a refresh fails', async () => {
  refresh = 'fail'
  await renderLoader()
  await rename('Stew', 'Better Stew')
  await waitFor(() => expect(listFetches).toBe(2))
  await new Promise((r) => setTimeout(r, 0))
  expect(screen.getByRole('button', { name: 'Open recipe: Stew' })).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Open recipe: Curry' })).toBeInTheDocument()
})

it('lands on the list after an import', async () => {
  await renderLoader()
  click('Import recipe from URL')
  click('stub extract')
  click(/^save/i)
  expect(await screen.findByRole('button', { name: 'Open recipe: Soup' })).toBeInTheDocument()
  expect(backToRecipes()).not.toBeInTheDocument()
})
