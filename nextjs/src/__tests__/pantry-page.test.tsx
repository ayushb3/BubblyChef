/**
 * The `/pantry` page (issue #952) against a pantry that answers like the API: chips,
 * search, the Use soon block, every row action with no reload, bulk edits, the
 * loading, error and empty states, and the add sheet.
 */
import React from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import PantryPage, { NOTICE_MS } from '@/components/pantry/PantryPage'
import UndoToastHost from '@/components/pantry/UndoToastHost'
import { notifyPantryChanged } from '@/lib/pantry-changed'
import { resetDeferredResolvesForTests, setUndoWindowMsForTests } from '@/lib/pantry-undo'

const pushSpy = jest.fn()
jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn(), push: pushSpy, refresh: jest.fn() }),
  usePathname: () => '/pantry',
  useSearchParams: () => new URLSearchParams(''),
}))
jest.mock('@/components/layout/NotificationBell', () => ({ __esModule: true, default: () => null }))

const addToList = jest.fn(async () => {})
jest.mock('@/lib/grocery-add', () => ({
  addPantryItemToMyGroceryList: (...args: unknown[]) => addToList(...(args as [])),
}))

type Row = {
  id: string
  name: string
  location: string
  category: string
  quantity: number
  unit: string
  expiry_date: string | null
}

function ymd(offsetDays: number): string {
  const d = new Date()
  d.setDate(d.getDate() + offsetDays)
  return d.toLocaleDateString('en-CA')
}

const row = (id: string, location: string, category: string, days: number | null, extra: Partial<Row> = {}): Row => ({
  id,
  name: id,
  location,
  category,
  quantity: 2,
  unit: 'item',
  expiry_date: days === null ? null : ymd(days),
  ...extra,
})

// Fridge: 2 of 3 need using (yogurt expired, spinach tomorrow). Basket: all 1 does.
const seed = (): Row[] => [
  row('spinach', 'fridge', 'produce', 1),
  row('yogurt', 'fridge', 'dairy', -2),
  row('eggs', 'fridge', 'dairy', 12),
  row('rice', 'pantry', 'dry_goods', 200),
  row('spinach pasta', 'pantry', 'dry_goods', null),
  row('bananas', 'counter', 'produce', 3),
]

const json = (body: unknown, status = 200) =>
  ({ ok: status < 400, status, json: async () => body }) as Response

let rows: Row[]
let reads: number
let failReads: 'no' | '500' | 'network'
let writes: { method: string; url: string; body: Record<string, unknown> }[]
/** When set, a pantry read waits for it before answering. */
let gate: Promise<void> | null

function mockApi() {
  global.fetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    if (method !== 'GET') writes.push({ method, url, body })
    const resolve = /\/api\/pantry\/([^/?]+)\/resolve$/.exec(url)
    if (resolve) {
      rows = rows.filter((r) => r.id !== decodeURIComponent(resolve[1]))
      return json({ id: resolve[1], outcome: body.outcome, resolved: true })
    }
    if (url === '/api/pantry/bulk') {
      body.items.forEach((i: { name: string; storage_location?: string }) =>
        rows.push(row(i.name, i.storage_location ?? 'pantry', 'other', null)),
      )
      return json({ count: body.items.length, items: [] })
    }
    const one = /\/api\/pantry\/([^/?]+)$/.exec(url)
    if (one && method === 'PUT') {
      rows = rows.map((r) => (r.id === one[1] ? { ...r, ...body } : r))
      return json(rows.find((r) => r.id === one[1]))
    }
    if (one && method === 'DELETE') {
      rows = rows.filter((r) => r.id !== one[1])
      return json({})
    }
    if (url === '/api/pantry') {
      reads += 1
      const mode = failReads
      const items = rows.map((r) => ({ ...r }))
      if (gate) await gate
      if (mode === 'network') throw new TypeError('Failed to fetch')
      if (mode === '500') return json({ error: 'down' }, 500)
      return json({ items, total_count: items.length })
    }
    return json({ results: [] })
  }) as unknown as typeof fetch
}

let client: QueryClient
function renderPage(props: React.ComponentProps<typeof PantryPage> = {}) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <PantryPage {...props} />
      <UndoToastHost />
    </QueryClientProvider>,
  )
}

