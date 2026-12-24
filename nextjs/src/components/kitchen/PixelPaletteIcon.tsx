/**
 * The painter's palette on the kitchen theme key (issue #954): a 12x12 pixel
 * drawing shown at 24px. The palette is solid ink for a pastel fill
 * (`--color-on-fill`, so it reads in light and dark) with three paint dabs; the
 * thumb hole lets the key's own fill through. Decorative: the button names it.
 */

// One path per paint, so there is no seam between neighbouring pixels.
const BOARD =
  'M3 1h6v1h-6zM1 2h10v1h-10zM1 3h1v1h-1zM4 3h2v1h-2zM8 3h3v1h-3zM0 4h2v1h-2zM4 4h2v1h-2zM8 4h1v1h-1zM11 4h1v1h-1zM0 5h9v1h-9zM11 5h1v1h-1zM0 6h2v1h-2zM4 6h8v1h-8zM0 7h2v1h-2zM4 7h2v1h-2zM8 7h3v1h-3zM1 8h5v1h-5zM8 8h1v1h-1zM1 9h7v1h-7zM2 10h5v1h-5z'

const DABS = [
  { fill: 'var(--color-dish-main)', d: 'M2 3h2v2h-2z' },
  { fill: 'var(--color-dish-side-1)', d: 'M6 3h2v2h-2z' },
  { fill: 'var(--color-dish-side-2)', d: 'M9 4h2v2h-2zM2 6h2v2h-2z' },
]

export default function PixelPaletteIcon({ size = 24 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 12 12"
      shapeRendering="crispEdges"
      aria-hidden="true"
      focusable="false"
      className="block shrink-0"
      data-testid="pixel-palette-icon"
    >
      <path d={BOARD} fill="var(--color-on-fill)" />
      {DABS.map(({ fill, d }) => (
        <path key={fill} d={d} fill={fill} />
      ))}
    </svg>
  )
}
