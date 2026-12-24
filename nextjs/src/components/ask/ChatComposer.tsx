'use client'

import type { RefObject } from 'react'
import SpringButton from '@/components/ui/SpringButton'
import RotatingPlaceholder from '@/components/chat/RotatingPlaceholder'
import { MESSAGE_BOX_ATTR } from './use-typing-room'

interface ChatComposerProps {
  inputRef: RefObject<HTMLInputElement | null>
  value: string
  onChange: (value: string) => void
  onSend: () => void
  onStop: () => void
  isStreaming: boolean
  /** The rotating placeholder shows only on an empty thread. */
  showPlaceholder: boolean
  /** The message box took focus. */
  onFocus?: () => void
  /** The tab bar has slid away, so the panel gives up the room it held for it. */
  tabsAway?: boolean
}

/**
 * The panel under the thread: the message box, with the bottom nav sitting on
 * the room kept for it below, so the two read as one (issue #951). In flow, not
 * an overlay: the list ends where the panel starts, so it never covers a message.
 */
export default function ChatComposer({
  inputRef,
  value,
  onChange,
  onSend,
  onStop,
  isStreaming,
  showPlaceholder,
  onFocus,
  tabsAway = false,
}: ChatComposerProps) {
  return (
    <div
      data-testid="chat-panel"
      className="relative z-10 flex-shrink-0 rounded-t-[20px] border-t-2 border-[var(--color-border)] bg-[var(--color-surface)] shadow-[var(--shadow-panel)]"
    >
      <div data-testid="chat-composer" className="mx-auto flex w-full max-w-[640px] gap-2 p-3">
        <div className="flex-1 relative">
          <input
            ref={inputRef}
            {...{ [MESSAGE_BOX_ATTR]: '' }}
            onFocus={onFocus}
            // 16px: any smaller and iOS zooms the page in on focus.
            type="text"
            value={value}
            onChange={(e) => onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                onSend()
              }
            }}
            // Stays enabled while a reply streams so the next question can be
            // composed as the answer arrives. Submitting is still blocked —
            // sendMessage returns early when isStreaming (useChat), and the Send
            // button is replaced by Stop below.
            aria-label="Message Bubbly"
            className="w-full rounded-full px-4 py-2.5 border border-[var(--color-border-strong)] bg-[var(--color-surface)] text-[var(--color-text)] focus:border-[var(--color-accent)] text-base"
          />
          <RotatingPlaceholder visible={!value && showPlaceholder} />
        </div>
        {isStreaming ? (
          <SpringButton onClick={onStop} variant="secondary" className="px-4 py-2.5">
            Stop
          </SpringButton>
        ) : (
          <SpringButton
            onClick={onSend}
            ink="fill"
            className="bg-[var(--color-primary)] font-semibold px-4 py-2.5 rounded-full disabled:opacity-50"
            disabled={!value.trim()}
          >
            Send
          </SpringButton>
        )}
      </div>
      {/* The nav's own height, which BottomNav publishes. Without it, only the
          iPhone's home bar needs clearing. */}
      <div
        aria-hidden="true"
        data-testid="chat-tab-room"
        className="transition-[height] duration-200 ease-out motion-reduce:transition-none"
        style={{ height: tabsAway ? 'env(safe-area-inset-bottom, 0px)' : 'var(--bottom-nav-h, 79px)' }}
      />
    </div>
  )
}
