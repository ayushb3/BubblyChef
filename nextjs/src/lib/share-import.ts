/**
 * The Android share handler's one job (Kitchen Answers PRD, "Import"): take a
 * shared link, import it, save it, and say where to land. Sharing to
 * BubblyChef is itself the user's "save this" tap, so there is no review step
 * in between (logged as a product call in the PR that added it).
 *
 * The two network steps are injected so this is testable without a server;
 * `components/share/ShareImport.tsx` passes the real `lib/api/recipes.ts` calls.
 */

import {
  RecipeImportFailure,
  type ImportedRecipe,
  type SaveImportedResult,
} from '@/lib/api/recipes'
import { isSourcePlatform, type SourcePlatform } from '@/lib/source-platform'

export interface ShareImportDeps {
  importRecipe: (url: string, signal?: AbortSignal) => Promise<ImportedRecipe>
  saveRecipe: (recipe: ImportedRecipe, sourceUrl: string) => Promise<SaveImportedResult>
}

export type ShareImportOutcome =
  | {
      kind: 'saved' | 'already_saved'
      recipeId: string
      /** Where to send the user: the recipe, with the "Saved" banner. */
      href: string
      platform: SourcePlatform | null
    }
  | { kind: 'error'; reason: string }

/** The recipe page with its "Saved" confirmation (`?saved=new|existing`). */
export function savedRecipeHref(recipeId: string, alreadySaved: boolean): string {
  return `/recipes/${encodeURIComponent(recipeId)}?saved=${alreadySaved ? 'existing' : 'new'}`
}

export async function runShareImport(
  link: string,
  deps: ShareImportDeps,
  signal?: AbortSignal,
): Promise<ShareImportOutcome> {
  try {
    const recipe = await deps.importRecipe(link, signal)
    const saved = await deps.saveRecipe(recipe, link)
    const alreadySaved = saved.status === 'already_saved'
    return {
      kind: alreadySaved ? 'already_saved' : 'saved',
      recipeId: saved.id,
      href: savedRecipeHref(saved.id, alreadySaved),
      platform: isSourcePlatform(recipe.source_platform) ? recipe.source_platform : null,
    }
  } catch (e) {
    if (e instanceof RecipeImportFailure) return { kind: 'error', reason: e.reason }
    // Aborted by the client backstop (any link, so not the AI service's
    // `video_timeout`), or the network dropped.
    return { kind: 'error', reason: signal?.aborted ? 'timeout' : 'fetch_failed' }
  }
}
