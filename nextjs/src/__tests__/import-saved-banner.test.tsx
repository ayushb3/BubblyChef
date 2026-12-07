/**
 * Kitchen Answers PRD, "Import": the "Saved" confirmation a shared import
 * lands on, from `?saved=new|existing`, shown once.
 */
import { fireEvent, render, screen } from '@testing-library/react'
import ImportSavedBanner from '@/components/share/ImportSavedBanner'

function at(path: string) {
  window.history.replaceState(null, '', path)
}

it('shows "Saved" for a new import and drops the param from the address bar', () => {
  at('/recipes/r1?saved=new&x=1')
  render(<ImportSavedBanner />)
  expect(screen.getByText('Saved to your recipes')).toBeInTheDocument()
  expect(window.location.search).toBe('?x=1')
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  expect(screen.queryByTestId('import-saved-banner')).toBeNull()
})

it('shows "Already in your recipes" for a link that was already saved', () => {
  at('/recipes/r1?saved=existing')
  render(<ImportSavedBanner />)
  expect(screen.getByText('Already in your recipes')).toBeInTheDocument()
})

it('shows nothing without the param', () => {
  at('/recipes/r1')
  render(<ImportSavedBanner />)
  expect(screen.queryByTestId('import-saved-banner')).toBeNull()
})
