'use client'

/**
 * `/chat` — there is no chat page any more (Kitchen Answers PRD, "Structure":
 * chat is the Ask Bubbles overlay, openable from any screen). The address stays
 * so every old link keeps working: a bookmark, a link opened in a new tab, the
 * cook-along's "back to chat", a `/chat?…` seed from `lib/chat-seed.ts`. It
 * hands its query to the overlay and goes to the kitchen home, where the
 * overlay opens over the scene.
 *
 * In-app taps on `/chat` links never get here: `AskBubblesHost` opens the
 * overlay in place.
 */

import { Suspense, useEffect, useRef } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { openAskBubbles } from '@/lib/ask-bubbles'

function ChatRedirect() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const doneRef = useRef(false)

  useEffect(() => {
    if (doneRef.current) return
    doneRef.current = true
    const query = searchParams.toString()
    openAskBubbles(query ? { href: `/chat?${query}` } : undefined)
    router.replace('/')
  }, [router, searchParams])

  return null
}

export default function ChatPage() {
  return (
    <Suspense fallback={null}>
      <ChatRedirect />
    </Suspense>
  )
}
