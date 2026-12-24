/**
 * Recipe AI client — calls the Next.js proxy routes.
 *
 * Recipe generation/refinement is non-streaming, so it goes through
 * the proxy for auth forwarding.
 */

import type { Recipe } from '@/components/recipes/RecipePage'
import type {
  RecipeConstraints,
  GenerateRecipeResponse,
  RefineRecipeRequest,
  CookProposal,
  CookConfirmResponse,
  DeductionItem,
  EnsureStepsResponse,
} from '@/types/recipes'
import type { MealCookIngredient } from '@/types/meals'
import type { ChatRecipeData } from '@/types/chat'
import { clientTimeZone } from '@/lib/date'

/**
 * Fetch a single saved recipe by id (Next.js CRUD route, not the AI service).
 */
export async function fetchRecipe(recipeId: string): Promise<Recipe> {
  const res = await fetch(`/api/recipes/${recipeId}`)

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Recipe fetch failed' }))
    throw new Error(err.error ?? `Recipe fetch failed: ${res.status}`)
  }

  return res.json()
}

/** Page size for `fetchAllRecipes`. The route's own default is 50. */
const RECIPE_PAGE_SIZE = 100

/**
 * Every saved (non-draft) recipe the user has, not just the route's first
 * page (issue #869).
 *
 * `GET /api/recipes` returns 50 rows unless told otherwise, so a library that
 * fetched it once silently lost everything past the 50th: search and the
 * Favourites filter run client-side over what was loaded, so they could not
 * find the rest. This walks `limit`/`offset` until `total_count` rows are in
 * hand (or a page comes back empty, so a stale count can never loop forever).
 * Client-side search stays; list sizes are small.
 *
 * Throws on a non-ok page rather than returning a partial list: a half-loaded
 * library that looks complete is the exact bug this fixes.
 */
export async function fetchAllRecipes(): Promise<Recipe[]> {
  const all: Recipe[] = []
  let offset = 0
  for (;;) {
    const res = await fetch(`/api/recipes?limit=${RECIPE_PAGE_SIZE}&offset=${offset}`)
    if (!res.ok) throw new Error(`Failed to fetch recipes: ${res.status}`)
    const data = (await res.json()) as { recipes?: Recipe[]; total_count?: number }
    const page = data.recipes ?? []
    all.push(...page)
    offset += page.length
    const total = typeof data.total_count === 'number' ? data.total_count : 0
    if (page.length === 0 || offset >= total) return all
  }
}

/**
 * Generate a pantry-aware recipe from constraints.
 */
export async function generateRecipe(
  constraints: RecipeConstraints,
): Promise<GenerateRecipeResponse> {
  const res = await fetch('/api/ai/recipes/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(constraints),
  })

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Recipe generation failed' }))
    throw new Error(err.error ?? `Recipe generation failed: ${res.status}`)
  }

  return res.json()
}

/**
 * Refine an existing recipe with a natural language prompt.
 */
export async function refineRecipe(
  request: RefineRecipeRequest,
): Promise<GenerateRecipeResponse> {
  const res = await fetch('/api/ai/recipes/refine', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
  })

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Recipe refinement failed' }))
    throw new Error(err.error ?? `Recipe refinement failed: ${res.status}`)
  }

  return res.json()
}

/**
 * Fetch a CookProposal for a recipe — matches ingredients against the user's pantry.
 * No writes happen here; call confirmCook() to apply.
 *
 * `ingredients` is the list as cooked (#489): after a confirmed mid-cook
 * amendment the pantry is matched against THAT list instead of the stored
 * recipe's, the same per-dish override the meal cook takes. Empty or omitted
 * means "the stored recipe". The saved recipe is never changed either way.
 */
export async function cookRecipe(
  recipeId: string,
  ingredients?: MealCookIngredient[] | null,
): Promise<CookProposal> {
  const res = await fetch('/api/ai/recipes/cook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      recipe_id: recipeId,
      ...(ingredients && ingredients.length > 0 ? { ingredients } : {}),
    }),
  })

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Cook proposal failed' }))
    throw new Error(err.error ?? `Cook proposal failed: ${res.status}`)
  }

  return res.json()
}

