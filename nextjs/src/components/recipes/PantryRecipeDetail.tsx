'use client'

/**
 * The recipe page with its ingredient food tags wired to the pantry (issue
 * #784). `RecipeDetail` stays presentational (it takes `rowMatches`);
 * this asks the AI service's deterministic match and hands the answer over. When
 * the call is loading or fails there are no matches, so no tags show.
 */

import RecipeDetail, { type Recipe } from './RecipePage'
import UncheckedNote from './UncheckedNote'
import { useIngredientMatches } from '@/hooks/useIngredientMatches'

export default function PantryRecipeDetail({ recipe }: { recipe: Recipe }) {
  const rowMatches = useIngredientMatches(recipe.ingredients)
  return (
    <>
      {/* Saved from a suggestion made while the profile couldn't be read (#976) */}
      <UncheckedNote saved flags={recipe} className="mx-5 mt-3" />
      <RecipeDetail recipe={recipe} rowMatches={rowMatches} />
    </>
  )
}
