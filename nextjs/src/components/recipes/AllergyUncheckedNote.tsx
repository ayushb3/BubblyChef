/**
 * The warning on a suggestion made while the saved allergies couldn't be read
 * (issue #968). Keep the wording in step with `DIETARY_UNCHECKED_NOTICE` in the
 * AI service.
 */
export default function AllergyUncheckedNote({ className = '' }: { className?: string }) {
  return (
    <p
      className={`flex gap-2 rounded-xl border-[1.5px] border-[var(--color-warn-border)] bg-[var(--color-warn-bg)] px-3 py-2 text-left text-[13px] leading-[18px] font-bold text-[var(--color-warn-text)] ${className}`}
    >
      <span aria-hidden="true" className="text-[var(--color-warn-icon)]">
        ⚠
      </span>
      <span>I couldn&apos;t check your saved allergies just now, so check the ingredients before you eat.</span>
    </p>
  )
}
