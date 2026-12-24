/**
 * What a suggestion was made without: the AI service sets these when the saved
 * allergies (issue #968) or the saved diet (issue #976) couldn't be read.
 */
export interface UncheckedFlags {
  allergies_unchecked?: boolean | null
  diet_unchecked?: boolean | null
}

/** The flags set on any of `sources`, or `undefined` when everything was checked. */
export function uncheckedFlags(
  ...sources: ReadonlyArray<UncheckedFlags | null | undefined>
): { allergies_unchecked?: true; diet_unchecked?: true } | undefined {
  const allergies = sources.some((s) => s?.allergies_unchecked === true)
  const diet = sources.some((s) => s?.diet_unchecked === true)
  if (!allergies && !diet) return undefined
  return {
    ...(allergies ? { allergies_unchecked: true as const } : {}),
    ...(diet ? { diet_unchecked: true as const } : {}),
  }
}
