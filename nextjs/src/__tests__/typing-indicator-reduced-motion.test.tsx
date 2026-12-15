/**
 * The chat's thinking dots under reduced motion. The dots stop stepping, which on
 * its own read as a frozen screen, so they fade gently in and out instead.
 */
import React from 'react'
import { render, screen } from '@testing-library/react'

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

afterEach(() => useReducedMotionMock.mockReturnValue(false))

describe('TypingIndicator and reduced motion', () => {
  it('holds the still pose and fades, so it never looks frozen', () => {
    useReducedMotionMock.mockReturnValue(true)
    render(<TypingIndicator />)
    expect(screen.getAllByTestId('typing-dot').map((d) => d.getAttribute('y'))).toEqual(['2', '0', '2'])
    expect(screen.getByTestId('typing-dots')).toHaveAttribute('data-fading', 'true')
  })

  it('with motion on, the dots step and do not fade', () => {
    render(<TypingIndicator />)
    expect(screen.getByTestId('typing-dots')).toHaveAttribute('data-fading', 'false')
  })
})
