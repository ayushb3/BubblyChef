/**
 * The chat's thinking dots under reduced motion. The dots stop stepping, which on
 * its own read as a frozen screen, so they fade gently in and out instead.
 *
 * framer-motion is real here (only the reduced-motion switch is mocked), so the
 * opacity checks read what it actually writes to the DOM.
 */
import React from 'react'
import { act, render, screen } from '@testing-library/react'

jest.mock('react-markdown', () => ({
  __esModule: true,
  default: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}))
jest.mock('remark-gfm', () => ({ __esModule: true, default: () => undefined }))
jest.mock('framer-motion', () => ({
  ...jest.requireActual('framer-motion'),
  useReducedMotion: jest.fn(() => false),
}))

import { useReducedMotion } from 'framer-motion'
import TypingIndicator from '@/components/chat/TypingIndicator'

const useReducedMotionMock = useReducedMotion as jest.Mock

afterEach(() => {
  useReducedMotionMock.mockReturnValue(false)
  jest.useRealTimers()
})

const dotHeights = () => screen.getAllByTestId('typing-dot').map((d) => d.getAttribute('y'))

/** The opacity on the dots right now; unset means fully opaque. */
function dotsOpacity(): number {
  const svg = screen.getByTestId('typing-dots')
  return Number(svg.style.opacity || svg.getAttribute('opacity') || 1)
}

/** Reads the dots' opacity every 50 ms of real time, for `ms`. */
async function sampleOpacity(ms: number): Promise<number[]> {
  const samples: number[] = []
  const end = Date.now() + ms
  while (Date.now() < end) {
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
    samples.push(dotsOpacity())
  }
  return samples
}

describe('TypingIndicator and reduced motion', () => {
  it('holds the still pose, with the middle dot raised', () => {
    jest.useFakeTimers()
    useReducedMotionMock.mockReturnValue(true)
    render(<TypingIndicator />)

    for (let i = 0; i < 4; i++) {
      expect(dotHeights()).toEqual(['2', '0', '2'])
      act(() => jest.advanceTimersByTime(160))
    }
  })

  it('fades out and back again and again, so it never looks frozen', async () => {
    useReducedMotionMock.mockReturnValue(true)
    render(<TypingIndicator />)

    // One fade takes 1.6 s, so each window covers a whole one.
    for (const samples of [await sampleOpacity(1700), await sampleOpacity(1700)]) {
      expect(Math.min(...samples)).toBeLessThan(0.55)
      expect(Math.max(...samples)).toBeGreaterThan(0.8)
    }
  }, 10000)

  it('with motion on, the raised dot moves along one frame at a time', () => {
    jest.useFakeTimers()
    render(<TypingIndicator />)

    const frames = [dotHeights()]
    for (let i = 0; i < 3; i++) {
      act(() => jest.advanceTimersByTime(160))
      frames.push(dotHeights())
    }

    expect(frames).toEqual([
      ['0', '2', '2'],
      ['2', '0', '2'],
      ['2', '2', '0'],
      ['0', '2', '2'],
    ])
  })

  it('with motion on, the dots do not fade', async () => {
    render(<TypingIndicator />)
    const samples = await sampleOpacity(1000)
    expect(samples.every((o) => o === 1)).toBe(true)
  })
})
