import { NextResponse } from 'next/server'
import { aiProxyJson } from '@/lib/api/ai-proxy'
import { requireAuth } from '@/lib/response-helpers'
import { localDateInZone, resolveLedgerDate } from '@/lib/ledger-date'
import { cookAwardRefs, readExpiryByItemId, rescueCandidates, awardCookBubbles } from '@/lib/cook-awards'

export async function POST(request: Request) {
  const auth = await requireAuth()
  if (auth instanceof NextResponse) return auth
  const [supabase, user] = auth

  const body = await request.json()

  // The ONE accepted local date (#550): the server's clock in the account's
  // stored time zone. It keys `cook_confirm` and `rescue` alike, so one recipe
  // pays at most once per local day (no double pay across UTC midnight) and a
  // date or UTC offset the client sends can't open a second key. `body.tz` can
  // only propose a zone the first time, or move it after the cooldown.
  // Resolved BEFORE the (slow) AI call so a cook that straddles midnight is
  // judged on the day it was confirmed.
  //
  // `null` means no trustworthy local date (no stored zone and none sent, e.g.
  // a stale tab): the deduction still goes ahead, but NO date-keyed award is
  // minted on a date the client chose. Never-block contract, see
  // bubbles-award-call-sites.test.ts.
  const ledger = await resolveLedgerDate(user, body?.tz)

  const deductions = Array.isArray(body.deductions) ? body.deductions : []
  const pantryItemIds: string[] = deductions
    .map((d: { pantry_item_id?: unknown }) => d?.pantry_item_id)
    .filter((id: unknown): id is string => typeof id === 'string')

  // Read expiry_date up front, before forwarding — the pantry row may well
  // be gone by the time the microservice's own deduction finishes, and the
  // rescue award needs "was this expiring soon at cook time", not whatever
  // is left afterward.
  const expiryByItemId = await readExpiryByItemId(supabase, user.id, pantryItemIds)

  const response = await aiProxyJson('/v1/recipes/cook/confirm', body)

  if (response.status >= 200 && response.status < 300 && ledger) {
    // Read a clone: the caller (confirmCook) parses the very body we return untouched.
    const data = (await response.clone().json().catch(() => null)) as {
      deductions_skipped?: unknown
      cooked_at?: unknown
      deducted?: unknown
    } | null

    // A confirm sent with a `cook_ref` (#966) comes back with the instant the cook was
    // first saved and the rows it used, the same on every retry. Awarding on those
    // means a retry the next day, or from a sheet rebuilt after the pantry changed,
    // lands on the first try's keys. Same rule as a meal cook's `cooked_at` (#550).
    const cookedAt = typeof data?.cooked_at === 'string' ? new Date(data.cooked_at) : null
    const ledgerDate =
      cookedAt && !Number.isNaN(cookedAt.getTime())
        ? localDateInZone(cookedAt, ledger.timeZone)
        : ledger.date

    // `cook_confirm` and `rescue` share the one accepted local date (#550).
    // A client can no longer mint a second `cook_confirm` for one cook by
    // sending a different date or offset: the date is not theirs to send.
    const refs = cookAwardRefs({ kind: 'recipe', recipeId: body.recipe_id ?? null }, ledgerDate)

    // Rescue bonus (#524): only after the microservice confirms the cook
    // (2xx), one per expiring-soon deducted item, deduplicated and capped.
    // Both the eligibility judgement (was this item expiring soon at cook
    // time) and the idempotency ref_key use that same accepted local date, so
    // a retried confirm lands on the same key and a user near local midnight
    // isn't misclassified by the server's UTC clock.
    //
    // Rows the confirm itself refused to deduct (`deductions_skipped`, #671)
    // never left the pantry, so they haven't been rescued from anything —
    // same exclusion as the meal proxy.
    const skipped = Array.isArray(data?.deductions_skipped)
      ? data.deductions_skipped.filter((id): id is string => typeof id === 'string')
      : []

    const deducted = Array.isArray(data?.deducted)
      ? (data.deducted as Array<{ pantry_item_id: string; expiry_date: string | null }>)
      : null
    const rescueIds = deducted
      ? rescueCandidates(
          deducted.map((row) => row.pantry_item_id),
          new Map(deducted.map((row) => [row.pantry_item_id, row.expiry_date])),
          ledgerDate,
        )
      : rescueCandidates(pantryItemIds, expiryByItemId, ledgerDate, skipped)

    await awardCookBubbles(user.id, refs, rescueIds)
  }

  return response
}
