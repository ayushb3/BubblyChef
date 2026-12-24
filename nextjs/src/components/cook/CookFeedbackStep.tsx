'use client'

/**
 * The last step of every cook-along (Kitchen Answers PRD, "One cook path"):
 * thumbs up or down plus "would make again", skippable.
 *
 * Shared by the recipe cook-along (`RecipeCookAlong`) and the meal cook-along
 * (`app/meals/[id]/cook`). It only collects the answers: the caller passes
 * `onSubmit`, which sends them (`submitFeedback`, fail-soft) and moves on.
 * Nothing here can block finishing: "Skip" always leaves, and "Done" leaves
 * whether or not the send succeeds.
 */

import { useState } from 'react'
import BubblesMascot from '@/components/ui/BubblesMascot'
import PixelPanel from '@/components/ui/PixelPanel'
import SpringButton from '@/components/ui/SpringButton'
import type { FeedbackRating } from '@/lib/api/feedback'

export interface CookFeedbackAnswers {
  rating: FeedbackRating | null
  wouldMakeAgain: boolean | null
}

export interface CookFeedbackStepProps {
  /** What was cooked, for the question ("How was the lemon pasta?"). */
  title: string
  /** Shown above the question, e.g. "Pantry updated!". */
  headline?: string
  /** Done with answers. Called with the answers as picked; may be all null. */
  onSubmit: (answers: CookFeedbackAnswers) => void
  /** Skip: no feedback sent. */
  onSkip: () => void
}

const TOGGLE =
  'min-h-[44px] flex-1 rounded-full border-2 border-[color:var(--color-outline)] px-4 text-sm font-extrabold text-[color:var(--color-text)] transition-transform active:scale-95 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2'

function toggleClass(on: boolean): string {
  return `${TOGGLE} ${on ? 'bg-[var(--color-primary)] text-[color:var(--color-on-fill)]! shadow-[0_2px_0_var(--color-outline)]' : 'bg-[var(--color-surface)]'}`
}

export default function CookFeedbackStep({ title, headline, onSubmit, onSkip }: CookFeedbackStepProps) {
  const [rating, setRating] = useState<FeedbackRating | null>(null)
  const [again, setAgain] = useState<boolean | null>(null)
  const answered = rating !== null || again !== null

  return (
    <PixelPanel
      as="section"
      entrance
      contentClassName="px-6 py-7 text-center"
      className="font-sans"
      data-testid="cook-feedback"
      aria-labelledby="cook-feedback-title"
    >
      <div className="mb-2 flex justify-center">
        <BubblesMascot state="celebrate" size={72} />
      </div>
      {headline && (
        <p className="mb-1 text-xs font-bold uppercase tracking-wide text-[color:var(--color-muted)]">
          {headline}
        </p>
      )}
      <h2 id="cook-feedback-title" className="mb-4 text-lg font-extrabold text-[color:var(--color-text)]">
        How was {title}?
      </h2>

      <div className="mb-4 flex gap-2.5" role="group" aria-label="Rate it">
        <button
          type="button"
          aria-pressed={rating === 'up'}
          aria-label="Thumbs up"
          className={toggleClass(rating === 'up')}
          onClick={() => setRating((r) => (r === 'up' ? null : 'up'))}
          data-testid="cook-feedback-up"
        >
          <span aria-hidden="true">👍</span> Loved it
        </button>
        <button
          type="button"
          aria-pressed={rating === 'down'}
          aria-label="Thumbs down"
          className={toggleClass(rating === 'down')}
          onClick={() => setRating((r) => (r === 'down' ? null : 'down'))}
          data-testid="cook-feedback-down"
        >
          <span aria-hidden="true">👎</span> Not for me
        </button>
      </div>

      <p className="mb-2 text-sm font-bold text-[color:var(--color-text)]" id="cook-feedback-again">
        Would you make it again?
      </p>
      <div className="mb-6 flex gap-2.5" role="group" aria-labelledby="cook-feedback-again">
        <button
          type="button"
          aria-pressed={again === true}
          className={toggleClass(again === true)}
          onClick={() => setAgain((a) => (a === true ? null : true))}
          data-testid="cook-feedback-again-yes"
        >
          Yes
        </button>
        <button
          type="button"
          aria-pressed={again === false}
          className={toggleClass(again === false)}
          onClick={() => setAgain((a) => (a === false ? null : false))}
          data-testid="cook-feedback-again-no"
        >
          No
        </button>
      </div>

      <div className="flex flex-col gap-3">
        <SpringButton
          variant="primary"
          fullWidth
          disabled={!answered}
          onClick={() => onSubmit({ rating, wouldMakeAgain: again })}
          data-testid="cook-feedback-submit"
        >
          Done
        </SpringButton>
        <SpringButton variant="secondary" fullWidth onClick={onSkip} data-testid="cook-feedback-skip">
          Skip
        </SpringButton>
      </div>
    </PixelPanel>
  )
}