const originalFetch = global.fetch
beforeEach(() => {
  rows = seed()
  reads = 0
  failReads = 'no'
  writes = []
  gate = null
  pushSpy.mockClear()
  addToList.mockClear()
  localStorage.clear()
  resetDeferredResolvesForTests()
  setUndoWindowMsForTests(50)
  mockApi()
})
afterEach(() => {
  global.fetch = originalFetch
  resetDeferredResolvesForTests()
})

const chip = (name: RegExp) => screen.getByRole('button', { name })
const region = (name: RegExp) => screen.getByRole('region', { name })
const names = (scope: HTMLElement) =>
  within(scope)
    .queryAllByTestId('storage-row')
    .map((el) => (el.getAttribute('aria-label') ?? el.querySelector('input')?.getAttribute('aria-label') ?? '').split(',')[0])
const allNames = () => names(document.body)
const ready = () => screen.findByRole('region', { name: /^Fridge/ })

describe('layout', () => {
  it('has the title, the item count and an Add key', async () => {
    renderPage()
    await ready()
    expect(screen.getByRole('heading', { level: 1, name: 'Pantry' })).toBeInTheDocument()
    expect(screen.getByTestId('pantry-count')).toHaveTextContent('6 items')
    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument()
  })

  it('shows Use soon first, then every place in order, each item exactly once', async () => {
    renderPage()
    await ready()
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual([
      expect.stringMatching(/Use soon 3$/),
      expect.stringMatching(/^Fridge 3, 2 in Use soon$/),
      expect.stringMatching(/^Freezer 0$/),
      expect.stringMatching(/^Shelves 2$/),
      expect.stringMatching(/^Basket 1$/),
    ])
    // Soonest first: expired, tomorrow, in 3 days.
    expect(names(screen.getByTestId('use-soon'))).toEqual(['Yogurt', 'Spinach', 'Bananas'])
    expect(names(region(/^Fridge/))).toEqual(['Eggs'])
    expect([...allNames()].sort()).toEqual(['Bananas', 'Eggs', 'Rice', 'Spinach', 'Spinach Pasta', 'Yogurt'])
  })

  it('says where a Use soon item is, and that a place is all up there', async () => {
    renderPage()
    await ready()
    expect(within(screen.getByTestId('use-soon')).getByText('Basket · Produce')).toBeInTheDocument()
    expect(region(/^Basket/)).toHaveTextContent('Everything here is in Use soon, above.')
    expect(region(/^Freezer/)).toHaveTextContent('Nothing in the freezer yet')
  })

  it('has no Use soon block when nothing needs using', async () => {
    rows = [row('rice', 'pantry', 'dry_goods', 200)]
    renderPage()
    await screen.findByRole('region', { name: /^Shelves/ })
    expect(screen.queryByTestId('use-soon')).not.toBeInTheDocument()
  })
})