export type CreateRecipeRequest = Omit<ChatRecipeData, 'ingredient_availability'> & {
  is_draft: boolean
}

/**
 * Create a recipe row (POST /api/recipes). Throws on a non-ok response. A 2xx
 * with an unreadable body resolves to `null`: the row already exists, and an
 * error would invite a retry that makes a second copy.
 */
export async function createRecipe(recipe: CreateRecipeRequest): Promise<{ id: string } | null> {
  const res = await fetch('/api/recipes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(recipe),
  })

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Recipe save failed' }))
    throw new Error(err.error ?? `Recipe save failed: ${res.status}`)
  }

  return (await res.json().catch(() => null)) as { id: string } | null
}

/**
 * Promote a draft recipe row to a real library entry.
 */
export async function promoteRecipeDraft(recipeId: string): Promise<void> {
  const res = await fetch(`/api/recipes/${recipeId}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_draft: false }),
  })

  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Failed to add recipe to library' }))
    throw new Error(err.error ?? `Failed to add recipe to library: ${res.status}`)
  }
}

/** This same cook is being saved right now by an earlier try, so its result isn't known yet. */
export class CookInProgressError extends Error {
  constructor() {
    super('This cook is still being saved.')
    this.name = 'CookInProgressError'
  }
}

/**
 * Confirm a cook and return the server's response, including
 * `deductions_skipped` (pantry item ids the server refused, #621). A 2xx with
 * an unreadable body never throws: the deduction already landed.
 *
 * `cookRef` names this cook (`cookConfirmRef`). Sent again with the same one, the
 * server changes nothing and gives the first answer again (#966).
 */
export async function confirmCook(
  recipeId: string,
  deductions: DeductionItem[],
  cookRef: string,
): Promise<CookConfirmResponse> {
  const res = await fetch('/api/ai/recipes/cook/confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // The client's IANA zone (#550), not a date: the server keys `rescue` bubbles
    // awards for expiring-soon deducted items on its own clock (#524).
    body: JSON.stringify({
      recipe_id: recipeId,
      deductions,
      cook_ref: cookRef,
      tz: clientTimeZone(),
    }),
  })

  if (!res.ok) {
    // The AI service's `detail`: a string, or an object for the one kind handled here.
    const error = (await res.json().catch(() => null))?.error
    if (error?.error_kind === 'confirm_in_progress') throw new CookInProgressError()
    throw new Error(typeof error === 'string' ? error : `Cook confirmation failed: ${res.status}`)
  }

  const body = (await res.json().catch(() => ({}))) as Partial<CookConfirmResponse> | null
  const skipped = Array.isArray(body?.deductions_skipped)
    ? body.deductions_skipped.filter((id): id is string => typeof id === 'string')
    : []
  return {
    success: true,
    deductions_applied: Number(body?.deductions_applied) || 0,
    deductions_requested: Number(body?.deductions_requested) || 0,
    deductions_skipped: skipped,
    already_confirmed: body?.already_confirmed === true,
  }
}

/**
 * Ensure structured steps exist for one recipe (issue #648).
 *
 * Proxied through `/api/ai/recipes/[id]/steps/ensure` (auth-forwarding,
 * same pattern as `generateRecipe`/`refineRecipe`/`cookRecipe`) rather than
 * called directly from the browser, since this is a single non-streaming
 * call. If the recipe already has steps, the AI service returns them as-is
 * with no model call — idempotent, safe to call more than once. On a model
 * failure the AI service returns 502 with `{ detail: { error_kind, message } }`;
 * that message (falling back to a generic one) is what this throws, so
 * callers should catch and fall back to the regex timer parser rather than
 * surfacing the raw error.
 */
export async function ensureSteps(recipeId: string): Promise<EnsureStepsResponse> {
  const res = await fetch(`/api/ai/recipes/${recipeId}/steps/ensure`, {
    method: 'POST',
  })

  if (!res.ok) {
    const err = await res.json().catch(() => null) as
      | { detail?: { error_kind?: string; message?: string }; error?: string }
      | null
    const message =
      err?.detail?.message ?? err?.error ?? `Failed to ensure recipe steps: ${res.status}`
    throw new Error(message)
  }

  return res.json()
}

/**
 * `last_cooked_at` for every saved recipe — feeds the notification center's
 * "haven't cooked in a while" nudge (#496). Deliberately the minimal shape,
 * not the full `Recipe`, since that's all the derivation needs.
 *
 * `limit=100`: `GET /api/recipes` orders by `created_at desc`, not
 * `last_cooked_at`, so a user with more than 100 saved recipes could have a
 * more-recent cook outside this window and the nudge could fire a few days
 * early for them. Accepted for this "lite" ticket — see the PR's "Not
 * covered" section.
 *
 * Throws on a non-ok response rather than degrading to `[]` (see
 * `fetchPantryItems`'s docstring in `lib/api/pantry.ts` for why): a broken
 * fetch here must not read as "hasn't cooked", it must surface as an error
 * so the caller can show that instead of a false-confident nudge state.
 */
export async function fetchRecipeCookMeta(): Promise<{ last_cooked_at: string | null }[]> {
  const res = await fetch('/api/recipes?limit=100')
  if (!res.ok) throw new Error(`Failed to fetch recipe cook meta: ${res.status}`)
  const data = await res.json().catch(() => ({ recipes: [] }))
  return data.recipes ?? []
}

// ─── Link import (Kitchen Answers PRD, "Import") ──────────────────────────────

/** A recipe pulled from a link, not saved yet, with the platform it came from. */
export type ImportedRecipe = Partial<Recipe> & { image_url?: string | null }

/** A link import or save that failed; `reason` keys `IMPORT_ERROR_MESSAGES`. */
export class RecipeImportFailure extends Error {
  constructor(public readonly reason: string) {
    super(reason)
    this.name = 'RecipeImportFailure'
  }
}

/**
 * Extract a recipe from a link via POST /api/recipes/import (→ AI service
 * POST /v1/import). Nothing is saved. Throws `RecipeImportFailure`.
 */
export async function importRecipeFromLink(
  url: string,
  signal?: AbortSignal,
): Promise<ImportedRecipe> {
  const res = await fetch('/api/recipes/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url }),
    signal,
  })
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (res.status === 401) throw new RecipeImportFailure('signed_out')
  if (!res.ok) {
    throw new RecipeImportFailure(typeof data.reason === 'string' ? data.reason : 'fetch_failed')
  }
  return data as ImportedRecipe
}

export type SaveImportedResult =
  | { status: 'saved'; id: string }
  | { status: 'already_saved'; id: string }

/**
 * Save an imported recipe to the user's book (POST /api/recipes), which
 * de-duplicates by `source_url`: a link already saved answers with the existing
 * recipe instead of a second copy. Throws `RecipeImportFailure('save_failed')`.
 */
export async function saveImportedRecipe(
  recipe: ImportedRecipe,
  sourceUrl: string,
): Promise<SaveImportedResult> {
  const res = await fetch('/api/recipes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...recipe,
      // Scrapers return image_url; the recipes table keeps thumbnail_url.
      thumbnail_url: recipe.thumbnail_url ?? recipe.image_url ?? null,
      source_url: sourceUrl,
      source_platform: recipe.source_platform ?? null,
      source_type: 'url',
      is_draft: false,
    }),
  })
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (res.status === 409 && typeof data.existing_id === 'string') {
    return { status: 'already_saved', id: data.existing_id }
  }
  if (res.status === 401) throw new RecipeImportFailure('signed_out')
  if (!res.ok || typeof data.id !== 'string') throw new RecipeImportFailure('save_failed')
  return { status: 'saved', id: data.id }
}

/** What a saved TikTok says about itself; nulls when its page can't be read. */
export interface VideoPreview {
  video_id: string
  caption: string | null
  author: string | null
}

/** Name up to 10 TikTok videos by id (POST /api/recipes/import/preview). No AI call. */
export async function fetchImportPreviews(videoIds: string[]): Promise<VideoPreview[]> {
  const res = await fetch('/api/recipes/import/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ video_ids: videoIds }),
  })
  if (!res.ok) throw new Error(`Failed to fetch previews: ${res.status}`)
  const data = (await res.json()) as { previews?: VideoPreview[] }
  return data.previews ?? []
}
