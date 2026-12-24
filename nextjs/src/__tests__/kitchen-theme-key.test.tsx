/**
 * The kitchen theme trigger as a pixel key (issue #954): its look, its name and
 * state, and its contrast against every kitchen floor it can sit on.
 */
import fs from 'fs'
import path from 'path'
import { render, screen } from '@testing-library/react'
import '@testing-library/jest-dom'
import KitchenThemePicker from '@/components/kitchen/KitchenThemePicker'
import { KITCHEN_THEMES } from '@/lib/kitchen/themes'

function renderTrigger(isOpen = false) {
  render(
    <KitchenThemePicker
      isOpen={isOpen}
      onOpen={jest.fn()}
      onClose={jest.fn()}
      currentThemeKey="pastel"
      unlockedKeys={new Set(['pastel'])}
      balance={0}
      onSelect={jest.fn()}
    />,
  )
  return screen.getByTestId('kitchen-theme-trigger')
}

describe('kitchen theme key', () => {
  it('keeps its name, popup state and a 44px default size', () => {
    const trigger = renderTrigger()
    expect(trigger).toHaveAccessibleName('Change kitchen theme')
    expect(trigger).toHaveAttribute('aria-haspopup', 'true')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(trigger).toHaveClass('h-11', 'w-11')
  })

  it('draws a 24px pixel palette instead of an emoji', () => {
    const trigger = renderTrigger()
    expect(trigger).toHaveTextContent('')
    const svg = trigger.querySelector('svg')
    expect(svg).toHaveAttribute('viewBox', '0 0 12 12')
    expect(svg).toHaveAttribute('width', '24')
    expect(svg).toHaveAttribute('shape-rendering', 'crispEdges')
    expect(svg).toHaveAttribute('aria-hidden', 'true')
  })

  it('is a square primary key with an ink edge and a hard shadow', () => {
    const trigger = renderTrigger()
    expect(trigger).toHaveClass(
      'rounded-none',
      'border-2',
      'border-[color:var(--color-outline)]',
      'bg-[var(--color-primary)]',
      'shadow-[3px_3px_0_var(--color-outline)]',
    )
    expect(trigger.className).not.toContain('rounded-full')
  })

  it('moves onto its shadow only when motion is allowed', () => {
    const classes = renderTrigger().className.split(' ')
    const shifts = classes.filter((c) => c.includes('translate') || c.includes('scale'))
    expect(shifts).toHaveLength(2)
    for (const c of shifts) expect(c.startsWith('motion-safe:active:')).toBe(true)
    expect(classes).toContain('motion-safe:active:shadow-none')
  })
})

// ---- contrast ---------------------------------------------------------------

const css = fs
  .readFileSync(path.join(__dirname, '../app/globals.css'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')

type Tokens = Record<string, string>

const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  selector: m[1].split(';').pop()!.trim(),
  tokens: Object.fromEntries(
    [...m[2].matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((d) => [d[1], d[2].trim()]),
  ) as Tokens,
}))
const rule = (selector: string) => rules.find((r) => r.selector === selector)!.tokens

/** `#hex`, `var(--color-x)` or `color-mix(in srgb, var(--color-x) N%, <either>)` to RGB. */
function rgb(value: string, t: Tokens): number[] {
  const hex = value.match(/^#([0-9a-fA-F]{6})$/)
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16))
  const ref = value.match(/^var\((--color-[a-z0-9-]+)\)$/)
  if (ref) return rgb(t[ref[1]], t)
  const mix = value.match(/^color-mix\(in srgb, (var\([^)]+\)) (\d+)%, (.+)\)$/)
  if (mix) {
    const [a, b] = [rgb(mix[1], t), rgb(mix[3], t)]
    const p = Number(mix[2]) / 100
    return a.map((c, i) => c * p + b[i] * (1 - p))
  }
  throw new Error(`cannot resolve colour: ${value}`)
}

function contrast(a: number[], b: number[]): number {
  const lum = (c: number[]) => {
    const [r, g, bl] = c.map((v) => {
      const s = v / 255
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl
  }
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

const APP_THEMES = ['sakura', 'mint', 'lavender', 'yuzu', 'bluebell']
const MODES = ['light', 'dark'] as const

const combos = KITCHEN_THEMES.flatMap((kitchen) =>
  MODES.flatMap((mode) =>
    APP_THEMES.map((app) => [kitchen.key, mode, app] as const),
  ),
)

function tokens(mode: (typeof MODES)[number], app: string): Tokens {
  const light = { ...rule(':root'), ...rule(`[data-theme="${app}"]`) }
  return mode === 'light'
    ? light
    : { ...light, ...rule('[data-mode="dark"]'), ...rule(`[data-mode="dark"][data-theme="${app}"]`) }
}

describe('kitchen theme key contrast', () => {
  it('covers 4 kitchen themes x light and dark x 5 app themes', () => {
    expect(combos).toHaveLength(40)
  })

  it.each(combos)('%s, %s, %s: fill or edge is 3:1 on both floor colours', (key, mode, app) => {
    const theme = KITCHEN_THEMES.find((k) => k.key === key)!
    const wall = mode === 'light' ? theme.wall : theme.wallNight
    const t = tokens(mode, app)
    for (const floor of [wall.floor, wall.floorTile]) {
      const behind = rgb(floor, t)
      const best = Math.max(
        contrast(rgb('var(--color-primary)', t), behind),
        contrast(rgb('var(--color-outline)', t), behind),
      )
      expect(best).toBeGreaterThanOrEqual(3)
    }
  })

  it.each(MODES.flatMap((mode) => APP_THEMES.map((app) => [mode, app] as const)))(
    '%s, %s: the palette and the focus ring are readable',
    (mode, app) => {
      const t = tokens(mode, app)
      const ink = rgb('var(--color-on-fill)', t)
      // The drawing on the key, and the dabs on the drawing.
      expect(contrast(ink, rgb('var(--color-primary)', t))).toBeGreaterThanOrEqual(4.5)
      for (const dab of ['dish-main', 'dish-side-1', 'dish-side-2']) {
        expect(contrast(rgb(`var(--color-${dab})`, t), ink)).toBeGreaterThanOrEqual(3)
      }
      // The focus outline against its halo.
      expect(
        contrast(rgb('var(--color-text)', t), rgb('var(--color-surface)', t)),
      ).toBeGreaterThanOrEqual(3)
    },
  )
})
