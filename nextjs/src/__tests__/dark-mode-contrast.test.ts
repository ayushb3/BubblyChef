/**
 * Dark mode contrast (issue #919). Reads the real token values out of
 * globals.css, resolves them the way the cascade does for
 * `<html data-mode="dark" data-theme="x">`, and fails below WCAG AA.
 */
import fs from 'fs'
import path from 'path'
import { darkThemeColors } from '@/lib/design-tokens'

const css = fs
  .readFileSync(path.join(__dirname, '../app/globals.css'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')

type Tokens = Record<string, string>

const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
  // Drop any at-statement (@import) that precedes the selector.
  selector: m[1].split(';').pop()!.trim(),
  tokens: Object.fromEntries(
    [...m[2].matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((d) => [d[1], d[2].trim()]),
  ) as Tokens,
}))

function rule(selector: string): Tokens {
  const found = rules.filter((r) => r.selector === selector)
  if (found.length !== 1) throw new Error(`expected one "${selector}" rule, found ${found.length}`)
  return found[0].tokens
}

const PALETTES = ['sakura', 'mint', 'lavender', 'yuzu', 'bluebell'] as const
type Palette = (typeof PALETTES)[number]
const root = rule(':root')
const darkShared = rule('[data-mode="dark"]')

/** The tokens a dark document sees; `palette` null means no data-theme attribute. */
function dark(palette: Palette | null): Tokens {
  return palette === null
    ? { ...root, ...darkShared }
    : {
        ...root,
        ...rule(`[data-theme="${palette}"]`),
        ...darkShared,
        ...rule(`[data-mode="dark"][data-theme="${palette}"]`),
      }
}

