'use client'

/**
 * The cook-along's first step for a single recipe (Kitchen Answers PRD, "One
 * cook path"): what you have, what stands in, and what is missing, with the
 * missing items one tap from the grocery list.
 *
 * Reads the same read-only cook match the deduction uses (`cookRecipe`, `POST
 * /v1/recipes/cook`); nothing is written to the pantry here. The match is
 * cached under `['cook-proposal', recipeId, …]` so the finish sheet's own
 * fetch is the only other call. A failed match never blocks cooking: the step
 * says so and "Start cooking" still works.
 */

import { useState } from 'react'
import Link from 'next/link'
import { useQuery } from '@tanstack/react-query'
import SpringButton from '@/components/ui/SpringButton'
import { cookRecipe } from '@/lib/api/recipes'
import { pantryCheckGroups } from '@/lib/cook-pantry-check'
import { addMissingToGroceryList } from '@/lib/grocery-store'
import { fetchUserId } from '@/hooks/useGroceryCount'
import type { MealCookIngredient } from '@/types/meals'

export interface CookPantryCheckProps {
  recipeId: string
  /** The list as cooked after a confirmed amendment (#489); null = the saved recipe. */
  amendedIngredients?: MealCookIngredient[] | null
}

function Group({ label, testId, children }: { label: string; testId: string; children: React.ReactNode }) {
  return (
    <div data-testid={testId}>
      <p className="mb-1 text-[11px] font-bold uppercase tracking-wide text-[color:var(--color-muted)]">{label}</p>
      <ul className="space-y-1">{children}</ul>
    </div>
  )
}

function Row({ mark, children }: { mark: string; children: React.ReactNode }) {
  return (
    <li className="flex items-start gap-2 text-sm text-[color:var(--color-text)]">
      <span aria-hidden="true" className="w-4 shrink-0 text-center">
        {mark}
      </span>
      <span className="min-w-0">{children}</span>
    </li>
  )
}

export default function CookPantryCheck({ recipeId, amendedIngredients = null }: CookPantryCheckProps) {
  const amendedKey = amendedIngredients?.length ? JSON.stringify(amendedIngredients) : ''
  const match = useQuery({
    queryKey: ['cook-proposal', recipeId, amendedKey],
    queryFn: () => cookRecipe(recipeId, amendedIngredients),
    retry: false,
    staleTime: 60_000,
  })
  const [added, setAdded] = useState<number | null>(null)
  const [addError, setAddError] = useState<string | null>(null)

  if (match.isLoading) {
    return (
      <div role="status" aria-live="polite" className="py-2" data-testid="cook-pantry-check-loading">
        <p className="text-sm font-semibold text-[color:var(--color-muted)]">Checking your pantry…</p>
      </div>
    )
  }

  if (match.isError || !match.data) {
    return (
      <p className="py-1 text-sm text-[color:var(--color-muted)]" data-testid="cook-pantry-check-error">
        Couldn&rsquo;t check your pantry right now. You can still cook, and update the pantry when you
        finish.
      </p>
    )
  }

  const { have, swap, missing } = pantryCheckGroups(match.data)

  const addMissing = async () => {
    setAddError(null)
    try {
      const userId = await fetchUserId()
      if (!userId) throw new Error('Sign in to use your grocery list.')
      addMissingToGroceryList(userId, missing)
      setAdded(missing.length)
    } catch (err) {
      setAddError(err instanceof Error ? err.message : 'Could not add to your list.')
    }
  }

  return (
    <div className="flex flex-col gap-3" data-testid="cook-pantry-check">
      {missing.length === 0 && (
        <p className="text-sm font-bold text-[color:var(--color-text)]" data-testid="cook-pantry-check-all">
          You have everything for this one.
        </p>
      )}
      {have.length > 0 && (
        <Group label={`Have · ${have.length}`} testId="cook-pantry-check-have">
          {have.map((name, i) => (
            <Row key={`${name}-${i}`} mark="✓">
              {name}
            </Row>
          ))}
        </Group>
      )}
      {swap.length > 0 && (
        <Group label={`Swap · ${swap.length}`} testId="cook-pantry-check-swap">
          {swap.map((s, i) => (
            <Row key={`${s.ingredient}-${i}`} mark="⇄">
              <span className="font-semibold">{s.ingredient}</span>
              {s.using && <> → {s.using}</>}
              {s.note && <span className="block text-xs text-[color:var(--color-muted)]">{s.note}</span>}
            </Row>
          ))}
        </Group>
      )}
      {missing.length > 0 && (
        <Group label={`Missing · ${missing.length}`} testId="cook-pantry-check-missing">
          {missing.map((name, i) => (
            <Row key={`${name}-${i}`} mark="✕">
              {name}
            </Row>
          ))}
        </Group>
      )}
      {missing.length > 0 &&
        (added === null ? (
          <SpringButton
            variant="secondary"
            fullWidth
            onClick={addMissing}
            data-testid="cook-pantry-check-add"
          >
            🛒 Add {missing.length} to grocery list
          </SpringButton>
        ) : (
          <p
            className="flex items-center justify-between gap-2 text-sm font-bold text-[color:var(--color-text)]"
            role="status"
            data-testid="cook-pantry-check-added"
          >
            <span>
              Added {added} to your grocery list ✓
            </span>
            <Link href="/grocery" className="underline underline-offset-2">
              View list
            </Link>
          </p>
        ))}
      {addError && (
        <p role="alert" className="text-xs font-semibold text-[color:var(--color-error)]">
          {addError}
        </p>
      )}
    </div>
  )
}
