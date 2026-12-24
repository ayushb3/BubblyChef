/**
 * @jest-environment node
 *
 * `POST /api/ai/recipes/cook/confirm` \u2014 regression tests for two review
 * findings on the #524 rescue-bonus PR:
 *
 * 1. The `cook_confirm` award predates #524 and must stay unconditional on
 *    `recipe_id` \u2014 a client running stale JS that never sends `date` at all
 *    must still get it (only the new `rescue` bonus is allowed to depend on
 *    a usable client-local date).
 * 2. `cook_confirm`'s ref_key must stay keyed on the *server's* UTC date
 *    (its pre-#524 form), not the client-supplied one \u2014 otherwise a client
 *    could mint two awards for one cook by sending yesterday's date on one
 *    confirm and today's on the next.
 */

/** The account's stored ledger time zone (#550) - server-owned `app_metadata`. */
function userInZone(timeZone: string | null, setAt = '2026-01-01T00:00:00.000Z') {
  return {
    id: 'user-1',
    app_metadata: timeZone ? { ledger_tz: timeZone, ledger_tz_set_at: setAt } : {},
  }
}
const mockUser = userInZone('UTC')

const awardBubblesMock = jest.fn(async () => 10)
jest.mock('@/lib/bubbles', () => ({
  awardBubbles: awardBubblesMock,
  RESCUE_CAP_PER_COOK: 3,
}))

jest.mock('@/lib/response-helpers', () => ({
  requireAuth: jest.fn(),
  errorResponse: (message: string, status = 500) =>
    new Response(JSON.stringify({ error: message }), { status }),
  notFound: (entity = 'Resource') =>
    new Response(JSON.stringify({ error: `${entity} not found` }), { status: 404 }),
}))

const aiProxyJsonMock = jest.fn(
  async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
)
jest.mock('@/lib/api/ai-proxy', () => ({
  aiProxyJson: aiProxyJsonMock,
}))

import { requireAuth } from '@/lib/response-helpers'
import { POST } from '@/app/api/ai/recipes/cook/confirm/route'

const mockRequireAuth = requireAuth as jest.Mock

function makeSupabase(rows: Array<{ id: string; expiry_date: string | null }> = []) {
  return {
    from: () => ({
      select: () => ({
        eq: () => ({
          in: async () => ({ data: rows, error: null }),
        }),
      }),
    }),
  }
}

