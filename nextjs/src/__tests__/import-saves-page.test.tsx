import { StrictMode } from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { File as NodeFile } from 'node:buffer'
import { TextDecoder as NodeTextDecoder } from 'node:util'
import ImportSavesPage from '@/app/recipes/import-saves/page'
import RecipeImportModal from '@/components/recipes/RecipeImportModal'
import * as api from '@/lib/api/recipes'
import { track } from '@/lib/analytics/track'
import { exportJson, id } from '../../tests/helpers/saves-fixtures'

// jsdom has neither TextDecoder nor File.arrayBuffer; node's stand in.
Object.assign(global, { TextDecoder: NodeTextDecoder })

jest.mock('@/lib/analytics/track', () => ({ track: jest.fn() }))
jest.mock('@/lib/api/recipes', () => ({
  ...jest.requireActual('@/lib/api/recipes'),
  fetchAllRecipes: jest.fn(),
  fetchImportPreviews: jest.fn(),
  importRecipeFromLink: jest.fn(),
  saveImportedRecipe: jest.fn(),
}))

const library = jest.mocked(api.fetchAllRecipes)
const previews = jest.mocked(api.fetchImportPreviews)
const importLink = jest.mocked(api.importRecipeFromLink)
const save = jest.mocked(api.saveImportedRecipe)

beforeEach(() => {
  jest.clearAllMocks()
  library.mockResolvedValue([])
  previews.mockImplementation(async (ids) =>
    ids.map((video_id) => ({ video_id, caption: `Caption ${video_id.slice(-3)}`, author: 'made_up' })),
  )
  importLink.mockResolvedValue({ title: 'Soup', source_platform: 'tiktok' })
  save.mockImplementation(async (_r, url) => ({ status: 'saved', id: url.slice(-3) }))
})

function open() {
  const client = new QueryClient()
  return render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <ImportSavesPage />
      </QueryClientProvider>
    </StrictMode>,
  )
}

function choose(text: string, name = 'user_data_tiktok.json') {
  const input = screen.getByTestId('export-file')
  Object.defineProperty(input, 'files', { configurable: true, value: [new NodeFile([text], name)] })
  fireEvent.change(input)
}

const boxes = () => screen.getAllByRole('checkbox') as HTMLInputElement[]
const box = (n: number) => screen.getByRole('checkbox', { name: new RegExp(`Caption ${String(n).padStart(3, '0')}`) })
const importKey = () => screen.getByRole('button', { name: /^Import \d+ recipes?$/ })
const ready = () => waitFor(() => expect(importKey()).toBeEnabled())

it('is linked from the import sheet', () => {
  render(<RecipeImportModal onImported={jest.fn()} onClose={jest.fn()} />)
  expect(screen.getByRole('link', { name: 'Import them from your TikTok data' })).toHaveAttribute(
    'href',
    '/recipes/import-saves',
  )
})

it('explains how to get the file and says it stays on the device', () => {
  open()
  expect(screen.getByText(/Download your data/)).toBeInTheDocument()
  expect(screen.getByText(/never uploaded/)).toBeInTheDocument()
})

it('lists 10 newest first with a TikTok link, and imports nothing on its own', async () => {
  open()
  choose(exportJson(12))
  await screen.findByRole('checkbox', { name: /Caption 012/ })
  expect(boxes()).toHaveLength(10)
  expect(screen.getAllByTestId('save-row')[0]).toHaveTextContent('Caption 012')
  expect(screen.getAllByRole('link', { name: 'Open in TikTok' })[0]).toHaveAttribute(
    'href',
    `https://www.tiktok.com/@/video/${id(12)}`,
  )
  fireEvent.click(box(12))
  await ready()
  expect(importLink).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
  expect(await screen.findByRole('checkbox', { name: /Caption 001/ })).toBeInTheDocument()
  expect(previews.mock.calls.every(([ids]) => ids.length <= 10)).toBe(true)
})

it('caps a run at 10 picks', async () => {
  open()
  choose(exportJson(11))
  await screen.findByRole('checkbox', { name: /Caption 011/ })
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }))
  await screen.findByRole('checkbox', { name: /Caption 001/ })
  boxes().slice(0, 10).forEach((b) => fireEvent.click(b))
  expect(box(1)).toBeDisabled()
  expect(importKey()).toHaveTextContent('Import 10 recipes')
  fireEvent.click(box(11))
  expect(box(1)).toBeEnabled()
})

it('marks videos already in the library and does not let them be picked', async () => {
  library.mockResolvedValue([
    { source_url: `https://www.tiktok.com/@chef/video/${id(2)}` } as never,
  ])
  open()
  choose(exportJson(2))
  await waitFor(() => expect(box(2)).toBeDisabled())
  expect(screen.getByText('Already saved')).toBeInTheDocument()
  expect(box(1)).toBeEnabled()
})

