'use client'

import { openAskBubbles } from '@/lib/ask-bubbles'
import React, { useState, useEffect, useRef } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import BubblesMascot from '@/components/ui/BubblesMascot'
import { cookRecipe, confirmCook, CookInProgressError } from '@/lib/api/recipes'
import type { CookProposal } from '@/types/recipes'
import type { MealCookIngredient } from '@/types/meals'
import { skippedDeductionNames, skippedTotal, type SkippedDeductionNames } from '@/lib/cook-skipped'
import SkippedDeductionsNotice from '@/components/cook/SkippedDeductionsNotice'
import PixelSheet from '@/components/ui/PixelSheet'
import { cookConfirmRef, endCookSession, isCookSessionEnded, startCookSession } from '@/lib/cook-session'
import {
  CookReviewBody,
  CookDeductionSummary,
  summariseDeductions,
  MissingItemsList,
  compoundOverrideKey,
  effectiveCompoundOverride,
  ExpiredIngredientsBanner,
  dedupeByPantryItemId,
} from '@/components/recipes/CookReviewBody'

// Issue #654 PR A: CookReviewBody.tsx now owns these — re-exported so every
// existing import path (`assumed-staples.test.tsx`, `cook-flow-redesign.test.tsx`,
// `cook-session-teardown.test.tsx`, and any other caller) keeps working
// unchanged.
export {
  summariseDeductions,
  MissingItemsList,
  compoundOverrideKey,
  effectiveCompoundOverride,
  ExpiredIngredientsBanner,
  dedupeByPantryItemId,
}

interface CookModalProps {
  recipeId: string
  recipeTitle: string
  onClose: () => void
  onCooked: () => void
  /** When true, success state offers "Add to library?" instead of the timer redirect. */
  isDraft?: boolean
  /** Called when user taps "Add to library" in the draft success state. */
  onAddToLibrary?: () => Promise<void>
  /**
   * The list that was actually cooked, when the cook was amended mid-way (#489).
   * The pantry is matched against this instead of the saved recipe, so a
   * confirmed swap deducts the substitute.
   */
  amendedIngredients?: MealCookIngredient[] | null
  /**
   * Where a confirmed cook goes next (One cook path, Kitchen Answers PRD). When
   * given, the success state hands off here (after the same short pause, or on
   * Continue / Not now / Add to library) instead of redirecting to chat; the
   * cook-along uses it to show the feedback step. Called once, after `onCooked`
   * and `onClose`.
   */
  onDone?: () => void
  /** PixelSheet stacking layer: `'cook'` when opened over the full-screen cook-along. */
  layer?: 'sheet' | 'cook'
}

// The confirm may have gone through and only its reply been lost. Trying again is
// safe either way: the server knows this cook by its reference (#966).
const CONFIRM_ERROR = "Couldn't tell if that saved. Try again, it won't count twice."
/** The wait before asking again when an earlier try is still being saved. */
const IN_PROGRESS_RETRY_MS = 2000

type ModalState = 'loading' | 'review' | 'confirming' | 'success' | 'already-saved' | 'error'

/** Matches the skeleton idiom in src/app/loading.tsx. */
const PULSE = 'rounded animate-pulse motion-reduce:animate-none'
const PULSE_BG = { background: 'var(--color-border)' } as const

const SKELETON_ROWS = ['70%', '55%', '80%', '45%'] as const

/**
 * What the wait is actually spent on, narrated in order (audit B8).
 *
 * The cook match runs a deterministic pass over the pantry, then sends only the
 * leftovers to the model in one batch — measured at 4.9–6.2s end to end, nearly
 * all of it the model call. A single static line for six seconds reads as a
 * hang, so the stages advance on a timer to show the work is ongoing.
 *
 * These are honest labels for real phases, not a fake progress bar: the request
 * gives no completion signal, so the copy describes what is happening rather
 * than claiming a percentage. The last stage is deliberately open-ended — it
 * stays put until the response lands however long that takes.
 */