describe('chips and search', () => {
  it('starts on All and a chip shows only that place, Use soon included', async () => {
    renderPage()
    await ready()
    expect(chip(/^All, 6 items/)).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(chip(/^Fridge, 3 items/))
    expect(chip(/^Fridge, 3 items/)).toHaveAttribute('aria-pressed', 'true')
    expect(chip(/^All, 6 items/)).toHaveAttribute('aria-pressed', 'false')
    expect(allNames()).toEqual(['Yogurt', 'Spinach', 'Eggs'])
    expect(screen.queryByRole('region', { name: /^Shelves/ })).not.toBeInTheDocument()
  })

  it('an empty place says so', async () => {
    renderPage()
    await ready()
    fireEvent.click(chip(/^Freezer, 0 items/))
    expect(screen.getByText('Nothing in the freezer yet')).toBeInTheDocument()
    expect(allNames()).toEqual([])
  })

  it('search spans every place whatever chip is on, and clearing it brings the chip back', async () => {
    renderPage()
    await ready()
    fireEvent.click(chip(/^Freezer/))
    const field = screen.getByRole('searchbox')
    fireEvent.change(field, { target: { value: 'spin' } })
    expect(allNames()).toEqual(['Spinach', 'Spinach Pasta'])
    expect(screen.getByText('2 matches in every place')).toBeInTheDocument()
    fireEvent.change(field, { target: { value: '' } })
    expect(chip(/^Freezer/)).toHaveAttribute('aria-pressed', 'true')
  })

  it('starts with the expiry filter from the address, and clearing it shows everything', async () => {
    renderPage({ initialExpiry: ['expired'] })
    await ready()
    expect(allNames()).toEqual(['Yogurt'])
    expect(screen.getByText('Showing 1 of 6 items')).toBeInTheDocument()
    fireEvent.click(chip(/^Shelves/))
    expect(screen.getByText('No items match your filters')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    expect(allNames()).toEqual(['Rice', 'Spinach Pasta'])
  })

  it('filters by category', async () => {
    renderPage()
    await ready()
    fireEvent.click(chip(/^Filter by category/))
    fireEvent.click(screen.getByRole('button', { name: /Dairy and eggs/ }))
    expect(allNames()).toEqual(['Yogurt', 'Eggs'])
  })
})

describe('edits refresh the page with no reload', () => {
  it('used up hides the row at once, Undo brings it back and writes nothing', async () => {
    setUndoWindowMsForTests(10_000)
    renderPage()
    await ready()
    fireEvent.click(screen.getByRole('button', { name: /mark spinach as used up/i }))
    expect(allNames()).not.toContain('Spinach')
    expect(screen.getByTestId('pantry-count')).toHaveTextContent('5 items')
    fireEvent.click(screen.getByRole('button', { name: /undo marking spinach/i }))
    expect(names(screen.getByTestId('use-soon'))).toContain('Spinach')
    expect(screen.getByTestId('pantry-count')).toHaveTextContent('6 items')
    expect(writes).toEqual([])
  })

  it('used up lands after the undo window and the row stays gone', async () => {
    renderPage()
    await ready()
    fireEvent.click(screen.getByRole('button', { name: /mark spinach as used up/i }))
    await waitFor(() => expect(writes).toHaveLength(1))
    expect(writes[0]).toMatchObject({ url: '/api/pantry/spinach/resolve', body: { outcome: 'used' } })
    await waitFor(() => expect(reads).toBe(2))
    expect(allNames()).not.toContain('Spinach')
  })

  it('a slow older read cannot bring a resolved row back', async () => {
    renderPage()
    await ready()
    // A re-read that still has yogurt and spinach is held up...
    let release = () => {}
    gate = new Promise<void>((r) => (release = r))
    act(() => notifyPantryChanged(client))
    await waitFor(() => expect(reads).toBe(2))
    gate = null
    // ...while spinach is used up and the pantry is read again.
    fireEvent.click(screen.getByRole('button', { name: /mark spinach as used up/i }))
    await waitFor(() => expect(reads).toBe(3))
    await waitFor(() => expect(allNames()).not.toContain('Spinach'))
    await act(async () => release())
    expect(allNames()).not.toContain('Spinach')
  })

  it('adding to the grocery list says so, and the line clears itself', async () => {
    renderPage()
    await ready()
    jest.useFakeTimers()
    try {
      fireEvent.click(screen.getByRole('button', { name: /add spinach to .*list/i }))
      await act(async () => {})
      expect(addToList).toHaveBeenCalledWith(expect.objectContaining({ id: 'spinach' }))
      expect(screen.getByText(/Spinach added to your grocery list/)).toBeInTheDocument()
      expect(screen.getByRole('link', { name: 'View list' })).toHaveAttribute('href', '/grocery')
      act(() => {
        jest.advanceTimersByTime(NOTICE_MS)
      })
      expect(screen.queryByText(/Spinach added to your grocery list/)).not.toBeInTheDocument()
    } finally {
      jest.useRealTimers()
    }
  })

  it('an edit to another place moves the row and the counts', async () => {
    renderPage()
    await ready()
    fireEvent.click(screen.getByRole('button', { name: /^Eggs,/ }))
    const sheet = await screen.findByRole('dialog')
    fireEvent.click(within(sheet).getByRole('radio', { name: 'Freezer' }))
    fireEvent.click(within(sheet).getByRole('button', { name: /save/i }))
    await waitFor(() => expect(chip(/^Freezer, 1 item$/)).toBeInTheDocument())
    expect(names(region(/^Freezer/))).toEqual(['Eggs'])
  })

  it('typing an item in adds it to the chosen place', async () => {
    renderPage()
    await ready()
    fireEvent.click(chip(/^Freezer/))
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    const sheet = await screen.findByRole('dialog', { name: 'Add to Pantry' })
    expect(sheet).toHaveTextContent('Adding to the freezer')
    fireEvent.change(within(sheet).getByLabelText('Item name'), { target: { value: 'peas' } })
    fireEvent.click(within(sheet).getByRole('button', { name: /^Add 1 Item/ }))
    await waitFor(() => expect(chip(/^Freezer, 1 item$/)).toBeInTheDocument())
    expect(writes[0].body).toMatchObject({ items: [{ name: 'peas', storage_location: 'freezer' }] })
  })

  it('a pantry write from elsewhere (chat, a cook) re-reads the page', async () => {
    renderPage()
    await ready()
    rows.push(row('peas', 'freezer', 'frozen', null))
    act(() => notifyPantryChanged(client))
    await waitFor(() => expect(chip(/^Freezer, 1 item$/)).toBeInTheDocument())
  })
})

describe('select', () => {
  const enter = async () => {
    renderPage()
    await ready()
    fireEvent.click(screen.getByRole('button', { name: 'Select' }))
  }

  it('Select all counts items, one checkbox each, Use soon included', async () => {
    await enter()
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }))
    expect(screen.getByText('6 selected')).toBeInTheDocument()
    expect(screen.getAllByRole('checkbox', { checked: true })).toHaveLength(6)
  })

  it('Select all under a chip takes only that place, and other picks do not act', async () => {
    await enter()
    fireEvent.click(screen.getByRole('checkbox', { name: /^Rice/ }))
    fireEvent.click(chip(/^Fridge/))
    expect(screen.getByText('0 selected')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }))
    expect(screen.getByText('3 selected')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^Move to/ }))
    fireEvent.click(within(screen.getByTestId('pantry-bulk-bar')).getByRole('button', { name: 'Freezer' }))
    await waitFor(() => expect(chip(/^Freezer, 3 items/)).toBeInTheDocument())
    expect(writes.map((w) => w.url).sort()).toEqual(['/api/pantry/eggs', '/api/pantry/spinach', '/api/pantry/yogurt'])
    expect(screen.getByText('Moved 3 items to the freezer.')).toBeInTheDocument()
    expect(screen.queryByTestId('pantry-bulk-bar')).not.toBeInTheDocument()
  })

  it('bulk Tossed asks first, then the rows go', async () => {
    await enter()
    fireEvent.click(screen.getByRole('checkbox', { name: /^Yogurt/ }))
    const bar = screen.getByTestId('pantry-bulk-bar')
    fireEvent.click(within(bar).getByRole('button', { name: 'Tossed' }))
    expect(writes).toEqual([])
    fireEvent.click(within(bar).getByRole('button', { name: 'Yes, toss them' }))
    await waitFor(() => expect(allNames()).not.toContain('Yogurt'))
    expect(writes[0].body).toMatchObject({ outcome: 'tossed' })
  })
})

