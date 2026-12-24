'use client'

/**
 * The storage sheet (issue #749, Goal 2 of the signature PRD): tap a place on
 * the kitchen wall and this opens over it, showing what is inside. Boards A2
 * "Tap the fridge: every storage place" and A4 "Fridge list" of the Kitchen
 * Home canvas, on the signature `PixelSheet`.
 *
 * Top to bottom:
 *  - header: the place's mini sprite (its live stock, as the wall draws it), its name and "23 items · 3 to use soon",
 *    and the close button (all `PixelSheet`);
 *  - search: one field over every place, "Search all 65 items". While there is
 *    a query the tabs and views give way to the results, grouped by place, each
 *    row labelled with its place and food group;
 *  - Scene | List: Scene is the open place as "Use first" (what needs attention
 *    by the Use Soon rules, with a key that seeds the plan-dinner chat) over
 *    category groups of tiles. List (issue #750) is every place in one list, the
 *    old Pantry page moved in: category and expiry filters, "Cook this",
 *    swipe-to-resolve and Used up / Tossed, and a select mode for bulk Move to
 *    <place> / Used up / Tossed (`StorageList`, `StorageBulkBar`). A place tab
 *    brings that place's section into view. Switching never closes the sheet;
 *  - place tabs: Fridge / Freezer / Shelves / Basket, each with its count (the
 *    same `summarizePlaces` counts the wall's tags show);
 *  - footer: "Add to the <place>".
 *
 * Presentation only. The parent owns which place and view are showing (so the
 * `?place=&view=` deep link can set them), the pantry rows, and what edit, add,
 * move and resolve do; the search text, the List's filters and the selection are
 * this sheet's own (`useStorageList`, shared with the `/pantry` page) and clear when
 * it closes.
 *
 * Contract for `HeroHome`:
 *  - `open`: the sheet is wanted. `suspended` hides it without ending the visit
 *    (an edit sheet is on top: two sheets cannot both trap focus), keeping the
 *    search text; the sheet comes back when it clears.
 *  - `items` + `status`: `loading` (no rows yet), `error` (`onRetry`), `ready`.
 *  - `onEdit(item)` opens the edit sheet; `onAdd(place)` opens the add sheet
 *    with that place preset; `onClose` is Escape, the scrim, the X and a drag.
 *  - `onMove(ids, place)` and `onResolve(ids, outcome)` run a bulk edit (or one
 *    row's resolve) and say which ids went through (`BulkResult`); the parent
 *    refreshes the rows. They must not throw: a failure is `failed: [id]`.
 *  - `initialExpiry`: expiry filters to start the List with (the `&expiry=` deep
 *    link), applied each time the sheet opens.
 *  - `palette`: the kitchen theme's wall palette, for the place sprite.
 */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import Link from 'next/link'
import PixelSheet, { type PixelSheetProps } from '@/components/ui/PixelSheet'
import { PIXEL_INK } from '@/components/ui/PixelPanel'
import PlaceSprite from '@/components/kitchen/PlaceSprite'
import StorageBulkBar from '@/components/kitchen/StorageBulkBar'
import { StorageListBody, StorageListToolbar } from '@/components/kitchen/StorageList'
import {
  StorageLoadError,
  StorageLoading,
  StorageNotice,
  StorageSearchField,
  StorageSearchResults,
  pillButton,
} from '@/components/kitchen/StorageParts'
import { StorageTile } from '@/components/kitchen/StorageTile'
import { plural, useStorageList, type BulkResult } from '@/hooks/useStorageList'
import { planDinnerHref } from '@/lib/chat-seed'
import {
  PLACES,
  categoryGroups,
  itemsInPlace,
  pickUseFirst,
  placeDef,
  type PlaceKey,
  type StoredItem,
} from '@/lib/kitchen/places'
import type { WallPalette } from '@/lib/kitchen/themes'

export type { BulkResult }

export type StorageView = 'scene' | 'list'

export const STORAGE_VIEWS: readonly StorageView[] = ['scene', 'list']

export function isStorageView(value: unknown): value is StorageView {
  return value === 'scene' || value === 'list'
}

