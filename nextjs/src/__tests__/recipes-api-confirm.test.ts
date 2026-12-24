/**
 * Issue #621 — `confirmCook` returns the server's response (including
 * `deductions_skipped`) instead of discarding it, and never throws on a 2xx
 * with an unreadable body.
 */

import { confirmCook, CookInProgressError } from '@/lib/api/recipes'

const fetchMock = jest.fn()

beforeEach(() => {
  global.fetch = fetchMock as unknown as typeof fetch
})

afterEach(() => {
  jest.clearAllMocks()
})

const deductions = [{ pantry_item_id: 'p-butter', deduct_qty: 1, base_unit: 'count' }]

describe('confirmCook', () => {
  it('resolves to the body, including deductions_skipped', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        deductions_applied: 1,
        deductions_requested: 2,
        deductions_skipped: ['p-butter'],
      }),
    })
    await expect(confirmCook('r1', deductions, 'cook-1')).resolves.toEqual({
      success: true,
      deductions_applied: 1,
      deductions_requested: 2,
      deductions_skipped: ['p-butter'],
      already_confirmed: false,
    })
  })

  it('a 200 with a non-JSON body resolves deductions_skipped: [] and does not throw', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError('Unexpected token')
      },
    })
    const res = await confirmCook('r1', deductions, 'cook-1')
    expect(res.deductions_skipped).toEqual([])
  })

  it('coerces a malformed deductions_skipped to a string array', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ deductions_skipped: 'nope' }),
    })
    expect((await confirmCook('r1', deductions, 'cook-1')).deductions_skipped).toEqual([])

    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ deductions_skipped: ['a', 3, null, 'b'] }),
    })
    expect((await confirmCook('r1', deductions, 'cook-1')).deductions_skipped).toEqual(['a', 'b'])
  })

  it('a 500 still throws', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ error: 'boom' }),
    })
    await expect(confirmCook('r1', deductions, 'cook-1')).rejects.toThrow('boom')
  })

  it('a 409 for a cook still being saved is told apart from every other failure (#966)', async () => {
    // What the proxy forwards: the AI service's `detail` object, under `error`.
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({
        error: { error_kind: 'confirm_in_progress', message: 'This cook is still being saved.' },
      }),
    })
    await expect(confirmCook('r1', deductions, 'cook-1')).rejects.toBeInstanceOf(CookInProgressError)
  })
})
