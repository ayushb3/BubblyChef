'use client'

/**
 * `usePantryData()`: every pantry row, and what can be done to them (issue #952).
 *
 * The reads and writes the kitchen home used to own, so the home's storage sheet
 * and the `/pantry` page run the same ones and cannot drift apart. It is component
 * state, not a query: each mounted host keeps its own copy and re-reads it when the
 * pantry changes (its own edits, a "Used it" landing, or a write from elsewhere:
 * `lib/pantry-changed`).
 *
 * Contract:
 *  - `items`: the rows on show, `null` while they are unknown (first load, or a
 *    failed read). A row waiting out its undo window is already left out.
 *  - `status`: `loading` until the first read is in, then `ready` or `error`. A
 *    failed read is "unknown", never "empty".
 *  - `reload()` re-reads behind what is on screen (no skeletons again);
 *    `pantryChanged()` does that and marks the caches that follow the pantry stale.
 *    `retry()` is for a failed read: `status` is `loading` again until it answers.
 *  - `movePantry` / `resolvePantry` never throw: they say which ids went through.
 *    `setQuantity` rejects when it could not.
 *  - `alongside`: something the host reads together with the pantry on every load
 *    (the home's daily tip). It must not reject. Its answer is `extra`.
 *  - `onRead`: called after each read is in, or has failed.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { movePantryItems, resolvePantryItems, updatePantryItem } from '@/lib/api/pantry'
import { SUGGESTIONS_KEY } from '@/lib/api/suggestions'
import { placeLocation, type PlaceKey } from '@/lib/kitchen/places'
import { onPantryChanged } from '@/lib/pantry-changed'
import type { EnrichedPantryItem } from '@/lib/pantry-helpers'
import { deferResolve, onResolveSettled, useDeferredResolves } from '@/lib/pantry-undo'

interface PantryData<X> {
  totalCount: number
  /** What `alongside` answered; `null` until it has. */
  extra: X | null
  /** True when the pantry has an expired item that hasn't been used up (issue #525). */
  hasUnusedExpired: boolean
  /** Every pantry row; `null` until the pantry loads, and if it fails to. */
  items: EnrichedPantryItem[] | null
}

export interface UsePantryDataOptions<X> {
  alongside?: () => Promise<X>
  onRead?: () => void
}

