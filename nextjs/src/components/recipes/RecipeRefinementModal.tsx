'use client'

import { useState, useRef, useEffect } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import SpringButton from '@/components/ui/SpringButton'
import BubblesMascot from '@/components/ui/BubblesMascot'
import { refineRecipe } from '@/lib/api/recipes'
import AllergyUncheckedNote from '@/components/recipes/AllergyUncheckedNote'
import PixelSheet from '@/components/ui/PixelSheet'

interface RefinementHistoryEntry {
  prompt: string
  appliedAt: string
}

interface RecipeRefinementModalProps {
  isOpen: boolean
  onClose: () => void
  recipe: Record<string, unknown>
  onSave: (updated: Record<string, unknown>) => void
}

export default function RecipeRefinementModal({
  isOpen,
  onClose,
  recipe,
  onSave,
}: RecipeRefinementModalProps) {
  const [currentRecipe, setCurrentRecipe] = useState<Record<string, unknown>>(recipe)
  const [history, setHistory] = useState<RefinementHistoryEntry[]>([])
  const [prompt, setPrompt] = useState('')
  const [refining, setRefining] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [allergyWarning, setAllergyWarning] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  // Reset state when modal opens with a new recipe
  useEffect(() => {
    if (isOpen) {
      setCurrentRecipe(recipe)
      setHistory([])
      setPrompt('')
      setError(null)
      setAllergyWarning(null)
      setSaving(false)
      setTimeout(() => inputRef.current?.focus(), 300)
    }
  }, [isOpen, recipe])

  async function handleRefine() {
    const trimmed = prompt.trim()
    if (!trimmed || refining) return
    setRefining(true)
    setError(null)
    try {
      const result = await refineRecipe({ recipe: currentRecipe, prompt: trimmed })
      const updatedRecipe = result.recipe as unknown as Record<string, unknown>
      setCurrentRecipe(updatedRecipe)
      // Per refine: the notice describes the recipe as it stands after this change.
      setAllergyWarning(result.allergy_warning ?? null)
      setHistory((prev) => [
        ...prev,
        {
          prompt: trimmed,
          appliedAt: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        },
      ])
      setPrompt('')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Refinement failed. Try again.')
    } finally {
      setRefining(false)
    }
  }

  async function handleSave() {
    setSaving(true)
    try {
      await onSave(currentRecipe)
    } finally {
      setSaving(false)
    }
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      handleRefine()
    }
  }

  const recipeTitle = typeof currentRecipe.title === 'string' ? currentRecipe.title : 'Recipe'
  const ingredientsCount = Array.isArray(currentRecipe.ingredients)
    ? currentRecipe.ingredients.length
    : 0
  const instructionsCount = Array.isArray(currentRecipe.instructions)
    ? currentRecipe.instructions.length
    : 0
  const hasChanges = history.length > 0

  return (
    <PixelSheet
      open={isOpen}
      onClose={onClose}
      title="Refine with AI"
      titleId="recipe-refinement-modal-title"
      footer={
        <>
          {/* Error */}
          <AnimatePresence>
            {error && (
              <motion.div
                className="font-sans mb-3 px-4 py-2 rounded-xl text-sm font-semibold"
                style={{
                  background: 'var(--color-error-bg)',
                  border: '1.5px solid var(--color-error-border)',
                  color: 'var(--color-error-text)',
                }}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
              >
                {error}
              </motion.div>
            )}
          </AnimatePresence>

          {/* Refinement input row */}
          <div className="flex gap-2 mb-3">
            <input
              ref={inputRef}
              type="text"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={handleKeyDown}
              placeholder="e.g. make it vegan, less spicy..."
              disabled={refining}
              className="font-sans flex-1 rounded-full px-4 py-2.5 text-sm disabled:opacity-50"
              style={{
                background: 'var(--color-bg)',
                border: '1.5px solid var(--color-border-strong)',
                color: 'var(--color-text)',
              }}
              aria-label="Refinement prompt"
            />
            <SpringButton
              onClick={handleRefine}
              disabled={!prompt.trim() || refining}
              ink="fill"
              className="px-4 py-2.5 rounded-full text-sm font-bold disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5 active:scale-95"
              style={{ background: 'var(--color-primary)' } as React.CSSProperties}
            >
              {refining ? (
                <>
                  <svg
                    className="w-3.5 h-3.5 animate-spin"
                    fill="none"
                    viewBox="0 0 16 16"
                    stroke="currentColor"
                    strokeWidth={2}
                  >
                    <path d="M8 2a6 6 0 100 12A6 6 0 008 2z" strokeOpacity={0.3} />
                    <path d="M8 2a6 6 0 016 6" strokeLinecap="round" />
                  </svg>
                  Refining...
                </>
              ) : (
                'Send'
              )}
            </SpringButton>
          </div>

          {/* Save / Discard row */}
          <div className="flex gap-2">
            <SpringButton
              onClick={handleSave}
              disabled={!hasChanges || saving}
              variant="primary"
              className="flex-1 py-2.5 text-sm disabled:opacity-40 disabled:cursor-not-allowed active:scale-95"
            >
              {saving ? 'Saving...' : 'Save Changes'}
            </SpringButton>
            <SpringButton
              onClick={onClose}
              className="flex-1 py-2.5 rounded-full text-sm font-bold active:scale-95"
              style={
                {
                  background: 'var(--color-bg)',
                  color: 'var(--color-muted)',
                  border: '1.5px solid var(--color-border)',
                } as React.CSSProperties
              }
            >
              Discard
            </SpringButton>
          </div>
        </>
      }
    >
      <div className="space-y-4">
        {/* Current recipe preview */}
        <div
          className="rounded-2xl p-4"
          style={{
            background: 'var(--color-surface)',
            border: '1.5px solid var(--color-border)',
          }}
        >
          <p
            className="font-sans font-extrabold text-base leading-tight"
            style={{ color: 'var(--color-text)' }}
          >
            {recipeTitle}
          </p>
          <div className="flex gap-3 mt-1">
            <span className="text-xs" style={{ color: 'var(--color-muted)' }}>
              {ingredientsCount} ingredient{ingredientsCount !== 1 ? 's' : ''}
            </span>
            <span className="text-xs" style={{ color: 'var(--color-muted)' }}>
              {instructionsCount} step{instructionsCount !== 1 ? 's' : ''}
            </span>
            {hasChanges && (
              <span
                className="text-xs font-bold"
                style={{ color: 'var(--color-accent)' }}
              >
                {history.length} refinement{history.length !== 1 ? 's' : ''} applied
              </span>
            )}
          </div>
        </div>

        {currentRecipe.allergies_unchecked === true && <AllergyUncheckedNote />}

        {/* Refinement history */}
        {history.length > 0 && (
          <div>
            <p
              className="font-sans text-xs font-bold uppercase tracking-wider mb-2"
              style={{ color: 'var(--color-muted)' }}
            >
              History
            </p>
            <ul className="space-y-2">
              <AnimatePresence initial={false}>
                {history.map((entry, i) => (
                  <motion.li
                    key={i}
                    className="flex items-start justify-between gap-2 rounded-xl px-3 py-2"
                    style={{
                      background: 'var(--color-surface)',
                      border: '1px solid var(--color-border)',
                    }}
                    initial={{ opacity: 0, y: -6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.2 }}
                  >
                    <span
                      className="font-sans text-sm leading-snug flex-1"
                      style={{ color: 'var(--color-text)' }}
                    >
                      {entry.prompt}
                    </span>
                    <div className="flex items-center gap-1.5 flex-shrink-0">
                      <span className="text-xs" style={{ color: 'var(--color-muted)' }}>
                        {entry.appliedAt}
                      </span>
                      <span
                        className="text-xs font-bold px-1.5 py-0.5 rounded-full"
                        style={{
                          background: 'var(--color-success-bg)',
                          color: 'var(--color-success-text)',
                        }}
                      >
                        Applied
                      </span>
                    </div>
                  </motion.li>
                ))}
              </AnimatePresence>
            </ul>
          </div>
        )}

        {/* Allergy notice (#500): the saved recipe still has an ingredient on the
            user's allergy list. One line, shown as-is from the server. */}
        {allergyWarning && (
          <p
            role="status"
            className="font-sans rounded-xl px-4 py-2 text-sm font-semibold"
            style={{
              background: 'var(--color-warn-bg)',
              border: '1.5px solid var(--color-warn-border)',
              color: 'var(--color-warn-text)',
            }}
          >
            {allergyWarning}
          </p>
        )}

        {/* Refining — AI wait, mirrors the CookModal/RecipeImportModal loading
            convention (thinking Bubbles, not a bare spinner) */}
        {refining && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-2.5 rounded-2xl px-4 py-3"
            style={{
              background: 'var(--color-surface)',
              border: '1.5px solid var(--color-border)',
            }}
          >
            <BubblesMascot state="thinking" size={28} />
            <p
              className="font-sans text-sm font-semibold"
              style={{ color: 'var(--color-text)' }}
            >
              Refining your recipe…
            </p>
          </div>
        )}

        {/* Empty history hint */}
        {!refining && history.length === 0 && (
          <p
            className="font-sans text-sm text-center py-4"
            style={{ color: 'var(--color-muted)' }}
          >
            Type a refinement below — e.g. &ldquo;make it vegetarian&rdquo; or &ldquo;reduce cook time&rdquo;
          </p>
        )}
      </div>
    </PixelSheet>
  )
}
