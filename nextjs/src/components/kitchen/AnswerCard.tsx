'use client'

/**
 * The home answer card (Kitchen Answers PRD, "The answer card"): what you could
 * cook right now from what you have. Presentation only: `KitchenAnswers` owns
 * the fetch, the variant, the rescue filter and the tracking.
 *
 *  - headline from the meal window ("Dinner tonight"), then up to 3 picks, each
 *    with its short "why", its time, and a "New idea" label when generated;
 *  - a saved or imported pick is a link to its recipe (whose Cook button leads to
 *    the cook-along); a generated idea opens Ask Bubbles with it;
 *  - "Show me others" asks for a different set, "More ideas" opens Ask Bubbles;
 *  - empty pantry: scan (the home's scan button, Decision 7) or add by hand;
 *  - loading is a skeleton of the card's own shape; a failed fetch is a calm
 *    line with Try again, and Ask Bubbles still works.
 */
import { useState } from 'react'
import Link from 'next/link'
import AllergyUncheckedNote from '@/components/recipes/AllergyUncheckedNote'
import PixelPanel from '@/components/ui/PixelPanel'
import { KEYCAP_LINK, TITLE_FONT } from '@/components/recipes/recipe-card/parts'
import type { MealWindow, SuggestionPick, SuggestionsState } from '@/lib/api/suggestions'
import { pickMinutes, windowHeadline } from '@/lib/kitchen/answer-card'

export type AnswerCardStatus = 'loading' | 'error' | 'ready'

export interface AnswerCardProps {
  status: AnswerCardStatus
  window: MealWindow | null
  state: SuggestionsState | null
  /** The picks to show (already narrowed to the rescue item, when one is chosen). */
  picks: SuggestionPick[]
  /** The saved allergies couldn't be read for these picks (issue #968). */
  allergiesUnchecked?: boolean
  /** The rescue item the picks are narrowed to, or null. */
  focusItem: string | null
  /** "Show me others" is loading the next set. */
  loadingOthers: boolean
  onPickOpen: (pick: SuggestionPick, position: number) => void
  onShowOthers: () => void
  onMoreIdeas: () => void
  onClearFocus: () => void
  onScan: () => void
  onAddByHand: () => void
  onRetry: () => void
}

const KEY = `${KEYCAP_LINK} cursor-pointer transition-transform duration-75 active:scale-[0.97] motion-reduce:transition-none`
const ROW =
  'flex w-full min-h-[64px] items-center gap-3 rounded-2xl border-2 border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2.5 text-left transition-transform duration-75 active:scale-[0.98] active:border-[var(--color-field-outline)] motion-reduce:transition-none'

const KIND_EMOJI: Record<SuggestionPick['kind'], string> = {
  saved: '📖',
  imported: '🔖',
  generated: '✨',
}

function PickBody({ pick, opening }: { pick: SuggestionPick; opening: boolean }) {
  const minutes = pickMinutes(pick)
  return (
    <>
      <span className="text-2xl leading-none" aria-hidden="true">
        {KIND_EMOJI[pick.kind]}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex items-center gap-2">
          <span className="truncate text-[15px] leading-5 font-extrabold text-[color:var(--color-text)]">
            {pick.title}
          </span>
          {pick.generated && (
            <span
              className="shrink-0 rounded-full bg-[var(--color-accent)] px-2 py-0.5 text-[11px] leading-4 font-bold text-[color:var(--color-on-fill)]"
              data-testid="pick-generated-label"
            >
              New idea
            </span>
          )}
        </span>
        <span className="truncate text-[13px] leading-[18px] text-[color:var(--color-muted)]">
          {pick.why}
          {minutes ? ` · ${minutes}` : ''}
        </span>
      </span>
      <span
        className={`shrink-0 text-lg text-[color:var(--color-muted)] ${opening ? 'animate-pulse motion-reduce:animate-none' : ''}`}
        aria-hidden="true"
      >
        {opening ? '…' : '›'}
      </span>
    </>
  )
}

export function AnswerCardSkeleton() {
  return (
    <div className="flex flex-col gap-2" data-testid="answer-card-skeleton" aria-hidden="true">
      {[0, 1, 2].map((i) => (
        <span
          key={i}
          className="block h-16 w-full animate-pulse rounded-2xl bg-[var(--color-border)] motion-reduce:animate-none"
        />
      ))}
    </div>
  )
}

