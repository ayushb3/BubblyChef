/**
 * The shown, editable taste profile (Kitchen Answers PRD, "Taste profile"):
 * `/v1/taste` through the Next.js proxy `/api/ai/taste`.
 * Contract: docs/plans/2026-12-03-kitchen-answers-endpoints-api.md.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { SUGGESTIONS_KEY } from '@/lib/api/suggestions'

export type TraitKind = 'cuisine' | 'style' | 'ingredient'
export type TasteAction = 'boost' | 'remove' | 'clear'

export interface TasteTrait {
  kind: TraitKind
  key: string
  label: string
  recipe_count: number
  boosted: boolean
}

export interface TasteProfile {
  /** 'learning' when there is not enough to show yet. */
  state: 'ok' | 'learning'
  likes: TasteTrait[]
  removed: TasteTrait[]
}

export interface TasteEdit {
  kind: TraitKind
  key: string
  action: TasteAction
}

async function readTaste(res: Response): Promise<TasteProfile> {
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body.error ?? `Taste profile request failed: ${res.status}`)
  if (!Array.isArray(body.likes) || !Array.isArray(body.removed)) {
    throw new Error('Taste profile response was not understood')
  }
  return body as TasteProfile
}

export async function fetchTaste(): Promise<TasteProfile> {
  return readTaste(await fetch('/api/ai/taste'))
}

export async function editTaste(edit: TasteEdit): Promise<TasteProfile> {
  return readTaste(
    await fetch('/api/ai/taste', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(edit),
    }),
  )
}

const TASTE_KEY = ['taste'] as const

export function useTaste() {
  return useQuery({ queryKey: TASTE_KEY, queryFn: fetchTaste, retry: 1 })
}

/** One edit. The reply is the new profile, and the home picks are refetched. */
export function useEditTaste() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: editTaste,
    onSuccess: (profile) => {
      queryClient.setQueryData(TASTE_KEY, profile)
      queryClient.invalidateQueries({ queryKey: SUGGESTIONS_KEY })
    },
  })
}