export function usePantryData<X = never>({ alongside, onRead }: UsePantryDataOptions<X> = {}) {
  const queryClient = useQueryClient()
  const [loading, setLoading] = useState(true)
  const [data, setData] = useState<PantryData<X>>({
    totalCount: 0,
    extra: null,
    hasUnusedExpired: false,
    items: null,
  })

  // `reload` runs the read again behind an open sheet (an edit or an add changed
  // the rows): the skeletons are the first load's only, so the host does not flash
  // while the counts catch up.
  const [reloadTick, setReloadTick] = useState(0)
  const reload = useCallback(() => setReloadTick((n) => n + 1), [])

  const retry = useCallback(() => {
    setLoading(true)
    reload()
  }, [reload])

  const options = useRef({ alongside, onRead })
  useEffect(() => {
    options.current = { alongside, onRead }
  })

  useEffect(() => {
    // Set once a newer read has started: this one's answer is older than what is on
    // screen, and would bring back a row that was just used up or tossed.
    let stale = false
    const fetchAll = async () => {
      try {
        const [pantryRes, extra] = await Promise.all([
          fetch('/api/pantry'),
          options.current.alongside?.() ?? null,
        ])
        const pantryData = pantryRes.ok ? await pantryRes.json() : { items: [], total_count: 0 }

        if (stale) return
        const allItems: EnrichedPantryItem[] = pantryData.items ?? []
        // #525 — Bubbles goes "worried" when there's expired food sitting
        // unused (still has quantity) rather than already used up or cleared.
        const hasUnusedExpired = allItems.some((item) => item.is_expired && item.quantity > 0)

        setData({
          totalCount: pantryData.total_count ?? allItems.length,
          extra,
          hasUnusedExpired,
          // A failed pantry fetch is "unknown", not "empty".
          items: pantryRes.ok ? allItems : null,
        })
      } catch {
        // silent
      } finally {
        if (!stale) {
          setLoading(false)
          options.current.onRead?.()
        }
      }
    }
    fetchAll()
    return () => {
      stale = true
    }
  }, [reloadTick])

  // "Used it" (#851): a row waiting out its undo window is hidden everywhere the
  // host reads the pantry (the wall's counts and sprites, the lists), as if it were
  // already gone. Undo just stops hiding it. When the write lands, the row is
  // dropped from this copy before the id is released, so it never flashes back
  // ahead of the re-read.
  const { totalCount: loadedCount, extra, hasUnusedExpired, items: loadedItems } = data
  const deferred = useDeferredResolves()
  const items = useMemo(() => {
    if (!loadedItems || deferred.length === 0) return loadedItems
    const hidden = new Set(deferred.map((d) => d.id))
    return loadedItems.filter((i) => !hidden.has(i.id))
  }, [loadedItems, deferred])
  const totalCount =
    loadedItems && items ? loadedCount - (loadedItems.length - items.length) : loadedCount
  useEffect(
    () =>
      onResolveSettled((event) => {
        if (!event.ok) return
        setData((d) => {
          if (!d.items) return d
          const gone = d.items.filter((i) => event.ids.includes(i.id)).length
          return {
            ...d,
            items: d.items.filter((i) => !event.ids.includes(i.id)),
            totalCount: Math.max(0, d.totalCount - gone),
          }
        })
        reload()
      }),
    [reload],
  )

  // A pantry write from outside the host (first-run stocking, a chat add, a cook,
  // an undo): re-read, so the counts and the Bubbles card follow (#916).
  // The picks follow the pantry too: an empty-pantry card turns into picks once
  // food is in (the server caches per meal window, so this is cheap).
  useEffect(
    () =>
      onPantryChanged(() => {
        reload()
        queryClient.invalidateQueries({ queryKey: SUGGESTIONS_KEY })
      }),
    [reload, queryClient],
  )

  // The host changed the pantry: re-read this copy, and mark every query under
  // `['pantry']`, the Bubbles balance (an add earns) and the picks stale.
  const pantryChanged = () => {
    reload()
    queryClient.invalidateQueries({ queryKey: ['pantry'] })
    queryClient.invalidateQueries({ queryKey: ['bubbles'] })
    queryClient.invalidateQueries({ queryKey: SUGGESTIONS_KEY })
  }

  // Bulk edits and per-row resolves: the existing per-item endpoints, one item at a
  // time. The rows are re-read when anything went through.
  const movePantry = async (ids: string[], place: PlaceKey) => {
    const result = await movePantryItems(ids, placeLocation(place))
    if (result.done.length > 0) pantryChanged()
    return result
  }
  const resolvePantry = async (ids: string[], outcome: 'used' | 'tossed') => {
    const result = await resolvePantryItems(ids, outcome)
    if (result.done.length > 0) pantryChanged()
    return result
  }

  // "Used it" on one row: queue it behind the undo window (`lib/pantry-undo`; the
  // toast is `UndoToastHost`). "Used some": set the quantity that is left.
  const usedUp = (item: EnrichedPantryItem) => deferResolve({ id: item.id, name: item.name }, 'used')
  const setQuantity = async (item: EnrichedPantryItem, quantity: number) => {
    await updatePantryItem(item.id, { quantity })
    pantryChanged()
  }

  const status: 'loading' | 'ready' | 'error' = loading ? 'loading' : items ? 'ready' : 'error'

  return {
    items,
    totalCount,
    hasUnusedExpired,
    extra,
    loading,
    status,
    reload,
    retry,
    pantryChanged,
    movePantry,
    resolvePantry,
    usedUp,
    setQuantity,
  }
}
