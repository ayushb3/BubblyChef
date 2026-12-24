'use client'

/**
 * One chat turn, drawn by what the reply carries: a send failure, an AI-error
 * reply, a mid-cook amendment, the confirm band, brainstorm ideas, saved-recipe
 * and saved-meal matches, meal options and the compact meal card, a recipe card,
 * a pantry proposal or clarification, or plain markdown with follow-up chips.
 * Moved out of the old `/chat` page unchanged (Kitchen Answers PRD, "Rework > Chat").
 */

import { motion } from 'framer-motion'
import BubblesMascot from '@/components/ui/BubblesMascot'
import MessageBubble from '@/components/chat/MessageBubble'
import PostMessageChips from '@/components/chat/PostMessageChips'
import RecipeCard, { compactPropsFromProposal, compactPropsFromSavedMeal } from '@/components/recipes/RecipeCard'
import PantryProposalCard from '@/components/chat/PantryProposalCard'
import ClarificationCard from '@/components/chat/ClarificationCard'
import BrainstormOptions from '@/components/chat/BrainstormOptions'
import SavedRecipeMatches from '@/components/chat/SavedRecipeMatches'
import AllergyUncheckedNote from '@/components/recipes/AllergyUncheckedNote'
import { uncheckedFlags } from '@/lib/unchecked'
import ConfirmBand from '@/components/chat/ConfirmBand'
import CookingAmendmentCard from '@/components/chat/CookingAmendmentCard'
import type {
  AmendmentCardState,
  ChatMessage,
  ChatRecipeData,
  PantryProposalData,
  RecipeAmendmentProposal,
  PantryProposalAction,
  MealOption,
  MealProposal,
  SavedRecipeMatch,
} from '@/types/chat'
import {
  getBrainstormIdeas,
  getSavedRecipeMatches,
  getSavedMealMatches,
  getClarificationSuggestions,
  getFollowUpSuggestions,
  getAiErrorKind,
  isFollowUpsPending,
  buildClarificationText,
  getConfirmOptions,
  isMealOptionsProposal,
  isMealProposal,
  isRecipeAmendmentProposal,
} from '@/types/chat'
import {
  resolveChips,
  resolveAiErrorChips,
  resolveSendFailureChips,
  type ChipConfig,
  type ChipAction,
} from '@/lib/chat-chips'

export interface MessageRendererProps {
  message: ChatMessage
  isLastAssistant: boolean
  isStreaming: boolean
  isLastSettledAssistant: boolean
  /** The user message this reply answers — what "Try again" resends on an AI-error reply (#732). */
  retryText?: string
  proposalState?: 'pending' | 'approving' | 'approved' | 'rejected' | 'failed'
  proposalError?: string
  failedNames?: string[]
  /** State / reason / actionability of an "Update what I'm cooking" card (#489). */
  amendmentState: AmendmentCardState
  amendmentError?: string
  amendmentActionable: boolean
  onApplyAmendment: () => void
  onDismissAmendment: () => void
  saveState: 'idle' | 'saving' | 'saved' | 'error'
  onApprove: () => void
  onReject: () => void
  /** Called when the user edits a qty/unit inline on a proposal action row. */
  onActionsChange: (actions: PantryProposalAction[]) => void
  onSave: (recipe: ChatRecipeData) => void
  savedRecipeId: string | null
  /** True when savedRecipeId points to a draft row (not yet a real library entry). */
  isSavedDraft: boolean
  /** Visual state for cook buttons — 'pending' while a draft POST is in flight. */
  cookState: 'idle' | 'pending' | 'started'
  onCookWithMe: (recipe: ChatRecipeData) => void
  onAlreadyMade: (recipe: ChatRecipeData) => void
  onTryAnother: () => void
  onChipTap: (chip: ChipConfig) => void
  /** Action-kind pill tap (issue #651, §4) — save_meal / open_meal / open_scan. */
  onChipAction: (action: ChipAction) => void
  onPickIdea: (idea: string) => void
  onPickSavedRecipe: (match: SavedRecipeMatch) => void
  /** "Make it a meal" on a chat recipe card (issue #651 PR B). */
  onMakeMealFromRecipe: (recipe: ChatRecipeData) => void
  /** "Make it a meal" on a saved-recipe lookup card. */
  onMakeMealFromMatch: (match: SavedRecipeMatch) => void
  /** False while a cook is pinned in chat: no make-it-a-meal buttons then. */
  makeMealAvailable: boolean
  /** Called when the user taps a confirm-band button (#416 AC3). */
  onConfirmChoice: (
    forcedIntent: 'recipe_card' | 'recipe_brainstorm',
    label: string,
    source?: string,
  ) => void
  /** Stage text in the input field (clarification pill selections). */
  onStageText: (text: string) => void
  /** Meal chat (issue #650) — a tap on an option card. */
  onPickMealOption: (option: MealOption) => void
  /** A saved meal from the lookup (issue #760): open the existing meal by id. */
  onOpenSavedMeal: (mealId: string) => void
  /** Compact meal card — Open meal / Save meal. */
  onOpenMeal: (proposal: MealProposal) => void
  onSaveMeal: (proposal: MealProposal) => void
  mealOpenState: 'idle' | 'pending' | 'opened'
  mealSaveState: 'idle' | 'saving' | 'saved' | 'error'
  /** Bumped by a "Save this meal" pill tap — see the compact RecipeCard's `focusSaveToken`. */
  mealSaveFocusToken: number
}

