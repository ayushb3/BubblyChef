/**
 * A wall palette as the CSS custom properties the pixel scene is drawn with
 * (`--wall-*`, see `wall-art.ts`). `KitchenWall` sets them on the wall; anything
 * that draws a piece of the wall outside it (the storage sheet's place thumbnail,
 * issue #749) sets the same ones on its own element.
 *
 * Both walls are written (issue #921): the day values as `--wall-*`, the night
 * ones as `--wall-dark-*`. globals.css swaps them in under
 * `[data-mode="dark"] [data-wall-vars]`, so the element needs that attribute.
 * The choice is made by CSS, never by React, so a dark reload paints the night
 * wall first time.
 */
import type { CSSProperties } from 'react'
import {
  KITCHEN_THEMES,
  NIGHT_FIXTURES,
  type NightPalette,
  type WallPalette,
} from '@/lib/kitchen/themes'

const kebab = (key: string) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)

/** The night wall of the theme that owns this day palette. */
function nightFor(day: WallPalette): NightPalette {
  return KITCHEN_THEMES.find((t) => t.wall === day)?.wallNight ?? { ...day, ...NIGHT_FIXTURES }
}

export function wallPaletteVars(palette: WallPalette): CSSProperties {
  const vars: Record<string, string> = {}
  for (const [key, value] of Object.entries(palette)) vars[`--wall-${kebab(key)}`] = value
  for (const [key, value] of Object.entries(nightFor(palette))) {
    vars[`--wall-dark-${kebab(key)}`] = value
  }
  return vars as CSSProperties
}
