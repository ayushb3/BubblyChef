/**
 * The cook-along's first step (Kitchen Answers PRD, "One cook path"): the
 * recipe's ingredients against the pantry, in three groups the cook can read
 * at a glance before starting.
 *
 * - have: on hand (matched, a piece-vs-package match, a unit the deduction
 *   cannot convert, or a staple presumed on hand).
 * - swap: the pantry has a stand-in (match_type 'substitute').
 * - missing: not in the pantry, or too little of it (a shortfall). These are
 *   what the "Add to grocery list" key adds.
 *
 * Pure: it reads a `CookProposal` (`POST /v1/recipes/cook`, read-only). "To
 * taste" lines (no amount) are left out; nothing is decided by them.
 */
import type { CookProposal } from '@/types/recipes'

export interface PantryCheckSwap {
  ingredient: string
  /** The pantry item standing in, when the service named one. */
  using: string | null
  note: string | null
}

export interface PantryCheckGroups {
  have: string[]
  swap: PantryCheckSwap[]
  missing: string[]
}

function key(name: string): string {
  return name.trim().toLowerCase()
}

export function pantryCheckGroups(
  proposal: Pick<CookProposal, 'matches' | 'missing'>,
): PantryCheckGroups {
  const have: string[] = []
  const swap: PantryCheckSwap[] = []
  const missing: string[] = []
  const seenMissing = new Set<string>()
  const addMissing = (name: string) => {
    const k = key(name)
    if (!k || seenMissing.has(k)) return
    seenMissing.add(k)
    missing.push(name.trim())
  }

  for (const m of proposal.matches) {
    if (m.status === 'to_taste') continue
    if (m.status === 'missing') {
      addMissing(m.ingredient_name)
    } else if (m.status === 'shortfall') {
      // Some on hand, not enough: still something to buy.
      addMissing(m.ingredient_name)
    } else if (m.match_type === 'substitute' || m.status === 'substitute') {
      swap.push({
        ingredient: m.ingredient_name,
        using: m.pantry_item_name,
        note: m.substitution_note,
      })
    } else {
      have.push(m.ingredient_name)
    }
  }
  for (const name of proposal.missing) addMissing(name)

  return { have, swap, missing }
}
