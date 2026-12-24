/**
 * The kitchen at night (issue #921): every theme has a complete night wall, light
 * mode keeps the day values it had, CSS swaps every var, and in the default theme
 * each sprite's edge reads against what is behind it, under all five app palettes.
 */
import fs from 'fs'
import path from 'path'
import React from 'react'
import { render, screen } from '@testing-library/react'
import KitchenScene from '@/components/kitchen/KitchenScene'
import { RIMMED_PLACES } from '@/components/kitchen/sprites/KitchenSprites'
import { KITCHEN_THEMES, NIGHT_FIXTURES, getDefaultKitchenTheme } from '@/lib/kitchen/themes'
import { wallPaletteVars } from '@/lib/kitchen/wall-vars'
import { WALL_PAINT } from '@/lib/kitchen/wall-art'
import { BUBBLES_SHADOW } from '@/lib/kitchen/bubbles-art'
import { rimPath } from '@/lib/kitchen/sprites/pixel'
import { PLACES } from '@/lib/kitchen/places'

const css = fs
  .readFileSync(path.join(__dirname, '../app/globals.css'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')

const WALL_KEYS = ['base', 'stripe', 'trim', 'ink', 'soft', 'appliance', 'applianceDark', 'floor', 'floorTile', 'glass']
const NIGHT_KEYS = [...WALL_KEYS, 'rim', 'frame', 'bulb', 'door', 'drawer', 'worktop', 'shadow']
const kebab = (k: string) => k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)
const theme = (key: string) => KITCHEN_THEMES.find((t) => t.key === key)!

describe('night palettes', () => {
  it.each(KITCHEN_THEMES)('$key defines a complete night palette', ({ wallNight }) => {
    expect(Object.keys(wallNight).sort()).toEqual([...NIGHT_KEYS].sort())
    for (const value of Object.values(wallNight)) expect(value).toBeTruthy()
  })

  it('uses night_kitchen unchanged at night', () => {
    const { wall, wallNight } = theme('night_kitchen')
    expect(wallNight).toEqual({ ...wall, ...NIGHT_FIXTURES })
  })

  it('never takes the night ink from a token that turns light in dark', () => {
    for (const t of KITCHEN_THEMES) expect(t.wallNight.ink).toMatch(/^#/)
  })

  it.each(KITCHEN_THEMES)('writes both walls for $key', (t) => {
    const vars = wallPaletteVars(t.wall) as Record<string, string>
    for (const key of WALL_KEYS) {
      expect(vars[`--wall-${kebab(key)}`]).toBe((t.wall as unknown as Record<string, string>)[key])
    }
    for (const key of NIGHT_KEYS) {
      expect(vars[`--wall-dark-${kebab(key)}`]).toBe((t.wallNight as unknown as Record<string, string>)[key])
    }
  })

  it.each(KITCHEN_THEMES)('gives a copy of the $key day wall the same night wall', (t) => {
    expect(wallPaletteVars({ ...t.wall })).toEqual(wallPaletteVars(t.wall))
  })

  it('swaps every night var in under data-mode="dark"', () => {
    for (const key of NIGHT_KEYS) {
      expect(css).toContain(`--wall-${kebab(key)}: var(--wall-dark-${kebab(key)}) !important;`)
    }
  })

  it('leaves the day values of the fixed colours as fallbacks', () => {
    const fills = [...WALL_PAINT.map(([fill]) => fill), BUBBLES_SHADOW[0]]
    for (const day of [
      'var(--wall-bulb, #ffffff)',
      'var(--wall-frame, #ffffff)',
      'var(--wall-worktop, #fff9f5)',
      'var(--wall-door, #f6fbff)',
      'var(--wall-drawer, #dff1fb)',
      'var(--wall-shadow, #d9bb9c)',
    ]) {
      expect(fills).toContain(day)
    }
  })

  it('marks the wall for the CSS swap and the lamp and stars as night only', () => {
    const { container } = render(<KitchenScene unlocked={[]} onOpenPlace={jest.fn()} />)
    expect(screen.getByTestId('kitchen-wall')).toHaveAttribute('data-wall-vars')
    expect(container.querySelectorAll('path[data-wall-dark]').length).toBeGreaterThan(5)
    expect(container.querySelectorAll('path[data-wall-light]')).toHaveLength(1)
  })
})

it('rimPath edges only the outside of a silhouette', () => {
  expect(rimPath(['k'], 0.5).match(/M/g)).toHaveLength(4)
  expect(rimPath(['kk'], 0.5).match(/M/g)).toHaveLength(6)
  expect(rimPath(['.'])).toBe('')
})

describe('contrast in dark, default theme', () => {
  type Rgb = [number, number, number]
  const rule = (selector: string): Record<string, string> => {
    const body = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
      (m) => m[1].split(';').pop()!.trim() === selector,
    )![2]
    return Object.fromEntries([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((d) => [d[1], d[2].trim()]))
  }
  const hex = (h: string): Rgb => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)) as Rgb
  const mix = (a: Rgb, b: Rgb, t: number) => a.map((c, i) => c * t + b[i] * (1 - t)) as Rgb

  /** A hex, or `color-mix(in srgb, var(--color-x) N%, #hex)`, under an app palette. */
  function resolve(value: string, tokens: Record<string, string>): Rgb {
    if (value.startsWith('#')) return hex(value)
    const m = value.match(/^color-mix\(in srgb, var\((--[a-z-]+)\) (\d+)%, (#[0-9a-f]{6})\)$/)
    if (!m) throw new Error(`cannot resolve ${value}`)
    return mix(hex(tokens[m[1]]), hex(m[3]), Number(m[2]) / 100)
  }

  const luminance = (c: Rgb) => {
    const [r, g, b] = c.map((v) => {
      const s = v / 255
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    })
    return 0.2126 * r + 0.7152 * g + 0.0722 * b
  }
  const contrast = (a: Rgb, b: Rgb) => {
    const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x)
    return (hi + 0.05) / (lo + 0.05)
  }

  /** The brightest the lamp makes the wall: every one of its shapes over each other. */
  const lamp = WALL_PAINT.filter(([fill]) => fill === 'rgba(255, 184, 90, 0.065)')
  const [r, g, b, alpha] = lamp[0][0].match(/[\d.]+/g)!.map(Number)
  const lit = (c: Rgb) => lamp.reduce((acc) => mix([r, g, b], acc, alpha), c)

  it('counts all five lamp shapes', () => {
    expect(lamp).toHaveLength(5)
  })

  it.each(['sakura', 'mint', 'lavender', 'yuzu', 'bluebell'])('%s', (palette) => {
    const tokens = rule(`[data-mode="dark"][data-theme="${palette}"]`)
    const night = getDefaultKitchenTheme().wallNight
    const c = (v: string) => resolve(v, tokens)
    const wall = [c(night.base), c(night.stripe), lit(c(night.base)), lit(c(night.stripe))]

    for (const { key } of PLACES) {
      // Sprites on the wall are edged by the rim; fridge and freezer ones stand on a panel.
      const edge = RIMMED_PLACES.has(key) ? c(night.rim) : c(night.ink)
      const behind = RIMMED_PLACES.has(key) ? wall : [c(key === 'fridge' ? night.door : night.drawer)]
      for (const bg of behind) expect(contrast(edge, bg)).toBeGreaterThanOrEqual(3)
    }
    // Decorations carry the same rim.
    for (const bg of [...wall, c(night.floor), c(night.floorTile)]) {
      expect(contrast(c(night.rim), bg)).toBeGreaterThanOrEqual(3)
    }
  })
})
