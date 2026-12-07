'use client'

import Chip, { type ChipTone } from '@/components/ui/Chip'
import EmptyState from '@/components/ui/EmptyState'
import PostMessageChips from '@/components/chat/PostMessageChips'
import { COOKING_CHIPS } from '@/lib/chat-chips'
import { rankStarterPills } from '@/lib/starter-pills'
import type { useStarterContext } from '@/lib/api/starter-context'

const COOKING_SUGGESTIONS = COOKING_CHIPS.map((c) => c.suggestion ?? c.message)
const COOKING_SUGGESTION_TONES: ChipTone[] = COOKING_CHIPS.map((c) => c.tone ?? 'primary')

interface ChatEmptyStateProps {
  /** A recipe is pinned while cooking: the cooking row instead of the starters. */
  cooking: boolean
  /** A seed card is above: no pill row (the card is already the affordance). */
  seeded: boolean
  starter: ReturnType<typeof useStarterContext>
  /** One clock read per empty state (issue #651, §4/§12). */
  mountedAt: Date
  onSuggestion: (text: string) => void
  onOpenScan: () => void
}

/**
 * The empty thread: Bubbly's welcome and one row of starters. Pinned-cooking
 * row, unchanged; a seed above, no pill row; otherwise the context-driven
 * starter row (issue #651, §4/§7).
 */
export default function ChatEmptyState({
  cooking,
  seeded,
  starter,
  mountedAt,
  onSuggestion,
  onOpenScan,
}: ChatEmptyStateProps) {
  return (
    <div
      className={`flex flex-col items-center justify-center text-center pb-8 ${
        cooking || seeded ? 'pt-4' : 'h-full'
      }`}
    >
      <EmptyState
        mascotState="happy"
        headerLabel="Bubbly"
        headerVariant="chat"
        headline={cooking ? 'Cooking with Bubbly' : 'Ask Bubbles'}
        subline={cooking ? 'Ask me anything about this recipe!' : 'What are we cooking today?'}
        className="w-full max-w-sm mb-5"
      />
      {cooking ? (
        <div className="flex flex-wrap gap-2 justify-center">
          {COOKING_SUGGESTIONS.map((s, i) => (
            <Chip key={s} tone={COOKING_SUGGESTION_TONES[i]} onClick={() => onSuggestion(s)}>
              {s}
            </Chip>
          ))}
        </div>
      ) : seeded ? null : (
        <PostMessageChips
          chips={rankStarterPills(starter.data ?? null, mountedAt)}
          align="center"
          onChipTap={(chip) => onSuggestion(chip.message)}
          onChipAction={(action) => {
            // The starter row's only action pill is the scan pill.
            if (action === 'open_scan') onOpenScan()
          }}
        />
      )}
    </div>
  )
}