function makeRequest(body: Record<string, unknown>): Request {
  return new Request('http://localhost/api/ai/recipes/cook/confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('cook/confirm cook_confirm award (#524 review)', () => {
  afterEach(() => {
    jest.clearAllMocks()
    jest.useRealTimers()
  })

  it("still awards cook_confirm, keyed on the account's local date, when the client sends no date at all", async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-08-26T12:00:00.000Z'))
    mockRequireAuth.mockResolvedValue([makeSupabase(), mockUser])

    const res = await POST(makeRequest({ recipe_id: 'recipe-1', deductions: [] }))

    expect(res.status).toBe(200)
    expect(awardBubblesMock).toHaveBeenCalledWith(mockUser.id, 'cook_confirm', 'recipe-1:2026-08-26')
  })

  it('keys two confirms of the same recipe (client dates yesterday, then today) to the same ref_key', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-08-26T12:00:00.000Z'))
    mockRequireAuth.mockResolvedValue([makeSupabase(), mockUser])

    await POST(makeRequest({ recipe_id: 'recipe-1', deductions: [], date: '2026-08-25' }))
    await POST(makeRequest({ recipe_id: 'recipe-1', deductions: [], date: '2026-08-26' }))

    const cookConfirmCalls = (awardBubblesMock.mock.calls as unknown as Array<[string, string, string]>).filter(
      (call) => call[1] === 'cook_confirm',
    )
    expect(cookConfirmCalls).toHaveLength(2)
    expect(cookConfirmCalls[0][2]).toBe('recipe-1:2026-08-26')
    expect(cookConfirmCalls[1][2]).toBe('recipe-1:2026-08-26')
  })

  it("judges rescue eligibility, and keys the award, on the account's local day (#550), not the server's UTC day", async () => {
    // 18:00 at UTC-7 on 2026-09-23 is already 2026-09-24 01:00 UTC. The item
    // expires 2026-09-23: on the user's day it's the last day (0 left, a
    // rescue); on the server's day it would already be expired (no rescue).
    // The stored zone (not a client-sent date) puts the user on the 23rd, so
    // the rescue fires AND its ref_key uses that same accepted date as
    // cook_confirm, so all the keys agree.
    jest.useFakeTimers().setSystemTime(new Date('2026-09-24T01:00:00.000Z'))
    mockRequireAuth.mockResolvedValue([
      makeSupabase([{ id: 'item-1', expiry_date: '2026-09-23' }]),
      userInZone('America/Los_Angeles'),
    ])

    await POST(
      makeRequest({
        recipe_id: 'recipe-1',
        deductions: [{ pantry_item_id: 'item-1', deduct_qty: 1 }],
      }),
    )

    expect(awardBubblesMock).toHaveBeenCalledWith(mockUser.id, 'rescue', 'item-1:2026-09-23')
    expect(awardBubblesMock).toHaveBeenCalledWith(mockUser.id, 'cook_confirm', 'recipe-1:2026-09-23')
  })

  it('cannot mint two rescue awards for one deduction by replaying the confirm with a different client date (#570 review)', async () => {
    // validateClientDate tolerates ±1 day of skew, so a naive client-keyed
    // ref_key would let a retried/duplicated confirm of the *same* cook —
    // same recipe, same deducted item — mint a second rescue by sending
    // yesterday's date on one call and today's on the next.
    jest.useFakeTimers().setSystemTime(new Date('2026-08-26T12:00:00.000Z'))
    mockRequireAuth.mockResolvedValue([
      makeSupabase([{ id: 'item-1', expiry_date: '2026-08-27' }]),
      mockUser,
    ])

    await POST(
      makeRequest({
        recipe_id: 'recipe-1',
        deductions: [{ pantry_item_id: 'item-1', deduct_qty: 1 }],
        date: '2026-08-25',
      }),
    )
    await POST(
      makeRequest({
        recipe_id: 'recipe-1',
        deductions: [{ pantry_item_id: 'item-1', deduct_qty: 1 }],
        date: '2026-08-26',
      }),
    )

    const rescueCalls = (awardBubblesMock.mock.calls as unknown as Array<[string, string, string]>).filter(
      (call) => call[1] === 'rescue',
    )
    expect(rescueCalls).toHaveLength(2)
    expect(rescueCalls[0][2]).toBe('item-1:2026-08-26')
    expect(rescueCalls[1][2]).toBe('item-1:2026-08-26')
  })
})

/**
 * Issue #550 - `cook_confirm` and `rescue` are keyed on ONE exact local date
 * derived on the server from the account's stored zone and the server clock.
 * The body's `date` / `tz` are never a per-request key.
 */
