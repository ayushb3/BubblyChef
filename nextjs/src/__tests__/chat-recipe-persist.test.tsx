/**
 * The chat recipe cards' writes: Save and the draft a Cook tap creates, through
 * the real `createRecipe` with only `fetch` stubbed.
 */
import React from 'react'
import { act, renderHook } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useChatRecipeCards } from '@/components/ask/use-chat-recipe-cards'

const RECIPE = {
  title: 'Garlic pasta',
  ingredients: [{ name: 'pasta', quantity: 200, unit: 'g' }],
  instructions: ['Boil pasta.'],
  ingredient_availability: [],
}

function setup(response: { ok: boolean; json: () => Promise<unknown> }) {
  const fetchMock = jest.fn(async () => response)
  global.fetch = fetchMock as unknown as typeof fetch
  const client = new QueryClient()
  const { result } = renderHook(() => useChatRecipeCards(), {
    wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  })
  return { result, fetchMock }
}

const created = { ok: true, json: async () => ({ id: 'r1' }) }
const unreadable = { ok: true, json: async () => Promise.reject(new SyntaxError('bad')) }
const refused = { ok: false, status: 500, json: async () => ({ error: 'nope' }) }

describe('chat recipe card writes', () => {
  it('Save posts the recipe fields once and records the new id', async () => {
    const { result, fetchMock } = setup(created)
    await act(() => result.current.handleSaveRecipe('m1', RECIPE))
    expect(result.current.saveStates.m1).toBe('saved')
    expect(result.current.savedRecipeIds.m1).toBe('r1')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe('/api/recipes')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body as string)).toEqual({
      title: RECIPE.title,
      ingredients: RECIPE.ingredients,
      instructions: RECIPE.instructions,
      is_draft: false,
    })
  })

  it('Save shows the error state on a refused write', async () => {
    const { result } = setup(refused)
    await act(() => result.current.handleSaveRecipe('m1', RECIPE))
    expect(result.current.saveStates.m1).toBe('error')
  })

  it('Save still succeeds when the response body cannot be read', async () => {
    const { result } = setup(unreadable)
    await act(() => result.current.handleSaveRecipe('m1', RECIPE))
    expect(result.current.saveStates.m1).toBe('saved')
    expect(result.current.savedRecipeIds.m1).toBeUndefined()
  })

  it('a double tap on Cook creates one draft row', async () => {
    const { result, fetchMock } = setup(created)
    await act(async () => {
      const taps = [
        result.current.ensureRecipeId('m1', RECIPE),
        result.current.ensureRecipeId('m1', RECIPE),
      ]
      await expect(Promise.all(taps)).resolves.toEqual([
        { id: 'r1', isDraft: true },
        { id: 'r1', isDraft: true },
      ])
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['refused', refused],
    ['unreadable', unreadable],
  ])('a %s draft write rejects', async (_name, response) => {
    const { result } = setup(response)
    await act(async () => {
      await expect(result.current.ensureRecipeId('m1', RECIPE)).rejects.toThrow()
    })
  })
})
