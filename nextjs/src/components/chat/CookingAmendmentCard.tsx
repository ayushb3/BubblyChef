'use client'

import { titleCase } from '@/lib/format'
import { formatIngredientAmount } from '@/lib/ingredient-amount'
import SpringButton from '@/components/ui/SpringButton'
import PixelPanel from '@/components/ui/PixelPanel'
import ChatCardHeader from './ChatCardHeader'
import type { AmendmentCardState, RecipeAmendmentProposal } from '@/types/chat'

interface CookingAmendmentCardProps {
  proposal: RecipeAmendmentProposal
  state: AmendmentCardState
  /**
   * False for a card that can no longer be acted on: an older amendment, one for
   * a recipe that is not the one being cooked, or one restored from history with
   * no turn to confirm against. A pending card that is not actionable shows no
   * buttons (#490: never a live button that cannot work).
   */
  actionable: boolean
  errorMessage?: string
  onApply: () => void
  onDismiss: () => void
}

/**
 * The in-thread "Update what I'm cooking" card (#489, folding in #303): the full
 * amended ingredient list the model proposed, with one confirm and one decline.
 * Confirming changes what this cook deducts from the pantry; it never edits the
 * saved library recipe.
 */
export default function CookingAmendmentCard({
  proposal,
  state,
  actionable,
  errorMessage,
  onApply,
  onDismiss,
}: CookingAmendmentCardProps) {
  const applying = state === 'applying'
  const showButtons = actionable && (state === 'pending' || applying || state === 'failed')

  return (
    <PixelPanel
      entrance
      data-testid="cooking-amendment-card"
      contentClassName="p-0"
      className="max-w-[85%] mr-1 mb-1"
    >
      <ChatCardHeader
        emoji="🍲"
        emojiLabel="pot"
        title={proposal.recipe_title ? `${proposal.recipe_title}, your way` : 'Your changes'}
      />

      <div className="px-4 py-3 flex flex-col gap-2">
        {proposal.change_summary && (
          <p className="text-sm text-[var(--color-text)]">{proposal.change_summary}</p>
        )}
        <ul className="flex flex-col gap-1">
          {proposal.amended_ingredients.map((ing, i) => {
            // No "count", plural units, fractions, and a count of a spice is "to taste" (#892, #901).
            const amount = formatIngredientAmount(ing.name, ing.quantity, ing.unit)
            return (
              <li key={`${ing.name}-${i}`} className="flex items-baseline justify-between gap-3 text-sm">
                <span className="text-[var(--color-text)]">
                  <span>{titleCase(amount.name)}</span>
                  {ing.optional && <span className="text-[var(--color-muted)]"> (optional)</span>}
                </span>
                <span className="text-[var(--color-muted)] shrink-0">{amount.quantityText}</span>
              </li>
            )
          })}
        </ul>
      </div>

      <div className="px-4 py-3 border-t-2 border-[var(--color-border)]">
        {state === 'failed' && actionable && (
          <p role="alert" className="text-xs text-[var(--color-alert-text)] mb-2">
            {errorMessage ?? "Couldn't update what you're cooking. Please try again."}
          </p>
        )}
        {showButtons ? (
          <div className="flex gap-2">
            <SpringButton
              onClick={onApply}
              disabled={applying}
              className="flex-1 py-2 px-3 rounded-full text-sm font-semibold bg-[var(--color-action-add-bg)] text-[var(--color-action-add-text)] hover:bg-[var(--color-action-add-hover)] disabled:opacity-60"
            >
              {applying ? 'Updating…' : state === 'failed' ? 'Try again' : "Update what I'm cooking"}
            </SpringButton>
            <SpringButton
              onClick={onDismiss}
              disabled={applying}
              className="flex-1 py-2 px-3 rounded-full text-sm font-semibold border border-[var(--color-border)] bg-[var(--color-paper)] text-[var(--color-muted)] disabled:opacity-60"
            >
              Keep original
            </SpringButton>
          </div>
        ) : state === 'applied' ? (
          <p role="status" className="text-sm font-semibold text-[var(--color-action-add-done)]">
            ✓ Updated. When you finish, your pantry update will use this list.
          </p>
        ) : state === 'dismissed' ? (
          <p role="status" className="text-sm text-[var(--color-muted)]">
            Kept the original recipe.
          </p>
        ) : (
          <p role="status" className="text-sm text-[var(--color-muted)]">
            Not applied.
          </p>
        )}
      </div>
    </PixelPanel>
  )
}
