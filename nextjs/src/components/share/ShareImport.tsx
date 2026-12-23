'use client'

/**
 * The Android share handler (Kitchen Answers PRD, "Import"). The manifest's
 * `share_target` opens `/share?title=…&text=…&url=…` when the user picks
 * BubblyChef in TikTok's or Instagram's share sheet. This pulls the link out,
 * imports and saves it, and lands on the recipe with a "Saved" banner. On a
 * failure it shows why and keeps the link in an editable field to retry.
 *
 * Guests work too: `/share` is a page route, so the auth proxy starts an
 * anonymous session before this renders (lib/supabase/auth-routing.ts).
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import BubblesMascot from '@/components/ui/BubblesMascot'
import { importRecipeFromLink, saveImportedRecipe } from '@/lib/api/recipes'
import { track } from '@/lib/analytics/track'
import { importErrorMessage, IMPORT_TIMEOUT_MS } from '@/lib/recipe-import-errors'
import { extractSharedLink } from '@/lib/share-link'
import { runShareImport, type ShareImportOutcome } from '@/lib/share-import'
import { sourceLabel } from '@/lib/source-platform'

type Phase =
  | { name: 'importing'; link: string }
  | { name: 'error'; reason: string }
  | { name: 'no_link' }

const DEPS = { importRecipe: importRecipeFromLink, saveRecipe: saveImportedRecipe }

function platformOf(link: string): string {
  try {
    const host = new URL(link).hostname
    if (/(^|\.)tiktok\.com$/i.test(host)) return 'TikTok'
    if (/(^|\.)(instagram\.com|instagr\.am)$/i.test(host)) return 'Instagram'
    if (/(^|\.)(youtube\.com|youtu\.be)$/i.test(host)) return 'YouTube'
    return sourceLabel('web', link) ?? 'the web'
  } catch {
    return 'the web'
  }
}

export default function ShareImport() {
  const router = useRouter()
  const params = useSearchParams()
  const sharedLink = extractSharedLink({
    title: params.get('title'),
    text: params.get('text'),
    url: params.get('url'),
  })

  const [link, setLink] = useState(sharedLink ?? '')
  const [phase, setPhase] = useState<Phase>(
    sharedLink ? { name: 'importing', link: sharedLink } : { name: 'no_link' },
  )
  const abortRef = useRef<AbortController | null>(null)

  // What to do once an import settles. Called from a promise callback only.
  const finish = useCallback(
    (outcome: ShareImportOutcome) => {
      if (outcome.kind === 'error') {
        track('recipe_import_failed', { entry: 'share', reason: outcome.reason })
        setPhase({ name: 'error', reason: outcome.reason })
        return
      }
      track('recipe_imported', {
        entry: 'share',
        source_platform: outcome.platform,
        already_saved: outcome.kind === 'already_saved',
      })
      // Replace, so Back from the recipe does not re-run the import.
      router.replace(outcome.href)
    },
    [router],
  )

  // Start an import; a newer one (or unmounting) supersedes it.
  const begin = useCallback((target: string): Promise<ShareImportOutcome | null> => {
    abortRef.current?.abort()
    const controller = new AbortController()
    abortRef.current = controller
    const timer = setTimeout(() => controller.abort(), IMPORT_TIMEOUT_MS)
    return runShareImport(target, DEPS, controller.signal).then((outcome) => {
      clearTimeout(timer)
      return abortRef.current === controller ? outcome : null
    })
  }, [])

  useEffect(() => {
    // Strict Mode mounts twice in dev: the cleanup aborts the first run and the
    // second mount starts it again, so exactly one import reaches the save.
    if (sharedLink) {
      void begin(sharedLink).then((outcome) => {
        if (outcome) finish(outcome)
      })
    } else {
      track('recipe_import_failed', { entry: 'share', reason: 'no_link' })
    }
    return () => {
      const c = abortRef.current
      abortRef.current = null
      c?.abort()
    }
  }, [sharedLink, begin, finish])

  const retry = () => {
    const next = extractSharedLink({ text: link })
    if (!next) {
      setPhase({ name: 'error', reason: 'invalid_url' })
      return
    }
    setPhase({ name: 'importing', link: next })
    void begin(next).then((outcome) => {
      if (outcome) finish(outcome)
    })
  }

  if (phase.name === 'importing') {
    return (
      <section
        aria-live="polite"
        className="flex flex-col items-center gap-4 text-center pt-16"
      >
        <BubblesMascot state="thinking" size={88} />
        <h1 className="font-sans text-xl font-extrabold" style={{ color: 'var(--color-text)' }}>
          Saving your recipe from {platformOf(phase.link)}…
        </h1>
        <p className="font-sans text-sm" style={{ color: 'var(--color-muted)' }}>
          Bubbles is reading it. A video can take up to a minute.
        </p>
        <p
          className="font-sans text-xs break-all max-w-full px-3 py-1.5 rounded-xl"
          style={{ background: 'var(--color-surface)', color: 'var(--color-muted)' }}
        >
          {phase.link}
        </p>
      </section>
    )
  }

  const heading =
    phase.name === 'no_link' ? "We couldn't find a link in that share" : "That didn't import"
  const message =
    phase.name === 'no_link'
      ? 'Paste the recipe or video link below.'
      : importErrorMessage(phase.reason)

  return (
    <section role="alert" className="flex flex-col items-center gap-4 text-center pt-12">
      <BubblesMascot state="worried" size={88} />
      <h1 className="font-sans text-xl font-extrabold" style={{ color: 'var(--color-text)' }}>
        {heading}
      </h1>
      <p className="font-sans text-sm" style={{ color: 'var(--color-muted)' }}>
        {message}
      </p>
      <label className="w-full text-left">
        <span className="sr-only">Recipe link</span>
        <input
          type="url"
          inputMode="url"
          value={link}
          onChange={(e) => setLink(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') retry()
          }}
          placeholder="https://www.tiktok.com/…"
          className="font-sans w-full px-4 py-3 rounded-2xl text-sm outline-none"
          style={{
            background: 'var(--color-surface)',
            border: '1.5px solid var(--color-border-strong)',
            color: 'var(--color-text)',
          }}
        />
      </label>
      <div className="flex gap-2 w-full">
        <button
          type="button"
          onClick={retry}
          disabled={!link.trim()}
          className="font-sans flex-1 py-2.5 rounded-full text-sm font-bold disabled:opacity-50 active:scale-95 transition-transform"
          style={{ background: 'var(--color-primary)', color: 'var(--color-on-primary)' }}
        >
          {phase.name === 'no_link' ? 'Import' : 'Try again'}
        </button>
        <Link
          href="/recipes"
          className="font-sans flex-1 py-2.5 rounded-full text-sm font-bold text-center no-underline active:scale-95 transition-transform"
          style={{
            background: 'var(--color-bg)',
            border: '1.5px solid var(--color-border)',
            color: 'var(--color-muted)',
          }}
        >
          Go to recipes
        </Link>
      </div>
    </section>
  )
}
