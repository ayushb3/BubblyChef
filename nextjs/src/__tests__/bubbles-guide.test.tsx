/** What bubbles are for: the one-time home card, its sheet, and the Profile button. */
import React from 'react'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { BubblesGuideButton, BubblesGuideCard } from '@/components/kitchen/BubblesGuide'
import { BUBBLE_AMOUNTS } from '@/lib/bubble-amounts'

beforeEach(() => window.localStorage.clear())

describe('the one-time card', () => {
  it('waits for a balance above 0', () => {
    const { rerender } = render(<BubblesGuideCard balance={null} />)
    expect(screen.queryByTestId('bubbles-guide-card')).toBeNull()
    rerender(<BubblesGuideCard balance={0} />)
    expect(screen.queryByTestId('bubbles-guide-card')).toBeNull()
    rerender(<BubblesGuideCard balance={1} />)
    expect(screen.getByTestId('bubbles-guide-card')).toHaveTextContent('You have 1 bubble.')
  })

  it.each(['Got it', 'How it works'])('"%s" is the one time', (name) => {
    const { unmount } = render(<BubblesGuideCard balance={12} />)
    fireEvent.click(screen.getByRole('button', { name }))
    expect(screen.queryByTestId('bubbles-guide-card')).toBeNull()
    expect(screen.queryByRole('dialog') !== null).toBe(name === 'How it works')
    unmount()
    render(<BubblesGuideCard balance={12} />)
    expect(screen.queryByTestId('bubbles-guide-card')).toBeNull()
  })
})

it('the sheet, from Profile, lists every way to earn with its real amount', () => {
  render(<BubblesGuideButton />)
  fireEvent.click(screen.getByRole('button', { name: 'What bubbles are for' }))
  const sheet = screen.getByRole('dialog')
  // `meal_bonus` is folded into cooking; everything else has its own line.
  expect(within(sheet).getAllByRole('listitem')).toHaveLength(Object.keys(BUBBLE_AMOUNTS).length - 1)
  expect(sheet).toHaveTextContent(`about to expire+${BUBBLE_AMOUNTS.rescue}`)
  expect(sheet).toHaveTextContent('At 25 bubbles')
})
