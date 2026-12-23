/**
 * Issue #956: the add form's category choices read in plain words, including
 * a catalog category the fixed list does not have.
 */
import React from 'react'
import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import AddItemRow from '@/components/pantry/AddItemRow'

it('labels the category options without internal keys', () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <AddItemRow
        row={{ id: '1', name: '', quantity: 1, unit: 'item', category: 'seafood', expiry_date: '', estimated_expiry: false }}
        index={0}
        onChange={jest.fn()}
        onRemove={jest.fn()}
      />
    </QueryClientProvider>,
  )

  for (const name of ['Dry goods', 'Drinks', 'Seafood']) {
    expect(screen.getByRole('option', { name })).toBeInTheDocument()
  }
})
