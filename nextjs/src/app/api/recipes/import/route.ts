/**
 * POST /api/recipes/import
 *
 * Proxy to the AI microservice POST /v1/import (Kitchen Answers PRD, "Import"):
 * the direct link-import endpoint, no chat router and no proposal envelope.
 * Used by the paste-a-link modal and the Android share handler (/share).
 *
 * Body: { url: string }
 * Returns: the extracted RecipeCard (not saved) plus `source_platform`
 * (tiktok | instagram | youtube | web), which POST /api/recipes then stores.
 * A typed failure comes back as { error, reason } with the AI service's status.
 */

import { NextResponse } from 'next/server'
import { aiProxyFetch } from '@/lib/api/ai-proxy'

export async function POST(request: Request): Promise<NextResponse> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const url = (body as Record<string, unknown>)?.url
  if (typeof url !== 'string' || !url) {
    return NextResponse.json({ error: 'Missing url field' }, { status: 400 })
  }

  let res: Response
  try {
    res = await aiProxyFetch('/v1/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url }),
    })
    if (res.status === 404 && (await isMissingRoute(res))) {
      // Vercel and Railway deploy separately: an AI service that predates
      // /v1/import answers FastAPI's route-missing 404. Fall back to the old
      // dispatcher so link import never breaks in that window (source_platform
      // is then null). Only that exact body counts, so a misconfigured
      // AI_SERVICE_URL (some other server's 404) still fails loudly.
      // Delete this fallback once Railway runs the commit that added /v1/import.
      console.warn('[import] /v1/import missing on the AI service; using legacy /v1/ingest')
      res = await legacyIngest(url)
    }
  } catch (e) {
    // AI service down (connection refused): a known reason, never the raw error.
    console.log('[import] AI service unreachable: %s', e instanceof Error ? e.name : 'unknown')
    return NextResponse.json({ error: 'AI service unavailable', reason: 'fetch_failed' }, { status: 503 })
  }

  if (res instanceof NextResponse) return res

  // A gateway error page (Railway 502) is not JSON; treat it as an empty body.
  const envelope = (await res.json().catch(() => ({}))) as Record<string, unknown>

  if (!res.ok) {
    // A typed import failure (not_a_recipe, video_unavailable, ...) arrives as
    // detail: { message, reason } — already sanitized by the AI service. Hand
    // `reason` through so the import modal can show its friendly copy.
    const detail = envelope?.detail
    if (detail && typeof detail === 'object' && typeof (detail as { reason?: unknown }).reason === 'string') {
      const { message, reason } = detail as { message?: string; reason: string }
      console.log('[import] AI service import error: status=%d reason=%s', res.status, reason)
      return NextResponse.json({ error: message ?? 'Import failed', reason }, { status: res.status })
    }
    if (res.status === 429) {
      return NextResponse.json(
        { error: typeof detail === 'string' ? detail : 'Too many requests', reason: 'rate_limited' },
        { status: 429 },
      )
    }
    if (res.status === 422 && Array.isArray(detail)) {
      // Request validation (not an http(s) link) — /v1/import rejected it before fetching.
      return NextResponse.json({ error: 'Invalid URL', reason: 'invalid_url' }, { status: 422 })
    }
    console.log('[import] AI service error: status=%d detail=%s', res.status, envelope?.detail ?? envelope?.error)
    return NextResponse.json(
      { error: envelope?.detail ?? envelope?.error ?? 'AI service error', reason: 'fetch_failed' },
      { status: res.status },
    )
  }

  const recipe = envelope?.recipe
  if (!recipe || typeof recipe !== 'object') {
    console.log('[import] AI service 200 without a recipe')
    return NextResponse.json({ error: 'Import failed', reason: 'fetch_failed' }, { status: 502 })
  }
  const sourcePlatform = envelope?.source_platform ?? null

  console.log('[import] AI service ok: platform=%s thumbnail_url=%s image_url=%s',
    sourcePlatform, (recipe as Record<string, unknown>).thumbnail_url, (recipe as Record<string, unknown>).image_url)
  return NextResponse.json({ ...recipe, source_platform: sourcePlatform })
}

/** FastAPI's body for a route that doesn't exist: {"detail": "Not Found"}. */
async function isMissingRoute(res: Response): Promise<boolean> {
  const body = (await res.clone().json().catch(() => null)) as { detail?: unknown } | null
  return body?.detail === 'Not Found'
}

/** The pre-/v1/import path, reshaped into /v1/import's response. */
async function legacyIngest(url: string): Promise<Response> {
  const form = new FormData()
  form.append('text', url)
  const res = await aiProxyFetch('/v1/ingest', { method: 'POST', body: form })
  if (!res.ok) return res
  const envelope = (await res.json().catch(() => ({}))) as Record<string, unknown>
  const proposal = (envelope?.proposal ?? {}) as Record<string, unknown>
  return Response.json({ recipe: proposal.recipe ?? null, source_url: url, source_platform: null })
}
