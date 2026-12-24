'use client'

import { createContext, useContext, useEffect, useState } from 'react'
import { useTheme } from './ThemeProvider'
import {
  applyColorMode,
  COLOR_MODE_STORAGE_KEY,
  DARK_SCHEME_QUERY,
  DEFAULT_COLOR_MODE,
  isColorMode,
  resolveColorMode,
  type ColorMode,
} from '@/lib/color-mode'

interface ColorModeContextValue {
  colorMode: ColorMode
  setColorMode: (mode: ColorMode) => void
}

const ColorModeContext = createContext<ColorModeContextValue | null>(null)

function readStoredMode(): ColorMode {
  try {
    const stored = localStorage.getItem(COLOR_MODE_STORAGE_KEY)
    return isColorMode(stored) ? stored : DEFAULT_COLOR_MODE
  } catch {
    return DEFAULT_COLOR_MODE
  }
}

/** Must sit inside ThemeProvider: the dark browser-bar colour depends on the palette. */
export function ColorModeProvider({ children }: { children: React.ReactNode }) {
  const { theme } = useTheme()
  // null until storage has been read, after hydration (same reason as
  // ThemeProvider). Nothing is applied while null, so the pre-paint script's
  // choice is never overwritten with the default.
  const [stored, setStored] = useState<ColorMode | null>(null)

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setStored(readStoredMode())
  }, [])

  useEffect(() => {
    if (stored === null) return
    const apply = () => applyColorMode(resolveColorMode(stored))
    apply()
    // Follow the OS only while the preference says so.
    if (stored !== 'system') return
    const query = window.matchMedia?.(DARK_SCHEME_QUERY)
    query?.addEventListener('change', apply)
    return () => query?.removeEventListener('change', apply)
  }, [stored, theme])

  const setColorMode = (mode: ColorMode) => {
    setStored(mode)
    try {
      localStorage.setItem(COLOR_MODE_STORAGE_KEY, mode)
    } catch {
      // Storage blocked: the choice still applies for this visit.
    }
    applyColorMode(resolveColorMode(mode))
  }

  return (
    <ColorModeContext.Provider value={{ colorMode: stored ?? DEFAULT_COLOR_MODE, setColorMode }}>
      {children}
    </ColorModeContext.Provider>
  )
}

export function useColorMode(): ColorModeContextValue {
  const ctx = useContext(ColorModeContext)
  if (ctx === null) {
    throw new Error('useColorMode must be called inside a <ColorModeProvider>.')
  }
  return ctx
}
