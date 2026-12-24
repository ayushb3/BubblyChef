'use client'

/**
 * The `/pantry` page (issue #952): every item in the kitchen as one plain page. The
 * kitchen's storage sheet stays the quick look inside one place; this is the whole
 * pantry, with the sheet's own rows and actions.
 *
 * Top to bottom:
 *  - header: "Pantry", how many items there are, and Add (the add sheet, opened in
 *    place; typed items save here, a scan hands off to the kitchen's put-away as
 *    every scan does);
 *  - search over every place, then place chips (All, Fridge, Freezer, Shelves,
 *    Basket). A search ignores the chip and the filters, so the chips step aside;
 *  - the Category and Expiry filters and Select, which stay in reach while the list
 *    scrolls under them;
 *  - "Use soon": what needs using by the pantry's own rule (expired, or within 3
 *    days), soonest first, each row saying where it is. Then every place, grouped as
 *    the sheet's List groups it.
 *
 * Each item is on the page once. One in "Use soon" is not repeated under its place;
 * the place's heading still counts it and says it is up there. So Select all and
 * "3 selected" mean items, never rows, and cover exactly what is on screen.
 *
 * The last edit's line and the bulk actions stick to the bottom of the page, above the
 * nav and the timer dock, and sit after the list, so they never hide its last row.
 *
 * Data and edits are `usePantryData`, list state is `useStorageList`: the kitchen's
 * sheet runs on the same two.
 */
import { useEffect, useId, useState } from 'react'
import { Plus } from '@phosphor-icons/react/dist/ssr'
import NotificationBell from '@/components/layout/NotificationBell'
import PageHeader from '@/components/layout/PageHeader'
import ProfileHeaderButton from '@/components/layout/ProfileHeaderButton'
import EditItemModal from '@/components/pantry/AddItemModal'
import PantryAddSheet from '@/components/pantry/PantryAddSheet'
import { PIXEL_INK } from '@/components/ui/PixelPanel'
import StorageBulkBar from '@/components/kitchen/StorageBulkBar'
import {
  StorageEmpty,
  StorageListToolbar,
  StorageNoMatch,
  StoragePlaceSection,
} from '@/components/kitchen/StorageList'
import {
  StorageLoadError,
  StorageLoading,
  StorageNotice,
  StorageSearchField,
  StorageSearchResults,
  pillButton,
} from '@/components/kitchen/StorageParts'
import { StorageRow } from '@/components/kitchen/StorageTile'
import { usePantryData } from '@/hooks/usePantryData'
import { useScanHandOff } from '@/hooks/useScanHandOff'
import { plural, useStorageList } from '@/hooks/useStorageList'
import { addPantryItemToMyGroceryList } from '@/lib/grocery-add'
import {
  PLACES,
  categoryHeading,
  itemsInPlace,
  pickUseFirst,
  placeDef,
  placeForLocation,
  type ExpiryFacet,
  type PlaceKey,
} from '@/lib/kitchen/places'
import { resolveKitchenThemeOptimistic } from '@/lib/kitchen/themes'
import type { EnrichedPantryItem } from '@/lib/pantry-helpers'

/** How long "Moved 3 items to the freezer." stays up. A failure stays until the next edit. */
export const NOTICE_MS = 6000

/** The sticky filter row's height, which the place headings stick under. */
const HEADING_TOP = 'top-[56px]'

interface PantryPageProps {
  /** Expiry filters to start with (`/pantry?expiry=expired`). */
  initialExpiry?: readonly ExpiryFacet[]
  /** `user_metadata.kitchen_theme` as read server-side, for the place icons. */
  kitchenTheme?: string | null
}

