import type { UncheckedFlags } from '@/lib/unchecked'

/**
 * The warning on a suggestion made while the saved allergies (issue #968) or diet
 * (issue #976) couldn't be read: one sentence that names only what is missing, and
 * nothing when both were read. `saved` is for a dish already kept, which is read again
 * long after. Keep the wording in step with `unchecked_notice` in the AI service.
 */
export default function UncheckedNote({
  flags,
  saved = false,
  className = '',
}: {
  flags: UncheckedFlags | null | undefined
  saved?: boolean
  className?: string
}) {
  const missing = [
    flags?.allergies_unchecked === true && 'allergies',
    flags?.diet_unchecked === true && 'diet',
  ].filter(Boolean)
  if (missing.length === 0) return null

  return (
    <p
      className={`flex gap-2 rounded-xl border-[1.5px] border-[var(--color-warn-border)] bg-[var(--color-warn-bg)] px-3 py-2 text-left text-[13px] leading-[18px] font-bold text-[var(--color-warn-text)] ${className}`}
    >
      <span aria-hidden="true" className="text-[var(--color-warn-icon)]">
        ⚠
      </span>
      <span>
        {`I couldn't check your saved ${missing.join(' or ')} ${saved ? 'when I made this' : 'just now'}, so check the ingredients before you eat.`}
      </span>
    </p>
  )
}