export interface StorageSheetProps<T extends StoredItem> {
  open: boolean
  /** Hide the sheet without ending the visit (an edit sheet is on top). */
  suspended?: boolean
  place: PlaceKey
  view: StorageView
  /** Every pantry row, in every place; `null` until loaded. */
  items: readonly T[] | null
  status: 'loading' | 'error' | 'ready'
  palette: WallPalette
  /** Client-local `YYYY-MM-DD`; injected by tests, the clock otherwise. */
  today?: string
  onPlaceChange: (place: PlaceKey) => void
  onViewChange: (view: StorageView) => void
  onClose: () => void
  onEdit: (item: T) => void
  onAdd: (place: PlaceKey) => void
  /** Move rows to a place (the parent saves each row's stored location). */
  onMove: (ids: string[], place: PlaceKey) => Promise<BulkResult>
  /** Record "used up" or "tossed" on rows (the existing per-item resolve). */
  onResolve: (ids: string[], outcome: 'used' | 'tossed') => Promise<BulkResult>
  /**
   * "Used it" on one row (issue #851). When given, the tap hands the item here
   * instead of resolving it on the spot: the parent queues the write behind an
   * undo window and hides the row, and the sheet shows no notice of its own (the
   * undo toast speaks). Omitted: the row resolves through `onResolve` at once.
   */
  onUsedUp?: (item: T) => void
  /**
   * Set a row's quantity (issue #851, "Used some": the sheet works out what is
   * left). Rejects when it could not. Omitted: rows show no "Used some" key.
   */
  onSetQuantity?: (item: T, quantity: number) => Promise<void>
  /**
   * Put one item on the grocery list (issue #497). Rejects when it could not.
   * Omitted: rows show no "Add to list" key.
   */
  onAddToList?: (item: T) => Promise<void> | void
  /** Expiry filters (`expiring`, `expired`) the List opens with. */
  initialExpiry?: readonly string[]
  onRetry: () => void
}

const HEADING =
  'text-[13px] leading-[18px] font-bold tracking-[0.025em] text-[color:var(--color-text)] uppercase'

