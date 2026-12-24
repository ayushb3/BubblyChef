/**
 * What the `/pantry` addresses do. It is a page again (issue #952); the old
 * `?add=` addresses still go to the kitchen home, which owns the add sheet (#750).
 * `/pantry/use-soon` was retired by the Kitchen Answers PRD (2026-12-01).
 */
import type { ReactElement } from 'react'
import PantryRoute from '@/app/pantry/page'
import PantryPage from '@/components/pantry/PantryPage'
import { pantryHref } from '@/lib/kitchen/places'

const redirectMock = jest.fn((url: string) => {
  // Next's `redirect` throws to stop rendering; mirror that.
  throw new Error(`NEXT_REDIRECT ${url}`)
})
jest.mock('next/navigation', () => ({
  redirect: (url: string) => redirectMock(url),
}))

let mockUser: unknown = null
jest.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: mockUser } }) } }),
}))

type SearchParams = Record<string, string | string[] | undefined>
const open = (params: SearchParams = {}) =>
  PantryRoute({ searchParams: Promise.resolve(params) }) as Promise<ReactElement<Record<string, unknown>>>

beforeEach(() => {
  redirectMock.mockClear()
  mockUser = null
})

describe('/pantry', () => {
  it('is a page, unfiltered, with no redirect', async () => {
    const el = await open()
    expect(redirectMock).not.toHaveBeenCalled()
    expect(el.type).toBe(PantryPage)
    expect(el.props.initialExpiry).toEqual([])
  })

  it('/pantry?expiry=expired starts filtered, and a different filter is a fresh page', async () => {
    const el = await open({ expiry: 'expired' })
    expect(el.props.initialExpiry).toEqual(['expired'])
    expect(el.key).not.toBe((await open()).key)
    expect((await open({ expiry: 'expiring,expired' })).props.initialExpiry).toEqual(['expiring', 'expired'])
  })

  it('drops an expiry it does not know', async () => {
    expect((await open({ expiry: 'nonsense' })).props.initialExpiry).toEqual([])
    expect((await open({ expiry: ['expired', 'expiring'] })).props.initialExpiry).toEqual([])
  })

  it.each(['scan', 'type'])('/pantry?add=%s still opens the add sheet on that tab, on home', async (tab) => {
    await expect(open({ add: tab })).rejects.toThrow(/NEXT_REDIRECT/)
    expect(redirectMock).toHaveBeenCalledWith(`/?add=${tab}`)
  })

  it('ignores an unknown add value', async () => {
    expect((await open({ add: 'nonsense' })).type).toBe(PantryPage)
  })

  it('draws the place icons in the kitchen theme the user picked', async () => {
    mockUser = { user_metadata: { kitchen_theme: 'night_kitchen' } }
    expect((await open()).props.kitchenTheme).toBe('night_kitchen')
  })
})

describe('pantryHref', () => {
  it('builds the page address, with its filter when there is one', () => {
    expect(pantryHref()).toBe('/pantry')
    expect(pantryHref({ expiry: ['expired'] })).toBe('/pantry?expiry=expired')
    expect(pantryHref({ expiry: ['expiring', 'expired'] })).toBe('/pantry?expiry=expiring,expired')
  })
})
