/**
 * The columns that keep "couldn't check your saved allergies / diet" on a recipe
 * (issue #976, migration 00024), written so a save also works on a database that
 * doesn't have them yet: the recipe is saved, without the warning.
 */
import { uncheckedFlags, type UncheckedFlags } from '@/lib/unchecked'

type DbError = { code?: string; message?: string }

/** PostgREST's "no such column" on a write, and Postgres's own. */
const NO_COLUMN = ['PGRST204', '42703']

/** Only the missing-column error about one of ours; anything else is a real failure. */
function lacksUncheckedColumns(error: DbError | null | undefined): boolean {
  return (
    NO_COLUMN.includes(error?.code ?? '') &&
    /\b(allergies|diet)_unchecked\b/.test(error?.message ?? '')
  )
}

/** Runs `write` with the flags, and once more without them if the columns aren't there. */
export async function withUncheckedFlags<R extends { error: DbError | null }>(
  flags: UncheckedFlags,
  write: (flags: UncheckedFlags) => PromiseLike<R>,
): Promise<R> {
  const result = await write(flags)
  if (Object.keys(flags).length === 0 || !lacksUncheckedColumns(result.error)) return result
  console.warn('[recipes] no unchecked columns yet (migration 00024): saved without the warning')
  return write({})
}

/** A new recipe's flags: the ones set. Left out, the columns default to false. */
export function newRecipeFlags(recipe: UncheckedFlags | null | undefined): UncheckedFlags {
  return uncheckedFlags(recipe) ?? {}
}

/**
 * An update's flags. A body that doesn't name one leaves the row's as it is, so an edit,
 * a favourite or a promoted draft never clears the warning. Only a refine names them,
 * and it says false only when it read the profile.
 */
export function updatedRecipeFlags(body: UncheckedFlags): UncheckedFlags {
  return {
    ...(typeof body.allergies_unchecked === 'boolean'
      ? { allergies_unchecked: body.allergies_unchecked }
      : {}),
    ...(typeof body.diet_unchecked === 'boolean' ? { diet_unchecked: body.diet_unchecked } : {}),
  }
}
