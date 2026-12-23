'use client'

import Link from 'next/link'
import { importErrorMessage } from '@/lib/recipe-import-errors'
import type { VideoPreview } from '@/lib/api/recipes'
import type { RowState } from '@/lib/saves/run'
import type { SavedVideo } from '@/lib/saves/tiktok-export'

export function savedDate(savedAt: number | null): string | null {
  if (savedAt === null) return null
  return new Date(savedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

interface SaveRowProps {
  video: SavedVideo
  preview: VideoPreview | undefined
  captionsPending?: boolean
  checked: boolean
  disabled: boolean
  alreadySaved: boolean
  state: RowState | undefined
  onToggle: () => void
}

function stateText(state: RowState): string {
  switch (state.status) {
    case 'waiting':
      return 'Waiting'
    case 'importing':
      return 'Importing…'
    case 'saved':
      return 'Saved'
    case 'already_saved':
      return 'Already saved'
    case 'failed':
      return importErrorMessage(state.reason)
  }
}

export default function SaveRow({
  video,
  preview,
  captionsPending,
  checked,
  disabled,
  alreadySaved,
  state,
  onToggle,
}: SaveRowProps) {
  const date = savedDate(video.savedAt)
  const title = preview?.caption || (date ? `Video saved ${date}` : 'Saved video')
  const meta = [preview?.author ? `@${preview.author}` : null, date ? `Saved ${date}` : null]
    .filter(Boolean)
    .join(' · ')

  return (
    <li
      data-testid="save-row"
      className="rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2"
    >
      <label
        className={`flex min-h-[44px] items-start gap-3 py-1 ${disabled ? 'cursor-default' : 'cursor-pointer'}`}
      >
        <span className="flex h-11 w-11 shrink-0 items-center justify-center">
          <input
            type="checkbox"
            checked={checked}
            disabled={disabled}
            onChange={onToggle}
            className="h-6 w-6 accent-[var(--color-primary-dark)]"
          />
        </span>
        <span className={`min-w-0 flex-1 ${alreadySaved ? 'opacity-70' : ''}`}>
          <span className="text-sm font-bold break-words text-[var(--color-text)] line-clamp-3">
            {title}
          </span>
          {meta && <span className="block text-xs break-words text-[var(--color-muted)]">{meta}</span>}
          {captionsPending && (
            // Hidden from screen readers: it would be read out on every row.
            <span aria-hidden="true" className="block text-xs text-[var(--color-muted)]">
              Getting captions…
            </span>
          )}
          {alreadySaved && !state && (
            <span className="block text-xs font-bold text-[var(--color-text)]">Already saved</span>
          )}
          {state && (
            <span className="block text-xs font-bold text-[var(--color-text)]">{stateText(state)}</span>
          )}
        </span>
      </label>
      <Link
        href={video.url}
        target="_blank"
        rel="noopener noreferrer"
        className="ml-14 inline-flex min-h-[44px] items-center text-xs font-bold text-[var(--color-text)] underline"
      >
        Open in TikTok
      </Link>
    </li>
  )
}
