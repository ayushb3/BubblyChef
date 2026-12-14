import { NextResponse } from 'next/server'
import { aiProxyFetch } from '@/lib/api/ai-proxy'

/**
 * Proxy for GET /v1/suggestions (Kitchen Answers PRD, "The answer card").
 * Contract: docs/plans/2026-12-03-kitchen-answers-endpoints-api.md.
 *
 * Passes `tz`, `tz_offset_minutes`, `variant` and `use` straight through; the client
 * (lib/api/suggestions.ts) works them out. Same shape as the dashboard proxy.
 */
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url)
  const params = new URLSearchParams()
  for (const key of ['tz', 'tz_offset_minutes', 'variant', 'use']) {
    const value = searchParams.get(key)
    if (value !== null) params.set(key, value)
  }

  const res = await aiProxyFetch(`/v1/suggestions?${params}`)
  if (res instanceof NextResponse) return res

  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    return NextResponse.json(
      { error: typeof data.detail === 'string' ? data.detail : 'Suggestions fetch failed' },
      { status: res.status },
    )
  }
  return NextResponse.json(data)
}
