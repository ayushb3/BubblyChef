/** @jest-environment node */
import { runSavesImport, type RowState, type RunItem } from '@/lib/saves/run'
import { importRecipeFromLink, RecipeImportFailure, saveImportedRecipe } from '@/lib/api/recipes'
import type { ShareImportDeps } from '@/lib/share-import'

const items: RunItem[] = [1, 2, 3, 4, 5].map((n) => ({ videoId: String(n), url: `u${n}` }))

/** Each url imports, unless `failures` gives it a reason. */
function setup(failures: Record<string, string> = {}) {
  const calls: string[] = []
  const rows: Record<string, RowState | null> = {}
  const deps: ShareImportDeps = {
    importRecipe: async (url) => {
      calls.push(`import ${url}`)
      if (failures[url]) throw new RecipeImportFailure(failures[url])
      return { title: `Title ${url}` }
    },
    saveRecipe: async (_recipe, url) => {
      calls.push(`save ${url}`)
      return { status: url === 'u2' ? 'already_saved' : 'saved', id: `r-${url}` }
    },
  }
  return { calls, rows, deps, onRow: (v: string, s: RowState | null) => void (rows[v] = s) }
}

it('imports and saves one at a time, in order', async () => {
  const { calls, rows, deps, onRow } = setup()
  const stopped = await runSavesImport(items.slice(0, 2), { deps, onRow, shouldStop: () => false })
  expect(stopped).toBeNull()
  expect(calls).toEqual(['import u1', 'save u1', 'import u2', 'save u2'])
  expect(rows['1']).toEqual({ status: 'saved', href: '/recipes/r-u1?saved=new', title: 'Title u1' })
  expect(rows['2']).toMatchObject({ status: 'already_saved' })
})

it('Stop finishes the current video and starts no more', async () => {
  const { calls, rows, deps, onRow } = setup()
  const stopped = await runSavesImport(items, { deps, onRow, shouldStop: () => calls.length >= 1 })
  expect(stopped).toBe('user')
  expect(calls).toEqual(['import u1', 'save u1'])
  expect(rows['1']).toMatchObject({ status: 'saved' })
  expect(rows['2']).toBeNull()
})

it.each(['rate_limited', 'signed_out'])('stops at once on %s', async (reason) => {
  const { calls, rows, deps, onRow } = setup({ u2: reason })
  expect(await runSavesImport(items, { deps, onRow, shouldStop: () => false })).toBe(reason)
  expect(calls).toEqual(['import u1', 'save u1', 'import u2'])
  expect(rows['2']).toEqual({ status: 'failed', reason })
  expect(rows['3']).toBeNull()
})

it('stops after 3 unreachable pages in a row, not 3 in total', async () => {
  const f = 'fetch_failed'
  const inARow = setup({ u2: f, u3: f, u4: f })
  expect(await runSavesImport(items, { ...inARow, shouldStop: () => false })).toBe('unreachable')
  expect(inARow.rows['5']).toBeNull()

  const broken = setup({ u1: f, u2: f, u3: 'not_a_recipe', u4: f, u5: f })
  expect(await runSavesImport(items, { ...broken, shouldStop: () => false })).toBeNull()
})

it('aborts an import that runs past the limit and goes on to the next', async () => {
  const { rows, deps, onRow } = setup()
  const signals: AbortSignal[] = []
  const slow: ShareImportDeps = {
    ...deps,
    importRecipe: (url, signal) => {
      signals.push(signal!)
      if (url !== 'u1') return deps.importRecipe(url, signal)
      return new Promise((_, reject) => signal!.addEventListener('abort', () => reject(new Error('aborted'))))
    },
  }
  await runSavesImport(items.slice(0, 2), { deps: slow, onRow, shouldStop: () => false, timeoutMs: 5 })
  expect(rows['1']).toEqual({ status: 'failed', reason: 'timeout' })
  expect(rows['2']).toMatchObject({ status: 'already_saved' })
  expect(signals[0].aborted).toBe(true)
  expect(signals[1].aborted).toBe(false)
})

describe('a lost sign-in', () => {
  const realFetch = global.fetch
  afterEach(() => {
    global.fetch = realFetch
  })

  it('is signed_out from both the import and the save call', async () => {
    global.fetch = jest.fn().mockImplementation(async () => new Response('{}', { status: 401 }))
    await expect(importRecipeFromLink('https://x.test')).rejects.toMatchObject({ reason: 'signed_out' })
    await expect(saveImportedRecipe({}, 'https://x.test')).rejects.toMatchObject({ reason: 'signed_out' })
  })
})
