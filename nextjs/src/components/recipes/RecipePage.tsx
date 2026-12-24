'use client'

import { motion } from 'framer-motion'
import { ingredientLabel } from '@/lib/recipe-helpers'
import { sourceLabel } from '@/lib/source-platform'
import { useMotionConfig } from '@/lib/motion'
import HeaderQuickSetTimers from '@/components/timers/HeaderQuickSetTimers'
import Chip from '@/components/ui/Chip'
import RecipeSteps from './RecipeSteps'
import { tagForIngredient, tagForRow } from './ingredient-tags'
import type { IngredientMatch, RecipeIngredient, Step } from '@/types/recipes'

/**
 * Re-exported as `Ingredient` for back-compat with existing imports
 * (RecipeEditModal, RecipeImportModal, etc.) — same shape as the shared
 * `RecipeIngredient` used across the recipe types.
 */
export type Ingredient = RecipeIngredient

export interface Recipe {
  id: string
  user_id: string
  title: string
  description?: string | null
  ingredients: (string | Ingredient)[]
  instructions: (string | { text?: string; step?: string })[]
  /** Structured steps alongside `instructions` (issue #648) — `null`/absent means not yet structured. */
  steps?: Step[] | null
  prep_time_minutes?: number | null
  cook_time_minutes?: number | null
  total_time_minutes?: number | null
  servings?: number | null
  source_url?: string | null
  source_platform?: string | null
  tags?: string[]
  difficulty?: string | null
  source_type?: string
  source_title?: string | null
  thumbnail_url?: string | null
  is_draft?: boolean
  cuisine?: string | null
  meal_type?: string | null
  is_favorite?: boolean
  created_at?: string
  /** Cook history, bumped when a cook is confirmed (issue #855 reads it for the library card). */
  times_cooked?: number
  last_cooked_at?: string | null
  /** Titles of meals this recipe is a dish in (issue #650) — `[]` when none. */
  meal_titles?: string[]
  /** Made while the saved allergies (issue #968) or diet (issue #976) couldn't be read. */
  allergies_unchecked?: boolean
  diet_unchecked?: boolean
}

interface RecipeDetailProps {
  recipe: Recipe
  /**
   * How the pantry covers each ingredient (the cook proposal's matches, issue
   * #745). When given, an ingredient row wears a food tag: "In pantry",
   * "Short ½" or "Staple". Omitted: no tags (the page never guesses).
   */
  ingredientMatches?: IngredientMatch[]
  /**
   * The same, aligned to the ingredient rows (`rowMatches[i]` is row `i`'s match;
   * issue #784). Wins over `ingredientMatches`: a name lookup can't tell "2 eggs"
   * from "1 egg", a row index can.
   */
  rowMatches?: (IngredientMatch | null)[]
}

// Ruled-paper constants — text line-height must match the gradient repeat
const LINE_HEIGHT = 28 // px — matches repeating-linear-gradient step
const FIRST_LINE_OFFSET = 4 // px — pad-top so first text line sits on first rule

export default function RecipeDetail({ recipe, ingredientMatches, rowMatches }: RecipeDetailProps) {
  const { reduced } = useMotionConfig()
  return (
    <>
      <div
        className="font-sans px-5 py-4 text-sm text-[var(--color-text)]"
        style={{
        backgroundImage:
          'repeating-linear-gradient(transparent, transparent 27px, var(--color-border) 27px, var(--color-border) 28px)',
        backgroundSize: `100% ${LINE_HEIGHT}px`,
        backgroundPositionY: `${FIRST_LINE_OFFSET}px`,
        lineHeight: `${LINE_HEIGHT}px`,
        paddingTop: `${FIRST_LINE_OFFSET}px`,
      }}
    >
      {/* Header quick-set (issue #495) — Prep/Cook/Total timer buttons,
          only rendered for the fields the recipe actually has. */}
      <div style={{ lineHeight: `${LINE_HEIGHT}px` }} className="mb-1">
        <HeaderQuickSetTimers
          prepTimeMinutes={recipe.prep_time_minutes}
          cookTimeMinutes={recipe.cook_time_minutes}
          totalTimeMinutes={recipe.total_time_minutes}
        />
      </div>

      {/* Ingredients */}
      {recipe.ingredients.length > 0 && (
        <div className="mb-6">
          <h3
            className="font-sans font-extrabold text-base"
            style={{ lineHeight: `${LINE_HEIGHT}px` }}
          >
            Ingredients
          </h3>
          <ul>
            {recipe.ingredients.map((ing, i) => {
              const label = ingredientLabel(ing)
              const tag = rowMatches ? tagForRow(rowMatches, i) : tagForIngredient(label, ingredientMatches)
              return (
                <motion.li
                  key={i}
                  className="flex items-center gap-2"
                  style={{ lineHeight: `${LINE_HEIGHT}px` }}
                  initial={reduced ? { opacity: 0 } : { opacity: 0, x: -6 }}
                  animate={{ opacity: 1, x: 0 }}
                  transition={{ delay: i * 0.03, duration: 0.25 }}
                >
                  <span
                    className="flex-shrink-0 w-2 h-2 rounded-full"
                    style={{ background: 'var(--color-primary)' }}
                  />
                  <span className="min-w-0 flex-1">{label}</span>
                  {tag && (
                    <span data-testid="ingredient-tag" className="flex-shrink-0">
                      <Chip tone={tag.tone} size="sm">
                        {tag.label}
                      </Chip>
                    </span>
                  )}
                </motion.li>
              )
            })}
          </ul>
        </div>
      )}

      {/* Source attribution */}
      {recipe.source_url && (
        <div style={{ lineHeight: `${LINE_HEIGHT}px` }}>
          <a
            href={recipe.source_url}
            target="_blank"
            rel="noopener noreferrer"
            className="font-sans inline-flex items-center gap-1.5 px-3 py-0.5 rounded-full text-xs font-semibold no-underline hover:opacity-80 transition-opacity"
            style={{
              background: 'var(--color-bg)',
              border: '1.5px solid var(--color-border)',
              color: 'var(--color-muted)',
            }}
          >
            🔗 {sourceLabel(recipe.source_platform, recipe.source_url) ?? recipe.source_title ?? 'View original'}
          </a>
        </div>
      )}

    </div>

      {/* Method (issue #745) — the timeline's solid / hatched language: a step
          you do is solid, a hands-off step (already cooking) is hatched with a
          dashed edge. Steps without structure are plain solid rows. */}
      {recipe.instructions.length > 0 && (
        <div className="px-5 pb-5 pt-1 text-sm text-[var(--color-text)]">
          <h3 className="font-extrabold text-base" style={{ lineHeight: `${LINE_HEIGHT}px` }}>
            Method
          </h3>
          <div className="mt-1">
            <RecipeSteps instructions={recipe.instructions} steps={recipe.steps} />
          </div>
        </div>
      )}
    </>
  )
}
