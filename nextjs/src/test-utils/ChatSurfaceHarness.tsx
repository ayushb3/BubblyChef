'use client'

/**
 * Test-only: the Ask Bubbles chat surface with its seed query in the address
 * bar, the way the old `/chat` page held it. The page-level chat tests mock
 * `next/navigation` (`useSearchParams` for the seed, `useRouter().replace` for
 * "drop the param", `useRouter().push` for leaving), so this adapter lets them
 * keep asserting exactly what they always did, through the real surface.
 *
 * Production never uses this: there the overlay (`AskBubblesHost`) holds the
 * query as its own state.
 */
import { Suspense, useMemo } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import ChatSurface from '@/components/ask/ChatSurface'
import { AskBubblesCloseButton } from '@/components/ask/AskBubblesHost'
import type { ChatLocation } from '@/components/ask/chat-location'

function UrlChatSurface() {
  // The functions, not the router object: the tests' mocked router is a new
  // object each render, but its `replace` / `push` are stable.
  const { replace, push } = useRouter()
  const searchParams = useSearchParams()
  const location = useMemo<ChatLocation>(
    () => ({
      params: searchParams,
      replaceQuery: (query) => replace(query ? `/chat?${query}` : '/chat', { scroll: false }),
      dropParams: () => window.history.replaceState(window.history.state, '', '/chat'),
      navigate: (href) => push(href),
    }),
    [searchParams, replace, push],
  )
  return (
    <ChatSurface
      location={location}
      className="h-[calc(100dvh-5rem)]"
      headerRightSlot={<AskBubblesCloseButton onClick={() => {}} />}
    />
  )
}

export default function ChatSurfaceHarness() {
  return (
    <Suspense fallback={null}>
      <UrlChatSurface />
    </Suspense>
  )
}
