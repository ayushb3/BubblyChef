/**
 * Which names are a milk that belongs in the fridge (#956).
 *
 * Mirrors `ai-service/bubbly_chef/domain/milk.py`; change the two together.
 */

// Names that say the food is a tin or a dry good, not a fridge milk.
const NOT_FRIDGE = /\b(canned|tinned|cans?|condensed|evaporated|powder(ed)?|dry|dried)\b/
const PLANT = /\b(soy|soya|almond|oat|rice|cashew|hemp|pea(?=[\s-]?milk)|hazelnut|macadamia|flax)(\b|(?=milk))/
// Words that may follow "milk" without changing what the food is.
const TRAILING =
  /(\s+(original|unsweetened|sweetened|vanilla|organic|plain|\d[\d./]*\s*(%|fl\.? ?oz|oz|ml|l|gal|gallon|qt|pint|pt|ct|pk)?))+$/
// Coconut milk is usually a tin; only these words mark the carton kind.
const COCONUT_CARTON = /\b(unsweetened|sweetened|vanilla|original)\b/

export type MilkKind = 'plant' | 'dairy'

export function milkKind(name: string): MilkKind | null {
  const lower = name.toLowerCase()
  if (NOT_FRIDGE.test(lower)) return null
  const head = lower.split(',')[0].trim().replace(TRAILING, '')
  if (!/(\bmilk|\b(soy|soya|oat|almond)milk)$/.test(head)) return null
  if (PLANT.test(lower)) return 'plant'
  if (/\bcoconut\b/.test(lower)) return COCONUT_CARTON.test(lower) ? 'plant' : null
  return 'dairy'
}

interface CatalogRow {
  canonical: string
  category: string
  default_location: string | null
  expiry_days: number
}

/**
 * A catalog row with a plant milk filed as a fridge drink: the stored table
 * lists some as dry goods, which would put them on a shelf for a year.
 */
export function correctMilkEntry<T extends CatalogRow>(entry: T): T {
  if (milkKind(entry.canonical) !== 'plant') return entry
  if (entry.category !== 'dry_goods' && entry.category !== 'dairy') return entry
  return {
    ...entry,
    category: 'beverages',
    default_location: 'fridge',
    expiry_days: Math.min(entry.expiry_days, 30),
  }
}
