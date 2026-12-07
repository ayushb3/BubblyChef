/**
 * One cook path: `pantryCheckGroups` sorts the cook match into have / swap /
 * missing for the cook-along's first step.
 */
import { pantryCheckGroups } from '@/lib/cook-pantry-check'
import type { CookProposal } from '@/types/recipes'

type M = CookProposal['matches'][number]
const m = (over: Partial<M>): M => ({
  ingredient_name: 'x',
  ingredient_qty: null,
  ingredient_unit: null,
  pantry_item_id: null,
  pantry_item_name: null,
  pantry_qty_available: null,
  deduct_qty: null,
  base_unit: null,
  status: 'ready',
  shortfall: null,
  match_type: 'exact',
  substitution_note: null,
  ...over,
})

describe('pantryCheckGroups', () => {
  it('groups ready, imprecise, unit conflicts and staples as have', () => {
    const g = pantryCheckGroups({
      matches: [
        m({ ingredient_name: 'eggs' }),
        m({ ingredient_name: 'bread', status: 'imprecise' }),
        m({ ingredient_name: 'milk', status: 'unit_conflict' }),
        m({ ingredient_name: 'salt', status: 'assumed', match_type: 'none' }),
      ],
      missing: [],
    })
    expect(g).toEqual({ have: ['eggs', 'bread', 'milk', 'salt'], swap: [], missing: [] })
  })

  it('lists substitutes with what stands in and why', () => {
    const g = pantryCheckGroups({
      matches: [
        m({ ingredient_name: 'buttermilk', status: 'substitute', match_type: 'substitute', pantry_item_name: 'milk', substitution_note: 'add lemon' }),
      ],
      missing: [],
    })
    expect(g.swap).toEqual([{ ingredient: 'buttermilk', using: 'milk', note: 'add lemon' }])
  })

  it('counts shortfalls and missing as missing, once each, and drops to-taste lines', () => {
    const g = pantryCheckGroups({
      matches: [
        m({ ingredient_name: 'Rice', status: 'shortfall', shortfall: 100 }),
        m({ ingredient_name: 'cream', status: 'missing', match_type: 'none' }),
        m({ ingredient_name: 'pepper', status: 'to_taste', match_type: 'none' }),
      ],
      missing: ['cream', 'rice', 'basil'],
    })
    expect(g.missing).toEqual(['Rice', 'cream', 'basil'])
    expect(g.have).toEqual([])
  })
})
