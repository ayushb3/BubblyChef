/**
 * The bottom nav: the four surfaces of the Kitchen Answers PRD ("Structure").
 * Kitchen, Saved (renamed from Recipes, Decision 8), the Pantry page (#952), and Ask
 * Bubbles (a button that opens the chat overlay in place). Scan is not a tab.
 */
import React from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import BottomNav from '@/components/layout/BottomNav'
import {
  resetAskBubblesForTests,
  setAskBubblesOpen,
  subscribeAskBubblesRequests,
  type AskBubblesRequest,
} from '@/lib/ask-bubbles'

let mockPathname = '/'
jest.mock('next/navigation', () => ({
  usePathname: () => mockPathname,
}))

beforeEach(() => {
  mockPathname = '/'
  resetAskBubblesForTests()
})

function navItems() {
  const nav = screen.getByRole('navigation')
  return [...within(nav).queryAllByRole('link'), ...within(nav).queryAllByRole('button')].sort(
    (a, b) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1),
  )
}

describe('BottomNav', () => {
  it('shows Kitchen, Saved, Pantry and Ask Bubbles, in that order', () => {
    render(<BottomNav />)
    expect(navItems().map((l) => l.textContent)).toEqual(['Kitchen', 'Saved', 'Pantry', 'Ask Bubbles'])
  })

  it('points Kitchen home, Saved at the library and Pantry at its own page', () => {
    render(<BottomNav />)
    expect(screen.getByRole('link', { name: 'Kitchen' })).toHaveAttribute('href', '/')
    expect(screen.getByRole('link', { name: 'Saved' })).toHaveAttribute('href', '/recipes')
    expect(screen.getByRole('link', { name: 'Pantry' })).toHaveAttribute('href', '/pantry')
  })

  it('has no Scan tab and no item that points at /scan or /chat', () => {
    render(<BottomNav />)
    expect(screen.queryByText('Scan')).not.toBeInTheDocument()
    for (const el of navItems()) {
      const href = el.getAttribute('href')
      if (href) {
        expect(href).not.toMatch(/^\/chat/)
        expect(href).not.toMatch(/^\/scan/)
      }
    }
  })

  it('opens Ask Bubbles in place, resuming the last conversation', () => {
    const requests: AskBubblesRequest[] = []
    subscribeAskBubblesRequests((r) => requests.push(r))
    render(<BottomNav />)
    fireEvent.click(screen.getByRole('button', { name: 'Ask Bubbles' }))
    expect(requests).toEqual([{ query: '' }])
  })

  it('marks Ask Bubbles while the overlay is open, and not the page under it', () => {
    render(<BottomNav />)
    expect(screen.getByRole('button', { name: 'Ask Bubbles' })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('link', { name: 'Kitchen' })).toHaveAttribute('aria-current', 'page')
    act(() => setAskBubblesOpen(true))
    expect(screen.getByRole('button', { name: 'Ask Bubbles' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('link', { name: 'Kitchen' })).not.toHaveAttribute('aria-current')
  })

  it('marks Saved on recipe and meal pages', () => {
    mockPathname = '/recipes/abc'
    const { unmount } = render(<BottomNav />)
    expect(screen.getByRole('link', { name: 'Saved' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('link', { name: 'Kitchen' })).not.toHaveAttribute('aria-current')
    unmount()
    mockPathname = '/meals/m1'
    render(<BottomNav />)
    expect(screen.getByRole('link', { name: 'Saved' })).toHaveAttribute('aria-current', 'page')
  })

  it('marks Pantry on /pantry, and not Kitchen', () => {
    mockPathname = '/pantry'
    render(<BottomNav />)
    expect(screen.getByRole('link', { name: 'Pantry' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('link', { name: 'Kitchen' })).not.toHaveAttribute('aria-current')
    act(() => setAskBubblesOpen(true))
    expect(screen.getByRole('link', { name: 'Pantry' })).not.toHaveAttribute('aria-current')
  })

  it('does not mark Pantry on the kitchen home', () => {
    render(<BottomNav />)
    expect(screen.getByRole('link', { name: 'Pantry' })).not.toHaveAttribute('aria-current')
  })

  it('marks Kitchen on the home page only, not on every path', () => {
    mockPathname = '/profile'
    render(<BottomNav />)
    expect(screen.getByRole('link', { name: 'Kitchen' })).not.toHaveAttribute('aria-current')
  })

  it('keeps the tour targets for Ask Bubbles and Saved', () => {
    render(<BottomNav />)
    expect(screen.getByRole('button', { name: 'Ask Bubbles' })).toHaveAttribute('data-tour', 'nav-chat')
    expect(screen.getByRole('link', { name: 'Saved' })).toHaveAttribute('data-tour', 'nav-recipes')
  })

  it('gives every item a 44px target', () => {
    render(<BottomNav />)
    for (const el of navItems()) expect(el.className).toContain('min-h-[44px]')
  })

  it('is hidden on the login page', () => {
    mockPathname = '/login'
    const { container } = render(<BottomNav />)
    expect(container).toBeEmptyDOMElement()
  })
})
