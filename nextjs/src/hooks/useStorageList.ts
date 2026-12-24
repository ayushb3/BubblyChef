'use client'

/**
 * `useStorageList()`: the state of a pantry list (issue #952), moved out of the
 * storage sheet so the sheet and the `/pantry` page share it: the search text, the
 * Category and Expiry filters, select mode, the edits in flight, and the one line
 * saying how the last edit went.
 *
 * The host draws it (`StorageListToolbar`, `StorageListBody`, `StorageRow`, the
 * pieces in `StorageParts`) and supplies what an edit does. Its contract with the
 * host's callbacks is the sheet's: `onMove` / `onResolve` say which ids went
 * through, `onSetQuantity` / `onAddToList` reject when they could not.
 *
 *  - `open`: everything here belongs to one visit. It clears when `open` turns
 *    false, and the expiry filter starts from `initialExpiry` each time it turns
 *    true. A page is always open.
 *  - `listShown`: the filtered list is what is on screen (the sheet's List view), so
 *    its rows can be selected. Search results always can.
 */
import { useMemo, useState } from 'react'
import { useReducedMotion } from 'framer-motion'
import { categoryFacetOptions } from '@/components/kitchen/StorageList'
import type { BulkEditResult, ResolveOutcome } from '@/lib/api/pantry'
import { cookThisHref } from '@/lib/chat-seed'
import { localDateString } from '@/lib/date'
import { formatAmount, titleCase } from '@/lib/format'
import {
  categoryHeading,
  kitchenStock,
  placeDef,
  placeForLocation,
  searchPlaces,
  summarizePlaces,
  type PlaceKey,
  type StoredItem,
} from '@/lib/kitchen/places'
import {
  daysUntilExpiryOn,
  isExpired,
  isExpiringSoon,
  itemMatchesFacets,
} from '@/lib/pantry-helpers'

/** Which ids a bulk edit changed and which it could not (`lib/api/pantry`). */
export type BulkResult = BulkEditResult

export interface StorageNoticeState {
  kind: 'ok' | 'error'
  text: string
  /** A link after the text ("View list" after an add to the grocery list, #497). */
  link?: { href: string; label: string }
}

export interface UseStorageListOptions<T extends StoredItem> {
  open?: boolean
  listShown: boolean
  /** Only this place's rows are on screen (the page's place chip). A search still spans them all. */
  place?: PlaceKey | null
  /** Every pantry row, in every place; `null` until loaded. */
  items: readonly T[] | null
  status: 'loading' | 'error' | 'ready'
  /** Client-local `YYYY-MM-DD`; injected by tests, the clock otherwise. */
  today?: string
  initialExpiry?: readonly string[]
  onMove: (ids: string[], place: PlaceKey) => Promise<BulkResult>
  onResolve: (ids: string[], outcome: 'used' | 'tossed') => Promise<BulkResult>
  onUsedUp?: (item: T) => void
  onSetQuantity?: (item: T, quantity: number) => Promise<void>
  onAddToList?: (item: T) => Promise<void> | void
}

