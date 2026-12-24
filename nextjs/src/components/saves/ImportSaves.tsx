'use client'

/**
 * The saved-posts importer (/recipes/import-saves): read a TikTok data export on
 * the device, list the saved videos, and import the ones the user ticks, one at
 * a time. The run starts from the tap on the key, never from an effect.
 */

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import PageHeader from '@/components/layout/PageHeader'
import SpringButton from '@/components/ui/SpringButton'
import SaveRow, { savedDate } from './SaveRow'
import { useWakeLock } from '@/hooks/useWakeLock'
import { track } from '@/lib/analytics/track'
import {
  fetchAllRecipes,
  fetchImportPreviews,
  importRecipeFromLink,
  saveImportedRecipe,
  type VideoPreview,
} from '@/lib/api/recipes'
import { MAX_PICKS, runSavesImport, type RowState, type StopReason } from '@/lib/saves/run'
import {
  EXPORT_PROBLEM_MESSAGES,
  readExportFile,
  tiktokVideoId,
  type ExportProblem,
  type SavedVideo,
} from '@/lib/saves/tiktok-export'

const PAGE_SIZE = 10
const DEPS = { importRecipe: importRecipeFromLink, saveRecipe: saveImportedRecipe }

const STOP_MESSAGES: Record<StopReason, string> = {
  user: 'Stopped. The rest were not imported.',
  rate_limited: "Stopped: that's a lot of requests. Give Bubbly a little while, then pick the rest again.",
  signed_out: "Stopped: you're signed out. Sign in again, then pick the rest.",
  unreachable: "Stopped: we couldn't reach 3 pages in a row. Check your connection, then try again.",
}

