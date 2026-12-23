/**
 * One pixel sprite, drawn as SVG paths inside the kitchen wall (issue #751).
 *
 * `x` and `y` are the sprite's top-left in wall units; one grid cell is one wall
 * unit, and the wall's `shape-rendering: crispEdges` keeps every pixel hard.
 * Fills go through `style` because that is where a `var(--wall-ink)` works.
 */
import { memo, useMemo } from 'react'
import { rimPath, rowsToPaths, type PixelPalette, type PixelRows } from '@/lib/kitchen/sprites/pixel'

interface PixelSpriteProps {
  rows: PixelRows
  palette: PixelPalette
  x: number
  y: number
  /** A light edge round the silhouette, shown in dark mode only (#921). */
  rim?: boolean
}

function PixelSprite({ rows, palette, x, y, rim = false }: PixelSpriteProps) {
  const paths = useMemo(() => rowsToPaths(rows, palette), [rows, palette])
  const edge = useMemo(() => (rim ? rimPath(rows) : null), [rows, rim])
  return (
    <g transform={`translate(${x} ${y})`}>
      {edge && <path data-wall-dark d={edge} style={{ fill: 'var(--wall-rim)' }} />}
      {paths.map((p) => (
        <path key={p.fill} d={p.d} style={{ fill: p.fill }} />
      ))}
    </g>
  )
}

export default memo(PixelSprite)
