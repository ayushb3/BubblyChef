'use client'

import { useColorMode } from '@/components/ColorModeProvider'
import type { ColorMode } from '@/lib/color-mode'

const OPTIONS: ReadonlyArray<{ value: ColorMode; label: string }> = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'System' },
]

/**
 * Light / Dark / System segmented control (issue #919): three toggle buttons in a
 * named group, the chosen one `aria-pressed`. Buttons, not native radios: radios
 * sharing a `name` can lose their checked state while the server page streams in,
 * which showed no selection after a reload.
 *
 * In dark the pixel outline is near the surface colour, so the button edge takes
 * the 3:1 control border there.
 */
export default function ColorModeToggle() {
  const { colorMode, setColorMode } = useColorMode()

  return (
    <div role="group" aria-label="Light or dark mode" className="flex gap-2">
      {OPTIONS.map(({ value, label }) => (
        <button
          key={value}
          type="button"
          aria-pressed={colorMode === value}
          onClick={() => setColorMode(value)}
          className="flex min-h-[44px] flex-1 items-center justify-center rounded-full border-2 border-[color:var(--color-outline)] [[data-mode=dark]_&]:border-[color:var(--color-border-strong)] px-1 text-[13px] font-extrabold text-[color:var(--color-text)] aria-pressed:bg-[var(--color-primary)] aria-pressed:text-[color:var(--color-on-fill)] aria-pressed:shadow-[0_2px_0_var(--color-outline)]"
        >
          {label}
        </button>
      ))}
    </div>
  )
}
