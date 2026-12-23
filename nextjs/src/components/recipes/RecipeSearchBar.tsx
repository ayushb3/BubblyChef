'use client'

import { useState, useEffect, useRef } from 'react'
import { motion, AnimatePresence } from 'framer-motion'

interface RecipeSearchBarProps {
  onSearch: (query: string) => void
  isSearching?: boolean
  /** Text to start with, so a tab that remounts picks up where it left off (#904). */
  initialValue?: string
  placeholder?: string
}

export default function RecipeSearchBar({
  onSearch,
  initialValue = '',
  placeholder = 'Search your recipes...',
}: RecipeSearchBarProps) {
  const [value, setValue] = useState(initialValue)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      onSearch(value)
    }, 300)
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current)
    }
  }, [value, onSearch])

  return (
    <div className="relative flex items-center w-full max-w-md mx-auto">
      <input
        type="text"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder={placeholder}
        className="w-full py-2.5 pl-4 pr-10 rounded-full border border-[var(--color-border-strong)] bg-[var(--color-surface)] text-[var(--color-text)] placeholder:text-[var(--color-muted)] focus:border-[var(--color-accent)] transition-colors text-sm font-[Nunito,sans-serif]"
      />

      <AnimatePresence mode="wait">
        {value ? (
          <motion.button
            key="clear"
            initial={{ opacity: 0, scale: 0.7 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.7 }}
            transition={{ duration: 0.15 }}
            onClick={() => setValue('')}
            className="absolute right-3 text-[var(--color-muted)] hover:text-[var(--color-text)] text-lg leading-none"
            aria-label="Clear search"
          >
            ×
          </motion.button>
        ) : (
          <span key="icon" className="absolute right-3 text-base text-[var(--color-muted)] select-none pointer-events-none">
            🔍
          </span>
        )}
      </AnimatePresence>
    </div>
  )
}
