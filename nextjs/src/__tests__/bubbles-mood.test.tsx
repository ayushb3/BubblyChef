/**
 * Bubbles reacts to the pantry (Kitchen Answers PRD, "Personality"): nervous by
 * food about to go off, happy once per rescue, and what that looks like.
 */
import React from 'react'
import { act, render, screen } from '@testing-library/react'

let mockReduced = false
jest.mock('framer-motion', () => ({
  ...jest.requireActual('framer-motion'),
  useReducedMotion: () => mockReduced,
}))

import PixelBubbles from '@/components/kitchen/PixelBubbles'
import { JOY_MS, useRescueJoy } from '@/hooks/useRescueJoy'
import type { BubbleEvent } from '@/lib/api/bubbles'
import { BUBBLES_POSES, BUBBLES_W, HEART_OVERHANG, JOY_HEARTS, SWEAT_DROP, type SpritePart } from '@/lib/kitchen/bubbles-art'
import { FRESH_RESCUE_MS, pickBubblesMood, rescueLine, takeFreshRescues } from '@/lib/kitchen/bubbles-mood'

const NOW = Date.parse('2026-12-14T18:00:00Z')
const event = (event_type: string, minutesAgo: number): BubbleEvent => ({
  id: `${event_type}-${minutesAgo}`,
  user_id: 'u',
  event_type,
  amount: 8,
  ref_key: 'x',
  created_at: new Date(NOW - minutesAgo * 60_000).toISOString(),
})
const item = (daysUntil: number) => ({ id: 'a', name: 'spinach', daysUntil })

beforeEach(() => {
  mockReduced = false
  window.localStorage.clear()
})
afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

describe('pickBubblesMood', () => {
  it.each([
    ['food expiring today', { rescued: false, spot: 'fridge', rescue: [item(0)] }, 'nervous'],
    ['food expiring tomorrow', { rescued: false, spot: 'fridge', rescue: [item(1)] }, 'nervous'],
    ['food with days to go', { rescued: false, spot: 'fridge', rescue: [item(2)] }, 'calm'],
    ['busy cooking', { rescued: false, spot: 'stove', rescue: [item(0)] }, 'calm'],
    ['expiry nudges off (no strip)', { rescued: false, spot: 'fridge', rescue: [] }, 'calm'],
    ['a rescue, with more still to save', { rescued: true, spot: 'fridge', rescue: [item(0)] }, 'happy'],
  ] as const)('%s', (_name, input, mood) => {
    expect(pickBubblesMood(input)).toBe(mood)
  })
})

describe('takeFreshRescues', () => {
  it('counts the fresh rescues once, and only rescues', () => {
    const recent = [event('rescue', 1), event('cook_confirm', 1), event('rescue', 2)]
    expect(takeFreshRescues(recent, NOW)).toBe(2)
    expect(takeFreshRescues(recent, NOW)).toBe(0)
    expect(takeFreshRescues([event('rescue', 0), ...recent], NOW)).toBe(1)
  })

  it('leaves an old rescue alone', () => {
    expect(takeFreshRescues([event('rescue', FRESH_RESCUE_MS / 60_000 + 1)], NOW)).toBe(0)
  })

  it('with storage blocked there is no celebration, not one on every read', () => {
    jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    expect(takeFreshRescues([event('rescue', 1)], NOW)).toBe(0)
  })

  it('says it in words', () => {
    expect(rescueLine(1)).toMatch(/rescued some food/)
    expect(rescueLine(3)).toMatch(/rescued 3 foods/)
  })
})

describe('useRescueJoy', () => {
  function Probe({ recent }: { recent?: BubbleEvent[] }) {
    const { count, celebrating } = useRescueJoy(recent)
    return <p data-testid="joy">{`${count} ${celebrating}`}</p>
  }

  it('celebrates for a moment; the count stays for the visit, not the next one', () => {
    jest.useFakeTimers({ now: NOW })
    const recent = [event('rescue', 1)]
    const { unmount } = render(<Probe recent={recent} />)
    expect(screen.getByTestId('joy')).toHaveTextContent('1 true')
    act(() => {
      jest.advanceTimersByTime(JOY_MS)
    })
    expect(screen.getByTestId('joy')).toHaveTextContent('1 false')
    unmount()
    render(<Probe recent={recent} />)
    expect(screen.getByTestId('joy')).toHaveTextContent('0 false')
  })
})

describe('the moods on the sprite', () => {
  const bubbles = () => screen.getByTestId('pixel-bubbles')
  const draw = (mood: 'calm' | 'nervous' | 'happy') =>
    render(
      <svg>
        <PixelBubbles spot="fridge" mood={mood} />
      </svg>,
    )

  it.each(['nervous', 'happy'] as const)('%s adds its mark to the calm sprite', (mood) => {
    jest.useFakeTimers()
    const { unmount } = draw('calm')
    const calm = bubbles().querySelectorAll('path').length
    unmount()
    draw(mood)
    expect(bubbles()).toHaveAttribute('data-mood', mood)
    expect(bubbles().querySelectorAll('path').length).toBeGreaterThan(calm)
  })

  it('reduced motion keeps the mark with no timer running', () => {
    mockReduced = true
    jest.useFakeTimers()
    draw('happy')
    expect(bubbles()).toHaveAttribute('data-mood', 'happy')
    expect(jest.getTimerCount()).toBe(0)
  })

  it('the marks stay beside the hat and never cover a pixel of Bubbles', () => {
    const cells = (parts: readonly SpritePart[]) =>
      parts.flatMap(([, rects]) =>
        rects.split(' ').flatMap((r) => {
          const [x, y, w, h] = r.split(',').map(Number)
          return Array.from({ length: w * h }, (_, i) => `${x + (i % w)},${y + Math.floor(i / w)}`)
        }),
      )
    const body = new Set([...cells(BUBBLES_POSES.front), ...cells(BUBBLES_POSES.threeQuarter), ...cells(BUBBLES_POSES.back)])
    for (const [mark, overhang] of [[SWEAT_DROP, 0], [JOY_HEARTS, HEART_OVERHANG]] as const) {
      for (const cell of cells(mark)) {
        const [x, y] = cell.split(',').map(Number)
        expect(x).toBeGreaterThanOrEqual(-overhang)
        expect(x).toBeLessThan(BUBBLES_W + overhang)
        expect(y).toBeGreaterThanOrEqual(0)
        expect(body.has(cell)).toBe(false)
      }
    }
  })

  it('every pink pixel of a heart is outlined, so it shows on the pink kitchen', () => {
    const at = (rects: string) =>
      new Set(
        rects.split(' ').flatMap((r) => {
          const [x, y, w] = r.split(',').map(Number)
          return Array.from({ length: w }, (_, i) => `${x + i},${y}`)
        }),
      )
    const [outline, pink] = JOY_HEARTS.map(([, rects]) => at(rects))
    for (const cell of pink) {
      const [x, y] = cell.split(',').map(Number)
      for (const next of [`${x - 1},${y}`, `${x + 1},${y}`, `${x},${y - 1}`, `${x},${y + 1}`]) {
        expect([cell, next, outline.has(next) || pink.has(next)]).toEqual([cell, next, true])
      }
    }
  })
})
