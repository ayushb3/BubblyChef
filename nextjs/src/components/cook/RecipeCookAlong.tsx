'use client'

/**
 * The single-recipe cook-along, start to finish (Kitchen Answers PRD, "One cook
 * path"). Every Cook button on a recipe ends up here, whether it is the
 * library's "Cook it" (rendered in place by `RecipeBook`) or a chat card's
 * "Cook with me" (the `/recipes/[id]/cook` route):
 *
 *   1. Pantry check: have / swap / missing, missing one tap to the grocery list
 *      (`CookPantryCheck`, read-only).
 *   2. The steps, one at a time, with timers and Ask Bubbly (`GuidedCookFlow`).
 *   3. Finish: "Update my pantry" runs the existing deduction (`CookModal` in
 *      confirm mode, `POST /v1/recipes/cook/confirm`) over the cook-along;
 *      "Finish without updating pantry" skips it.
 *   4. Feedback: thumbs plus "would make again", skippable (`CookFeedbackStep`,
 *      sent with the fail-soft `submitFeedback`).
 *
 * The header ✕ abandons the cook at any step: the session is cleared, nothing
 * is deducted and no feedback is asked. `onClose` is called once the cook is
 * over either way; the host decides where that leads.
 */

import { useState } from 'react'
import GuidedCookFlow from '@/components/recipes/GuidedCookFlow'
import CookModal from '@/components/recipes/CookModal'
import CookFeedbackStep from '@/components/cook/CookFeedbackStep'
import CookPantryCheck from '@/components/cook/CookPantryCheck'
import UncheckedNote from '@/components/recipes/UncheckedNote'
import { clearActiveCookSession, getAmendedIngredients } from '@/lib/cook-session'
import { toRecipeIngredients } from '@/lib/cook-amendment'
import { submitFeedback } from '@/lib/api/feedback'
import { track } from '@/lib/analytics/track'
import { promoteRecipeDraft } from '@/lib/api/recipes'
import { useCookingTimers } from '@/lib/useCookingTimers'
import type { Recipe } from '@/components/recipes/RecipePage'
import type { Step } from '@/types/recipes'

export type RecipeCookOutcome = 'abandoned' | 'finished'

export interface RecipeCookAlongProps {
  recipe: Recipe
  /** Step index to resume at (see `GuidedCookFlow.initialStep`). */
  initialStep?: number
  onStepsResolved?: (steps: Step[]) => void
  /** The pantry was just deducted: refresh whatever the host shows. */
  onCooked?: () => void
  /** The cook is over: abandoned from the ✕, or finished (feedback sent or skipped). */
  onClose: (outcome: RecipeCookOutcome) => void
}

type Phase = 'cooking' | 'deducting' | 'feedback'

export default function RecipeCookAlong({
  recipe,
  initialStep,
  onStepsResolved,
  onCooked,
  onClose,
}: RecipeCookAlongProps) {
  const [phase, setPhase] = useState<Phase>('cooking')
  const [deducted, setDeducted] = useState(false)
  const { timers, dismiss: dismissTimer } = useCookingTimers()
  // #489/#490: an amendment confirmed mid-cook is read once, when the cook opens;
  // the steps, the pantry check and the deduction all use it.
  const [amended] = useState(() => getAmendedIngredients(recipe.id))
  const cookRecipe = amended ? { ...recipe, ingredients: toRecipeIngredients(amended) } : recipe

  // Finished timers have done their job once the cook is over (#913 ghost chips
  // came from the dock; this just stops them outliving the cook). Running ones
  // stay: the user may still have something in the oven.
  const clearFinishedTimers = () => {
    for (const t of timers) if (t.status === 'completed') dismissTimer(t.id)
  }

  const abandon = () => {
    track('cook_abandoned', { kind: 'recipe', target_id: recipe.id })
    clearActiveCookSession(recipe.id)
    clearFinishedTimers()
    onClose('abandoned')
  }

  const finishWithoutPantry = () => {
    // A finish with a pantry update is counted by `endCookSession` (CookModal's
    // confirm); this is the other way to reach the end of the cook.
    track('cook_finished', { kind: 'recipe', target_id: recipe.id })
    clearActiveCookSession(recipe.id)
    clearFinishedTimers()
    setDeducted(false)
    setPhase('feedback')
  }

  const leave = () => onClose('finished')

  if (phase === 'feedback') {
    return (
      <div
        className="font-sans fixed inset-0 z-[9990] flex items-center justify-center overflow-y-auto px-5 py-6"
        style={{ background: 'var(--color-bg)' }}
        data-testid="recipe-cook-feedback-screen"
      >
        <div className="w-full max-w-[440px]">
          <CookFeedbackStep
            title={recipe.title}
            headline={deducted ? 'Pantry updated!' : 'Nicely done!'}
            onSubmit={(answers) => {
              // Fire and forget: feedback never holds up leaving the cook.
              void submitFeedback({ recipeId: recipe.id, ...answers, deducted })
              leave()
            }}
            onSkip={leave}
          />
        </div>
      </div>
    )
  }

  return (
    <>
      <GuidedCookFlow
        recipe={cookRecipe}
        initialStep={initialStep}
        onStepsResolved={onStepsResolved}
        prep={
          <>
            <UncheckedNote saved flags={recipe} className="mb-3" />
            <CookPantryCheck recipeId={recipe.id} amendedIngredients={amended} />
          </>
        }
        onExit={abandon}
        onAbandon={abandon}
        onFinish={() => setPhase('deducting')}
        onFinishWithoutPantry={finishWithoutPantry}
      />
      {phase === 'deducting' && (
        <CookModal
          layer="cook"
          recipeId={recipe.id}
          recipeTitle={recipe.title}
          isDraft={Boolean(recipe.is_draft)}
          amendedIngredients={amended}
          onAddToLibrary={recipe.is_draft ? () => promoteRecipeDraft(recipe.id) : undefined}
          onClose={() => setPhase((p) => (p === 'deducting' ? 'cooking' : p))}
          onCooked={() => {
            clearActiveCookSession(recipe.id)
            clearFinishedTimers()
            setDeducted(true)
            onCooked?.()
          }}
          onDone={() => setPhase('feedback')}
        />
      )}
    </>
  )
}
