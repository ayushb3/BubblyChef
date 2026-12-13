import { NextResponse } from 'next/server'
import { aiProxyFetch } from '@/lib/api/ai-proxy'

/** Proxy for the AI service's /v1/taste (Kitchen Answers PRD, "Taste profile"). */
async function forward(path: string, init?: RequestInit) {
  const res = await aiProxyFetch(path, init)
  if (res instanceof NextResponse) return res

  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    return NextResponse.json(
      { error: typeof data.detail === 'string' ? data.detail : 'Taste profile request failed' },
      { status: res.status },
    )
  }
  return NextResponse.json(data)
}

export async function GET() {
  return forward('/v1/taste')
}

export async function PUT(request: Request) {
  return forward('/v1/taste/overrides', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: await request.text(),
  })
}