function colour(tokens: Tokens, name: string): string {
  const value = tokens[`--color-${name}`]
  const ref = value?.match(/^var\(--color-([a-z0-9-]+)\)$/)
  if (ref) return colour(tokens, ref[1])
  const mixed = value?.match(
    /^color-mix\(in srgb, var\(--color-([a-z0-9-]+)\) (\d+)%, var\(--color-([a-z0-9-]+)\)\)$/,
  )
  if (mixed) return over(colour(tokens, mixed[1]), colour(tokens, mixed[3]), Number(mixed[2]) / 100)
  if (!/^#[0-9a-fA-F]{6}$/.test(value ?? '')) throw new Error(`--color-${name} is not a hex: ${value}`)
  return value
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
  const f = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

const names = (prefix: string) =>
  Object.keys(root)
    .filter((k) => k.startsWith(`--color-${prefix}`))
    .map((k) => k.replace('--color-', ''))

/** Muted pastel fills that carry dark ink. */
const PASTEL_FILLS = ['primary', 'primary-dark', 'accent', 'accent-dark', 'coral', ...names('dish-')]

/** [foreground, background] */
const TEXT_PAIRS: Array<[string, string]> = [
  ...['bg', 'surface'].flatMap((bg): Array<[string, string]> =>
    ['text', 'muted', 'primary', 'primary-dark', 'accent-dark', 'coral', 'charcoal', 'danger'].map(
      (fg) => [fg, bg],
    ),
  ),
  ...PASTEL_FILLS.map((fill): [string, string] => ['on-fill', fill]),
  ...['primary', 'primary-dark', 'accent', 'coral'].map((f): [string, string] => ['on-primary', f]),
  ...['expired', 'expiring', 'fresh'].flatMap((s): Array<[string, string]> => [
    [`${s}-text`, s],
    [`${s}-text`, 'surface'],
    ['charcoal', s],
  ]),
  ['error-text', 'error-bg'],
  ['success-text', 'success-bg'],
  ['warn-text', 'warn-bg'],
  ['tip-title', 'tip-bg'],
  ['tip-text', 'tip-bg'],
  // issue #920
  ['action-add-text', 'action-add-bg'],
  ['action-add-done', 'surface'],
  ['action-remove-text', 'action-remove-bg'],
  ['info-text', 'info-bg'],
  ['action-update-text', 'action-update-bg'],
  ['alert-text', 'alert-bg'],
  ['alert-text', 'surface'],
  ['on-primary', 'alert-fill'],
  ['text', 'paper'],
  ['muted', 'paper'],
  ['coral', 'paper'],
  ['muted', 'track'],
  // issue #951
  ['text', 'nav-active'],
  ['timer-pill-text', 'timer-pill'],
  ...names('cat-').map((c): [string, string] => ['text', c]),
]

/** Large text, icons, control outlines and the focus ring: 3:1. */
const UI_PAIRS: Array<[string, string]> = [
  ['border-strong', 'bg'],
  ['border-strong', 'surface'],
  ['text', 'bg'], // focus ring
  ['text', 'surface'],
  ['primary', 'surface'], // a selected segment against its card
  ['warn-icon', 'warn-bg'],
  ['field-outline', 'bg'],
  ['field-outline', 'surface'],
  ['field-outline', 'paper'],
  ...names('cat-').map((c): [string, string] => ['muted', c]),
]

describe.each([null, ...PALETTES])('dark contrast, palette %s', (palette) => {
  const t = dark(palette)

  it.each(TEXT_PAIRS)('%s on %s is at least 4.5:1', (fg, bg) => {
    expect(contrast(colour(t, fg), colour(t, bg))).toBeGreaterThanOrEqual(4.5)
  })

  it.each(UI_PAIRS)('%s on %s is at least 3:1', (fg, bg) => {
    expect(contrast(colour(t, fg), colour(t, bg))).toBeGreaterThanOrEqual(3)
  })

  it('keeps borders visible and the pixel outline dark', () => {
    expect(contrast(colour(t, 'border'), colour(t, 'bg'))).toBeGreaterThanOrEqual(1.5)
    expect(luminance(colour(t, 'outline'))).toBeLessThan(luminance(colour(t, 'bg')))
  })
})

// The same two pairs in light, where the palettes differ most (issue #951).
describe.each(PALETTES)('light contrast of the nav and timer pill, palette %s', (palette) => {
  const t = { ...root, ...rule(`[data-theme="${palette}"]`) }
  it.each<[string, string]>([
    ['text', 'nav-active'],
    ['text', 'surface'],
    ['timer-pill-text', 'timer-pill'],
    ['on-fill', 'primary'],
  ])('%s on %s is at least 4.5:1', (fg, bg) => {
    expect(contrast(colour(t, fg), colour(t, bg))).toBeGreaterThanOrEqual(4.5)
  })
})

describe('dark token completeness', () => {
  it.each(PALETTES)('%s: every light token has a dark value', (palette) => {
    const darkTokens = { ...darkShared, ...rule(`[data-mode="dark"][data-theme="${palette}"]`) }
    const light = { ...root, ...rule(`[data-theme="${palette}"]`) }
    expect(Object.keys(light).filter((k) => !(k in darkTokens))).toEqual([])
  })

  it.each(PALETTES)('%s: the palette block restates every palette token', (palette) => {
    const own = rule(`[data-mode="dark"][data-theme="${palette}"]`)
    expect(Object.keys(rule(`[data-theme="${palette}"]`)).filter((k) => !(k in own))).toEqual([])
  })

  it.each(PALETTES)('%s: the theme-color mirror matches the dark background', (palette) => {
    expect(darkThemeColors[palette]).toBe(colour(dark(palette), 'bg'))
  })

  it('uses no pure black or white', () => {
    const darkRules = rules.filter((r) => r.selector.startsWith('[data-mode="dark"]'))
    const values = darkRules.flatMap((r) => Object.values(r.tokens)).join(' ')
    expect(values).not.toMatch(/#000000|#FFFFFF|\bblack\b|\bwhite\b|255, ?255, ?255/i)
  })

  it('has a scrim of its own, not one mixed from the light text colour', () => {
    expect(darkShared['--color-backdrop']).not.toContain('var(')
  })

  it('leaves the new tokens as today in light', () => {
    expect(root['--color-outline']).toBe('var(--color-text)')
    expect(root['--color-on-fill']).toBe('var(--color-text)')
    expect(root['--color-border-strong']).toBe('var(--color-border)')
    expect(root['--color-field-outline']).toBe('var(--color-text)')
    expect(root['--color-paper']).toBe('#FFFFFF')
    expect(root['--color-on-primary']).toBe('#FFFFFF')
  })

  it('@theme inline colours are references, so utilities follow the mode', () => {
    const colours = Object.entries(rule('@theme inline')).filter(([k]) => k.startsWith('--color-'))
    expect(colours.filter(([, v]) => !v.startsWith('var('))).toEqual([])
  })
})

/** `fg` at `alpha` painted over `bg`. */
function over(fg: string, bg: string, alpha: number): string {
  const mixed = [1, 3, 5].map((i) =>
    Math.round(parseInt(fg.slice(i, i + 2), 16) * alpha + parseInt(bg.slice(i, i + 2), 16) * (1 - alpha))
      .toString(16)
      .padStart(2, '0'),
  )
  return `#${mixed.join('')}`
}

const source = (file: string) => fs.readFileSync(path.join(__dirname, '../components', file), 'utf8')

describe('labels on fills and tints (issue #920)', () => {
  it.each([null, ...PALETTES])('%s: chat band ink is at least 4.5:1', (palette) => {
    const t = dark(palette)
    expect(contrast(colour(t, 'on-fill'), colour(t, 'accent-band'))).toBeGreaterThanOrEqual(4.5)
  })

  // Some room over 4.5:1, and the document with no data-theme counts too.
  it.each([null, ...PALETTES])('%s: guest banner link is at least 4.8:1', (palette) => {
    const t = dark(palette)
    const tint = over(colour(t, 'accent'), colour(t, 'surface'), 0.1)
    expect(contrast(colour(t, 'link-on-tint'), tint)).toBeGreaterThanOrEqual(4.8)
  })

  it.each(['meal/MealNowCard.tsx', 'meal/MealIngredientsSheet.tsx'])(
    '%s puts fill ink on the dish pastels',
    (file) => {
      const labelled = source(file)
        .split('\n')
        .filter((l) => l.includes('DISH_BG[') && l.includes('text-['))
      expect(labelled.length).toBeGreaterThan(0)
      labelled.forEach((l) => expect(l).toContain('text-[color:var(--color-on-fill)]'))
    },
  )

  it.each<[string, number]>([
    ['chat/BrainstormOptions.tsx', 1],
    ['chat/SavedRecipeMatches.tsx', 2],
    ['chat/ConfirmBand.tsx', 1],
  ])('%s uses the accent band token', (file, bands) => {
    const text = source(file)
    expect(text.split('bg-[var(--color-accent-band)]')).toHaveLength(bands + 1)
    expect(text).not.toContain('bg-[var(--color-accent)]/55')
  })

  it.each([null, ...PALETTES])('%s: marked search text is at least 4.5:1', (palette) => {
    const t = dark(palette)
    expect(contrast(colour(t, 'mark-text'), colour(t, 'mark-bg'))).toBeGreaterThanOrEqual(4.5)
  })

  it('the storage search highlight uses the mark tokens', () => {
    expect(source('kitchen/StorageTile.tsx')).toContain("var(--color-mark-text)")
  })

  it('the guest banner links use their token', () => {
    expect(source('auth/SaveAccountBanner.tsx')).not.toContain('text-[var(--color-primary)] underline')
  })
})