describe('loading, failure, empty', () => {
  it('shows skeleton rows while loading, and claims nothing', async () => {
    let release = () => {}
    gate = new Promise<void>((r) => (release = r))
    renderPage()
    expect(screen.getByRole('status')).toHaveTextContent('Loading your pantry')
    expect(screen.queryByText(/empty|Nothing in/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'All' })).toBeInTheDocument()
    await act(async () => release())
    await ready()
  })

  it.each(['500', 'network'] as const)('a failed read (%s) says so, never empty; Try again loads it', async (mode) => {
    failReads = mode
    renderPage()
    expect(await screen.findByRole('alert')).toHaveTextContent('Couldn’t load your pantry'.replace('’', "'"))
    expect(screen.queryByText(/empty|Nothing in/)).not.toBeInTheDocument()
    expect(screen.getByTestId('pantry-count')).toBeEmptyDOMElement()
    failReads = 'no'
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(screen.getByRole('status')).toHaveTextContent('Loading your pantry')
    await ready()
  })

  it('an empty pantry offers to add food', async () => {
    rows = []
    renderPage()
    expect(await screen.findByText('Your pantry is empty!')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Add food' }))
    expect(await screen.findByRole('dialog', { name: 'Add to Pantry' })).toBeInTheDocument()
  })
})
