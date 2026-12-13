'use client'

import { useEditTaste, useTaste, type TasteTrait, type TraitKind } from '@/lib/api/taste'

const GROUPS: { kind: TraitKind; title: string }[] = [
  { kind: 'cuisine', title: 'Cuisines' },
  { kind: 'style', title: 'Styles' },
  { kind: 'ingredient', title: 'Ingredients' },
]

/**
 * "Bubbles thinks you like..." (Kitchen Answers PRD, "Taste profile"): what was
 * inferred from saves, favourites, cooks and thumbs, with a way to correct it.
 *
 * Removing takes the inference back; it is not a dislike (those are the rows
 * above, which filter). The server sends back the whole profile after each edit,
 * because one edit can change which other traits are worth showing.
 */
export default function TasteProfile() {
  const { data, isPending, isError, refetch } = useTaste()
  const edit = useEditTaste()

  if (isPending) {
    return <p className="text-sm text-[var(--color-muted)]">Looking through your recipes…</p>
  }
  if (isError) {
    return (
      <p className="text-sm text-[var(--color-muted)]">
        Could not load what Bubbles thinks.{' '}
        <button
          type="button"
          onClick={() => refetch()}
          className="min-h-11 font-semibold text-[var(--color-primary)]"
        >
          Try again
        </button>
      </p>
    )
  }

  const act = (trait: TasteTrait, action: 'boost' | 'remove' | 'clear') =>
    edit.mutate({ kind: trait.kind, key: trait.key, action })

  return (
    <div className="space-y-4">
      {data.likes.length === 0 ? (
        <p className="text-sm text-[var(--color-muted)]">
          Bubbles is still learning. Save, cook and rate a few recipes and your tastes show up here.
        </p>
      ) : (
        <p className="text-sm text-[var(--color-muted)]">
          Learned from what you save, cook and rate. Star one to see more of it, or remove a wrong
          guess.
        </p>
      )}

      {GROUPS.map(({ kind, title }) => {
        const traits = data.likes.filter((t) => t.kind === kind)
        if (traits.length === 0) return null
        return (
          <div key={kind}>
            <p className="text-sm font-semibold text-[var(--color-text)] mb-2">{title}</p>
            <ul className="flex flex-wrap gap-2" aria-label={title}>
              {traits.map((trait) => (
                <li
                  key={trait.key}
                  className={`flex items-center rounded-full border text-sm font-medium text-[var(--color-text)] ${
                    trait.boosted
                      ? 'border-[var(--color-primary)] bg-[var(--color-surface)]'
                      : 'border-[var(--color-border)]'
                  }`}
                >
                  <button
                    type="button"
                    aria-label={`More ${trait.label}`}
                    aria-pressed={trait.boosted}
                    disabled={edit.isPending}
                    onClick={() => act(trait, trait.boosted ? 'clear' : 'boost')}
                    className="min-h-11 min-w-11 text-[var(--color-primary)]"
                  >
                    {trait.boosted ? '★' : '☆'}
                  </button>
                  <span>{trait.label}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${trait.label}`}
                    disabled={edit.isPending}
                    onClick={() => act(trait, 'remove')}
                    className="min-h-11 min-w-11 text-base leading-none"
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )
      })}

      {data.removed.length > 0 && (
        <div>
          <p className="text-sm font-semibold text-[var(--color-text)] mb-2">Removed</p>
          <ul className="flex flex-wrap gap-2" aria-label="Removed">
            {data.removed.map((trait) => (
              <li key={`${trait.kind}-${trait.key}`}>
                <button
                  type="button"
                  aria-label={`Put back ${trait.label}`}
                  disabled={edit.isPending}
                  onClick={() => act(trait, 'clear')}
                  className="min-h-11 px-4 rounded-full border border-dashed border-[var(--color-border)] text-sm text-[var(--color-muted)]"
                >
                  {trait.label} ↺
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      <p className="text-xs min-h-4 text-[var(--color-coral)]" aria-live="polite">
        {edit.isError && 'Could not save that. Try again.'}
      </p>
    </div>
  )
}