const LOADING_STAGES = [
  { label: 'Reading the recipe…', hint: 'Working out what each ingredient needs.' },
  { label: 'Checking your pantry…', hint: 'Matching ingredients against what you have.' },
  { label: 'Finding substitutes…', hint: 'Looking for stand-ins for anything missing.' },
] as const

/** Rough duration of the first two stages; the last one holds until the response. */
const STAGE_MS = 1400

export default function CookModal({
  recipeId,
  recipeTitle,
  onClose,
  onCooked,
  isDraft = false,
  onAddToLibrary,
  amendedIngredients = null,
  onDone,
  layer = 'sheet',
}: CookModalProps) {
  const queryClient = useQueryClient()
  const [state, setState] = useState<ModalState>('loading')
  const [proposal, setProposal] = useState<CookProposal | null>(null)
  const [errorMsg, setErrorMsg] = useState<string>('')
  // This cook's reference, made at the first confirm. Held here as well as in
  // storage, so a retry from this sheet matches even where storage is blocked.
  const cookRefRef = useRef<{ recipeId: string; ref: string; isNew: boolean } | null>(null)
  const [addingToLibrary, setAddingToLibrary] = useState(false)
  const [overrides, setOverrides] = useState<Record<string, string>>({})
  const [loadingStage, setLoadingStage] = useState(0)
  const [expiredDismissed, setExpiredDismissed] = useState(false)
  // Issue #621: pantry items the server refused to deduct. While any are
  // shown the auto-redirect is paused (too short to read), so every exit runs
  // the same continue path the timer would have.
  const [skipped, setSkipped] = useState<SkippedDeductionNames>({ names: [], unnamed: 0, total: 0 })
  const redirectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const continuedRef = useRef(false)
  // False once the modal has unmounted: a confirm that resolves after the
  // modal closed must not schedule a redirect the user never asked for (N4).
  const mountedRef = useRef(true)
  const continueRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // The amendment is snapshotted when the sheet opens for this recipe,
  // and never re-read. Confirming ends the cook, which clears the stored
  // amendment and so changes what the caller passes in; following that would
  // re-run the proposal fetch below, flip the success sheet back to review and
  // cancel the redirect timer. What was matched is what was cooked.
  const amendedFor = amendedIngredients?.length ? amendedIngredients : null
  const [amendedSnapshot, setAmendedSnapshot] = useState(() => ({
    recipeId,
    list: amendedFor,
  }))
  let amendedList = amendedSnapshot.list
  if (amendedSnapshot.recipeId !== recipeId) {
    amendedList = amendedFor
    setAmendedSnapshot({ recipeId, list: amendedFor })
  }

  const skippedCount = skippedTotal(skipped)
  const showSkippedNotice = state === 'success' && skippedCount > 0
  // Non-draft only: a draft never auto-redirected, and its exits stay as-is.
  const pausedForNotice = showSkippedNotice && !isDraft

  // The hand-off to chat: what the redirect timer does, and what Continue,
  // ✕, the backdrop and Escape do while the notice pauses it. Once only, so
  // Continue then a quick Escape can't call `onCooked` twice.
  const continueToChat = () => {
    if (continuedRef.current) return
    continuedRef.current = true
    onCooked()
    onClose()
    if (onDone) onDone()
    else openAskBubbles({ cookingRecipeId: recipeId })
  }
  const dismiss = () => {
    if (pausedForNotice || state === 'already-saved') continueToChat()
    else onClose()
  }

  // The notice pauses the redirect, so the Continue pill is what the cook acts
  // on next: move focus to it as the state appears (keyboard and screen-reader
  // users would otherwise stay on the now-unmounted Confirm button).
  useEffect(() => {
    if (pausedForNotice) continueRef.current?.focus()
  }, [pausedForNotice])

  // Advance the loading copy while the match runs, stopping on the last stage
  // rather than looping — a cycling message would suggest repeated work.
  useEffect(() => {
    if (state !== 'loading') return
    const id = setInterval(() => {
      setLoadingStage((s) => (s < LOADING_STAGES.length - 1 ? s + 1 : s))
    }, STAGE_MS)
    return () => clearInterval(id)
  }, [state])

  useEffect(() => {
    let cancelled = false
    setExpiredDismissed(false)
    ;(amendedList ? cookRecipe(recipeId, amendedList) : cookRecipe(recipeId))
      .then((p) => {
        if (!cancelled) {
          setProposal(p)
          setState('review')
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setErrorMsg(err instanceof Error ? err.message : 'Failed to load cook proposal')
          setState('error')
        }
      })
    return () => {
      cancelled = true
      if (redirectTimerRef.current) clearTimeout(redirectTimerRef.current)
    }
  }, [recipeId, amendedList])

  // Recomputed as the user fills in override quantities, so the summary above
  // the button always describes the payload the button will actually send.
  // The footer text itself now lives in CookDeductionSummary (issue #654);
  // this stays only for the confirm button's "Cook anyway" demotion below.
  const summary = proposal ? summariseDeductions(proposal, overrides) : null
  const hasUnresolved = summary?.skipped.some((s) => s.reason === 'needs_quantity') ?? false

  const handleConfirm = async () => {
    if (!proposal || !summary) return
    // Two-tab double deduction guard (PR #475), checkpoint 2: the sheet can
    // sit open for a while between loading its proposal and the user tapping
    // confirm — long enough for a *different* tab (or window) to confirm
    // this exact same recipe's deduction in the meantime. Re-check right
    // here, immediately before the network call that actually deducts,
    // rather than trusting whatever was true when the sheet opened.
    if (isCookSessionEnded(recipeId)) {
      onCooked()
      onClose()
      return
    }
    setState('confirming')

    const { deductions } = summary

    try {
      // `?.` is deliberate: a mock (or a future proxy) that resolves nothing
      // must still land in the normal success flow.
      if (cookRefRef.current?.recipeId !== recipeId) {
        cookRefRef.current = { recipeId, ...cookConfirmRef(recipeId) }
      }
      const { ref, isNew } = cookRefRef.current
      const res = await confirmCook(recipeId, deductions, ref).catch(async (err: unknown) => {
        if (!(err instanceof CookInProgressError)) throw err
        await new Promise((resolve) => setTimeout(resolve, IN_PROGRESS_RETRY_MS))
        return confirmCook(recipeId, deductions, ref)
      })
      const skippedNow = skippedDeductionNames(proposal, res?.deductions_skipped ?? [])
      queryClient.invalidateQueries({ queryKey: ['bubbles'] })
      // The deduction changed the pantry: refresh pantry-derived views (food tags, #784).
      queryClient.invalidateQueries({ queryKey: ['pantry'] })
      // Saved under a reference an earlier sheet made: the user may be retrying that
      // cook or confirming a new one, and only they know which. Ask, rather than
      // celebrate a cook that wasn't counted (#966). If the sheet has gone, leave the
      // cook open so the next one asks.
      const alreadySaved = !isNew && res?.already_confirmed === true
      if (alreadySaved && !mountedRef.current) return
      // #440 — the deduction just landed, so this cook session is over
      // regardless of which page/flow confirmed it. Recorded outside React
      // state because the non-draft branch below navigates to a fresh mount
      // of /chat, which would otherwise have no way to know a deduction it
      // didn't witness already happened and re-offer "Finished cooking".
      endCookSession(recipeId)
      // The deduction landed either way; if the modal is already gone there is
      // nothing to show and nowhere to redirect from.
      if (!mountedRef.current) return
      setSkipped(skippedNow)
      if (alreadySaved) {
        setState('already-saved')
        return
      }
      setState('success')
      if (!isDraft && skippedTotal(skippedNow) === 0) {
        redirectTimerRef.current = setTimeout(continueToChat, 1200)
      }
    } catch {
      setErrorMsg(CONFIRM_ERROR)
      setState('error')
    }
  }

  /** "That was another cook": a fresh one, with its own reference, confirmed at once. */
  const countAnotherCook = () => {
    startCookSession(recipeId)
    cookRefRef.current = null
    void handleConfirm()
  }

  return (
    <PixelSheet
      open
      layer={layer}
      onClose={dismiss}
      title="Mark as cooked"
      titleId="cook-modal-title"
      subtitle={recipeTitle}
      footer={
        state === 'review' || state === 'confirming' ? (
          <div className="flex flex-col gap-2.5">
            {/* What will actually happen, stated before the button that does it. */}
            {summary && <CookDeductionSummary summary={summary} />}

            <div className="flex gap-2">
              <button
                onClick={onClose}
                disabled={state === 'confirming'}
                className="font-sans flex-1 py-2 rounded-full text-sm font-bold border border-[var(--color-border)] text-[var(--color-muted)] active:scale-95 transition-transform disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                onClick={handleConfirm}
                disabled={state === 'confirming'}
                /* Demoted to a secondary treatment while rows are unresolved:
                   confirming then silently drops them, so it should not look
                   like the obviously-correct action (#245). Still reachable —
                   some quantities genuinely cannot be measured. */
                className={[
                  'font-sans flex-1 py-2 rounded-full text-sm font-bold active:scale-95 transition-transform disabled:opacity-50',
                  hasUnresolved
                    ? 'border-2 border-[var(--color-primary-dark)] text-[var(--color-primary-dark)]'
                    : 'text-[var(--color-on-primary)]',
                ].join(' ')}
                style={{
                  background: hasUnresolved ? 'transparent' : 'var(--color-primary-dark)',
                }}
              >
                {state === 'confirming'
                  ? 'Saving...'
                  : hasUnresolved
                  ? 'Cook anyway'
                  : 'Yes, I cooked this'}
              </button>
            </div>
          </div>
        ) : null
      }
    >
      {state === 'loading' && (
        <div role="status" aria-live="polite" className="flex flex-col gap-4 py-2">
          <span className="sr-only">Matching recipe ingredients against your pantry</span>

          <div className="flex items-center gap-2.5">
            <BubblesMascot state="thinking" size={32} />
            <div
              className="w-5 h-5 rounded-full border-2 border-t-transparent animate-spin motion-reduce:animate-none shrink-0"
              style={{ borderColor: 'var(--color-primary)', borderTopColor: 'transparent' }}
            />
            <p
              className="font-sans text-sm font-semibold text-[var(--color-text)]"
            >
              {LOADING_STAGES[loadingStage].label}
            </p>
          </div>

          {/* Skeleton rows standing in for the match table. Gives the wait a
              shape that matches what arrives, so the modal doesn't jump
              from a centred spinner to a dense table (#245 / audit B8). */}
          <div className="flex flex-col gap-2" aria-hidden="true">
            {SKELETON_ROWS.map((width, i) => (
              <div key={i} className="flex items-center gap-2">
                <div
                  className={`h-3 ${PULSE} flex-1`}
                  style={{ ...PULSE_BG, maxWidth: width }}
                />
                <div className={`h-3 w-12 ${PULSE}`} style={PULSE_BG} />
                <div className={`h-4 w-14 rounded-full ${PULSE}`} style={PULSE_BG} />
              </div>
            ))}
          </div>

          <p
            className="font-sans text-xs text-[var(--color-muted)]"
          >
            {LOADING_STAGES[loadingStage].hint}
          </p>
        </div>
      )}

      {state === 'error' && (
        <div className="py-8 text-center">
          <p role="alert" className="font-sans text-sm font-semibold text-[var(--color-alert-text-soft)]">
            {errorMsg || 'Something went wrong. Please try again.'}
          </p>
          {/* Only a confirm can be sent again from here: a failed match has no proposal. */}
          {proposal && (
            <button
              type="button"
              onClick={handleConfirm}
              className="font-sans mt-4 min-h-[44px] px-6 rounded-full text-sm font-bold text-[var(--color-on-primary)] active:scale-95 transition-transform"
              style={{ background: 'var(--color-primary-dark)' }}
            >
              Try again
            </button>
          )}
        </div>
      )}

      {state === 'already-saved' && (
        <div className="py-8 text-center flex flex-col items-center gap-3">
          <BubblesMascot state="happy" size={80} />
          <p role="status" className="font-sans text-sm font-extrabold text-[var(--color-text)]">
            This cook was already saved, so it wasn&apos;t counted again.
          </p>
          {skippedCount > 0 && (
            <SkippedDeductionsNotice names={skipped.names} unnamed={skipped.unnamed} total={skipped.total} />
          )}
          <p className="font-sans text-sm text-[var(--color-muted)]">Did you make it another time?</p>
          <div className="flex gap-2 w-full mt-1">
            <button
              type="button"
              onClick={countAnotherCook}
              className="font-sans flex-1 min-h-[44px] rounded-full text-sm font-bold border border-[var(--color-border)] text-[var(--color-text)] active:scale-95 transition-transform"
            >
              Count another cook
            </button>
            <button
              type="button"
              onClick={continueToChat}
              className="font-sans flex-1 min-h-[44px] rounded-full text-sm font-bold text-[var(--color-on-primary)] active:scale-95 transition-transform"
              style={{ background: 'var(--color-primary-dark)' }}
            >
              Done
            </button>
          </div>
        </div>
      )}

      {state === 'success' && (
        <div className="py-8 text-center flex flex-col items-center gap-3">
          <BubblesMascot state="celebrate" size={80} />
          <p
            className="font-sans text-sm font-extrabold text-[var(--color-text)]"
          >
            Pantry updated!
          </p>
          {showSkippedNotice && (
            <SkippedDeductionsNotice names={skipped.names} unnamed={skipped.unnamed} total={skipped.total} />
          )}
          {isDraft ? (
            <>
              <p
                className="font-sans text-sm text-[var(--color-muted)]"
              >
                Add <span className="font-semibold">{recipeTitle}</span> to your library?
              </p>
              <div className="flex gap-2 w-full mt-1">
                <button
                  onClick={() => { onCooked(); onClose(); onDone?.() }}
                  className="font-sans flex-1 py-2 rounded-full text-sm font-bold border border-[var(--color-border)] text-[var(--color-muted)] active:scale-95 transition-transform"
                >
                  Not now
                </button>
                <button
                  onClick={async () => {
                    if (!onAddToLibrary) return
                    setAddingToLibrary(true)
                    try { await onAddToLibrary() } finally { setAddingToLibrary(false) }
                    onCooked(); onClose(); onDone?.()
                  }}
                  disabled={addingToLibrary}
                  className="font-sans flex-1 py-2 rounded-full text-sm font-bold text-[var(--color-on-primary)] disabled:opacity-50 active:scale-95 transition-transform"
                  style={{ background: 'var(--color-primary-dark)' }}
                >
                  {addingToLibrary ? 'Saving...' : 'Add to library'}
                </button>
              </div>
            </>
          ) : pausedForNotice ? (
            <button
              type="button"
              ref={continueRef}
              onClick={continueToChat}
              className="font-sans min-h-[44px] px-6 rounded-full text-sm font-bold text-[var(--color-on-primary)] active:scale-95 transition-transform"
              style={{ background: 'var(--color-primary-dark)' }}
              data-testid="cook-modal-continue"
            >
              Continue
            </button>
          ) : (
            <p
              className="font-sans text-xs text-[var(--color-muted)] mt-1"
            >
              {onDone ? 'Ingredients deducted.' : 'Ingredients deducted — taking you to chat.'}
            </p>
          )}
        </div>
      )}

      {(state === 'review' || state === 'confirming') && proposal && amendedList && (
        <p
          data-testid="cook-modal-amended-note"
          className="font-sans mb-3 rounded-xl bg-[var(--color-bg)] px-3 py-2 text-xs text-[var(--color-muted)]"
        >
          Using your changes to this recipe. Your saved recipe stays as it was.
        </p>
      )}
      {(state === 'review' || state === 'confirming') && proposal && (
        <CookReviewBody
          proposal={proposal}
          overrides={overrides}
          onOverrideChange={(key, value) =>
            setOverrides((prev: Record<string, string>) => ({ ...prev, [key]: value }))
          }
          expiredDismissed={expiredDismissed}
          onDismissExpired={() => setExpiredDismissed(true)}
        />
      )}
    </PixelSheet>
  )
}
