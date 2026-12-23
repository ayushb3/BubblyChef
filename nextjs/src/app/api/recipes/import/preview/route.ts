/**
 * POST /api/recipes/import/preview
 *
 * Proxy to the AI microservice POST /v1/import/preview: the caption and author
 * of up to 10 TikTok videos, by id, for the saved-posts importer. No AI call.
 *
 * Body: { video_ids: string[] }
 * Returns: { previews: [{ video_id, caption, author }] }
 */

import { NextResponse } from 'next/server'
import { aiProxyFetch } from '@/lib/api/ai-proxy'
import { VIDEO_ID_PATTERN } from '@/lib/saves/tiktok-export'

export async function POST(request: Request): Promise<NextResponse> {
  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const ids = (body as { video_ids?: unknown } | null)?.video_ids
  if (
    !Array.isArray(ids) ||
    ids.length < 1 ||
    ids.length > 10 ||
    !ids.every((id) => typeof id === 'string' && VIDEO_ID_PATTERN.test(id))
  ) {
    return NextResponse.json({ error: 'video_ids must be 1 to 10 video ids' }, { status: 400 })
  }

  let res: Response
  try {
    res = await aiProxyFetch('/v1/import/preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ video_ids: ids }),
    })
  } catch (e) {
    console.log('[import preview] AI service unreachable: %s', e instanceof Error ? e.name : 'unknown')
    return NextResponse.json({ error: 'AI service unavailable', reason: 'fetch_failed' }, { status: 503 })
  }

  if (res instanceof NextResponse) return res

  // A gateway error page is not JSON; treat it as an empty body.
  const data = (await res.json().catch(() => null)) as { previews?: unknown } | null

  if (!res.ok) {
    console.log('[import preview] AI service error: status=%d', res.status)
    const reason = res.status === 429 ? 'rate_limited' : 'fetch_failed'
    return NextResponse.json({ error: 'Preview failed', reason }, { status: res.status })
  }
  if (!Array.isArray(data?.previews)) {
    return NextResponse.json({ error: 'Preview failed', reason: 'fetch_failed' }, { status: 502 })
  }
  return NextResponse.json({ previews: data.previews })
}
