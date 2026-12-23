/**
 * Imports the picked saved videos one at a time through the same import and save
 * calls as a shared link (saved-posts importer spec). The network steps are
 * injected, as in `lib/share-import.ts`.
 */

import { IMPORT_TIMEOUT_MS } from '@/lib/recipe-import-errors'
import { runShareImport, type ShareImportDeps, type ShareImportOutcome } from '@/lib/share-import'

/** At most this many picks per run. */
export const MAX_PICKS = 10
/** This many "couldn't reach the page" in a row ends the run. */
export const MAX_UNREACHABLE_IN_A_ROW = 3

export type RowState =
  | { status: 'waiting' }
  | { status: 'importing' }
  | { status: 'saved' | 'already_saved'; href: string; title: string | null }
  | { status: 'failed'; reason: string }

export type StopReason = 'user' | 'rate_limited' | 'signed_out' | 'unreachable'

export interface RunItem {
  videoId: string
  url: string
}

export interface RunOptions {
  deps: ShareImportDeps
  /** Asked before each item; true starts no more. */
  shouldStop: () => boolean
  /** null puts a row that was never reached back to how it was. */
  onRow: (videoId: string, state: RowState | null) => void
  onOutcome?: (outcome: ShareImportOutcome) => void
  timeoutMs?: number
}

export async function runSavesImport(
  items: RunItem[],
  { deps, shouldStop, onRow, onOutcome, timeoutMs = IMPORT_TIMEOUT_MS }: RunOptions,
): Promise<StopReason | null> {
  for (const item of items) onRow(item.videoId, { status: 'waiting' })

  let unreachable = 0
  let stopped: StopReason | null = null
  for (const item of items) {
    if (!stopped && shouldStop()) stopped = 'user'
    if (stopped) {
      onRow(item.videoId, null)
      continue
    }

    onRow(item.videoId, { status: 'importing' })
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let title: string | null = null
    const outcome = await runShareImport(
      item.url,
      {
        importRecipe: async (url, signal) => {
          const recipe = await deps.importRecipe(url, signal)
          title = recipe.title ?? null
          return recipe
        },
        saveRecipe: deps.saveRecipe,
      },
      controller.signal,
    )
    clearTimeout(timer)
    onOutcome?.(outcome)

    if (outcome.kind === 'error') {
      onRow(item.videoId, { status: 'failed', reason: outcome.reason })
      unreachable = outcome.reason === 'fetch_failed' ? unreachable + 1 : 0
      if (outcome.reason === 'rate_limited') stopped = 'rate_limited'
      else if (outcome.reason === 'signed_out') stopped = 'signed_out'
      else if (unreachable >= MAX_UNREACHABLE_IN_A_ROW) stopped = 'unreachable'
    } else {
      unreachable = 0
      onRow(item.videoId, { status: outcome.kind, href: outcome.href, title })
    }
  }
  return stopped
}