export function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`
}

export function useStorageList<T extends StoredItem>({
  open = true,
  listShown,
  place = null,
  items,
  status,
  today: todayProp,
  initialExpiry,
  onMove,
  onResolve,
  onUsedUp,
  onSetQuantity,
  onAddToList,
}: UseStorageListOptions<T>) {
  const prefersReduced = useReducedMotion()

  const [query, setQuery] = useState('')
  // The List's filters (the old Pantry page's two facets) and its select mode.
  const [categoryFacet, setCategoryFacet] = useState<string[]>([])
  const [expiryFacet, setExpiryFacet] = useState<string[]>(() =>
    open && initialExpiry ? [...initialExpiry] : [],
  )
  const [selecting, setSelecting] = useState(false)
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set())
  // Ids with a resolve in flight (one row's, or a whole bulk edit's), and the
  // one line saying how the last edit went.
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set())
  const [notice, setNotice] = useState<StorageNoticeState | null>(null)

  // Everything here belongs to one visit: it clears when the sheet really closes
  // (not when it is only suspended behind the edit sheet), and the List's expiry
  // filter starts from the link's each time the sheet opens.
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) {
    setWasOpen(open)
    if (!open) {
      setQuery('')
      setCategoryFacet([])
      setExpiryFacet([])
      setSelecting(false)
      setPicked(new Set())
      setNotice(null)
    } else {
      setExpiryFacet(initialExpiry ? [...initialExpiry] : [])
    }
  }

  const rows = useMemo(() => items ?? [], [items])
  const today = todayProp ?? localDateString()
  const summaries = useMemo(() => summarizePlaces(rows, today), [rows, today])
  // What the wall draws in each place, so the place icons show the same sprites
  // (issue #794). Unknown (no rows yet) draws the empty room, as the wall does.
  const stock = useMemo(() => (items ? kitchenStock(rows, today) : null), [items, rows, today])
  const searching = query.trim().length > 0
  const ready = status === 'ready'

  const results = useMemo(() => searchPlaces(rows, query, today), [rows, query, today])

  const daysOf = (item: T) => daysUntilExpiryOn(item.expiry_date ?? null, today)

  // The List: the rows the two filters let through (category by the heading the
  // list groups under, expiry by the pantry's own 0-3 day / past-date rules).
  const categoryOptions = useMemo(() => categoryFacetOptions(rows), [rows])
  const listRows = useMemo(
    () =>
      rows.filter((item) => {
        if (place && placeForLocation(item.location) !== place) return false
        if (categoryFacet.length > 0 && !categoryFacet.includes(categoryHeading(item.category))) {
          return false
        }
        const days = daysUntilExpiryOn(item.expiry_date ?? null, today)
        return itemMatchesFacets({ category: '' }, days, {
          categories: [],
          expiryStatuses: expiryFacet as ('expiring' | 'expired')[],
        })
      }),
    [rows, place, categoryFacet, expiryFacet, today],
  )
  const filtersActive = categoryFacet.length > 0 || expiryFacet.length > 0

  // Select mode applies to what is on screen: the List's rows, or the search
  // results. A selection only ever counts rows that are still shown, so a filter
  // or a search can never leave an invisible item to be acted on.
  const selectable: T[] = searching
    ? results.groups.flatMap((g) => g.items)
    : listShown
      ? listRows
      : []
  const selectableIds = new Set(selectable.map((i) => i.id))
  const selectedIds = [...picked].filter((id) => selectableIds.has(id))
  const selectMode = selecting && ready && (searching || listShown) && selectable.length > 0
  const bulkBusy = busy.size > 0

  const toggle = (id: string) =>
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  const leaveSelect = () => {
    setSelecting(false)
    setPicked(new Set())
  }

  const changeQuery = (value: string) => {
    // A new set of rows is on screen: nothing carries over.
    if (value.trim().length > 0 !== searching) {
      leaveSelect()
      setNotice(null)
    }
    setQuery(value)
  }

  // ── edits ──────────────────────────────────────────────────────────────
  const safely = async (run: () => Promise<BulkResult>, ids: string[]): Promise<BulkResult> => {
    try {
      return await run()
    } catch {
      return { done: [], failed: ids }
    }
  }

  const resolveOne = async (item: T, outcome: ResolveOutcome) => {
    if (outcome !== 'used' && outcome !== 'tossed') return
    setNotice(null)
    // "Used it" with an undo (#851): the parent hides the row and the toast speaks.
    if (outcome === 'used' && onUsedUp) {
      onUsedUp(item)
      return
    }
    setBusy((prev) => new Set(prev).add(item.id))
    const result = await safely(() => onResolve([item.id], outcome), [item.id])
    setBusy((prev) => {
      const next = new Set(prev)
      next.delete(item.id)
      return next
    })
    const name = titleCase(item.name)
    setNotice(
      result.failed.length > 0
        ? { kind: 'error', text: `Couldn’t update ${name}. Try again.` }
        : { kind: 'ok', text: `${name} marked as ${outcome === 'used' ? 'used up' : 'tossed'}.` },
    )
  }

  // "Used some" (#851): `used` is how much of the quantity went; what is left stays.
  const usedSome = async (item: T, used: number) => {
    if (!onSetQuantity) return
    setNotice(null)
    setBusy((prev) => new Set(prev).add(item.id))
    const name = titleCase(item.name)
    // Rounded so 1 - 0.3 reads 0.7, not 0.7000000000000001.
    const left = Math.max(0, Math.round((item.quantity - used) * 1000) / 1000)
    try {
      await onSetQuantity(item, left)
      setNotice({ kind: 'ok', text: `${name}: ${formatAmount(left, item.unit)} left.` })
    } catch {
      setNotice({ kind: 'error', text: `Couldn’t update ${name}. Try again.` })
    } finally {
      setBusy((prev) => {
        const next = new Set(prev)
        next.delete(item.id)
        return next
      })
    }
  }

  const addToList = async (item: T) => {
    if (!onAddToList) return
    setNotice(null)
    const name = titleCase(item.name)
    try {
      await onAddToList(item)
      setNotice({
        kind: 'ok',
        text: `${name} added to your grocery list.`,
        link: { href: '/grocery', label: 'View list' },
      })
    } catch {
      setNotice({ kind: 'error', text: `Couldn’t add ${name} to your grocery list. Try again.` })
    }
  }

  const bulk = async (
    op: { kind: 'move'; to: PlaceKey } | { kind: 'used' } | { kind: 'tossed' },
  ) => {
    const ids = selectedIds
    if (ids.length === 0) return
    setNotice(null)
    // Rows already in the chosen place need no request: they are where they go.
    const byId = new Map(rows.map((r) => [r.id, r]))
    const alreadyThere =
      op.kind === 'move'
        ? ids.filter((id) => placeForLocation(byId.get(id)?.location) === op.to)
        : []
    const todo = ids.filter((id) => !alreadyThere.includes(id))
    setBusy(new Set(todo))
    const result: BulkResult =
      todo.length === 0
        ? { done: [], failed: [] }
        : await safely(
            () =>
              op.kind === 'move'
                ? onMove(todo, op.to)
                : onResolve(todo, op.kind === 'used' ? 'used' : 'tossed'),
            todo,
          )
    setBusy(new Set())
    const failed = result.failed.length
    const worked = ids.length - failed
    if (failed > 0) {
      setPicked(new Set(result.failed))
      setNotice({
        kind: 'error',
        text: `${worked} of ${plural(ids.length, 'item', 'items')} went through. The ${failed} that didn’t ${failed === 1 ? 'is' : 'are'} still selected: try again.`,
      })
      return
    }
    leaveSelect()
    setNotice({
      kind: 'ok',
      text:
        op.kind === 'move'
          ? `Moved ${plural(worked, 'item', 'items')} to the ${placeDef(op.to).label.toLowerCase()}.`
          : op.kind === 'used'
            ? `${plural(worked, 'item', 'items')} marked as used up.`
            : `${plural(worked, 'item', 'items')} tossed.`,
    })
  }

  const rowProps = (item: T) => {
    if (selectMode) {
      return { select: { selected: picked.has(item.id), onToggle: () => toggle(item.id) } }
    }
    const days = daysOf(item)
    const soon = isExpiringSoon(days)
    return {
      resolve: {
        pending: busy.has(item.id),
        // Urgency earns visible buttons; everything else resolves by swipe, and a
        // gesture whose only feedback is movement needs buttons without motion.
        showButtons: soon || isExpired(days) || !!prefersReduced,
        cookHref: soon ? cookThisHref(item.name, item.expiry_date) : undefined,
        onAddToList: onAddToList ? () => void addToList(item) : undefined,
        onUseSome: onSetQuantity ? (used: number) => void usedSome(item, used) : undefined,
        onResolve: (outcome: ResolveOutcome) => void resolveOne(item, outcome),
      },
    }
  }

  return {
    rows,
    today,
    summaries,
    stock,
    ready,
    daysOf,
    // search
    query,
    searching,
    results,
    changeQuery,
    // filters
    categoryOptions,
    categoryFacet,
    setCategoryFacet,
    expiryFacet,
    setExpiryFacet,
    filtersActive,
    clearFilters: () => {
      setCategoryFacet([])
      setExpiryFacet([])
    },
    listRows,
    // select mode
    selectMode,
    selectable,
    selectedIds,
    bulkBusy,
    enterSelect: () => setSelecting(true),
    selectAll: () => setPicked(new Set(selectable.map((i) => i.id))),
    leaveSelect,
    bulk,
    // rows
    rowProps,
    notice,
    clearNotice: () => setNotice(null),
  }
}
