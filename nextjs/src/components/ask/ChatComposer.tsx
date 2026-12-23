'use client'

import type { RefObject } from 'react'
import SpringButton from '@/components/ui/SpringButton'
import RotatingPlaceholder from '@/components/chat/RotatingPlaceholder'

interface ChatComposerProps {
  inputRef: RefObject<HTMLInputElement | null>
  value: string
  onChange: (value: string) => void
  onSend: () => void
  onStop: () => void
  isStreaming: boolean
  /** The rotating placeholder shows only on an empty thread. */
  showPlaceholder: boolean
}

/** The input bar under the thread: a flex row pinned under the list, not a fixed overlay. */
export default function ChatComposer({
  inputRef,
  value,
  onChange,
  onSend,
  onStop,
  isStreaming,
  showPlaceholder,
}: ChatComposerProps) {
  return (
    <div className="flex-shrink-0 bg-[var(--color-surface)] border-t border-[var(--color-border)] p-3 flex gap-2">
      <div className="flex-1 relative">
        <input
          ref={inputRef}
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
          className="w-full rounded-full px-4 py-2.5 border border-[var(--color-border-strong)] bg-[var(--color-surface)] text-[var(--color-text)] focus:border-[var(--color-accent)] text-sm"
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
  )
}