describe('cook/confirm keys on one exact local date (#550)', () => {
  const LA = userInZone('America/Los_Angeles', '2026-09-20T00:00:00.000Z')

  afterEach(() => {
    jest.clearAllMocks()
    jest.useRealTimers()
  })

  function cookConfirmRefs(): string[] {
    return (awardBubblesMock.mock.calls as unknown as Array<[string, string, string]>)
      .filter((call) => call[1] === 'cook_confirm')
      .map((call) => call[2])
  }

  it('one recipe cooked at 23:50Z and 00:10Z on the same local day pays on one key', async () => {
    // 16:50 and 17:10 in Los Angeles: same local day, either side of UTC midnight.
    jest.useFakeTimers().setSystemTime(new Date('2026-09-23T23:50:00.000Z'))
    mockRequireAuth.mockResolvedValue([makeSupabase(), LA])
    await POST(makeRequest({ recipe_id: 'recipe-1', deductions: [] }))

    jest.setSystemTime(new Date('2026-09-24T00:10:00.000Z'))
    mockRequireAuth.mockResolvedValue([makeSupabase(), LA])
    await POST(makeRequest({ recipe_id: 'recipe-1', deductions: [] }))

    expect(cookConfirmRefs()).toEqual(['recipe-1:2026-09-23', 'recipe-1:2026-09-23'])
  })

  it('the same recipe on two different local days pays on two keys', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-09-24T06:30:00.000Z')) // 23:30 on the 23rd
    mockRequireAuth.mockResolvedValue([makeSupabase(), LA])
    await POST(makeRequest({ recipe_id: 'recipe-1', deductions: [] }))

    jest.setSystemTime(new Date('2026-09-24T07:30:00.000Z')) // 00:30 on the 24th
    mockRequireAuth.mockResolvedValue([makeSupabase(), LA])
    await POST(makeRequest({ recipe_id: 'recipe-1', deductions: [] }))

    expect(cookConfirmRefs()).toEqual(['recipe-1:2026-09-23', 'recipe-1:2026-09-24'])
  })

  it("sending yesterday's date after today's does not open a second key", async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-09-24T01:00:00.000Z'))
    mockRequireAuth.mockResolvedValue([makeSupabase(), LA])

    await POST(makeRequest({ recipe_id: 'recipe-1', deductions: [], date: '2026-09-23' }))
    await POST(makeRequest({ recipe_id: 'recipe-1', deductions: [], date: '2026-09-22' }))
    await POST(makeRequest({ recipe_id: 'recipe-1', deductions: [], date: '2026-09-24' }))

    expect(new Set(cookConfirmRefs())).toEqual(new Set(['recipe-1:2026-09-23']))
  })

  it('a spoofed zone in the body cannot move the key a day forward', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-09-24T01:00:00.000Z'))
    mockRequireAuth.mockResolvedValue([makeSupabase(), LA])

    await POST(
      makeRequest({
        recipe_id: 'recipe-1',
        deductions: [],
        tz: 'Pacific/Kiritimati',
        date: '2026-09-24',
        tz_offset_minutes: 840,
      }),
    )

    expect(cookConfirmRefs()).toEqual(['recipe-1:2026-09-23'])
  })

  it('with no known zone it still deducts, and awards nothing on a date the client chose', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-09-24T01:00:00.000Z'))
    mockRequireAuth.mockResolvedValue([
      makeSupabase([{ id: 'item-1', expiry_date: '2026-09-24' }]),
      userInZone(null),
    ])

    const res = await POST(
      makeRequest({
        recipe_id: 'recipe-1',
        deductions: [{ pantry_item_id: 'item-1', deduct_qty: 1 }],
        date: '2026-09-24',
      }),
    )

    expect(res.status).toBe(200)
    expect(aiProxyJsonMock).toHaveBeenCalledTimes(1)
    expect(awardBubblesMock).not.toHaveBeenCalled()
  })
})

/**
 * Refused rows earn no rescue (#671). The microservice lists rows it refused to
 * deduct in `deductions_skipped`; they never left the pantry, so they haven't
 * been rescued from anything. The meal proxy already excludes them.
 */