export default function AnswerCard({
  status,
  window,
  state,
  picks,
  allergiesUnchecked = false,
  focusItem,
  loadingOthers,
  onPickOpen,
  onShowOthers,
  onMoreIdeas,
  onClearFocus,
  onScan,
  onAddByHand,
  onRetry,
}: AnswerCardProps) {
  // The pick being opened: it shows "…" at once, while the route loads.
  const [opening, setOpening] = useState<string | null>(null)
  const emptyPantry = status === 'ready' && state === 'empty_pantry'
  const headline = emptyPantry
    ? 'Your kitchen is empty'
    : window
      ? windowHeadline(window)
      : 'What to cook'

  const open = (pick: SuggestionPick, i: number) => {
    setOpening(`${i}:${pick.title}`)
    onPickOpen(pick, i)
  }

  return (
    <PixelPanel className="mx-4 mt-3" data-testid="answer-card">
      <section aria-labelledby="answer-card-headline" aria-busy={status === 'loading'} className="flex flex-col gap-3">
        <h2
          id="answer-card-headline"
          className={`${TITLE_FONT} text-lg leading-6 font-bold text-[color:var(--color-text)]`}
        >
          {status === 'loading' && !window ? (
            <span className="block h-5 w-36 animate-pulse rounded bg-[var(--color-border)] motion-reduce:animate-none" />
          ) : (
            headline
          )}
        </h2>

        {status === 'loading' && <AnswerCardSkeleton />}

        {status === 'error' && (
          <div className="flex flex-col gap-3" role="status" data-testid="answer-card-error">
            <p className="text-sm leading-5 text-[color:var(--color-muted)]">
              Bubbles couldn&apos;t gather ideas just now. Your kitchen is fine.
            </p>
            <div className="flex flex-wrap gap-2">
              <button type="button" className={KEY} onClick={onRetry}>
                Try again
              </button>
              <button type="button" className={KEY} onClick={onMoreIdeas}>
                Ask Bubbles
              </button>
            </div>
          </div>
        )}

        {emptyPantry && (
          <div className="flex flex-col gap-3" data-testid="answer-card-empty">
            <p className="text-sm leading-5 text-[color:var(--color-muted)]">
              Add some food and Bubbles will know what you can cook.
            </p>
            <div className="flex flex-col gap-2">
              <button
                type="button"
                className={`${KEY} w-full bg-[var(--color-primary)]! text-[color:var(--color-on-fill)]!`}
                onClick={onScan}
              >
                📷 Scan a receipt
              </button>
              <button type="button" className={`${KEY} w-full`} onClick={onAddByHand}>
                Add by hand
              </button>
            </div>
          </div>
        )}

        {status === 'ready' && !emptyPantry && (
          <>
            {focusItem && (
              <div className="flex items-center justify-between gap-2 text-[13px] leading-[18px]">
                <span className="text-[color:var(--color-muted)]">
                  Using your <strong className="text-[color:var(--color-text)]">{focusItem}</strong>
                </span>
                <button
                  type="button"
                  className="min-h-11 cursor-pointer px-2 font-bold text-[color:var(--color-text)] underline underline-offset-2"
                  onClick={onClearFocus}
                >
                  Show all
                </button>
              </div>
            )}

            {picks.length > 0 && (
              <AllergyUncheckedNote flags={{ allergies_unchecked: allergiesUnchecked }} />
            )}

            {picks.length > 0 ? (
              <ul className={`flex flex-col gap-2 ${loadingOthers ? 'opacity-60' : ''}`} data-testid="answer-card-picks">
                {picks.map((pick, i) => {
                  const isOpening = opening === `${i}:${pick.title}`
                  return (
                    <li key={`${pick.recipe_id ?? 'idea'}-${pick.title}`}>
                      {pick.recipe_id ? (
                        <Link
                          href={`/recipes/${pick.recipe_id}`}
                          className={ROW}
                          onClick={() => open(pick, i)}
                          data-testid="answer-card-pick"
                        >
                          <PickBody pick={pick} opening={isOpening} />
                        </Link>
                      ) : (
                        <button
                          type="button"
                          className={`${ROW} cursor-pointer`}
                          onClick={() => open(pick, i)}
                          data-testid="answer-card-pick"
                        >
                          <PickBody pick={pick} opening={isOpening} />
                        </button>
                      )}
                    </li>
                  )
                })}
              </ul>
            ) : (
              <p className="text-sm leading-5 text-[color:var(--color-muted)]" data-testid="answer-card-no-picks">
                {focusItem
                  ? `None of your saved recipes fit your ${focusItem} right now. Ask Bubbles for an idea with it.`
                  : 'No picks fit right now. Ask Bubbles for an idea.'}
              </p>
            )}

            {state === 'few_saved' && !focusItem && (
              <p className="text-[13px] leading-[18px] text-[color:var(--color-muted)]">
                Save a few recipes you love and these picks get better.{' '}
                <Link href="/recipes" className="font-bold text-[color:var(--color-text)] underline underline-offset-2">
                  Your recipes
                </Link>
              </p>
            )}

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className={KEY}
                onClick={onShowOthers}
                disabled={loadingOthers}
                aria-busy={loadingOthers}
              >
                {loadingOthers ? 'Finding others…' : 'Show me others'}
              </button>
              <button type="button" className={KEY} onClick={onMoreIdeas}>
                More ideas
              </button>
            </div>
          </>
        )}
      </section>
    </PixelPanel>
  )
}
