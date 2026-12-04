'use client'

/**
 * The Kitchen home's answers (Kitchen Answers PRD): the answer card and, under
 * it, the rescue strip. Owns what the two share:
 *
 *  - the picks (`useSuggestions`, `GET /v1/suggestions`) and the "show me
 *    others" variant;
 *  - the rescue item chosen with "Use this", which narrows the picks to it;
 *  - the analytics: `pick_shown` once per set of picks the card shows, and
 *    `pick_tapped` when one is opened.
 *
 * The rescue items come from the home's own pantry read (passed in), so the
 * strip costs no extra request.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import AnswerCard, { type AnswerCardStatus } from '@/components/kitchen/AnswerCard'
import RescueStrip from '@/components/kitchen/RescueStrip'
import { useSuggestions, type SuggestionPick } from '@/lib/api/suggestions'
import {
  moreIdeasMessage,
  pickAskMessage,
  picksUsing,
  type RescueItem,
} from '@/lib/kitchen/answer-card'
import { openHomeAskBubbles } from '@/lib/kitchen/open-ask-bubbles'
import { track } from '@/lib/analytics/track'

export interface KitchenAnswersProps {
  /** The 3 soonest-expiring items (`rescueItems`), empty while the pantry loads. */
  rescue: RescueItem[]
  /** Open the add sheet on its scan tab (Decision 7: scan is a button on the card). */
  onScan: () => void
  /** Open the add sheet on its type tab. */
  onAddByHand: () => void
}

export default function KitchenAnswers({ rescue, onScan, onAddByHand }: KitchenAnswersProps) {
  const router = useRouter()
  const [variant, setVariant] = useState(0)
  const [focusItem, setFocusItem] = useState<string | null>(null)
  const { data, isPending, isError, isFetching, isPlaceholderData, refetch } = useSuggestions(variant)

  // A rescue item that left the strip (used up, edited) stops narrowing the picks.
  const focus = focusItem && rescue.some((r) => r.name === focusItem) ? focusItem : null

  const allPicks = useMemo(() => data?.picks ?? [], [data])
  const picks = useMemo(() => (focus ? picksUsing(allPicks, focus) : allPicks), [allPicks, focus])

  // Picks to show: ready. None yet and still asking: loading. A failed fetch
  // (first load or "show me others") has no data, so it is the error state,
  // whose Try again re-asks for the same variant.
  const status: AnswerCardStatus = data ? 'ready' : isPending && !isError ? 'loading' : 'error'

  // pick_shown: once per set the server sent (window, day and variant), not
  // per re-render, and not for the previous set kept up while the next loads.
  const shownKey = useRef<string | null>(null)
  useEffect(() => {
    if (!data || isPlaceholderData || data.picks.length === 0) return
    const key = `${data.window_date}:${data.window}:${data.variant}:${data.generated_at}`
    if (shownKey.current === key) return
    shownKey.current = key
    track('pick_shown', {
      pick_count: data.picks.length,
      recipe_ids: data.picks.map((p) => p.recipe_id).filter((id): id is string => id !== null),
    })
  }, [data, isPlaceholderData])

  const openPick = (pick: SuggestionPick, position: number) => {
    if (pick.recipe_id) {
      // The Link navigates; this only records the tap. Position is on the full
      // card, so a narrowed list still reports where the pick sat.
      const at = allPicks.indexOf(pick)
      track('pick_tapped', { recipe_id: pick.recipe_id, position: at >= 0 ? at : position })
      return
    }
    openHomeAskBubbles({ message: pickAskMessage(pick), source: 'home_generated_pick' }, router)
  }

  const moreIdeas = () =>
    openHomeAskBubbles(
      {
        message: moreIdeasMessage(
          data?.window ?? null,
          focus,
          allPicks.map((p) => p.title),
        ),
        source: 'home_more_ideas',
      },
      router,
    )

  const showRescue = data?.state !== 'empty_pantry'

  return (
    <>
      <AnswerCard
        status={status}
        window={data?.window ?? null}
        state={data?.state ?? null}
        picks={picks}
        focusItem={focus}
        loadingOthers={isFetching && isPlaceholderData}
        onPickOpen={openPick}
        onShowOthers={() => setVariant((v) => (v >= 50 ? 1 : v + 1))}
        onMoreIdeas={moreIdeas}
        onClearFocus={() => setFocusItem(null)}
        onScan={onScan}
        onAddByHand={onAddByHand}
        onRetry={() => void refetch()}
      />
      {showRescue && (
        <RescueStrip
          items={rescue}
          focusItem={focus}
          onUse={(item) => setFocusItem(item?.name ?? null)}
        />
      )}
    </>
  )
}
