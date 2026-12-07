'use client'

/**
 * The "Saved" confirmation a shared import lands on (Kitchen Answers PRD,
 * "Import"). The share handler sends the user to `/recipes/<id>?saved=new`
 * (or `=existing` when the link was already in their book). The banner drops
 * the param from the address bar, so a reload or a later visit doesn't repeat it.
 */

import { useEffect, useState } from 'react'

type SavedKind = 'new' | 'existing'

// Read once, client side. The recipe page mounts this only after its recipe
// has loaded in the browser, so there is no server render to mismatch.
function readSavedParam(): SavedKind | null {
  if (typeof window === 'undefined') return null
  const saved = new URLSearchParams(window.location.search).get('saved')
  return saved === 'new' || saved === 'existing' ? saved : null
}

export default function ImportSavedBanner() {
  const [kind] = useState(readSavedParam)
  const [open, setOpen] = useState(kind !== null)

  useEffect(() => {
    if (!kind) return
    const url = new URL(window.location.href)
    url.searchParams.delete('saved')
    window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash)
  }, [kind])

  if (!open || !kind) return null

  return (
    <div
      role="status"
      data-testid="import-saved-banner"
      className="font-sans flex items-center gap-3 px-4 py-3 mb-4 rounded-2xl"
      style={{
        background: 'var(--color-surface)',
        border: '1.5px solid var(--color-border)',
        color: 'var(--color-text)',
      }}
    >
      <span aria-hidden className="text-xl">{kind === 'new' ? '✅' : '📚'}</span>
      <p className="flex-1 text-sm font-bold">
        {kind === 'new' ? 'Saved to your recipes' : 'Already in your recipes'}
      </p>
      <button
        type="button"
        onClick={() => setOpen(false)}
        aria-label="Dismiss"
        className="text-sm font-bold px-2"
        style={{ color: 'var(--color-muted)' }}
      >
        ✕
      </button>
    </div>
  )
}
