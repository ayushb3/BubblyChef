import { createHash } from 'crypto'
import { NextResponse } from 'next/server'
import { requireAuth, errorResponse } from '@/lib/response-helpers'
import { enrichPantryItem } from '@/lib/pantry-helpers'
import { estimateExpiry, estimateCategory, normalizeBaseUnit } from '@/lib/api/ai-proxy'
import { awardBubbles } from '@/lib/bubbles'
import { milkKind } from '@/lib/milk'
import {
  insertOnce,
  readAddOperation,
  readEarlierAdds,
  type AddOperation,
  type EarlierAdds,
} from '@/lib/pantry-add-once'
import type { PantryItemRow } from '@/lib/pantry-helpers'

interface BulkItemInput {
  name: string
  quantity?: number
  unit?: string
  category?: string
  storage_location?: string
  expiry_date?: string | null
  source?: 'scan' | 'manual'
  estimated_expiry?: boolean
  /**
   * Shelf-stable item (first-run staples, #853): store no expiry at all instead of
   * estimating one. Only honoured when the client sent no date of its own.
   */
  no_expiry?: boolean
  /** This line's name within `operation_id` (#966). */
  item_ref?: string
}

export async function POST(request: Request) {
  const result = await requireAuth()
  if (result instanceof NextResponse) return result
  const [supabase, user] = result

  const body = await request.json()
  const items: BulkItemInput[] = body.items

  if (!Array.isArray(items) || items.length === 0) {
    return errorResponse('items must be a non-empty array', 400)
  }

  // A client that names the attempt gets each line added once, however often it
  // retries (#966). One that doesn't adds on every request, as always.
  let operation: AddOperation | null
  try {
    operation = readAddOperation(user.id, body.operation_id, items)
  } catch (err) {
    return errorResponse((err as Error).message, 400)
  }
  let earlier: EarlierAdds = { rowIds: new Set(), scanAwardRef: null }
  if (operation) {
    try {
      earlier = await readEarlierAdds(supabase, operation)
    } catch (err) {
      return errorResponse((err as Error).message)
    }
  }
  const newItems = items
    .map((item, i) => ({ item, id: operation?.rowIds[i] }))
    .filter(({ id }) => id === undefined || !earlier.rowIds.has(id))

  // Fill in category and expiry for items the user left at defaults (#177, #158).
  // Also derive base units at write time (#224).
  // All three come from the AI service's Python catalog/heuristic (single source of
  // truth); category/base-unit failures fall back to 'other'/null, and an expiry
  // failure falls back to a local deterministic estimate (#705). None block the add.
  const rows = await Promise.all(
    newItems.map(async ({ item, id }) => {
      const category =
        item.category && item.category !== 'other'
          ? item.category
          : (await estimateCategory(item.name)) || item.category || 'other'

      // With no location from the client, a milk goes in the fridge (#956).
      const location = item.storage_location || (milkKind(item.name) ? 'fridge' : undefined)

      const skipEstimate = item.no_expiry === true && !item.expiry_date
      const expiry = skipEstimate
        ? null
        : item.expiry_date ||
          (await estimateExpiry({
            name: item.name,
            category,
            location,
          }))

      const qty = item.quantity ?? 1.0
      const unit = item.unit || 'item'
      const { quantity_base, unit_base } = await normalizeBaseUnit({
        name: item.name,
        quantity: qty,
        unit,
        category,
      })

      return {
        ...(id ? { id } : {}),
        user_id: user.id,
        name: item.name,
        name_normalized: item.name.toLowerCase().trim(),
        category,
        location: location || 'pantry',
        quantity: qty,
        unit,
        expiry_date: expiry || null,
        // #363/#398/#439: same precedence as the single-item POST route —
        // when the client didn't supply a date, this route guessed one, so
        // the flag is always true regardless of what the client sent (a
        // blank-date row from the Type tab defaults its flag to `false`,
        // which must not override a real guess). The client's flag is only
        // honoured when the client actually supplied a date: true means
        // catalog auto-fill, false means the user typed it themselves.
        estimated_expiry: item.expiry_date ? Boolean(item.estimated_expiry) : Boolean(expiry),
        slot_index: null,
        quantity_base: quantity_base ?? null,
        unit_base: unit_base ?? null,
      }
    }),
  )

  // scan_confirm's ref_key must not come from client input — a hand-rolled
  // POST could otherwise supply a fresh id on every call and farm the award
  // indefinitely. Instead it's derived entirely from server-known state: the
  // server's UTC date plus the (sorted, lowercased, trimmed) set of item
  // names being confirmed, hashed to stay well under the 200-char ref_key
  // limit (see the CHECK constraint in
  // supabase/migrations/00011_gamification_bubbles_ledger.sql). That makes
  // confirming the same set of items on the same day earn the award once —
  // re-POSTing the identical payload (a real network retry, or a replay
  // attempt) earns nothing, and it doesn't require trusting anything the
  // client sent. A retry of a named attempt (#966) reuses the key its first
  // attempt stored, since by now the day or the set of items may differ.
  let scanAwardRef = earlier.scanAwardRef
  if (!scanAwardRef && items.some((item) => item.source === 'scan')) {
    const utcDate = new Date().toISOString().slice(0, 10)
    const nameSet = items
      .map((item) => item.name.toLowerCase().trim())
      .sort()
      .join(',')
    const digest = createHash('sha256').update(nameSet).digest('hex')
    scanAwardRef = `${utcDate}:${digest}`
  }

  let insertedRows: PantryItemRow[]
  if (operation) {
    try {
      insertedRows = await insertOnce(
        supabase,
        operation,
        rows as Array<(typeof rows)[number] & { id: string }>,
        scanAwardRef,
      )
    } catch (err) {
      return errorResponse((err as Error).message)
    }
  } else {
    const { data, error } = await supabase
      .from('pantry_items')
      .insert(rows)
      .select()

    if (error) return errorResponse(error.message)
    insertedRows = data as PantryItemRow[]
  }

  // Each award's key pays once, so a retry asks again for the whole attempt: the
  // first one may have stopped before it got this far.
  const awardIds = operation?.rowIds ?? insertedRows.map((row) => row.id)
  await Promise.all(awardIds.map((id) => awardBubbles(user.id, 'pantry_add', id)))
  if (scanAwardRef) await awardBubbles(user.id, 'scan_confirm', scanAwardRef)

  const enriched = insertedRows.map(enrichPantryItem)
  return NextResponse.json(
    {
      items: enriched,
      count: enriched.length,
      ...(operation ? { already_added: items.length - enriched.length } : {}),
    },
    { status: 201 },
  )
}