describe('cook/confirm excludes refused rows from the rescue bonus (#671)', () => {
  const twoExpiring = [
    { id: 'item-1', expiry_date: '2026-08-27' },
    { id: 'item-2', expiry_date: '2026-08-27' },
  ]
  const twoDeductions = [
    { pantry_item_id: 'item-1', deduct_qty: 1 },
    { pantry_item_id: 'item-2', deduct_qty: 1 },
  ]

  function rescueRefs(): string[] {
    return (awardBubblesMock.mock.calls as unknown as Array<[string, string, string]>)
      .filter((call) => call[1] === 'rescue')
      .map((call) => call[2])
  }

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-08-26T12:00:00.000Z'))
    mockRequireAuth.mockResolvedValue([makeSupabase(twoExpiring), mockUser])
  })

  afterEach(() => {
    jest.clearAllMocks()
    jest.useRealTimers()
  })

  it('awards a rescue only for the row the server did not refuse', async () => {
    aiProxyJsonMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, deductions_skipped: ['item-1'] }), {
        status: 200,
      }),
    )

    await POST(
      makeRequest({ recipe_id: 'recipe-1', deductions: twoDeductions, date: '2026-08-26' }),
    )

    expect(rescueRefs()).toEqual(['item-2:2026-08-26'])
  })

  it('a body with no deductions_skipped awards a rescue for every expiring row (guard)', async () => {
    await POST(
      makeRequest({ recipe_id: 'recipe-1', deductions: twoDeductions, date: '2026-08-26' }),
    )

    expect(rescueRefs().sort()).toEqual(['item-1:2026-08-26', 'item-2:2026-08-26'])
  })

  it('a non-JSON upstream body does not break the award or the response', async () => {
    aiProxyJsonMock.mockResolvedValueOnce(new Response('not json', { status: 200 }))

    const res = await POST(
      makeRequest({ recipe_id: 'recipe-1', deductions: twoDeductions, date: '2026-08-26' }),
    )

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('not json')
    expect(rescueRefs()).toHaveLength(2)
  })

  it('forwards the upstream body byte-identical, still readable by the caller', async () => {
    const upstream = JSON.stringify({ success: true, deductions_skipped: ['item-1'], extra: [1, 2] })
    aiProxyJsonMock.mockResolvedValueOnce(new Response(upstream, { status: 200 }))

    const res = await POST(
      makeRequest({ recipe_id: 'recipe-1', deductions: twoDeductions, date: '2026-08-26' }),
    )

    expect(await res.text()).toBe(upstream)
  })
})

describe('cook/confirm awards on a repeated confirm (#966)', () => {
  afterEach(() => {
    jest.clearAllMocks()
    jest.useRealTimers()
  })

  it('a retry the next day, from a rebuilt sheet, asks for exactly the first awards', async () => {
    // What the AI service answers for one cook_ref, however often it is asked. The
    // cook was at 22:30 in Los Angeles, already the next day in UTC.
    aiProxyJsonMock.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            success: true,
            deductions_skipped: ['item-9'],
            cooked_at: '2026-09-24T05:30:00+00:00',
            deducted: [
              { pantry_item_id: 'item-1', expiry_date: '2026-09-24' },
              { pantry_item_id: 'item-2', expiry_date: null },
            ],
          }),
          { status: 200 },
        ),
    )
    const la = userInZone('America/Los_Angeles')
    const firstBody = {
      recipe_id: 'recipe-1',
      cook_ref: 'cook-1',
      deductions: [{ pantry_item_id: 'item-1', deduct_qty: 1 }],
    }

    jest.useFakeTimers().setSystemTime(new Date('2026-09-24T05:30:01.000Z'))
    mockRequireAuth.mockResolvedValue([makeSupabase([{ id: 'item-1', expiry_date: '2026-09-24' }]), la])
    await POST(makeRequest(firstBody))
    const first = awardBubblesMock.mock.calls.map((call) => call as unknown[])
    awardBubblesMock.mockClear()

    // Next morning: item-1 is gone from the pantry, another expiring row is matched.
    jest.setSystemTime(new Date('2026-09-24T16:00:00.000Z'))
    mockRequireAuth.mockResolvedValue([makeSupabase([{ id: 'item-3', expiry_date: '2026-09-24' }]), la])
    await POST(makeRequest({ ...firstBody, deductions: [{ pantry_item_id: 'item-3', deduct_qty: 1 }] }))

    expect(first).toEqual([
      ['user-1', 'cook_confirm', 'recipe-1:2026-09-23'],
      ['user-1', 'rescue', 'item-1:2026-09-23'],
    ])
    expect(awardBubblesMock.mock.calls).toEqual(first)
  })
})
