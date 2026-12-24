'use client'

/**
 * The pieces a pantry list is drawn from (issue #952), moved out of the storage
 * sheet so the sheet and the `/pantry` page draw the same ones: the search field,
 * the search results, the loading and could-not-load states, and the line saying how
 * the last edit went. Presentation only; the state is `useStorageList`.
 */
import Link from 'next/link'
import { PIXEL_INK } from '@/components/ui/PixelPanel'
import PlaceSprite from '@/components/kitchen/PlaceSprite'
import { StorageRow, type RowResolve, type RowSelect } from '@/components/kitchen/StorageTile'
import type { StorageNoticeState } from '@/hooks/useStorageList'
import {
  categoryHeading,
  type KitchenStock,
  type PlaceSearchResult,
  type StoredItem,
} from '@/lib/kitchen/places'
import type { WallPalette } from '@/lib/kitchen/themes'

export const pillButton =
  'rounded-full border-2 font-extrabold text-[color:var(--color-text)]'

/** "Fridge, Freezer and Basket". */
function listPlaces(labels: string[]): string {
  if (labels.length <= 1) return labels.join('')
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`
}

function SearchIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-4-4" />
    </svg>
  )
}

/** Search over every place. `total` is the pantry's row count, `null` while unknown. */
export function StorageSearchField({
  id,
  query,
  total,
  onChange,
}: {
  id: string
  query: string
  total: number | null
  onChange: (value: string) => void
}) {
  return (
    <div
      className="relative flex min-h-[44px] min-w-0 flex-1 items-center gap-2 rounded-xl border-2 px-3 text-[color:var(--color-text)] has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2 has-[input:focus-visible]:outline-[color:var(--color-text)]"
      style={{ borderColor: 'var(--color-field-outline)', background: 'var(--color-surface)' }}
    >
      <SearchIcon />
      <label htmlFor={id} className="sr-only">
        Search the fridge, freezer, shelves and basket
      </label>
      <input
        id={id}
        type="search"
        value={query}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          // Escape clears a query before it closes the sheet.
          if (e.key === 'Escape' && query) {
            e.preventDefault()
            onChange('')
          }
        }}
        placeholder={total !== null ? `Search all ${total} items` : 'Search all items'}
        autoComplete="off"
        enterKeyHint="search"
        className="min-w-0 flex-1 border-0 bg-transparent p-0 text-base font-semibold text-[color:var(--color-text)] focus-visible:outline-none! placeholder:text-[color:var(--color-muted)] [&::-webkit-search-cancel-button]:hidden"
      />
      {query && (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => {
            onChange('')
            document.getElementById(id)?.focus()
          }}
          className="-mr-3 flex h-11 w-11 shrink-0 items-center justify-center"
        >
          <span
            aria-hidden="true"
            className="flex h-6 w-6 items-center justify-center rounded-full"
            style={{ background: 'var(--color-border)' }}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </span>
        </button>
      )}
    </div>
  )
}

export function StorageLoading({ rows = 3 }: { rows?: number }) {
  return (
    <div role="status" className="flex flex-col gap-3 pt-2" aria-busy="true">
      <span className="sr-only">Loading your pantry</span>
      {Array.from({ length: rows }, (_, n) => (
        <span
          key={n}
          aria-hidden="true"
          className="block h-16 animate-pulse rounded-xl motion-reduce:animate-none"
          style={{ background: 'var(--color-border)' }}
        />
      ))}
    </div>
  )
}

export function StorageLoadError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex flex-col items-center gap-3 py-10 text-center">
      <p role="alert" className="text-sm font-bold text-[color:var(--color-text)]">
        Couldn&apos;t load your pantry.
      </p>
      <button
        type="button"
        onClick={onRetry}
        className={`${pillButton} min-h-[44px] px-5 text-sm`}
        style={{ borderColor: PIXEL_INK, background: 'var(--color-surface)' }}
      >
        Try again
      </button>
    </div>
  )
}

/** The matches in each place, each row saying where it is. */
export function StorageSearchResults<T extends StoredItem>({
  results,
  query,
  palette,
  stock,
  idPrefix,
  headingLevel = 3,
  daysOf,
  rowProps,
  onOpen,
}: {
  results: PlaceSearchResult<T>
  query: string
  palette: WallPalette
  stock: KitchenStock | null
  idPrefix: string
  /** 3 inside a sheet (its title is the 2), 2 on a page. */
  headingLevel?: 2 | 3
  daysOf: (item: T) => number | null
  rowProps: (item: T) => { select?: RowSelect; resolve?: RowResolve }
  onOpen: (item: T) => void
}) {
  const PlaceHeading = headingLevel === 2 ? 'h2' : 'h3'
  const empty = results.groups.filter((g) => g.items.length === 0).map((g) => g.label)
  return (
    <div className="flex flex-col gap-2">
      {results.groups
        .filter((g) => g.items.length > 0)
        .map((g) => (
          <section key={g.key} aria-labelledby={`${idPrefix}-${g.key}`}>
            <PlaceHeading
              id={`${idPrefix}-${g.key}`}
              className="flex items-center gap-2 border-b-2 pt-2 pb-1.5 text-base leading-6 font-bold text-[color:var(--color-text)]"
              style={{ borderColor: PIXEL_INK }}
            >
              <span className="flex h-6 w-6 shrink-0 items-center justify-center">
                <PlaceSprite place={g.key} palette={palette} stock={stock} />
              </span>
              {g.label} <span className="tabular-nums">{g.items.length}</span>
            </PlaceHeading>
            <ul>
              {g.items.map((item) => (
                <StorageRow
                  key={item.id}
                  item={item}
                  days={daysOf(item)}
                  highlight={query}
                  where={`${g.label} · ${categoryHeading(item.category)}`}
                  onOpen={() => onOpen(item)}
                  {...rowProps(item)}
                />
              ))}
            </ul>
          </section>
        ))}
      {results.total > 0 && empty.length > 0 && (
        <p className="pt-2 text-sm font-semibold text-[color:var(--color-text)]">
          {listPlaces(empty)}: nothing matches.
        </p>
      )}
    </div>
  )
}

/** How the last edit went. */
export function StorageNotice({
  notice,
  className = '',
}: {
  notice: StorageNoticeState
  className?: string
}) {
  return (
    <p
      role={notice.kind === 'error' ? 'alert' : 'status'}
      className={`rounded-xl border-2 px-3 py-2 text-[13px] leading-[18px] font-bold text-[color:var(--color-text)] ${className}`}
      style={{
        borderColor: notice.kind === 'error' ? 'var(--color-expired-text)' : PIXEL_INK,
        background: notice.kind === 'error' ? 'var(--color-expired)' : 'var(--color-surface)',
      }}
    >
      {notice.text}
      {notice.link && (
        <>
          {' '}
          <Link href={notice.link.href} className="font-extrabold underline underline-offset-[3px]">
            {notice.link.label}
          </Link>
        </>
      )}
    </p>
  )
}