export default function StorageSheet<T extends StoredItem>({
  open,
  suspended = false,
  place,
  view,
  items,
  status,
  palette,
  today: todayProp,
  initialExpiry,
  onPlaceChange,
  onViewChange,
  onClose,
  onEdit,
  onAdd,
  onMove,
  onResolve,
  onUsedUp,
  onSetQuantity,
  onAddToList,
  onRetry,
}: StorageSheetProps<T>) {
  const uid = useId()
  const inputId = `${uid}-search`
  const panelId = `${uid}-panel`
  const tabId = (key: PlaceKey) => `${uid}-tab-${key}`

  // The search, filters, select mode and edits: shared with the /pantry page.
  const list = useStorageList<T>({
    open,
    listShown: view === 'list',
    items,
    status,
    today: todayProp,
    initialExpiry,
    onMove,
    onResolve,
    onUsedUp,
    onSetQuantity,
    onAddToList,
  })
  const {
    rows,
    today,
    summaries,
    stock,
    ready,
    daysOf,
    query,
    searching,
    results,
    changeQuery,
    selectMode,
    selectable,
    selectedIds,
    bulkBusy,
    leaveSelect,
    bulk,
    rowProps,
    notice,
  } = list
  const def = placeDef(place)
  const summary = summaries[place]

  const here = useMemo(() => itemsInPlace(rows, place), [rows, place])
  const useFirst = useMemo(() => pickUseFirst(here, today), [here, today])
  const useFirstIds = useMemo(() => new Set(useFirst.map((i) => i.id)), [useFirst])
  const sceneGroups = useMemo(
    () => categoryGroups(here.filter((i) => !useFirstIds.has(i.id)), today),
    [here, useFirstIds, today],
  )

  const changeView = (next: StorageView) => {
    if (next !== view) {
      leaveSelect()
      list.clearNotice()
    }
    onViewChange(next)
  }

  const sectionRefs = useRef<Partial<Record<PlaceKey, HTMLElement | null>>>({})
  const sectionRef = (key: PlaceKey) => (el: HTMLElement | null) => {
    sectionRefs.current[key] = el
  }

  // A different place, view or search starts at the top of the body; in the List
  // the place tab brings that place's section into view instead.
  const topRef = useRef<HTMLDivElement>(null)
  const shown = open && !suspended
  useEffect(() => {
    if (!shown) return
    const target =
      view === 'list' && !searching ? sectionRefs.current[place] ?? topRef.current : topRef.current
    target?.scrollIntoView?.({ block: 'start' })
  }, [place, view, searching, shown])

  const tabRefs = useRef<Partial<Record<PlaceKey, HTMLButtonElement | null>>>({})
  const onTabKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = PLACES.findIndex((p) => p.key === place)
    let next = at
    if (e.key === 'ArrowRight') next = (at + 1) % PLACES.length
    else if (e.key === 'ArrowLeft') next = (at - 1 + PLACES.length) % PLACES.length
    else if (e.key === 'Home') next = 0
    else if (e.key === 'End') next = PLACES.length - 1
    else return
    e.preventDefault()
    const key = PLACES[next].key
    onPlaceChange(key)
    tabRefs.current[key]?.focus()
  }

  const addLabel = `Add to the ${def.label.toLowerCase()}`

  const subtitle: ReactNode =
    !ready ? null : summary.count === 0 ? (
      'Nothing here yet'
    ) : (
      <>
        <span className="tabular-nums">{summary.count}</span> {summary.count === 1 ? 'item' : 'items'}
        {summary.useSoonCount > 0 && (
          <>
            {' · '}
            <span className="tabular-nums">{summary.useSoonCount}</span> to use soon
          </>
        )}
      </>
    )

  // The row under the tabs: the List's filters and Select key, or search's
  // match count and Select key.
  const toolbar =
    ready && !suspended && (searching || (view === 'list' && rows.length > 0)) ? (
      <StorageListToolbar
        selecting={selectMode}
        selectedCount={selectedIds.length}
        selectableCount={selectable.length}
        busy={bulkBusy}
        onEnterSelect={list.enterSelect}
        onSelectAll={list.selectAll}
        onDone={leaveSelect}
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
            ? `No matches for “${query.trim()}”`
            : `${plural(results.total, 'match', 'matches')} in every place`
        }
      />
    ) : null

  const subheader = (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <StorageSearchField
          id={inputId}
          query={query}
          total={items ? rows.length : null}
          onChange={changeQuery}
        />

        <div
          role="group"
          aria-label="View"
          className="flex shrink-0 overflow-hidden rounded-full border-2"
          style={{ borderColor: 'var(--color-field-outline)' }}
        >
          {STORAGE_VIEWS.map((v, i) => (
            <button
              key={v}
              type="button"
              aria-pressed={view === v}
              onClick={() => changeView(v)}
              className={`min-h-[40px] px-3 text-[13px] font-extrabold text-[color:var(--color-text)] ${
                i > 0 ? 'border-l-2' : ''
              }`}
              style={{
                borderColor: 'var(--color-field-outline)',
                background: view === v ? 'var(--color-primary)' : 'transparent',
                ...(view === v && { color: 'var(--color-on-fill)' }),
              }}
            >
              {v === 'scene' ? 'Scene' : 'List'}
            </button>
          ))}
        </div>
      </div>

      {!searching && (
        <div
          role="tablist"
          aria-label="Storage"
          onKeyDown={onTabKey}
          className="flex overflow-hidden rounded-full border-2 text-[13px] font-extrabold"
          style={{ borderColor: 'var(--color-field-outline)' }}
        >
          {PLACES.map((p, i) => {
            const selected = p.key === place
            const count = summaries[p.key].count
            return (
              <button
                key={p.key}
                ref={(el) => {
                  tabRefs.current[p.key] = el
                }}
                id={tabId(p.key)}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={panelId}
                aria-label={ready ? `${p.label}, ${plural(count, 'item', 'items')}` : p.label}
                tabIndex={selected ? 0 : -1}
                onClick={() => onPlaceChange(p.key)}
                className={`min-h-[44px] min-w-0 flex-1 px-1 whitespace-nowrap text-[color:var(--color-text)] ${
                  i > 0 ? 'border-l-2' : ''
                }`}
                style={{
                  borderColor: 'var(--color-field-outline)',
                  background: selected ? 'var(--color-primary)' : 'transparent',
                  ...(selected && { color: 'var(--color-on-fill)' }),
                }}
              >
                {p.label}
                {ready && (
                  <>
                    {' '}
                    <span className="tabular-nums">{count}</span>
                  </>
                )}
              </button>
            )
          })}
        </div>
      )}

      {toolbar}
    </div>
  )

  const footer = selectMode ? (
    <StorageBulkBar
      count={selectedIds.length}
      busy={bulkBusy}
      onMove={(to) => void bulk({ kind: 'move', to })}
      onUsed={() => void bulk({ kind: 'used' })}
      onTossed={() => void bulk({ kind: 'tossed' })}
    />
  ) : (
    <button
      type="button"
      onClick={() => onAdd(place)}
      className={`${pillButton} flex min-h-[44px] w-full items-center justify-center px-[18px] py-2.5 text-sm leading-5 font-bold whitespace-nowrap active:translate-y-px motion-reduce:active:translate-y-0`}
      style={{
        borderColor: PIXEL_INK,
        background: 'var(--color-primary)',
        color: 'var(--color-on-fill)',
        boxShadow: `0 3px 0 ${PIXEL_INK}`,
      }}
    >
      {addLabel}
    </button>
  )

  // ── body ────────────────────────────────────────────────────────────────
  let body: ReactNode
  if (status === 'loading') {
    body = <StorageLoading />
  } else if (status === 'error') {
    body = <StorageLoadError onRetry={onRetry} />
  } else if (searching) {
    body = (
      <StorageSearchResults
        results={results}
        query={query}
        palette={palette}
        stock={stock}
        idPrefix={`${uid}-res`}
        daysOf={daysOf}
        rowProps={rowProps}
        onOpen={onEdit}
      />
    )
  } else if (view === 'list') {
    body = (
      <StorageListBody
        allItems={rows}
        items={list.listRows}
        today={today}
        palette={palette}
        stock={stock}
        idPrefix={`${uid}-lst`}
        filtersActive={list.filtersActive}
        onClearFilters={list.clearFilters}
        sectionRef={sectionRef}
        daysOf={daysOf}
        rowProps={rowProps}
        onOpen={onEdit}
      />
    )
  } else if (here.length === 0) {
    body = (
      <div className="flex flex-col items-center gap-1 py-10 text-center text-[color:var(--color-text)]">
        <div aria-hidden="true" className="mb-2 h-16 w-16">
          <PlaceSprite place={place} palette={palette} stock={stock} />
        </div>
        <p className="text-base font-bold">Nothing in the {def.label.toLowerCase()} yet.</p>
        <p className="text-sm font-semibold opacity-80">Add something with the button below.</p>
      </div>
    )
  } else {
    body = (
      <div className="flex flex-col gap-3.5">
        {useFirst.length > 0 && (
          <section aria-labelledby={`${uid}-use-first`} className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <h3 id={`${uid}-use-first`} className={HEADING}>
                Use first
              </h3>
              <Link
                href={planDinnerHref(useFirst.map((i) => i.name))}
                className={`${pillButton} relative inline-flex min-h-8 items-center px-3 py-1 text-xs before:absolute before:inset-x-0 before:-inset-y-1.5 before:content-['']`}
                style={{
                  borderColor: PIXEL_INK,
                  background: 'var(--color-primary)',
                  color: 'var(--color-on-fill)',
                  boxShadow: `0 2px 0 ${PIXEL_INK}`,
                }}
              >
                Plan dinner around these
              </Link>
            </div>
            <div className="grid grid-cols-3 gap-2 pb-[3px]">
              {useFirst.map((item) => (
                <StorageTile
                  key={item.id}
                  item={item}
                  days={daysOf(item)}
                  urgent
                  onOpen={() => onEdit(item)}
                />
              ))}
            </div>
          </section>
        )}
        {sceneGroups.map((g, gi) => (
          <section key={g.label} aria-labelledby={`${uid}-grp-${gi}`} className="flex flex-col gap-1.5">
            <h3 id={`${uid}-grp-${gi}`} className={HEADING}>
              {g.label}
            </h3>
            <div className="grid grid-cols-4 gap-1.5">
              {g.items.map((item) => (
                <StorageTile key={item.id} item={item} days={daysOf(item)} onOpen={() => onEdit(item)} />
              ))}
            </div>
          </section>
        ))}
      </div>
    )
  }

  const sheetProps: Omit<PixelSheetProps, 'children'> = {
    open: shown,
    onClose,
    title: def.label,
    titleId: 'storage-sheet-title',
    subtitle,
    icon: <PlaceSprite place={place} palette={palette} stock={stock} />,
    subheader,
    footer,
    panelClassName: 'h-[84dvh]',
    testId: 'storage-sheet',
  }

  return (
    <PixelSheet {...sheetProps}>
      <div ref={topRef} />
      {notice && <StorageNotice notice={notice} className="mb-1" />}
      {/* A `/chat` seed link in here (Plan dinner around these, a row's Cook
          this) opens Ask Bubbles over the kitchen, so the sheet steps aside
          first: otherwise its focus trap and Escape stay armed behind it. The
          link itself stays the keyboard target; this only listens. */}
      <div
        onClick={(event) => {
          const target = event.target
          if (target instanceof Element && target.closest('a[href^="/chat"]')) onClose()
        }}
        id={panelId}
        role={searching ? undefined : 'tabpanel'}
        aria-labelledby={searching ? undefined : tabId(place)}
        className="pt-1"
      >
        {body}
      </div>
    </PixelSheet>
  )
}