interface Run {
  total: number
  done: boolean
  stopped: StopReason | null
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

export default function ImportSaves() {
  const queryClient = useQueryClient()
  const [videos, setVideos] = useState<SavedVideo[] | null>(null)
  const [problem, setProblem] = useState<ExportProblem | null>(null)
  const [reading, setReading] = useState(false)
  const [pages, setPages] = useState(1)
  const [picked, setPicked] = useState<string[]>([])
  const [rows, setRows] = useState<Record<string, RowState>>({})
  const [run, setRun] = useState<Run | null>(null)
  const [stopping, setStopping] = useState(false)
  /** Saved in this visit, so the rows stay marked before the library refetches. */
  const [savedNow, setSavedNow] = useState<string[]>([])

  const runningRef = useRef(false)
  const stopRef = useRef(false)
  const mountedRef = useRef(true)
  const readRef = useRef(0)
  const readingRef = useRef(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const summaryRef = useRef<HTMLHeadingElement>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      // Leaving finishes the current video and starts no more.
      mountedRef.current = false
    }
  }, [])

  const running = run !== null && !run.done
  useWakeLock(running)

  const finished = run?.done === true
  useEffect(() => {
    if (finished) summaryRef.current?.focus()
  }, [finished])

  const library = useQuery({
    queryKey: ['recipes', 'all'],
    queryFn: fetchAllRecipes,
    enabled: videos !== null,
    retry: false,
  })
  const inLibrary = new Set<string>(savedNow)
  for (const recipe of library.data ?? []) {
    const id = tiktokVideoId(recipe.source_url)
    if (id) inLibrary.add(id)
  }

  const visible = videos?.slice(0, pages * PAGE_SIZE) ?? []
  const previewQueries = useQueries({
    queries: chunks(
      visible.map((v) => v.videoId),
      PAGE_SIZE,
    ).map((ids) => ({
      queryKey: ['save-previews', ids.join(',')],
      queryFn: () => fetchImportPreviews(ids),
      staleTime: Infinity,
      retry: false,
      retryOnMount: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    })),
  })
  const previews = new Map<string, VideoPreview>()
  for (const q of previewQueries) for (const p of q.data ?? []) previews.set(p.video_id, p)
  /** One preview query per page, so a row's query is its page's. */
  const captionsPending = (index: number) => previewQueries[Math.floor(index / PAGE_SIZE)]?.isPending

  const selected = picked.filter((id) => !inLibrary.has(id))

  const onFile = async (file: File | undefined) => {
    if (!file || runningRef.current) return
    const read = ++readRef.current
    readingRef.current = true
    setReading(true)
    setProblem(null)
    const result = await readExportFile(file)
    if (read !== readRef.current) return
    readingRef.current = false
    setReading(false)
    // A run that began meanwhile keeps its list and its Stop key.
    if (runningRef.current) return
    if (result.kind === 'problem') {
      setProblem(result.problem)
      return
    }
    setVideos(result.videos)
    setPages(1)
    setPicked([])
    setRows({})
    setRun(null)
  }

  const toggle = (videoId: string) => {
    setPicked((current) => {
      if (current.includes(videoId)) return current.filter((id) => id !== videoId)
      const open = current.filter((id) => !inLibrary.has(id))
      return open.length >= MAX_PICKS ? current : [...current, videoId]
    })
  }

  const start = async () => {
    // Refs, not state: a tap can land before React has re-rendered.
    if (runningRef.current || readingRef.current || !videos) return
    const items = videos.filter((v) => selected.includes(v.videoId))
    if (items.length === 0) return
    runningRef.current = true
    stopRef.current = false
    setStopping(false)
    setRows({})
    setRun({ total: items.length, done: false, stopped: null })

    const stopped = await runSavesImport(items, {
      deps: DEPS,
      shouldStop: () => stopRef.current || !mountedRef.current,
      onRow: (videoId, state) => {
        setRows((current) => {
          const next = { ...current }
          if (state) next[videoId] = state
          else delete next[videoId]
          return next
        })
        if (state?.status === 'saved' || state?.status === 'already_saved') {
          setSavedNow((current) => [...current, videoId])
        }
      },
      onOutcome: (outcome) => {
        if (outcome.kind === 'error') {
          track('recipe_import_failed', { entry: 'saves', reason: outcome.reason })
        } else {
          track('recipe_imported', {
            entry: 'saves',
            source_platform: outcome.platform,
            already_saved: outcome.kind === 'already_saved',
          })
        }
      },
    })

    runningRef.current = false
    setPicked([])
    setRun({ total: items.length, done: true, stopped })
    for (const queryKey of [['recipes'], ['recipe-cook-meta'], ['bubbles']]) {
      void queryClient.invalidateQueries({ queryKey })
    }
  }

  const stop = () => {
    stopRef.current = true
    setStopping(true)
  }

  const pickMore = () => {
    setRun(null)
    setRows({})
  }

  const states = Object.values(rows)
  const settled = states.filter((s) => s.status !== 'waiting' && s.status !== 'importing').length
  const results = (videos ?? []).flatMap((v) => {
    const state = rows[v.videoId]
    return state?.status === 'saved' || state?.status === 'already_saved' ? [{ video: v, state }] : []
  })
  const savedCount = results.filter((r) => r.state.status === 'saved').length
  const failedCount = states.filter((s) => s.status === 'failed').length

  return (
    <div className="min-h-screen bg-[var(--color-bg)] font-sans">
      <PageHeader eyebrow="Saved" title="TikTok saves">
        {/* No way off the page mid-run from here: leaving ends it. */}
        {!running && (
          <Link
            href="/recipes"
            className="inline-flex min-h-[44px] items-center text-sm font-bold text-[var(--color-text)] underline"
          >
            Back
          </Link>
        )}
      </PageHeader>

      <div className="mx-auto flex max-w-md flex-col gap-3 px-4 pb-6">
        <input
          ref={fileRef}
          type="file"
          data-testid="export-file"
          aria-label="TikTok export file"
          accept=".zip,.json,.txt,.html,application/zip,application/json,text/plain,text/html"
          className="sr-only"
          tabIndex={-1}
          onChange={(e) => {
            void onFile(e.target.files?.[0])
            e.target.value = ''
          }}
        />

        {!videos && (
          <>
            <section className="rounded-2xl border border-[var(--color-border)] bg-[var(--color-surface)] p-4 text-sm text-[var(--color-text)]">
              <h2 className="font-extrabold">Get your file from TikTok</h2>
              <ol className="mt-2 list-decimal space-y-1 pl-5">
                <li>In TikTok, open Profile, then Menu, then Settings and privacy.</li>
                <li>Tap Account, then Download your data.</li>
                <li>Pick JSON, then Request data.</li>
                <li>Wait a few days. You then have 4 days to download it.</li>
              </ol>
              <p className="mt-3 text-[var(--color-muted)]">
                Your file is read on this device and never uploaded. It can also hold messages, searches and
                login history. Only video numbers are sent, to get captions, plus the links you choose to
                import.
              </p>
            </section>
            <SpringButton fullWidth variant="primary" className="px-4 py-2.5" loading={reading} onClick={() => fileRef.current?.click()}>
              {reading ? 'Reading your file…' : 'Choose your TikTok file'}
            </SpringButton>
          </>
        )}

        {problem && (
          <p role="alert" className="text-sm font-bold text-[var(--color-text)]">
            {EXPORT_PROBLEM_MESSAGES[problem]}
          </p>
        )}

        {videos && (
          <>
            {run?.done && (
              <section className="rounded-2xl border-2 border-[var(--color-outline)] bg-[var(--color-surface)] p-4 text-sm text-[var(--color-text)]">
                <h2 ref={summaryRef} tabIndex={-1} className="text-lg font-extrabold">
                  {savedCount} saved
                </h2>
                {failedCount > 0 && <p>{failedCount} did not import. See the rows below.</p>}
                {run.stopped && <p className="font-bold">{STOP_MESSAGES[run.stopped]}</p>}
                <ul>
                  {results.map(({ video, state }) => (
                    <li key={video.videoId}>
                      <Link
                        href={state.href}
                        className="inline-flex min-h-[44px] items-center font-bold break-words underline"
                      >
                        {state.title ||
                          previews.get(video.videoId)?.caption ||
                          `Recipe from ${savedDate(video.savedAt) ?? 'TikTok'}`}
                      </Link>
                    </li>
                  ))}
                </ul>
                <div className="mt-2 flex gap-3">
                  <SpringButton variant="primary" className="flex-1 px-4 py-2.5" onClick={pickMore}>
                    Pick more
                  </SpringButton>
                  <Link
                    href="/recipes"
                    className="inline-flex min-h-[44px] flex-1 items-center justify-center rounded-full border-2 border-[var(--color-outline)] font-extrabold"
                  >
                    Go to Saved
                  </Link>
                </div>
              </section>
            )}

            <div className="flex items-center justify-between gap-2">
              <p className="text-sm text-[var(--color-muted)]">
                {videos.length} saved {videos.length === 1 ? 'video' : 'videos'}. Pick up to {MAX_PICKS}.
              </p>
              <button
                type="button"
                disabled={running || reading}
                onClick={() => fileRef.current?.click()}
                className="min-h-[44px] shrink-0 text-sm font-bold text-[var(--color-text)] underline disabled:opacity-50"
              >
                Change file
              </button>
            </div>
            {library.isError && (
              <p className="text-sm text-[var(--color-muted)]">
                We couldn&apos;t check your recipes, so some of these may already be saved.
              </p>
            )}

            <ul className="flex flex-col gap-2">
              {visible.map((video, index) => {
                const checked = selected.includes(video.videoId)
                const alreadySaved = inLibrary.has(video.videoId)
                return (
                  <SaveRow
                    key={video.videoId}
                    video={video}
                    preview={previews.get(video.videoId)}
                    captionsPending={captionsPending(index)}
                    checked={checked}
                    alreadySaved={alreadySaved}
                    disabled={running || alreadySaved || (!checked && selected.length >= MAX_PICKS)}
                    state={rows[video.videoId]}
                    onToggle={() => toggle(video.videoId)}
                  />
                )
              })}
            </ul>

            {visible.length < videos.length && (
              <button
                type="button"
                onClick={() => setPages((n) => n + 1)}
                className="min-h-[44px] rounded-full border border-[var(--color-border)] bg-[var(--color-surface)] text-sm font-bold text-[var(--color-text)]"
              >
                Show more
              </button>
            )}

            {(running || selected.length > 0) && (
              <div className="sticky bottom-[calc(5rem+var(--timer-dock-h,0px))] flex flex-col gap-2 rounded-2xl border-2 border-[var(--color-outline)] bg-[var(--color-surface)] p-3">
                {running ? (
                  <>
                    <p className="text-sm text-[var(--color-muted)]">
                      Keep this page open. A video can take up to a minute.
                    </p>
                    <SpringButton
                      fullWidth
                      variant="secondary"
                      className="px-4 py-2.5"
                      disabled={stopping}
                      onClick={stop}
                    >
                      {stopping ? 'Stopping after this one…' : 'Stop'}
                    </SpringButton>
                  </>
                ) : (
                  <SpringButton
                    fullWidth
                    variant="primary" className="px-4 py-2.5"
                    disabled={library.isPending || reading}
                    onClick={() => void start()}
                  >
                    Import {selected.length} {selected.length === 1 ? 'recipe' : 'recipes'}
                  </SpringButton>
                )}
              </div>
            )}
          </>
        )}

        <p aria-live="polite" className="sr-only">
          {running
            ? `Importing ${Math.min(settled + 1, run.total)} of ${run.total}. ${savedCount} saved so far.`
            : run?.done
              ? `Done. ${savedCount} saved.`
              : ''}
        </p>
      </div>
    </div>
  )
}
