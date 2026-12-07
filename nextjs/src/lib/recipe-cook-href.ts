/**
 * Where a recipe's Cook button leads (Kitchen Answers PRD, "One cook path"):
 * the single-recipe cook-along route. `from: 'chat'` sends the cook back to
 * chat when it is over; otherwise it ends on the recipe.
 */
export function recipeCookHref(recipeId: string, from?: 'chat'): string {
  const base = `/recipes/${encodeURIComponent(recipeId)}/cook`
  return from ? `${base}?from=${from}` : base
}