export default function PantryPage({ initialExpiry, kitchenTheme = null }: PantryPageProps) {
  const uid = useId()
  const {
    items,
    status,
    retry,
    pantryChanged,
    movePantry,
    resolvePantry,
    usedUp,
    setQuantity,
  } = usePantryData()

  const [place, setPlace] = useState<PlaceKey | null>(null)
  const list = useStorageList<EnrichedPantryItem>({
    listShown: true,
    place,
    items,
    status,
    initialExpiry,
    onMove: movePantry,
    onResolve: resolvePantry,
    onUsedUp: usedUp,
    onSetQuantity: setQuantity,
    onAddToList: addPantryItemToMyGroceryList,
  })
  const { rows, today, summaries, stock, ready, daysOf, searching, results, rowProps, notice } = list
  const palette = resolveKitchenThemeOptimistic(kitchenTheme, null).wall

  const [editItem, setEditItem] = useState<EnrichedPantryItem | null>(null)
  const [adding, setAdding] = useState(false)
  const handOffScan = useScanHandOff()

  // A line saying an edit worked clears itself; one saying it failed stays.
  const { clearNotice } = list
  useEffect(() => {
    if (notice?.kind !== 'ok') return
    const timer = setTimeout(clearNotice, NOTICE_MS)
    return () => clearTimeout(timer)
    // `clearNotice` is a new function each render; the notice is what starts the clock.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notice])

  const useSoon = pickUseFirst(list.listRows, today, Infinity)
  const useSoonIds = new Set(useSoon.map((i) => i.id))
  const placeCount = place ? summaries[place].count : rows.length

  // ── body ────────────────────────────────────────────────────────────────
  let body
  if (status === 'loading') {
    body = <StorageLoading rows={6} />
  } else if (status === 'error') {
    body = <StorageLoadError onRetry={retry} />
  } else if (searching) {
    body = (
      <StorageSearchResults
        results={results}
        query={list.query}
        palette={palette}
        stock={stock}
        idPrefix={`${uid}-res`}
        headingLevel={2}
        daysOf={daysOf}
        rowProps={rowProps}
        onOpen={setEditItem}
      />
    )
  } else if (place && placeCount === 0) {
    body = (
      <div className="flex flex-col items-center gap-1 py-10 text-center text-[color:var(--color-text)]">
        <p className="text-base font-bold">Nothing in the {placeDef(place).label.toLowerCase()} yet</p>
        <p className="text-sm font-semibold opacity-80">Tap Add to put something in.</p>
      </div>
    )
  } else if (rows.length === 0) {
    body = (
      <StorageEmpty
        action={
          <button
            type="button"
            onClick={() => setAdding(true)}
            className={`${pillButton} mt-3 min-h-[44px] px-5 text-sm`}
            style={{ borderColor: PIXEL_INK, background: 'var(--color-primary)', color: 'var(--color-on-fill)' }}
          >
            Add food
          </button>
        }
      />
    )
  } else if (list.listRows.length === 0) {
    body = <StorageNoMatch onClearFilters={list.clearFilters} />
  } else {
    body = (
      <div className="flex flex-col gap-3">
        {list.filtersActive && (
          <p
            role="status"
            className="pt-1 text-xs leading-4 font-bold tabular-nums text-[color:var(--color-text)]"
          >
            Showing {list.listRows.length} of {plural(placeCount, 'item', 'items')}
          </p>
        )}
        {useSoon.length > 0 && (
          <section aria-labelledby={`${uid}-soon`} data-testid="use-soon">
            <h2
              id={`${uid}-soon`}
              className={`sticky ${HEADING_TOP} z-[1] flex items-center gap-2 border-b-2 px-2 pt-2 pb-1.5 text-base leading-[22px] font-bold text-[color:var(--color-text)]`}
              style={{ borderColor: PIXEL_INK, background: 'var(--color-bg)' }}
            >
              <span aria-hidden="true" className="flex h-6 w-6 shrink-0 items-center justify-center">
                ⏳
              </span>
              Use soon <span className="text-[13px] font-extrabold tabular-nums">{useSoon.length}</span>
            </h2>
            <ul>
              {useSoon.map((item) => (
                <StorageRow
                  key={item.id}
                  item={item}
                  days={daysOf(item)}
                  where={`${placeDef(placeForLocation(item.location)).label} · ${categoryHeading(item.category)}`}
                  onOpen={() => setEditItem(item)}
                  {...rowProps(item)}
                />
              ))}
            </ul>
          </section>
        )}
        {PLACES.filter((p) => !place || p.key === place).map((p) => {
          const here = itemsInPlace(list.listRows, p.key)
          // With a filter on, a place with nothing left would only be noise.
          if (list.filtersActive && here.length === 0) return null
          return (
            <StoragePlaceSection
              key={p.key}
              def={p}
              items={here.filter((i) => !useSoonIds.has(i.id))}
              liftedCount={here.filter((i) => useSoonIds.has(i.id)).length}
              today={today}
              palette={palette}
              stock={stock}
              headingId={`${uid}-${p.key}`}
              headingLevel={2}
              stickyTop={HEADING_TOP}
              daysOf={daysOf}
              rowProps={rowProps}
              onOpen={setEditItem}
            />
          )
        })}
      </div>
    )
  }

  const chips: { key: PlaceKey | null; label: string; count: number }[] = [
    { key: null, label: 'All', count: rows.length },
    ...PLACES.map((p) => ({ key: p.key, label: p.label, count: summaries[p.key].count })),
  ]

  return (
    // As tall as the space above the nav and dock, so the sticky foot sits at the
    // bottom even when the list is short.
    <div className="mx-auto flex min-h-[calc(100dvh-5rem-var(--timer-dock-h,0px))] w-full max-w-lg flex-col">
      <PageHeader
        eyebrow={ready ? plural(rows.length, 'item', 'items') : ''}
        eyebrowTestId="pantry-count"
        title="Pantry"
      >
        <button
          type="button"
          onClick={() => setAdding(true)}
          className={`${pillButton} mr-1 inline-flex min-h-[44px] items-center gap-1 pr-4 pl-3 text-sm active:translate-y-px motion-reduce:active:translate-y-0`}
          style={{
            borderColor: PIXEL_INK,
            background: 'var(--color-primary)',
            color: 'var(--color-on-fill)',
            boxShadow: `0 2px 0 ${PIXEL_INK}`,
          }}
        >
          <Plus size={16} weight="bold" aria-hidden="true" />
          Add
        </button>
        <NotificationBell />
        <ProfileHeaderButton />
      </PageHeader>

      <div className="flex flex-col gap-2.5 px-4 pt-1 pb-1">
        <div className="flex">
          <StorageSearchField
            id={`${uid}-search`}
            query={list.query}
            total={ready ? rows.length : null}
            onChange={list.changeQuery}
          />
        </div>
        {!searching && (
          <div role="group" aria-label="Place" className="grid grid-cols-5 gap-1.5">
            {chips.map((c) => {
              const on = c.key === place
              return (
                <button
                  key={c.label}
                  type="button"
                  aria-pressed={on}
                  aria-label={ready ? `${c.label}, ${plural(c.count, 'item', 'items')}` : c.label}
                  onClick={() => setPlace(c.key)}
                  className="flex min-h-[48px] min-w-0 flex-col items-center justify-center rounded-2xl border-2 px-0.5 text-[13px] leading-4 font-extrabold text-[color:var(--color-text)]"
                  style={{
                    borderColor: on ? PIXEL_INK : 'var(--color-field-outline)',
                    background: on ? 'var(--color-primary)' : 'var(--color-surface)',
                    ...(on && { color: 'var(--color-on-fill)' }),
                  }}
                >
                  {c.label}
                  {/* A space while the count is unknown, so the chip keeps its height. */}
                  <span className="tabular-nums">{ready ? c.count : ' '}</span>
                </button>
              )
            })}
          </div>
        )}
      </div>

      {(!ready || searching || rows.length > 0) && status !== 'error' && (
        <div
          className="sticky top-0 z-20 min-h-[56px] px-4 py-1.5"
          style={{ background: 'var(--color-bg)' }}
        >
          {ready && (
            <StorageListToolbar
              selecting={list.selectMode}
              selectedCount={list.selectedIds.length}
              selectableCount={list.selectable.length}
              busy={list.bulkBusy}
              onEnterSelect={list.enterSelect}
              onSelectAll={list.selectAll}
              onDone={list.leaveSelect}
              filters={
                searching
                  ? undefined
                  : {
                      categoryOptions: list.categoryOptions,
                      category: list.categoryFacet,
                      expiry: list.expiryFacet,
                      onCategory: list.setCategoryFacet,
                      onExpiry: list.setExpiryFacet,
                    }
              }
              caption={
                results.total === 0
                  ? `No matches for “${list.query.trim()}”`
                  : `${plural(results.total, 'match', 'matches')} in every place`
              }
            />
          )}
        </div>
      )}

      <div className="flex-1 px-4 pb-4">{body}</div>

      {(notice || list.selectMode) && (
        // In the flow after the list, so the last row scrolls clear of it. 5rem is the
        // nav, as in the root layout's padding.
        <div className="sticky bottom-[calc(5rem+var(--timer-dock-h,0px))] z-30 flex flex-col gap-2 px-3 pb-2">
          {notice && <StorageNotice notice={notice} />}
          {list.selectMode && (
            <div
              className="rounded-2xl border-2 px-3 pt-2.5 pb-3"
              style={{ borderColor: PIXEL_INK, background: 'var(--color-surface)' }}
              data-testid="pantry-bulk-bar"
            >
              <StorageBulkBar
                count={list.selectedIds.length}
                busy={list.bulkBusy}
                onMove={(to) => void list.bulk({ kind: 'move', to })}
                onUsed={() => void list.bulk({ kind: 'used' })}
                onTossed={() => void list.bulk({ kind: 'tossed' })}
              />
            </div>
          )}
        </div>
      )}

      <EditItemModal
        isOpen={editItem !== null}
        onClose={() => {
          setEditItem(null)
          pantryChanged()
        }}
        editItem={editItem}
      />
      <PantryAddSheet
        isOpen={adding}
        onClose={() => setAdding(false)}
        initialTab="type"
        place={place ?? undefined}
        onItemsAdded={pantryChanged}
        onScanParsed={handOffScan}
      />
    </div>
  )
}
