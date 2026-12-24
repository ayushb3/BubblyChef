import { redirect } from 'next/navigation'
import PantryPage from '@/components/pantry/PantryPage'
import { parseExpiryParam } from '@/lib/kitchen/places'
import { createClient } from '@/lib/supabase/server'

/**
 * `/pantry` (issue #952): the whole pantry on its own page. `?expiry=expired`
 * (or `expiring`, or both) starts it filtered.
 *
 * `?add=scan` and `?add=type` still mean "open the add sheet on that tab" and go to
 * the kitchen home, which owns those addresses (`/?add=`).
 */
export default async function PantryRoute({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const { add, expiry } = await searchParams
  if (add === 'scan' || add === 'type') redirect(`/?add=${add}`)

  const initialExpiry = parseExpiryParam(typeof expiry === 'string' ? expiry : null)
  // The place icons are drawn in the kitchen's theme, read the way the home reads it.
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()

  return (
    <PantryPage
      // A link to another filter while the page is open starts it afresh.
      key={initialExpiry.join(',')}
      initialExpiry={initialExpiry}
      kitchenTheme={user?.user_metadata?.kitchen_theme ?? null}
    />
  )
}