export default function MessageRenderer({
  message,
  isLastAssistant,
  isStreaming,
  isLastSettledAssistant,
  retryText,
  proposalState,
  proposalError,
  failedNames,
  amendmentState,
  amendmentError,
  amendmentActionable,
  onApplyAmendment,
  onDismissAmendment,
  saveState,
  onApprove,
  onReject,
  onActionsChange,
  onSave,
  savedRecipeId,
  isSavedDraft,
  cookState,
  onCookWithMe,
  onAlreadyMade,
  onTryAnother,
  onChipTap,
  onChipAction,
  onPickIdea,
  onPickSavedRecipe,
  onMakeMealFromRecipe,
  onMakeMealFromMatch,
  makeMealAvailable,
  onConfirmChoice,
  onStageText,
  onPickMealOption,
  onOpenSavedMeal,
  onOpenMeal,
  onSaveMeal,
  mealOpenState,
  mealSaveState,
  mealSaveFocusToken,
}: MessageRendererProps) {
  // User messages — simple bubble
  if (message.role === 'user') {
    return (
      <motion.div
        // useChatScroll anchors a sent message to the top by this attribute (#811).
        data-chat-user-message={message.id}
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ type: 'spring', stiffness: 300, damping: 20 }}
      >
        <MessageBubble message={message} />
      </motion.div>
    )
  }

  const mascotState = isLastAssistant && isStreaming ? 'thinking' : 'happy'
  const intent = message.intent ?? message.response?.intent

  // A send that never completed (#847): Retry first, then Dismiss. No generic
  // follow-ups, which would only fail the same way.
  if (message.sendFailure) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ type: 'spring', stiffness: 300, damping: 20 }}
      >
        <div className="flex items-end gap-2">
          <BubblesMascot size={36} state={mascotState} animate={false} className="flex-shrink-0 mb-1" />
          <MessageBubble message={message} />
        </div>
        {isLastSettledAssistant && (
          <PostMessageChips
            chips={resolveSendFailureChips()}
            onChipTap={onChipTap}
            onChipAction={onChipAction}
          />
        )}
      </motion.div>
    )
  }

  // A canned AI-failure reply (#732): no normal follow-ups, which would only
  // fail the same way, and at most one "Try again" that resends the last message.
  const aiErrorKind = getAiErrorKind(message.response)
  if (aiErrorKind) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ type: 'spring', stiffness: 300, damping: 20 }}
      >
        <div className="flex items-end gap-2">
          <BubblesMascot size={36} state={mascotState} animate={false} className="flex-shrink-0 mb-1" />
          <MessageBubble message={message} />
        </div>
        {isLastSettledAssistant && (
          <PostMessageChips
            chips={resolveAiErrorChips(aiErrorKind, retryText)}
            onChipTap={onChipTap}
            onChipAction={onChipAction}
          />
        )}
      </motion.div>
    )
  }

  // Mid-cook amendment (#489): the reply text plus the "Update what I'm cooking"
  // card. Checked first: an amendment turn carries no pantry or recipe payload.
  const amendmentProposal: RecipeAmendmentProposal | null = isRecipeAmendmentProposal(
    message.response?.proposal,
  )
    ? (message.response?.proposal as RecipeAmendmentProposal)
    : null
  if (amendmentProposal) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ type: 'spring', stiffness: 300, damping: 20 }}
      >
        <div className="flex items-end gap-2">
          <BubblesMascot size={36} state={mascotState} animate={false} className="flex-shrink-0 mb-1" />
          <div className="flex flex-col gap-2 items-start min-w-0">
            {message.content && <MessageBubble message={message} />}
            <CookingAmendmentCard
              proposal={amendmentProposal}
              state={amendmentState}
              actionable={amendmentActionable}
              errorMessage={amendmentError}
              onApply={onApplyAmendment}
              onDismiss={onDismissAmendment}
            />
          </div>
        </div>
      </motion.div>
    )
  }

  // Confirm-choice band — renders before brainstorm so the explicit
  // next_action gate fires first. The band fires when the backend can't
  // decide between "tweak this" and "start fresh" (#416 AC3).
  if (message.response?.next_action === 'confirm_choice') {
    const confirmOptions = getConfirmOptions(message.response)
    if (confirmOptions.length > 0) {
      return (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ type: 'spring', stiffness: 300, damping: 20 }}
        >
          <div className="flex items-end gap-2">
            <BubblesMascot size={36} state={mascotState} animate={false} className="flex-shrink-0 mb-1" />
            <div className="flex flex-col gap-2 items-start">
              {message.content && <MessageBubble message={message} />}
              <ConfirmBand
                options={confirmOptions}
                onSelect={(forcedIntent, label) =>
                  onConfirmChoice(forcedIntent, label, message.confirmSource)
                }
                disabled={!isLastSettledAssistant}
              />
            </div>
          </div>
        </motion.div>
      )
    }
  }

  // Brainstorm intent — render intro bubble + tappable idea cards
  // Falls through to plain markdown if metadata.brainstorm_ideas is absent (backward compat).
  if (intent === 'recipe_brainstorm') {
    const ideas = getBrainstormIdeas(message.response)
    if (ideas.length > 0) {
      return (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ type: 'spring', stiffness: 300, damping: 20 }}
        >
          <div className="flex items-end gap-2">
            <BubblesMascot size={36} state={mascotState} animate={false} className="flex-shrink-0 mb-1" />
            <div className="flex flex-col gap-2 items-start">
              {message.content && <MessageBubble message={message} />}
              <BrainstormOptions
                ideas={ideas}
                onSelect={onPickIdea}
                disabled={!isLastSettledAssistant}
                unchecked={uncheckedFlags(message.response?.metadata)}
              />
            </div>
          </div>
        </motion.div>
      )
    }
  }

  // Saved-recipe lookup intent — render intro bubble + ranked/single match
  // cards. Zero matches falls through to the plain markdown reply (the
  // assistant's "none found" text stands alone with the existing chips);
  // metadata absence falls through the same way (backward compat, matching
  // the brainstorm branch above). Follow-up chips (My saved recipes /
  // Generate a new one) still render below the cards — they're the escape
  // hatch when the matches are wrong, and dropping them here was a
  // regression the issue didn't ask for (PR #614 review, finding 2).
  if (intent === 'saved_recipe_lookup') {
    const matches = getSavedRecipeMatches(message.response)
    // Saved meals (issue #760) lead: the user said "dinner"/"meal". Each is an
    // existing row, so the card opens it by id and its Save is already done.
    const mealMatches = getSavedMealMatches(message.response)
    if (matches.length > 0 || mealMatches.length > 0) {
      return (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ type: 'spring', stiffness: 300, damping: 20 }}
        >
          <div className="flex items-end gap-2">
            <BubblesMascot size={36} state={mascotState} animate={false} className="flex-shrink-0 mb-1" />
            <div className="flex min-w-0 flex-1 flex-col gap-2 items-start">
              {message.content && <MessageBubble message={message} />}
              {mealMatches.map((meal) => (
                <RecipeCard
                  key={meal.id}
                  variant="compact"
                  {...compactPropsFromSavedMeal(meal)}
                  onOpen={() => onOpenSavedMeal(meal.id)}
                  onSave={() => {}}
                  saveState="saved"
                />
              ))}
              {matches.length > 0 && (
                <SavedRecipeMatches
                  matches={matches}
                  onSelect={onPickSavedRecipe}
                  onMakeMeal={makeMealAvailable ? onMakeMealFromMatch : undefined}
                  disabled={!isLastSettledAssistant}
                />
              )}
            </div>
          </div>
          {isLastSettledAssistant && !isFollowUpsPending(message.response) && (
            <PostMessageChips
              chips={resolveChips(intent, getFollowUpSuggestions(message.response))}
              onChipTap={onChipTap}
              onChipAction={onChipAction}
            />
          )}
        </motion.div>
      )
    }
  }

  // Meal plan intent (issue #650) — option stage renders three tappable meal
  // option cards; the pick stage renders the compact meal card. Falls through
  // to the plain markdown reply for anything else (a model failure that
  // never produced a proposal, matching the existing recipe/brainstorm
  // fallback pattern) — the generic chat error text plus a resend is the
  // retry affordance, same as every other intent.
  if (intent === 'meal_plan') {
    const proposal = message.response?.proposal
    // Drawn for every option set, picked or not (#847): a restored thread carries
    // `pick_meal` only on the newest unpicked set, and older or picked sets must
    // still show their cards, read-only.
    if (isMealOptionsProposal(proposal)) {
      const pickable = message.response?.next_action === 'pick_meal' && isLastSettledAssistant
      return (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ type: 'spring', stiffness: 300, damping: 20 }}
        >
          <div className="flex items-end gap-2">
            <BubblesMascot size={36} state={mascotState} animate={false} className="flex-shrink-0 mb-1" />
            <div className="flex min-w-0 flex-1 flex-col gap-2 items-start">
              {message.content && <MessageBubble message={message} />}
              {proposal.options.length > 0 && <AllergyUncheckedNote flags={proposal} />}
              {proposal.options.length > 0 && (
                <div
                  className="flex w-full flex-col gap-3"
                  role="list"
                  aria-label="Meal options — tap one to build it"
                >
                  {proposal.options.map((option, i) => (
                    <RecipeCard
                      key={option.option_id}
                      variant="option"
                      option={option}
                      index={i}
                      onSelect={onPickMealOption}
                      disabled={!pickable}
                    />
                  ))}
                </div>
              )}
            </div>
          </div>
          {isLastSettledAssistant && !isFollowUpsPending(message.response) && (
            <PostMessageChips
              chips={resolveChips(intent, getFollowUpSuggestions(message.response), proposal.proposal_type, {
                fixedMain: Boolean(proposal.fixed_main),
              })}
              onChipTap={onChipTap}
              onChipAction={onChipAction}
            />
          )}
        </motion.div>
      )
    }
    if (isMealProposal(proposal)) {
      const mealSaved = mealSaveState === 'saving' || mealSaveState === 'saved'
      return (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ type: 'spring', stiffness: 300, damping: 20 }}
        >
          <div className="flex items-end gap-2">
            <BubblesMascot size={36} state={mascotState} animate={false} className="flex-shrink-0 mb-1" />
            <div className="flex min-w-0 flex-1 flex-col gap-2 items-start">
              {message.content && <MessageBubble message={message} />}
              <RecipeCard
                variant="compact"
                {...compactPropsFromProposal(proposal)}
                onOpen={() => onOpenMeal(proposal)}
                onSave={() => onSaveMeal(proposal)}
                openState={mealOpenState}
                saveState={mealSaveState}
                focusSaveToken={mealSaveFocusToken}
              />
            </div>
          </div>
          {isLastSettledAssistant && !isFollowUpsPending(message.response) && (
            <PostMessageChips
              chips={resolveChips(intent, getFollowUpSuggestions(message.response), 'meal', { mealSaved })}
              onChipTap={onChipTap}
              onChipAction={onChipAction}
            />
          )}
        </motion.div>
      )
    }
  }

  // Recipe card intent
  if (
    (intent === 'recipe_card' || intent === 'recipe_generation') &&
    message.response?.proposal
  ) {
    const rawProposal = message.response.proposal as { recipe?: ChatRecipeData } | ChatRecipeData
    const recipe = (rawProposal && 'recipe' in rawProposal && rawProposal.recipe)
      ? rawProposal.recipe
      : rawProposal as ChatRecipeData
    return (
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ type: 'spring', stiffness: 300, damping: 20 }}
      >
        <div className="flex items-end gap-2">
          <BubblesMascot size={36} state={mascotState} animate={false} className="flex-shrink-0 mb-1" />
          <div className="flex min-w-0 flex-1 flex-col gap-2 items-start">
            {message.content && (
              <MessageBubble message={message} />
            )}
            <RecipeCard
              variant="chat"
              recipe={recipe}
              onSave={() => onSave(recipe)}
              onTryAnother={onTryAnother}
              saveState={saveState}
              savedRecipeId={savedRecipeId}
              isSavedDraft={isSavedDraft}
              cookState={cookState}
              onCookWithMe={() => onCookWithMe(recipe)}
              onAlreadyMade={() => onAlreadyMade(recipe)}
              onMakeMeal={
                makeMealAvailable && cookState !== 'started'
                  ? () => onMakeMealFromRecipe(recipe)
                  : undefined
              }
              makeMealDisabled={isStreaming}
            />
          </div>
        </div>
      </motion.div>
    )
  }

  // Pantry proposal intent — a proposal can legitimately carry zero actions
  // (every item the user mentioned was too generic — "veggies", "dairy
  // stuff" — to write to the pantry). useChat's onDone already merges that
  // turn's clarification terms into an earlier still-open card when one
  // exists (message.response.metadata.clarification_suggestions carries the
  // accumulated set), so the two render branches below are: a card with
  // actions (optionally plus merged clarification pills), or — only when
  // there was nothing earlier to merge into — ClarificationCard standalone.
  // If there are no suggestions either (LLM call failed, or none were
  // vague), fall through to the plain text bubble, which still carries the
  // assistant's clarifying question.
  const pantryProposal =
    intent === 'pantry_update' ? (message.response?.proposal as PantryProposalData | undefined) : undefined
  const clarificationTerms =
    intent === 'pantry_update' ? getClarificationSuggestions(message.response) : []
  if (pantryProposal && pantryProposal.actions.length > 0) {
    const proposal = pantryProposal
    return (
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ type: 'spring', stiffness: 300, damping: 20 }}
      >
        <div className="flex items-end gap-2">
          <BubblesMascot size={36} state={mascotState} animate={false} className="flex-shrink-0 mb-1" />
          <div className="flex flex-col gap-2 items-start">
            {message.content && (
              <MessageBubble message={message} />
            )}
            <PantryProposalCard
              proposal={proposal}
              onApprove={onApprove}
              onReject={onReject}
              state={proposalState ?? 'pending'}
              error={proposalError}
              failedNames={failedNames}
              clarificationTerms={clarificationTerms}
              onStagePick={(sel) => onStageText(buildClarificationText(sel))}
              onActionsChange={onActionsChange}
            />
          </div>
        </div>
      </motion.div>
    )
  }
  if (pantryProposal && clarificationTerms.length > 0) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ type: 'spring', stiffness: 300, damping: 20 }}
      >
        <div className="flex items-end gap-2">
          <BubblesMascot size={36} state={mascotState} animate={false} className="flex-shrink-0 mb-1" />
          <div className="flex flex-col gap-2 items-start">
            {message.content && (
              <MessageBubble message={message} />
            )}
            <ClarificationCard
              terms={clarificationTerms}
              onStagePick={(sel) => onStageText(buildClarificationText(sel))}
              disabled={proposalState !== undefined && proposalState !== 'pending'}
            />
          </div>
        </div>
      </motion.div>
    )
  }

  // Default: text message with markdown (skip empty streaming messages — typing indicator handles those)
  if (!message.content && isLastAssistant) return null
  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ type: 'spring', stiffness: 300, damping: 20 }}
    >
      <div className="flex items-end gap-2">
        <BubblesMascot size={36} state={mascotState} animate={false} className="flex-shrink-0 mb-1" />
        <MessageBubble message={message} streaming={isLastAssistant && isStreaming} />
      </div>
      {/* Follow-up affordances — only under the last settled assistant reply.
          Recipe-card and pantry-proposal messages carry their own actions. */}
      {/* While the context-aware chips are still on their way (issue #498)
          show none rather than flashing the static set and swapping it out. */}
      {isLastSettledAssistant && !isFollowUpsPending(message.response) && (
        <PostMessageChips
          chips={resolveChips(intent, getFollowUpSuggestions(message.response))}
          onChipTap={onChipTap}
          onChipAction={onChipAction}
        />
      )}
    </motion.div>
  )
}
