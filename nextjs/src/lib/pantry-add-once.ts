/**
 * Add a batch of pantry items exactly once (issue #966).
 *
 * When the reply to an add is lost, the app shows an error and the user tries
 * again with the same items. The client names the attempt (`operation_id`, the
 * same on every retry) and each line in it (`item_ref`), and this turns the two
 * into the pantry row's own id:
 *
 *  - a line whose row is still in the pantry hits the primary key and is left alone;
 *  - a line that went in and has since been used up, tossed or deleted has no row
 *    to hit, so every added line is also noted in `ingestion_logs` under the same id;
 *  - stopped between the two, a row already used or tossed is known by its
 *    `pantry_events` entry;
 *  - a line that never went in (the crash came first, or it was still "to check")
 *    is added now.
 *
 * The two reads are a second line of defence behind the primary key, so one that fails
 * never stops an add: it counts as "nothing known". All that costs is that a line
 * already used up or deleted could come back on a retry sent while it can't be read.
 *
 * The user's id is part of the hash, so an id seen or guessed from someone else
 * leads nowhere, and RLS still applies to every read and write here.
 */
import { createHash } from 'crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { PantryItemRow } from '@/lib/pantry-helpers'

const NAMESPACE = '0d9a3b52-6c1e-4f0b-8f56-2b7c1f7a9e66'
const INTENT = 'pantry_add'
const MAX_REF_LENGTH = 300
/** Keeps an `in (...)` filter well inside the length a URL can be. */
const IDS_PER_READ = 100

/** RFC 4122 v5 (SHA-1) id for a list of strings. */
function deterministicId(...parts: string[]): string {
  const hash = createHash('sha1')
    .update(Buffer.from(NAMESPACE.replaceAll('-', ''), 'hex'))
    .update(JSON.stringify(parts))
    .digest()
    .subarray(0, 16)
  hash[6] = (hash[6] & 0x0f) | 0x50
  hash[8] = (hash[8] & 0x3f) | 0x80
  const hex = hash.toString('hex')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

export interface AddOperation {
  userId: string
  operationId: string
  /** The row id of each requested item, in request order. */
  rowIds: string[]
}

function isRef(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_REF_LENGTH
}

/**
 * The operation a request names; `null` when it names none (an older client, whose
 * every request adds). Throws a `TypeError` when it names one incompletely.
 */
export function readAddOperation(
  userId: string,
  operationId: unknown,
  items: ReadonlyArray<{ item_ref?: unknown }>,
): AddOperation | null {
  if (operationId === undefined || operationId === null) return null
  const refs = items.map((item) => item.item_ref)
  if (!isRef(operationId) || !refs.every(isRef) || new Set(refs).size !== refs.length) {
    throw new TypeError('operation_id needs a different item_ref on every item')
  }
  return {
    userId,
    operationId: deterministicId(userId, INTENT, operationId),
    rowIds: refs.map((ref) => deterministicId(userId, INTENT, operationId, ref)),
  }
}

export interface EarlierAdds {
  rowIds: Set<string>
  /** The `scan_confirm` award key the first attempt used, so a retry earns no second one. */
  scanAwardRef: string | null
}

/** What earlier attempts at this operation are known to have added; nothing if that can't be read. */
export async function readEarlierAdds(
  supabase: SupabaseClient,
  op: AddOperation,
): Promise<EarlierAdds> {
  const { data, error } = await supabase
    .from('ingestion_logs')
    .select('id, input_payload')
    .eq('user_id', op.userId)
    .eq('request_id', op.operationId)
  if (error) console.error('[pantry/bulk] could not read earlier adds: %s', error.message)
  const notes = (data ?? []) as Array<{ id: string; input_payload: { scan_award_ref?: string | null } }>
  return {
    rowIds: new Set(notes.map((note) => note.id)),
    scanAwardRef: notes.find((note) => note.input_payload?.scan_award_ref)?.input_payload.scan_award_ref ?? null,
  }
}

/** Which of `rowIds` are known to be used up or tossed, so must not come back. */
async function readResolved(
  supabase: SupabaseClient,
  userId: string,
  rowIds: string[],
): Promise<Set<string>> {
  const resolved = new Set<string>()
  for (let at = 0; at < rowIds.length; at += IDS_PER_READ) {
    const { data, error } = await supabase
      .from('pantry_events')
      .select('pantry_item_id')
      .eq('user_id', userId)
      .in('pantry_item_id', rowIds.slice(at, at + IDS_PER_READ))
    if (error) console.error('[pantry/bulk] could not read used-up items: %s', error.message)
    for (const event of (data ?? []) as Array<{ pantry_item_id: string }>) resolved.add(event.pantry_item_id)
  }
  return resolved
}

/**
 * Insert `rows` (each with an id from `op`), skipping any that are already in, then
 * note them all as added. Returns the rows this call inserted.
 */
export async function insertOnce<Row extends { id: string; name: string }>(
  supabase: SupabaseClient,
  op: AddOperation,
  rows: Row[],
  scanAwardRef: string | null,
): Promise<PantryItemRow[]> {
  if (rows.length === 0) return []
  const resolved = await readResolved(supabase, op.userId, rows.map((row) => row.id))
  const toInsert = rows.filter((row) => !resolved.has(row.id))

  let inserted: PantryItemRow[] = []
  if (toInsert.length > 0) {
    const { data, error } = await supabase
      .from('pantry_items')
      .upsert(toInsert, { onConflict: 'id', ignoreDuplicates: true })
      .select()
    if (error) throw new Error(error.message)
    inserted = (data ?? []) as PantryItemRow[]
  }

  const { error } = await supabase.from('ingestion_logs').upsert(
    rows.map((row) => ({
      id: row.id,
      user_id: op.userId,
      request_id: op.operationId,
      intent: INTENT,
      input_payload: { name: row.name, scan_award_ref: scanAwardRef },
    })),
    { onConflict: 'id', ignoreDuplicates: true },
  )
  // The items are in. Failing now would only ask the user to retry something done;
  // without the note a retry is still stopped by the rows themselves.
  if (error) console.error('[pantry/bulk] could not note the added items: %s', error.message)
  return inserted
}