it('still lists and picks when captions and the library fail', async () => {
  library.mockRejectedValue(new Error('down'))
  previews.mockRejectedValue(new Error('down'))
  open()
  choose(exportJson(1))
  const only = await screen.findByRole('checkbox', { name: /Video saved/ })
  fireEvent.click(only)
  await ready()
  expect(screen.getByRole('link', { name: 'Open in TikTok' })).toBeInTheDocument()
  expect(await screen.findByText(/couldn't check your recipes/)).toBeInTheDocument()
})

it('runs once on a double tap, then links the saved recipes', async () => {
  open()
  choose(exportJson(2))
  await screen.findByRole('checkbox', { name: /Caption 002/ })
  fireEvent.click(box(1))
  fireEvent.click(box(2))
  await ready()
  const key = importKey()
  act(() => {
    fireEvent.click(key)
    fireEvent.click(key)
  })
  expect(await screen.findByRole('heading', { name: '2 saved' })).toBeInTheDocument()
  expect(importLink).toHaveBeenCalledTimes(2)
  expect(save.mock.calls.map(([, url]) => url)).toEqual([
    `https://www.tiktok.com/@/video/${id(2)}`,
    `https://www.tiktok.com/@/video/${id(1)}`,
  ])
  expect(screen.getAllByRole('link', { name: 'Soup' })[0]).toHaveAttribute('href', '/recipes/002?saved=new')
  expect(screen.getByRole('link', { name: 'Go to Saved' })).toBeInTheDocument()
  expect(box(2)).toBeDisabled()
  expect(track).toHaveBeenCalledWith('recipe_imported', {
    entry: 'saves',
    source_platform: 'tiktok',
    already_saved: false,
  })
})

it('Stop and leaving the page both start no further video', async () => {
  let finish: (() => void) | undefined
  importLink.mockImplementation(
    () => new Promise((resolve) => (finish = () => resolve({ title: 'Soup' }))),
  )
  for (const way of ['stop', 'leave'] as const) {
    importLink.mockClear()
    const view = open()
    choose(exportJson(3))
    await screen.findByRole('checkbox', { name: /Caption 003/ })
    boxes().forEach((b) => fireEvent.click(b))
    await ready()
    fireEvent.click(importKey())
    expect(screen.getByText(/Keep this page open/)).toBeInTheDocument()
    if (way === 'stop') fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    else view.unmount()
    await act(async () => finish?.())
    await waitFor(() => expect(save).toHaveBeenCalled())
    expect(importLink).toHaveBeenCalledTimes(1)
    if (way === 'stop') {
      expect(await screen.findByText(/The rest were not imported/)).toBeInTheDocument()
      expect(box(1)).toBeEnabled()
      expect(box(1)).not.toBeChecked()
      view.unmount()
    }
    save.mockClear()
  }
})

it('says what to do with a wrong file', async () => {
  open()
  choose('<html></html>', 'export.html')
  expect(await screen.findByRole('alert')).toHaveTextContent('pick JSON')
})

it('starts no run while another file is still being read', async () => {
  open()
  choose(exportJson(2))
  await screen.findByRole('checkbox', { name: /Caption 002/ })
  fireEvent.click(box(1))
  await ready()

  let finishRead = () => {}
  const gate = new Promise<void>((resolve) => (finishRead = resolve))
  const slow = new NodeFile([exportJson(3)], 'user_data_tiktok.json')
  const bytes = await slow.arrayBuffer()
  slow.arrayBuffer = () => gate.then(() => bytes)
  const input = screen.getByTestId('export-file')
  Object.defineProperty(input, 'files', { configurable: true, value: [slow] })
  const key = importKey()
  act(() => {
    // Same batch: the tap lands before the key has re-rendered as disabled.
    fireEvent.change(input)
    fireEvent.click(key)
  })
  expect(importKey()).toBeDisabled()
  expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument()
  expect(importLink).not.toHaveBeenCalled()

  await act(async () => finishRead())
  expect(await screen.findByRole('checkbox', { name: /Caption 003/ })).toBeInTheDocument()
  expect(importLink).not.toHaveBeenCalled()
})

it('says captions are on the way, without adding to the row name', async () => {
  let arrive = () => {}
  previews.mockImplementation(
    (ids) =>
      new Promise((resolve) => (arrive = () => resolve(ids.map((video_id) => ({ video_id, caption: 'Stew', author: null }))))),
  )
  open()
  choose(exportJson(2))
  const notes = await screen.findAllByText('Getting captions…')
  expect(notes).toHaveLength(2)
  notes.forEach((n) => expect(n).toHaveAttribute('aria-hidden', 'true'))
  expect(boxes()[0]).toBeEnabled()
  expect(boxes()[0]).not.toHaveAccessibleName(/Getting captions/)
  await act(async () => arrive())
  await waitFor(() => expect(screen.queryByText('Getting captions…')).not.toBeInTheDocument())
})
