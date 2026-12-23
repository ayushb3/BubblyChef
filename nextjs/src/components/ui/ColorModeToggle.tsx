'use client'

import { useColorMode } from '@/components/ColorModeProvider'
import type { ColorMode } from '@/lib/color-mode'

const OPTIONS: ReadonlyArray<{ value: ColorMode; label: string }> = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'System' },
]

/**
 * Light / Dark / System segmented control (issue #919). Native radios, so the
 * group gets arrow-key movement and screen-reader state for free; the keycap
 * segments follow the edit-item place picker.
 */
export default function ColorModeToggle() {
  const { colorMode, setColorMode } = useColorMode()

  return (
    <fieldset>
      <legend className="sr-only">Light or dark mode</legend>
      <div className="flex gap-2">
        {OPTIONS.map(({ value, label }) => (
          <label key={value} className="relative flex-1 cursor-pointer">
            <input
              type="radio"
              name="color-mode"
              value={value}
              checked={colorMode === value}
              onChange={() => setColorMode(value)}
              className="peer sr-only"
            />
            <span className="flex min-h-[44px] items-center justify-center rounded-full border-2 border-[color:var(--color-outline)] px-1 text-[13px] font-extrabold text-[color:var(--color-text)] peer-checked:bg-[var(--color-primary)] peer-checked:text-[color:var(--color-on-fill)] peer-checked:shadow-[0_2px_0_var(--color-outline)] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[color:var(--color-text)]">
              {label}
            </span>
          </label>
        ))}
      </div>
    </fieldset>
  )
}
