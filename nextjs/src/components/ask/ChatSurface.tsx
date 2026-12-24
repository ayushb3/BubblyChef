'use client'

/**
 * The Ask Bubbles conversation: header, cook banner, seed card, thread and
 * composer. This was the `/chat` page (Kitchen Answers PRD, "Rework > Chat");
 * it now lives inside the overlay (`AskBubblesHost`) and reads its seed query
 * through `ChatLocation` instead of the address bar. The pieces it used to hold
 * inline are their own modules beside it:
 *
 *  - `use-cooking-pin.ts`      the COOKING banner, its amendments and context
 *  - `use-chat-recipe-cards.ts` recipe card Save / Cook / CookModal target
 *  - `use-chat-meal-cards.ts`   meal card Open / Save
 *  - `MessageRenderer.tsx`      one turn, drawn by what the reply carries
 *  - `ChatEmptyState.tsx`, `ChatComposer.tsx`
 */

import { useState, useEffect, useRef, useMemo, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { AnimatePresence } from 'framer-motion'
import BubblesHeader from '@/components/layout/BubblesHeader'
import CookingContextCard from '@/components/chat/CookingContextCard'
import ChatContextCard from '@/components/chat/ChatContextCard'
import JumpToLatestPill from '@/components/chat/JumpToLatestPill'
import TimerCard from '@/components/timers/TimerCard'
import TimerPill from '@/components/timers/TimerPill'
import TypingIndicator from '@/components/chat/TypingIndicator'
import MealOpenWaitingCard from '@/components/chat/MealOpenWaitingCard'
import CookModal from '@/components/recipes/CookModal'
import { useChatViewportLock } from '@/hooks/useChatViewportLock'
import { useChat } from '@/hooks/useChat'
import { useChatScroll } from '@/hooks/useChatScroll'
import { checkAIHealth } from '@/lib/api/chat'
import { promoteRecipeDraft } from '@/lib/api/recipes'
import { fixedMainForCard } from '@/lib/meal-chat-helpers'
import { deriveChatSeed, makeMealMessage, type ChatSeed } from '@/lib/chat-seed'
import { isCookSessionEnded } from '@/lib/cook-session'
import { recipeCookHref } from '@/lib/recipe-cook-href'
import { useCookingTimers } from '@/lib/useCookingTimers'
import { useStarterContext } from '@/lib/api/starter-context'
import type { ChatRecipeData, MealOption, MealProposal, SavedRecipeMatch } from '@/types/chat'
import { isMealProposal } from '@/types/chat'
import type { ChipConfig, ChipAction } from '@/lib/chat-chips'
import type { ChatLocation } from './chat-location'
import { useCookingPin } from './use-cooking-pin'
import { useChatRecipeCards } from './use-chat-recipe-cards'
import { useChatMealCards } from './use-chat-meal-cards'
import MessageRenderer from './MessageRenderer'
import ChatEmptyState from './ChatEmptyState'
import ChatComposer from './ChatComposer'

export interface ChatSurfaceProps {
  location: ChatLocation
  /**
   * Request context for a seed's auto-send (`openAskBubbles({ requestContext })`),
   * merged over the seed's own (`meal` sets `meal_fixed_main`).
   */
  seedContext?: Record<string, unknown>
  /** The header's right slot: the overlay's close key. */
  headerRightSlot?: ReactNode
  /**
   * Whether the surface is on screen. The document scroll lock only holds while
   * it is (the overlay stays mounted while closed, so a reply keeps streaming).
   */
  active?: boolean
  /** The bottom nav has slid away while you type (issue #951). */
  tabsAway?: boolean
  /** Sizing for the column; the overlay passes its own height. */
  className?: string
}

export default function ChatSurface({
  location,
  seedContext,
  headerRightSlot,
  active = true,
  tabsAway = false,
  className = 'h-full',
}: ChatSurfaceProps) {
  // The message list below is the only thing meant to scroll: lock the document
  // while the surface shows and undo any scroll it still gets (issues #731, #900).
  useChatViewportLock(active)

  const queryClient = useQueryClient()
  const params = location.params
  // The cook hand-off: `cooking=<recipeId>`. Changing recipes changes the
  // param, so the context resets for free when the user cooks again.
  const cookingRecipeId = params.get('cooking')

  // Seeds: `tip`, `use`, `plan`, `meal`, `suggest`, `ask` (chat-seed.ts). Null
  // for a bare open, which resumes the last conversation. The cook hand-off
  // wins if both are somehow present.
  const urlSeed = useMemo(() => {
    if (cookingRecipeId) return null
    const derived = deriveChatSeed(params)
    if (!derived || !seedContext) return derived
    return { ...derived, context: { ...(derived.context ?? {}), ...seedContext } }
  }, [cookingRecipeId, params, seedContext])
  // Seeds are one-shot (#854): once the auto-send fires they are dropped from
  // the query so a reopen doesn't send again. The seed itself is held here so
  // its card (and the no-resume rule) outlive the dropped query.
  const [heldSeed, setHeldSeed] = useState<ChatSeed | null>(urlSeed)
  // Adjusting state while rendering, the documented pattern for state derived
  // from a prop: it keeps up with a seed that arrives or changes.
  if (urlSeed && urlSeed.key !== heldSeed?.key) setHeldSeed(urlSeed)
  const seed = urlSeed ?? heldSeed

  // `new=1` (#854): a fresh conversation with the starter chips instead of
  // resuming the last thread. Read once at mount, then dropped.
  const [freshChat] = useState(() => params.get('new') === '1')
  const freshStrippedRef = useRef(false)
  useEffect(() => {
    if (!freshChat || freshStrippedRef.current) return
    freshStrippedRef.current = true
    location.dropParams()
  }, [freshChat, location])

  // #265 — a seed (or the cook hand-off) starts a fresh conversation rather than
  // silently resuming whatever was last open. A bare open resumes.
  const {
    messages,
    isStreaming,
    isResuming,
    proposalStates,
    proposalErrors,
    proposalFailedNames,
    amendmentStates,
    amendmentErrors,
    sendMessage,
    sendChipMessage,
    sendConfirmChoice,
    retryFailedSend,
    dismissFailedSend,
    cancelStream,
    startNewChat,
    approveProposal,
    rejectProposal,
    updateProposalActions,
    applyAmendment,
    dismissAmendment,
  } = useChat({ skipResume: Boolean(seed) || Boolean(cookingRecipeId) || freshChat })

  const [input, setInput] = useState('')
  const [aiAvailable, setAiAvailable] = useState(true)
  const [dismissedSeedKey, setDismissedSeedKey] = useState<string | null>(null)
  // The option a meal-option tap picked, and the id of the message it was tapped
  // on (issue #887): the waiting card shows only for the turn that directly
  // follows that message and carries the option's title.
  const [pickedOption, setPickedOption] = useState<{ option: MealOption; afterId: string } | null>(null)
  /**
   * One clock read per empty state (issue #651, §4/§12). Reset on "New Chat" so a
   * session spanning a time-of-day boundary gets a fresh pill set.
   */
  const [mountedAt, setMountedAt] = useState(() => new Date())
  const inputRef = useRef<HTMLInputElement>(null)
  // The recipe only needs to ride along on the first message — the backend
  // pins it to the conversation session for subsequent turns.
  const contextSentRef = useRef(false)
  // Same one-shot idiom for the seeded auto-send: fires once per mount.
  const seedSentRef = useRef(false)

  // Timers live in the header here, not in the dock (issue #951).
  const { timers } = useCookingTimers()
  const [timersOpen, setTimersOpen] = useState(false)
  const showTimers = timersOpen && timers.length > 0
  if (timersOpen && timers.length === 0) setTimersOpen(false)

  const recipes = useChatRecipeCards()
  // Closing the chat puts away what was open inside it. The phone's Back can
  // close it from under the cook sheet, whose focus trap must not outlive it.
  const [wasActive, setWasActive] = useState(active)
  if (wasActive !== active) {
    setWasActive(active)
    if (!active) {
      setTimersOpen(false)
      recipes.setCookTarget(null)
    }
  }
  const meals = useChatMealCards(location.navigate)
  const pin = useCookingPin({
    cookingRecipeId,
    location,
    messages,
    isStreaming,
    contextSentRef,
    applyAmendment,
  })
  const { cookingRecipe } = pin

  useEffect(() => {
    checkAIHealth()
      .then((h) => setAiAvailable(h.ai_available))
      .catch(() => setAiAvailable(false))
  }, [])

  // Auto-send the seeded question so a tap on a home card lands straight on
  // Bubbly's answer. The seed rides in the message *text* (see chat-seed.ts).
  useEffect(() => {
    if (!urlSeed || seedSentRef.current) return
    seedSentRef.current = true
    // Consumed: drop its params (`heldSeed` keeps the card) (#854).
    location.dropParams()
    // The seed *is* the first message, so the cook-context slot is spent.
    contextSentRef.current = true
    if (urlSeed.context) {
      sendMessage(urlSeed.message, urlSeed.context)
    } else {
      sendMessage(urlSeed.message)
    }
  }, [urlSeed, sendMessage, location])

  const dismissSeedCard = () => {
    setDismissedSeedKey(seed?.key ?? null)
    location.replaceQuery('')
  }

  const handleNewChat = () => {
    // New conversation — the backend session is gone, so resend the context.
    contextSentRef.current = false
    // A seeded banner over an empty thread would be a lie; drop it.
    // `seedSentRef` stays set so the fresh thread doesn't auto-send again.
    if (seed) {
      setDismissedSeedKey(seed.key)
      location.replaceQuery('')
    }
    setMountedAt(new Date())
    setPickedOption(null)
    startNewChat()
  }

  const handleSend = () => {
    const text = input.trim()
    if (!text) return
    setInput('')
    sendMessage(text, pin.takeCookingContext())
  }

  const handleSuggestionClick = (suggestion: string) => {
    setInput('')
    sendMessage(suggestion, pin.takeCookingContext())
  }

  // Forwards a stamped pill's request context (issue #651, §1c/§4).
  const handleChipTap = (chip: ChipConfig) => {
    if (chip.context) {
      sendChipMessage(chip.message, chip.context)
    } else {
      sendChipMessage(chip.message)
    }
  }

  const handleStageText = (text: string) => {
    setInput(text)
    inputRef.current?.focus()
  }

  /**
   * Tapping a meal option card sends the option's title as the visible text with
   * the structured option id in context; the backend resolves it by id.
   */
  const handlePickMealOption = (option: MealOption) => {
    const last = messages[messages.length - 1]
    setPickedOption(last ? { option, afterId: last.id } : null)
    sendMessage(option.title, { meal_option_id: option.option_id })
  }

  /**
   * "Make it a meal" on a chat recipe card (issue #651 PR B). `sendMessage`, not
   * `sendChipMessage` (which aborts a live stream). The main is referenced by id
   * only when THIS card's own Save succeeded, so a draft is never linked.
   */
  const handleMakeMealFromCard = (msgId: string, recipe: ChatRecipeData) => {
    const savedId = recipes.saveStates[msgId] === 'saved' ? recipes.savedRecipeIds[msgId] : undefined
    sendMessage(makeMealMessage(recipe.title), {
      meal_fixed_main: fixedMainForCard(recipe, savedId),
    })
  }

  /** "Make it a meal" on a saved-recipe lookup card — the saved row, by id. */
  const handleMakeMealFromMatch = (match: SavedRecipeMatch) => {
    sendMessage(makeMealMessage(match.title), { meal_fixed_main: { recipe_id: match.id } })
  }

  /** An action-kind pill (issue #651, §4; #847 retry/dismiss). */
  const handleChipAction = (action: ChipAction, msgId: string, proposal?: MealProposal) => {
    switch (action) {
      case 'save_meal':
        meals.focusSaveMeal(msgId)
        break
      case 'open_meal':
        if (proposal) meals.handleOpenMeal(msgId, proposal)
        break
      case 'open_scan':
        location.navigate('/?add=scan')
        break
      case 'retry_send':
        retryFailedSend(msgId)
        break
      case 'dismiss_send': {
        // The unsent text goes back in the input (#847), unless the user has
        // already started typing something else there.
        const text = dismissFailedSend(msgId)
        setPickedOption(null)
        if (text) setInput((prev) => prev || text)
        inputRef.current?.focus()
        break
      }
    }
  }

  // "Cook this" on a saved-recipe match. One cook path (Kitchen Answers PRD):
  // like every other Cook button it opens the cook-along by id.
  const handlePickSavedRecipe = (match: SavedRecipeMatch) => {
    location.navigate(recipeCookHref(match.id, 'chat'))
  }

  const handleCookWithMe = (msgId: string, recipe: ChatRecipeData) => {
    recipes.markCookPending(msgId)
    recipes
      .ensureRecipeId(msgId, recipe)
      .then(({ id: recipeId }) => {
        // One cook path: Cook goes straight to the cook-along, whose first step
        // is the pantry check. It comes back here when it's over.
        location.navigate(recipeCookHref(recipeId, 'chat'))
      })
      .catch(() => {
        // POST failed — pending cleared in finally; buttons re-enable
      })
  }

  const handleAlreadyMade = (msgId: string, title: string, recipe: ChatRecipeData) => {
    recipes.markCookPending(msgId)
    recipes
      .ensureRecipeId(msgId, recipe)
      .then(({ id: recipeId, isDraft }) => {
        recipes.markCookStarted(msgId)
        recipes.setCookTarget({ recipeId, recipeTitle: title, isDraft })
      })
      .catch(() => {
        // POST failed — pending cleared in finally; buttons re-enable
      })
  }

  const handleFinishCooking = () => {
    if (!cookingRecipeId || !cookingRecipe) return
    // Two-tab double deduction guard (PR #475), checkpoint 1: re-check at the
    // moment of the tap, before ever opening the confirm sheet.
    if (isCookSessionEnded(cookingRecipeId)) {
      pin.endCookingSession(cookingRecipeId)
      return
    }
    const isDraft = recipes.draftRecipeIds.has(recipes.msgIdForRecipeId(cookingRecipeId) ?? '')
    recipes.setCookTarget({
      recipeId: cookingRecipeId,
      recipeTitle: cookingRecipe.title,
      isDraft,
    })
  }

  // The typing indicator shows while streaming with no content yet.
  const lastMsg = messages[messages.length - 1]
  const showTypingIndicator = isStreaming && lastMsg?.role === 'assistant' && !lastMsg.content

  // The reply to a meal-option tap is the one being waited on (issue #887).
  const pickAt = pickedOption ? messages.findIndex((m) => m.id === pickedOption.afterId) : -1
  // A pick is spent once its turn has settled, or when the message it was tapped
  // on is gone (new chat, a restored thread).
  if (pickedOption && (pickAt < 0 || (!isStreaming && messages.length >= pickAt + 3))) {
    setPickedOption(null)
  }
  const pickTurn = pickedOption && pickAt >= 0 ? messages[pickAt + 1] : undefined
  const waitingOption =
    showTypingIndicator &&
    pickedOption &&
    pickTurn?.role === 'user' &&
    pickTurn.content === pickedOption.option.title &&
    messages.length === pickAt + 3
      ? pickedOption.option
      : null

  const hasMessages = messages.length > 0

  // Anchor a sent message to the top and let the reply stream in below it (#811).
  const { scrollRef, threadRef, spacerRef, showJump, jumpToLatest } = useChatScroll({
    messages,
    isStreaming,
    hasThread: hasMessages || isResuming,
  })

  // Derived like the cook card: shown until the user dismisses this exact seed.
  const activeSeed = seed && seed.key !== dismissedSeedKey ? seed : null

  // Starter-pill context (issue #651, §4/§7) — only for the plain empty state.
  const starter = useStarterContext(!hasMessages && !isResuming && !cookingRecipeId && !seed)

  const { cookTarget } = recipes

  return (
    <div className={`flex flex-col ${className}`}>
      <div className="mx-auto flex min-h-0 w-full max-w-[640px] flex-1 flex-col">
        <BubblesHeader
          thinking={isStreaming}
          titleSlot={
            timers.length > 0 && (
              <TimerPill
                timers={timers}
                expanded={showTimers}
                onClick={() => setTimersOpen((o) => !o)}
              />
            )
          }
          leadingSlot={
            hasMessages && (
              <button
                type="button"
                onClick={handleNewChat}
                className="text-xs font-semibold text-[var(--color-primary-dark)] bg-[var(--color-surface)] px-3 py-1.5 rounded-full hover:bg-[var(--color-border)] transition-colors"
              >
                New Chat
              </button>
            )
          }
          rightSlot={headerRightSlot}
        />

        {/* In flow, so it pushes the messages down instead of covering them. */}
        {showTimers && <TimerCard />}

        {!aiAvailable && (
          <div className="mx-4 mt-3 px-4 py-2.5 bg-[var(--color-surface)] border border-[var(--color-border)] rounded-xl flex items-center gap-2 text-sm">
            <span>💤</span>
            <span className="text-[var(--color-text)]">
              Bubbly is taking a break — chat will be back soon. Your pantry and recipes still work.
            </span>
          </div>
        )}

        {/* Cook hand-off context — pinned above the thread rather than scrolling
            with it (#242). */}
        <AnimatePresence>
          {cookingRecipe && (
            <div className="flex-shrink-0 px-4 pt-4">
              <CookingContextCard
                title={cookingRecipe.title}
                ingredientCount={pin.amendedCook?.ingredients.length ?? cookingRecipe.ingredients.length}
                onDismiss={pin.dismissCookingCard}
                onFinishCooking={handleFinishCooking}
              />
            </div>
          )}
        </AnimatePresence>

        {/* The wrapper hosts the jump pill; the inner div is the one scroll
            container (#731), `relative` so the scroll hook can measure against it. */}
        <div className="relative flex flex-col flex-1 min-h-0">
          <div ref={scrollRef} className="relative flex-1 overflow-y-auto px-4 py-4">
            <AnimatePresence>
              {activeSeed && (
                <ChatContextCard
                  key={activeSeed.key}
                  emoji={activeSeed.card.emoji}
                  label={activeSeed.card.label}
                  title={activeSeed.card.title}
                  subtitle={activeSeed.card.subtitle}
                  dismissLabel={activeSeed.card.dismissLabel}
                  onDismiss={dismissSeedCard}
                />
              )}
            </AnimatePresence>

            {hasMessages || isResuming ? (
              <>
                <div ref={threadRef} className="flex flex-col gap-3">
                  {messages.map((msg, index) => {
                    const isLast = index === messages.length - 1
                    const proposal = msg.response?.proposal
                    return (
                      <MessageRenderer
                        key={msg.id}
                        message={msg}
                        isLastAssistant={isStreaming && msg.role === 'assistant' && isLast}
                        isStreaming={isStreaming}
                        isLastSettledAssistant={!isStreaming && msg.role === 'assistant' && isLast}
                        retryText={messages[index - 1]?.role === 'user' ? messages[index - 1].content : undefined}
                        proposalState={proposalStates[msg.id]}
                        proposalError={proposalErrors[msg.id]}
                        failedNames={proposalFailedNames?.[msg.id]}
                        amendmentState={amendmentStates?.[msg.id] ?? 'pending'}
                        amendmentError={amendmentErrors?.[msg.id]}
                        amendmentActionable={pin.isAmendmentActionable(msg)}
                        onApplyAmendment={() => pin.handleApplyAmendment(msg.id)}
                        onDismissAmendment={() => dismissAmendment(msg.id)}
                        saveState={recipes.saveStates[msg.id] ?? 'idle'}
                        onApprove={() => approveProposal(msg.id)}
                        onReject={() => rejectProposal(msg.id)}
                        onActionsChange={(actions) => updateProposalActions(msg.id, actions)}
                        onSave={(recipe) => recipes.handleSaveRecipe(msg.id, recipe)}
                        savedRecipeId={recipes.savedRecipeIds[msg.id] ?? null}
                        isSavedDraft={recipes.draftRecipeIds.has(msg.id)}
                        onCookWithMe={(recipe) => handleCookWithMe(msg.id, recipe)}
                        onAlreadyMade={(recipe) => {
                          const p = proposal as { recipe?: { title?: string }; title?: string } | null | undefined
                          handleAlreadyMade(msg.id, p?.recipe?.title ?? p?.title ?? 'Recipe', recipe)
                        }}
                        cookState={recipes.cookStateFor(msg.id)}
                        onTryAnother={() => sendChipMessage('Give me a different recipe')}
                        onChipTap={handleChipTap}
                        onChipAction={(action) =>
                          handleChipAction(action, msg.id, isMealProposal(proposal) ? proposal : undefined)
                        }
                        onPickIdea={(idea) => sendMessage(idea)}
                        onPickSavedRecipe={handlePickSavedRecipe}
                        onMakeMealFromRecipe={(recipe) => handleMakeMealFromCard(msg.id, recipe)}
                        onMakeMealFromMatch={handleMakeMealFromMatch}
                        makeMealAvailable={!cookingRecipe}
                        onConfirmChoice={(forcedIntent, label, source) =>
                          sendConfirmChoice(label, forcedIntent, source)
                        }
                        onStageText={handleStageText}
                        onPickMealOption={handlePickMealOption}
                        onOpenSavedMeal={(mealId) => location.navigate(`/meals/${mealId}`)}
                        onOpenMeal={(p) => meals.handleOpenMeal(msg.id, p)}
                        onSaveMeal={(p) => meals.handleSaveMeal(msg.id, p)}
                        mealOpenState={meals.mealOpenStates[msg.id] ?? 'idle'}
                        mealSaveState={meals.mealSaveStates[msg.id] ?? 'idle'}
                        mealSaveFocusToken={meals.mealSaveFocus[msg.id] ?? 0}
                      />
                    )
                  })}

                  <AnimatePresence>
                    {showTypingIndicator &&
                      (waitingOption ? (
                        <MealOpenWaitingCard
                          key="meal-open-waiting"
                          title={waitingOption.title}
                          dishes={waitingOption.dishes.map((d) => d.name)}
                        />
                      ) : (
                        <TypingIndicator key="typing" />
                      ))}
                  </AnimatePresence>
                </div>
                {/* Blank room under the thread so a sent message can scroll to the
                    top while its reply is still short. Height owned by useChatScroll. */}
                <div ref={spacerRef} aria-hidden="true" />
              </>
            ) : (
              <ChatEmptyState
                cooking={Boolean(cookingRecipe)}
                seeded={Boolean(activeSeed)}
                starter={starter}
                mountedAt={mountedAt}
                onSuggestion={handleSuggestionClick}
                onOpenScan={() => location.navigate('/?add=scan')}
              />
            )}
          </div>
          {/* The pill floats over the bottom of the list, so it never resizes the
              list or moves the composer (#900). */}
          {showJump && <JumpToLatestPill onClick={jumpToLatest} />}
        </div>
      </div>

      <ChatComposer
        inputRef={inputRef}
        value={input}
        onChange={setInput}
        onSend={handleSend}
        onStop={cancelStream}
        isStreaming={isStreaming}
        showPlaceholder={!hasMessages && !isResuming}
        onFocus={() => setTimersOpen(false)}
        tabsAway={tabsAway}
      />

      {cookTarget && (
        <CookModal
          recipeId={cookTarget.recipeId}
          recipeTitle={cookTarget.recipeTitle}
          isDraft={cookTarget.isDraft}
          amendedIngredients={recipes.cookTargetAmended}
          onAddToLibrary={
            cookTarget.isDraft
              ? async () => {
                  await promoteRecipeDraft(cookTarget.recipeId)
                  // Promotion awards recipe_save (#520) — refetch the balance.
                  queryClient.invalidateQueries({ queryKey: ['bubbles'] })
                  recipes.forgetDraft(cookTarget.recipeId)
                }
              : undefined
          }
          onClose={() => recipes.setCookTarget(null)}
          // Stay in the conversation after the deduction: the hand-off target
          // is this surface itself.
          onDone={() => {}}
          onCooked={() => {
            recipes.setCookTarget(null)
            // The cook is done: retire the banner (#268).
            pin.endCookingSession(cookTarget.recipeId)
          }}
        />
      )}
    </div>
  )
}
