/**
 * `/recipes/[id]/cook`: opening the route records one cook start, or resumes the
 * cook on record without one, and the cook-along only mounts once that is done.
 */
import React, { StrictMode, useEffect, useState } from 'react'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import RecipeCookPage from '@/app/recipes/[id]/cook/page'
import {
  endCookSession,
  getActiveCookSession,
  getAmendedIngredients,
  isCookSessionEnded,
  saveAmendedCook,
  saveCookProgress,
  startGuidedCookSession,
} from '@/lib/cook-session'

let routeId = 'r1'
jest.mock('next/navigation', () => ({
  useParams: () => ({ id: routeId }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(''),
}))

const track = jest.fn()
jest.mock('@/lib/analytics/track', () => ({ track: (...a: unknown[]) => track(...a) }))

jest.mock('@/lib/api/recipes', () => ({ fetchRecipe: jest.fn(() => new Promise(() => {})) }))
jest.mock('@/components/ui/BubblesMascot', () => ({ __esModule: true, default: () => null }))

/** What the cook-along saw as it mounted. */
const mounts: Array<{ id: string; step: number | undefined; amended: unknown }> = []
jest.mock('@/components/cook/RecipeCookAlong', () => ({
  __esModule: true,
  default: function CookAlongStub({ recipe, initialStep }: { recipe: { id: string }; initialStep?: number }) {
    useState(() => {
      mounts.push({ id: recipe.id, step: initialStep, amended: getAmendedIngredients(recipe.id) })
    })
    // As `GuidedCookFlow` does: save the position as soon as it mounts.
    useEffect(() => {
      saveCookProgress(recipe.id, initialStep ?? -1)
    }, [recipe.id, initialStep])
    return <p>cooking {recipe.id}</p>
  },
}))

const started = () => track.mock.calls.filter(([e]) => e === 'cook_started').map(([, props]) => props)

/** The recipes are already cached, so the cook-along is ready on the first render. */
function open() {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  for (const id of ['r1', 'r2']) client.setQueryData(['recipe', id], { id, title: id })
  const tree = () => (
    <StrictMode>
      <QueryClientProvider client={client}>
        <RecipeCookPage />
      </QueryClientProvider>
    </StrictMode>
  )
  const view = render(tree())
  return { ...view, again: () => view.rerender(tree()) }
}

beforeEach(() => {
  window.localStorage.clear()
  track.mockClear()
  mounts.length = 0
  routeId = 'r1'
})

it('a fresh cook sends one cook_started under StrictMode and arms the resume record', () => {
  open()
  expect(screen.getByText('cooking r1')).toBeInTheDocument()
  expect(started()).toEqual([{ kind: 'recipe', target_id: 'r1' }])
  expect(getActiveCookSession('r1')).toEqual({ recipeId: 'r1', step: -1 })
})

it('a render that is thrown away records no start', () => {
  jest.spyOn(console, 'error').mockImplementation(() => {})
  class Boundary extends React.Component<{ children: React.ReactNode }, { failed: boolean }> {
    state = { failed: false }
    static getDerivedStateFromError() {
      return { failed: true }
    }
    render() {
      return this.state.failed ? <p>failed</p> : this.props.children
    }
  }
  const Throws = (): never => {
    throw new Error('sibling failed to render')
  }
  render(
    <Boundary>
      <QueryClientProvider client={new QueryClient()}>
        <RecipeCookPage />
      </QueryClientProvider>
      <Throws />
    </Boundary>,
  )
  expect(screen.getByText('failed')).toBeInTheDocument()
  expect(started()).toEqual([])
  expect(getActiveCookSession('r1')).toBeNull()
  jest.restoreAllMocks()
})

it('a cook on record resumes at its step from the first mount, with no new start', () => {
  startGuidedCookSession('r1')
  saveCookProgress('r1', 2)
  track.mockClear()
  open()
  expect(mounts.map((m) => m.step)).toEqual(mounts.map(() => 2))
  expect(started()).toEqual([])
  expect(getActiveCookSession('r1')).toEqual({ recipeId: 'r1', step: 2 })
})

it('a fresh cook is started before the cook-along reads the session', () => {
  endCookSession('r1')
  saveAmendedCook('r1', { title: 'r1', ingredients: [{ name: 'oat milk', quantity: 1, unit: 'cup' }] })
  open()
  expect(mounts.length).toBeGreaterThan(0)
  expect(mounts.every((m) => m.amended === null)).toBe(true)
  expect(isCookSessionEnded('r1')).toBe(false)
  expect(getActiveCookSession('r1')).toEqual({ recipeId: 'r1', step: -1 })
})

it('another recipe on the same route gets its own start', () => {
  const view = open()
  routeId = 'r2'
  view.again()
  expect(screen.getByText('cooking r2')).toBeInTheDocument()
  expect(started()).toEqual([
    { kind: 'recipe', target_id: 'r1' },
    { kind: 'recipe', target_id: 'r2' },
  ])
  expect(getActiveCookSession('r2')).toEqual({ recipeId: 'r2', step: -1 })
})
