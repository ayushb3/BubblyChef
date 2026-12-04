/**
 * Kitchen Answers PRD, "Import": the share handler imports, saves and lands on
 * the recipe with a "Saved" confirmation, or reports why it could not.
 */
import { RecipeImportFailure } from '@/lib/api/recipes'
import { runShareImport, savedRecipeHref, type ShareImportDeps } from '@/lib/share-import'
import { sourceLabel } from '@/lib/source-platform'

const LINK = 'https://vm.tiktok.com/ZMabc123/'

function deps(overrides: Partial<ShareImportDeps> = {}): ShareImportDeps {
  return {
    importRecipe: jest.fn().mockResolvedValue({ title: 'Crispy Rice Salad', source_platform: 'tiktok' }),
    saveRecipe: jest.fn().mockResolvedValue({ status: 'saved', id: 'r1' }),
    ...overrides,
  }
}

describe('runShareImport', () => {
  it('imports then saves the shared link and lands on the recipe as new', async () => {
    const d = deps()
    const outcome = await runShareImport(LINK, d)
    expect(d.importRecipe).toHaveBeenCalledWith(LINK, undefined)
    expect(d.saveRecipe).toHaveBeenCalledWith(
      { title: 'Crispy Rice Salad', source_platform: 'tiktok' },
      LINK,
    )
    expect(outcome).toEqual({
      kind: 'saved',
      recipeId: 'r1',
      href: '/recipes/r1?saved=new',
      platform: 'tiktok',
    })
  })

  it('a link already in the book lands on that recipe as existing', async () => {
    const outcome = await runShareImport(
      LINK,
      deps({ saveRecipe: jest.fn().mockResolvedValue({ status: 'already_saved', id: 'old' }) }),
    )
    expect(outcome).toMatchObject({ kind: 'already_saved', href: '/recipes/old?saved=existing' })
  })

  it('a typed import failure keeps its reason and never saves', async () => {
    const d = deps({ importRecipe: jest.fn().mockRejectedValue(new RecipeImportFailure('not_a_recipe')) })
    expect(await runShareImport(LINK, d)).toEqual({ kind: 'error', reason: 'not_a_recipe' })
    expect(d.saveRecipe).not.toHaveBeenCalled()
  })

  it('a failed save is an error, not a landing', async () => {
    const d = deps({ saveRecipe: jest.fn().mockRejectedValue(new RecipeImportFailure('save_failed')) })
    expect(await runShareImport(LINK, d)).toEqual({ kind: 'error', reason: 'save_failed' })
  })

  it('a network error is fetch_failed; an aborted (timed out) one is video_timeout', async () => {
    const boom = jest.fn().mockRejectedValue(new TypeError('Failed to fetch'))
    expect(await runShareImport(LINK, deps({ importRecipe: boom }))).toEqual({
      kind: 'error',
      reason: 'fetch_failed',
    })
    const controller = new AbortController()
    controller.abort()
    expect(await runShareImport(LINK, deps({ importRecipe: boom }), controller.signal)).toEqual({
      kind: 'error',
      reason: 'video_timeout',
    })
  })

  it('an unknown platform value is reported as null', async () => {
    const d = deps({ importRecipe: jest.fn().mockResolvedValue({ title: 'x', source_platform: 'AllRecipes' }) })
    expect(await runShareImport(LINK, d)).toMatchObject({ platform: null })
  })
})

describe('savedRecipeHref', () => {
  it('encodes the id', () => {
    expect(savedRecipeHref('a/b', false)).toBe('/recipes/a%2Fb?saved=new')
  })
})

describe('sourceLabel', () => {
  it('names the platforms and the site for web links, and keeps legacy display names', () => {
    expect(sourceLabel('tiktok', 'https://vm.tiktok.com/x')).toBe('TikTok')
    expect(sourceLabel('instagram', null)).toBe('Instagram')
    expect(sourceLabel('youtube', null)).toBe('YouTube')
    expect(sourceLabel('web', 'https://www.allrecipes.com/recipe/1')).toBe('AllRecipes')
    expect(sourceLabel('web', 'https://myblog.example/pasta')).toBe('myblog.example')
    expect(sourceLabel('Serious Eats', 'https://www.seriouseats.com/x')).toBe('Serious Eats')
    expect(sourceLabel(null, null)).toBeNull()
  })
})
