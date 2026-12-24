'use client'

/**
 * The Kitchen home's answers (Kitchen Answers PRD): the answer card and, under
 * it, the rescue strip. Owns what the two share:
 *
 *  - the picks (`useSuggestions`, `GET /v1/suggestions`) and the "show me
 *    others" variant;
 *  - the rescue item chosen with "Use this", which asks the server for picks that
 *    cook with it (#930), from every saved recipe rather than the 3 on the card.
 *    The picks already up are narrowed on the spot while that loads;
 *  - the analytics: `pick_shown` once per set of picks the card shows, and
 *    `pick_tapped` when one is opened.
 *
 * The rescue items come from the home's own pantry read (passed in), so the
 * strip costs no extra request.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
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
  // "Show me others" for the full card and for the chosen item are counted apart,
  // so leaving the item brings back the set that was up before it.
  const [cardVariant, setCardVariant] = useState(0)
  const [focusVariant, setFocusVariant] = useState(0)
  const [focusItem, setFocusItem] = useState<string | null>(null)

  // A rescue item that left the strip (used up, edited) stops narrowing the picks.
  const focus = focusItem && rescue.some((r) => r.name === focusItem) ? focusItem : null

  const { data, isPending, isError, isFetching, isPlaceholderData, refetch } = useSuggestions(
    focus ? focusVariant : cardVariant,
    focus,
  )
  const chooseItem = (name: string | null) => {
    setFocusItem(name)
    setFocusVariant(0)
  }

  const allPicks = useMemo(() => data?.picks ?? [], [data])
  // The server already narrowed these to the item. Otherwise (the full card kept up
  // while the item's picks load, or a service without the filter) narrow them here.
  const narrowed = focus !== null && data?.use === focus.trim().toLowerCase()
  const picks = useMemo(
    () => (focus && !narrowed ? picksUsing(allPicks, focus) : allPicks),
    [allPicks, focus, narrowed],
  )
  const loadingNext = isFetching && isPlaceholderData

  // Picks to show: ready. None yet and still asking: loading. A failed fetch
  // (first load or "show me others") has no data, so it is the error state,
  // whose Try again re-asks for the same variant.
  // With none of the picks in hand using the chosen item, its own are still on the
  // way: loading, not "none of your recipes".
  const waitingForItem = focus !== null && loadingNext && picks.length === 0
  const status: AnswerCardStatus =
    data && !waitingForItem ? 'ready' : waitingForItem || (isPending && !isError) ? 'loading' : 'error'

  // pick_shown: once per set the server sent (window, day and variant), not
  // per re-render, and not for the previous set kept up while the next loads.
  const shownKey = useRef<string | null>(null)
  useEffect(() => {
    if (!data || isPlaceholderData || data.picks.length === 0) return
    const key = `${data.window_date}:${data.window}:${data.variant}:${data.use ?? ''}:${data.generated_at}`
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
    openHomeAskBubbles({ message: pickAskMessage(pick), source: 'home_generated_pick' })
  }

  const moreIdeas = () =>
    openHomeAskBubbles({
        message: moreIdeasMessage(
          data?.window ?? null,
          focus,
          allPicks.map((p) => p.title),
        ),
        source: 'home_more_ideas',
      })

  const showRescue = data?.state !== 'empty_pantry'

  return (
    <>
      <AnswerCard
        status={status}
        window={data?.window ?? null}
        state={data?.state ?? null}
        picks={picks}
        allergiesUnchecked={data?.allergies_unchecked}
        focusItem={focus}
        loadingOthers={loadingNext}
        onPickOpen={openPick}
        onShowOthers={() => (focus ? setFocusVariant : setCardVariant)((v) => (v >= 50 ? 1 : v + 1))}
        onMoreIdeas={moreIdeas}
        onClearFocus={() => chooseItem(null)}
        onScan={onScan}
        onAddByHand={onAddByHand}
        onRetry={() => void refetch()}
      />
      {showRescue && (
        <RescueStrip
          items={rescue}
          focusItem={focus}
          onUse={(item) => chooseItem(item?.name ?? null)}
        />
      )}
    </>
  )
}
