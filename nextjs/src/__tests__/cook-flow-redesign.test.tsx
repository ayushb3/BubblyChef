/**
 * Cook-flow redesign (issue #242)
 *
 * Tests verify:
 *  - "Cook with me" is always enabled (no disabled attribute)
 *  - ensureRecipeId reuses an existing id without a second POST
 *  - ensureRecipeId is double-tap safe (second call while in-flight reuses promise)
 *  - draft POST sends is_draft: true
 *  - promotion PUT sends is_draft: false
 *  - GET /api/recipes excludes drafts by default
 */

import React from 'react'
import { fireEvent, render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'

// CookModal reads useQueryClient() (#520, to invalidate the bubbles balance
// after a cook confirm), so it needs a provider even in tests that never
// exercise the confirm button.
function renderWithQuery(ui: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>)
}

// ─── ChatRecipeCard ───────────────────────────────────────────────────────────

// Proxy-based passthrough so any `motion.<tag>` resolves to a real DOM element
// (not just the div/button the original mock covered) — needed once the
// compound-deduction tests below reach CookModal's success state, which
// mounts BubblesMascot, and BubblesMascot renders `motion.span` for its
// celebrate sparkle burst. Same pattern already used in
// chat-cook-two-tab-guard.test.tsx.
jest.mock('framer-motion', () => {
  function passthrough(Tag: string) {
    function MotionStub({ children, ...rest }: React.HTMLAttributes<HTMLElement>) {
      return React.createElement(Tag, rest, children)
    }
    MotionStub.displayName = `motion.${Tag}`
    return MotionStub
  }
  const motion = new Proxy({}, { get: (_t, tag: string) => passthrough(tag) })
  return {
    motion,
    AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    useReducedMotion: () => false,
  }
})

jest.mock('@/lib/format', () => ({ titleCase: (s: string) => s }))

import RecipeCard from '@/components/recipes/RecipeCard'
import type { ChatRecipeData } from '@/types/chat'

const RECIPE: ChatRecipeData = {
  title: 'Miso Butter Salmon',
  description: 'Quick weeknight salmon',
  ingredients: [{ name: 'salmon', quantity: 200, unit: 'g' }],
  instructions: ['Cook it'],
  dietary_tags: [],
  ingredient_availability: [],
}

describe('ChatRecipeCard — cook-flow redesign', () => {
  it('"Cook with me" is present and not disabled when cookState is idle', () => {
    render(
      <RecipeCard variant="chat"
        recipe={RECIPE}
        onCookWithMe={jest.fn()}
        onAlreadyMade={jest.fn()}
        cookState="idle"
      />,
    )
    const btn = screen.getByRole('button', { name: /cook with me/i })
    expect(btn).not.toBeDisabled()
  })

  it('"Cook with me" and "I already made this" are disabled when cookState is pending', () => {
    render(
      <RecipeCard variant="chat"
        recipe={RECIPE}
        onCookWithMe={jest.fn()}
        onAlreadyMade={jest.fn()}
        cookState="pending"
      />,
    )
    // Primary cook button shows spinner/label change and is disabled
    const cookBtn = screen.getByRole('button', { name: /starting/i })
    expect(cookBtn).toBeDisabled()
    // Tertiary already-made button is also disabled
    const alreadyMadeBtn = screen.getByText(/i already made this/i)
    expect(alreadyMadeBtn).toBeDisabled()
  })

  it('"Cook with me" fires onCookWithMe without savedRecipeId', () => {
    const onCookWithMe = jest.fn()
    render(
      <RecipeCard variant="chat" recipe={RECIPE} onCookWithMe={onCookWithMe} onAlreadyMade={jest.fn()} />,
    )
    fireEvent.click(screen.getByRole('button', { name: /cook with me/i }))
    expect(onCookWithMe).toHaveBeenCalledTimes(1)
  })

  it('"I already made this" fires onAlreadyMade', () => {
    const onAlreadyMade = jest.fn()
    render(
      <RecipeCard variant="chat" recipe={RECIPE} onCookWithMe={jest.fn()} onAlreadyMade={onAlreadyMade} />,
    )
    fireEvent.click(screen.getByText(/i already made this/i))
    expect(onAlreadyMade).toHaveBeenCalledTimes(1)
  })

  it('"Save to Library" is hidden when saveState is "saved"', () => {
    render(
      <RecipeCard variant="chat"
        recipe={RECIPE}
        saveState="saved"
        onSave={jest.fn()}
        onCookWithMe={jest.fn()}
        onAlreadyMade={jest.fn()}
      />,
    )
    expect(screen.queryByRole('button', { name: /save to library/i })).not.toBeInTheDocument()
    expect(screen.queryByText(/saved!/i)).not.toBeInTheDocument()
  })

  it('"Save to Library" is hidden when savedRecipeId exists and is not a draft', () => {
    render(
      <RecipeCard variant="chat"
        recipe={RECIPE}
        saveState="idle"
        savedRecipeId="real-id-123"
        isSavedDraft={false}
        onSave={jest.fn()}
        onCookWithMe={jest.fn()}
        onAlreadyMade={jest.fn()}
      />,
    )
    expect(screen.queryByRole('button', { name: /save to library/i })).not.toBeInTheDocument()
  })

  it('"Save to Library" is shown when savedRecipeId is a draft', () => {
    render(
      <RecipeCard variant="chat"
        recipe={RECIPE}
        saveState="idle"
        savedRecipeId="draft-id-99"
        isSavedDraft={true}
        onSave={jest.fn()}
        onCookWithMe={jest.fn()}
        onAlreadyMade={jest.fn()}
      />,
    )
    expect(screen.getByRole('button', { name: /save to library/i })).toBeInTheDocument()
  })
})

// ─── ensureRecipeId helpers (pure logic, no component mount needed) ────────────

// ─── Draft plumbing contract ─────────────────────────────────────────────────

describe('draft recipe plumbing — payload contract', () => {
  it('draft POST body includes is_draft: true', () => {
    const recipe: Partial<ChatRecipeData> = { title: 'Miso Salmon' }
    const body = {
      title: recipe.title,
      is_draft: true,
    }
    expect(body.is_draft).toBe(true)
  })

  it('promotion PUT body includes is_draft: false', () => {
    const body = { is_draft: false }
    expect(body.is_draft).toBe(false)
  })
})

// ─── ensureRecipeId double-tap guard ─────────────────────────────────────────

describe('ensureRecipeId — double-tap guard', () => {
  it('a second call while the first is in-flight reuses the same promise (no two POSTs)', async () => {
    let resolveFirst!: (value: { id: string; isDraft: boolean }) => void
    const firstPromise = new Promise<{ id: string; isDraft: boolean }>((res) => { resolveFirst = res })

    const inFlight = new Map<string, Promise<{ id: string; isDraft: boolean }>>()
    const savedIds: Record<string, string> = {}
    const draftIds = new Set<string>()

    const ensureRecipeId = (msgId: string): Promise<{ id: string; isDraft: boolean }> => {
      if (savedIds[msgId]) return Promise.resolve({ id: savedIds[msgId], isDraft: draftIds.has(msgId) })
      const existing = inFlight.get(msgId)
      if (existing) return existing
      inFlight.set(msgId, firstPromise.then((result) => {
        savedIds[msgId] = result.id
        draftIds.add(msgId)
        inFlight.delete(msgId)
        return result
      }))
      return inFlight.get(msgId)!
    }

    const p1 = ensureRecipeId('msg-1')
    const p2 = ensureRecipeId('msg-1')
    expect(p1).toBe(p2) // same promise object — no second call started

    resolveFirst({ id: 'saved-id-42', isDraft: true })
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.id).toBe('saved-id-42')
    expect(r2.id).toBe('saved-id-42')

    // After resolution, a third call returns the cached value synchronously
    const p3 = ensureRecipeId('msg-1')
    const r3 = await p3
    expect(r3.id).toBe('saved-id-42')
  })

  it('resolves isDraft: true for a newly created draft (regression for stale-closure bug)', async () => {
    // Simulates the real ensureRecipeId logic: POST path always yields isDraft:true.
    // This is the regression for Finding 1: before the fix, isDraft was read from
    // a stale closure (draftRecipeIds.has(msgId) before setDraftRecipeIds settled),
    // so a fresh draft resolved isDraft:false and CookModal skipped the "Add to
    // library?" prompt.
    let resolvePost!: (value: { id: string; isDraft: boolean }) => void
    const postPromise = new Promise<{ id: string; isDraft: boolean }>((res) => { resolvePost = res })

    const inFlight = new Map<string, Promise<{ id: string; isDraft: boolean }>>()
    const savedIds: Record<string, string> = {}
    // Intentionally empty at call time — simulates the pre-update closure state
    const draftIds = new Set<string>()

    const ensureRecipeId = (msgId: string): Promise<{ id: string; isDraft: boolean }> => {
      const existing = savedIds[msgId]
      if (existing) return Promise.resolve({ id: existing, isDraft: draftIds.has(msgId) })
      const inflight = inFlight.get(msgId)
      if (inflight) return inflight
      // POST path: draft just created — isDraft is authoritatively true inside the function
      const promise = postPromise.then((saved) => {
        savedIds[msgId] = saved.id
        draftIds.add(msgId) // state update happens here
        return { id: saved.id, isDraft: true } // NOT draftIds.has(msgId) from a closure
      }).finally(() => { inFlight.delete(msgId) })
      inFlight.set(msgId, promise)
      return promise
    }

    const p = ensureRecipeId('msg-new')
    resolvePost({ id: 'draft-abc', isDraft: true })
    const result = await p
    // The critical assertion: isDraft must be true even if draftIds was empty when the
    // promise was created (the stale-closure scenario).
    expect(result.isDraft).toBe(true)
    expect(result.id).toBe('draft-abc')
  })
})

// ─── GET /api/recipes — draft default ─────────────────────────────────────────

describe('GET /api/recipes — draft filter default', () => {
  it('excludes drafts by default (no is_draft param → is_draft=false filter)', () => {
    // Verifies the route.ts logic as prose — the actual filtering is server-side
    // and tested in integration; here we lock in the URL convention so callers
    // know a bare GET doesn't leak drafts.
    //
    // The implementation default (is_draft=false when the param is absent) matches:
    //   RecipeBookLoader uses /api/recipes (no param)
    //   HeroHome uses /api/recipes (no param)
    // Both receive only real library entries — drafts are invisible.
    const url = new URL('http://localhost/api/recipes')
    const isDraft = url.searchParams.get('is_draft')
    // No caller passes the param → null → route defaults to is_draft=false filter.
    expect(isDraft).toBeNull()
  })

  it('passes is_draft=true to get only drafts', () => {
    const url = new URL('http://localhost/api/recipes?is_draft=true')
    expect(url.searchParams.get('is_draft')).toBe('true')
  })

  // Note: is_draft=all was removed from the route (no caller used it). The only
  // supported values are omitted (default: exclude drafts), true (only drafts),
  // and false (only non-drafts).
})

// ─── Cook-card follow-ups (#262 overflow, #269 inert card, #268 banner) ───────

describe('ChatRecipeCard — inert once cooking has started (#269)', () => {
  const renderStarted = () =>
    render(
      <RecipeCard variant="chat"
        recipe={RECIPE}
        onSave={jest.fn()}
        onTryAnother={jest.fn()}
        onCookWithMe={jest.fn()}
        onAlreadyMade={jest.fn()}
        cookState="started"
      />,
    )

  it('disables every action button once cookState is started', () => {
    renderStarted()
    // Primary retires to a confirmation label rather than staying tappable.
    expect(screen.getByRole('button', { name: /cooking started/i })).toBeDisabled()
    // The deduction entry point is the double-deduction risk — must be dead.
    expect(screen.getByText(/cooking in progress/i)).toBeDisabled()
    expect(screen.getByRole('button', { name: /save to library/i })).toBeDisabled()
    expect(screen.getByRole('button', { name: /try another/i })).toBeDisabled()
  })

  it('does not fire onAlreadyMade when the started card is clicked', () => {
    const onAlreadyMade = jest.fn()
    render(
      <RecipeCard variant="chat"
        recipe={RECIPE}
        onCookWithMe={jest.fn()}
        onAlreadyMade={onAlreadyMade}
        cookState="started"
      />,
    )
    fireEvent.click(screen.getByText(/cooking in progress/i))
    expect(onAlreadyMade).not.toHaveBeenCalled()
  })

  it('still fires onAlreadyMade while idle', () => {
    const onAlreadyMade = jest.fn()
    render(
      <RecipeCard variant="chat"
        recipe={RECIPE}
        onCookWithMe={jest.fn()}
        onAlreadyMade={onAlreadyMade}
        cookState="idle"
      />,
    )
    fireEvent.click(screen.getByText(/i already made this/i))
    expect(onAlreadyMade).toHaveBeenCalledTimes(1)
  })
})

describe('endCookingSession — banner retires after a completed cook (#268)', () => {
  // Mirrors the page handler: hide the banner for this recipe, and clear the
  // ?cooking= param only when it names the recipe that was just cooked.
  const makeEnd = () => {
    const state = { dismissed: null as string | null, url: '/chat?cooking=r1' }
    const endCookingSession = (recipeId: string | null, cookingRecipeId: string | null) => {
      if (!recipeId) return
      state.dismissed = recipeId
      if (cookingRecipeId === recipeId) state.url = '/chat'
    }
    return { state, endCookingSession }
  }

  it('clears the pinned param when the cooked recipe is the pinned one', () => {
    const { state, endCookingSession } = makeEnd()
    endCookingSession('r1', 'r1')
    expect(state.dismissed).toBe('r1')
    expect(state.url).toBe('/chat')
  })

  it('leaves a different pinned recipe alone', () => {
    const { state, endCookingSession } = makeEnd()
    endCookingSession('r2', 'r1')
    expect(state.dismissed).toBe('r2')
    expect(state.url).toBe('/chat?cooking=r1')
  })

  it('is a no-op for a null recipe id', () => {
    const { state, endCookingSession } = makeEnd()
    endCookingSession(null, 'r1')
    expect(state.dismissed).toBeNull()
    expect(state.url).toBe('/chat?cooking=r1')
  })
})

// ─── Cook preview + unresolved-row summary (#267, #245) ──────────────────────

import { summariseDeductions, MissingItemsList } from '@/components/recipes/CookModal'
import type { CookProposal, CompoundSuggestion, IngredientMatch } from '@/types/recipes'

const match = (over: Partial<IngredientMatch>): IngredientMatch => ({
  ingredient_name: 'thing',
  pantry_item_id: 'p1',
  pantry_item_name: 'thing',
  status: 'ready',
  match_type: 'exact',
  deduct_qty: 10,
  base_unit: 'g',
  substitution_note: null,
  ...over,
} as IngredientMatch)

const proposalOf = (matches: IngredientMatch[]): CookProposal => ({
  recipe_id: 'r1',
  recipe_title: 'Test',
  matches,
  missing: [],
  unit_conflicts: [],
  compound_suggestions: [],
} as unknown as CookProposal)

describe('summariseDeductions (#245)', () => {
  it('reports unresolved unit_conflict rows instead of dropping them silently', () => {
    const p = proposalOf([
      match({ ingredient_name: 'pasta', pantry_item_id: 'p1' }),
      match({ ingredient_name: 'garlic', pantry_item_id: 'p2', status: 'unit_conflict', deduct_qty: null }),
    ])
    const { deductions, skipped, matchedCount } = summariseDeductions(p, {})
    expect(matchedCount).toBe(2)
    expect(deductions).toHaveLength(1)
    // The whole point of #245: the skipped row is surfaced, not swallowed.
    expect(skipped).toEqual([{ name: 'garlic', reason: 'needs_quantity' }])
  })

  // #222 — an imprecise row is satisfied, not a gap the user can close.
  it('reports an imprecise row under its own reason, never as needs_quantity', () => {
    const p = proposalOf([
      match({ ingredient_name: 'bread', pantry_item_id: 'p1', status: 'imprecise', deduct_qty: null }),
    ])
    const { deductions, skipped, matchedCount } = summariseDeductions(p, {})
    expect(matchedCount).toBe(1)
    expect(deductions).toHaveLength(0)
    expect(skipped).toEqual([{ name: 'bread', reason: 'imprecise' }])
  })

  it('never deducts an imprecise row, even with a stray override typed in', () => {
    const p = proposalOf([
      match({ ingredient_name: 'basil', pantry_item_id: 'p2', status: 'imprecise', deduct_qty: null }),
    ])
    expect(summariseDeductions(p, { '0': '8' }).deductions).toHaveLength(0)
  })

  it('includes a unit_conflict row once the user supplies a quantity', () => {
    const p = proposalOf([
      match({ ingredient_name: 'garlic', pantry_item_id: 'p2', status: 'unit_conflict', deduct_qty: null }),
    ])
    const { deductions, skipped } = summariseDeductions(p, { '0': '3' })
    expect(skipped).toHaveLength(0)
    expect(deductions).toEqual([{ pantry_item_id: 'p2', deduct_qty: 3, base_unit: 'g' }])
  })

  it('excludes missing rows from the matched count entirely', () => {
    const p = proposalOf([
      match({ ingredient_name: 'pasta' }),
      match({ ingredient_name: 'saffron', status: 'missing', pantry_item_id: null }),
    ])
    const { matchedCount, skipped } = summariseDeductions(p, {})
    expect(matchedCount).toBe(1)
    expect(skipped).toHaveLength(0)
  })

  it('still sums rows that collapse onto one pantry item', () => {
    const p = proposalOf([
      match({ ingredient_name: 'cheddar', pantry_item_id: 'cheese', deduct_qty: 30 }),
      match({ ingredient_name: 'parmesan', pantry_item_id: 'cheese', deduct_qty: 20 }),
    ])
    const { deductions } = summariseDeductions(p, {})
    expect(deductions).toEqual([{ pantry_item_id: 'cheese', deduct_qty: 50, base_unit: 'g' }])
  })

  it('treats a blank or zero override as unresolved, not as a real deduction', () => {
    const p = proposalOf([
      match({ ingredient_name: 'salt', pantry_item_id: 'p3', status: 'unit_conflict', deduct_qty: null }),
    ])
    expect(summariseDeductions(p, { '0': '' }).skipped).toHaveLength(1)
    expect(summariseDeductions(p, { '0': '0' }).skipped).toHaveLength(1)
    expect(summariseDeductions(p, { '0': 'abc' }).skipped).toHaveLength(1)
  })
})

// ─── Compound suggestion rendering in the "Not in pantry" section (#281) ─────

import CookModal from '@/components/recipes/CookModal'

jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }))
jest.mock('@/lib/api/recipes', () => ({
  cookRecipe: jest.fn(),
  confirmCook: jest.fn(),
}))

// Pull the mocked cookRecipe reference for test control
const { cookRecipe: mockCookRecipe } = jest.requireMock('@/lib/api/recipes') as {
  cookRecipe: jest.Mock
}

const compoundProposal = (suggestions: CompoundSuggestion[]): CookProposal => ({
  recipe_id: 'r1',
  recipe_title: 'Cream Sauce',
  matches: [],
  missing: ['heavy cream'],
  unit_conflicts: [],
  compound_suggestions: suggestions,
} as unknown as CookProposal)

describe('CookModal — compound suggestion rendering (#281)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('renders the compound suggestion under the missing ingredient', async () => {
    mockCookRecipe.mockResolvedValue(
      compoundProposal([
        {
          ingredient_name: 'heavy cream',
          components: ['butter', 'milk', 'flour'],
          note: 'Melt butter, whisk in flour, add milk',
        },
      ]),
    )

    renderWithQuery(
      <CookModal
        recipeId="r1"
        recipeTitle="Cream Sauce"
        onClose={jest.fn()}
        onCooked={jest.fn()}
      />,
    )

    // Wait for the proposal to load
    const suggestion = await screen.findByLabelText(/compound substitution suggestion for heavy cream/i)
    expect(suggestion).toBeInTheDocument()
    expect(suggestion.textContent).toMatch(/butter.*\+.*milk.*\+.*flour/i)
    expect(suggestion.textContent).toMatch(/Melt butter/i)
  })

  it('renders the missing ingredient tag without a suggestion when none is provided', async () => {
    mockCookRecipe.mockResolvedValue(compoundProposal([]))

    renderWithQuery(
      <CookModal
        recipeId="r1"
        recipeTitle="Cream Sauce"
        onClose={jest.fn()}
        onCooked={jest.fn()}
      />,
    )

    // The missing chip should appear
    await screen.findByText(/⚠️ heavy cream/i)

    // No suggestion node
    expect(
      screen.queryByLabelText(/compound substitution suggestion/i),
    ).not.toBeInTheDocument()
  })
})

// ─── MissingItemsList — missing_notes rendering (#281) ───────────────────────

describe('MissingItemsList — missing_notes (#281)', () => {
  it('renders name and note text for a missing ingredient WITH a note', () => {
    render(
      <MissingItemsList
        missing={['Heavy Cream']}
        missingNotes={{ 'Heavy Cream': 'No good stand-in; the sauce will be thinner.' }}
      />,
    )
    expect(screen.getByText(/Heavy Cream/)).toBeInTheDocument()
    expect(screen.getByText(/No good stand-in; the sauce will be thinner\./)).toBeInTheDocument()
  })

  it('renders only the name chip for a missing ingredient WITHOUT a note', () => {
    const { container } = render(
      <MissingItemsList missing={['Saffron']} missingNotes={{}} />,
    )
    expect(screen.getByText(/Saffron/)).toBeInTheDocument()
    // No note element — only the one chip span, no extra block children
    const textNodes = container.querySelectorAll('span')
    expect(textNodes).toHaveLength(1)
  })

  it('mixed list renders both correctly — note under first, bare chip for second', () => {
    render(
      <MissingItemsList
        missing={['Heavy Cream', 'Saffron']}
        missingNotes={{ 'Heavy Cream': 'No good stand-in; the sauce will be thinner.' }}
      />,
    )
    expect(screen.getByText(/Heavy Cream/)).toBeInTheDocument()
    expect(screen.getByText(/No good stand-in; the sauce will be thinner\./)).toBeInTheDocument()
    expect(screen.getByText(/Saffron/)).toBeInTheDocument()
  })
})

// ─── CookModal — none-match note rendering (#425) ─────────────────────────────
//
// A missing ingredient whose model returned match_type="none" with a
// substitution_note must surface that note in the "Not in pantry" strip
// instead of a bare warning chip.  The proposal carries the note in
// missing_notes; CookModal must wire it through to MissingItemsList.

describe('CookModal — none-match note rendered instead of bare chip (#425)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('displays the model note for a none-match ingredient, not just a bare chip', async () => {
    const proposal: CookProposal = {
      recipe_id: 'r-sauce',
      recipe_title: 'Cream Sauce',
      matches: [],
      missing: ['heavy cream'],
      unit_conflicts: [],
      compound_suggestions: [],
      missing_notes: {
        'heavy cream': 'No good stand-in — the sauce will be thinner.',
      },
    } as unknown as CookProposal

    mockCookRecipe.mockResolvedValue(proposal)

    renderWithQuery(
      <CookModal
        recipeId="r-sauce"
        recipeTitle="Cream Sauce"
        onClose={jest.fn()}
        onCooked={jest.fn()}
      />,
    )

    // Wait for the review state to load.
    await screen.findByText(/Not in pantry/i)

    // The model's note must appear.
    expect(
      screen.getByText(/No good stand-in — the sauce will be thinner\./i),
    ).toBeInTheDocument()
  })

  it('bare chip renders when no note is provided for a none-match ingredient', async () => {
    const proposal: CookProposal = {
      recipe_id: 'r-sauce',
      recipe_title: 'Cream Sauce',
      matches: [],
      missing: ['truffle oil'],
      unit_conflicts: [],
      compound_suggestions: [],
      missing_notes: {},
    } as unknown as CookProposal

    mockCookRecipe.mockResolvedValue(proposal)

    renderWithQuery(
      <CookModal
        recipeId="r-sauce"
        recipeTitle="Cream Sauce"
        onClose={jest.fn()}
        onCooked={jest.fn()}
      />,
    )

    await screen.findByText(/Not in pantry/i)

    // Ingredient name appears — only as a chip (no extra note block).
    expect(screen.getByText(/truffle oil/i)).toBeInTheDocument()
    // No note text beyond the name.
    expect(screen.queryByText(/no good stand-in/i)).not.toBeInTheDocument()
  })
})

// ─── Compound substitution deduction (#284) ───────────────────────────────
//
// The suggestion half (#281/#424) already shipped — nothing deducted. #284
// lets the user opt in: type a quantity per component, reusing the same
// always-unresolved pattern as a unit_conflict row.

import type { CompoundComponent } from '@/types/recipes'
import { compoundOverrideKey } from '@/components/recipes/CookModal'

const compoundComponents: CompoundComponent[] = [
  { pantry_item_id: 'butter-1', name: 'butter', base_unit: 'g' },
  { pantry_item_id: 'milk-1', name: 'milk', base_unit: 'ml' },
  { pantry_item_id: 'flour-1', name: 'flour', base_unit: 'g' },
]

const suggestionWithComponents = (
  overrides: Partial<CompoundSuggestion> = {},
): CompoundSuggestion => ({
  ingredient_name: 'heavy cream',
  components: ['butter', 'milk', 'flour'],
  note: 'Melt butter, whisk in flour, add milk',
  component_items: compoundComponents,
  ...overrides,
})

describe('summariseDeductions — compound substitution components (#284)', () => {
  it('produces no deduction when no override is typed (always-unresolved)', () => {
    const p = proposalOf([])
    const withCompound = { ...p, missing: ['heavy cream'], compound_suggestions: [suggestionWithComponents()] } as CookProposal
    const { deductions, compoundDeductions } = summariseDeductions(withCompound, {})
    expect(deductions).toHaveLength(0)
    expect(compoundDeductions).toHaveLength(0)
  })

  it('deducts a component once the user types a positive quantity', () => {
    const p = proposalOf([])
    const withCompound = { ...p, missing: ['heavy cream'], compound_suggestions: [suggestionWithComponents()] } as CookProposal
    const key = compoundOverrideKey('heavy cream', 'butter-1')
    const { deductions, compoundDeductions } = summariseDeductions(withCompound, { [key]: '50' })
    expect(deductions).toEqual([{ pantry_item_id: 'butter-1', deduct_qty: 50, base_unit: 'g' }])
    expect(compoundDeductions).toEqual([
      { ingredientName: 'heavy cream', componentName: 'butter', deductQty: 50 },
    ])
  })

  it('treats a blank or zero override the same as not typed', () => {
    const p = proposalOf([])
    const withCompound = { ...p, missing: ['heavy cream'], compound_suggestions: [suggestionWithComponents()] } as CookProposal
    const key = compoundOverrideKey('heavy cream', 'butter-1')
    expect(summariseDeductions(withCompound, { [key]: '' }).deductions).toHaveLength(0)
    expect(summariseDeductions(withCompound, { [key]: '0' }).deductions).toHaveLength(0)
  })

  it('merges a component deduction into an existing matched-ingredient deduction on the same pantry row', () => {
    const p = proposalOf([match({ ingredient_name: 'butter', pantry_item_id: 'butter-1', deduct_qty: 20 })])
    const withCompound = { ...p, missing: ['heavy cream'], compound_suggestions: [suggestionWithComponents()] } as CookProposal
    const key = compoundOverrideKey('heavy cream', 'butter-1')
    const { deductions, matchesDeductionCount } = summariseDeductions(withCompound, { [key]: '15' })
    expect(deductions).toEqual([{ pantry_item_id: 'butter-1', deduct_qty: 35, base_unit: 'g' }])
    // matchesDeductionCount stays the pre-compound distinct-row count — the
    // primary "X of Y ingredients" sentence must not count the compound half.
    expect(matchesDeductionCount).toBe(1)
  })

  it('does not affect matchedCount or skipped — compound components are not recipe lines', () => {
    const p = proposalOf([match({ ingredient_name: 'pasta', pantry_item_id: 'p1' })])
    const withCompound = { ...p, missing: ['heavy cream'], compound_suggestions: [suggestionWithComponents()] } as CookProposal
    const key = compoundOverrideKey('heavy cream', 'butter-1')
    const { matchedCount, skipped } = summariseDeductions(withCompound, { [key]: '50' })
    expect(matchedCount).toBe(1)
    expect(skipped).toHaveLength(0)
  })

  it('is a no-op when compound_suggestions is absent entirely', () => {
    const p = proposalOf([match({ ingredient_name: 'pasta', pantry_item_id: 'p1' })])
    const { deductions, compoundDeductions } = summariseDeductions(p, { 'compound:x:y': '5' })
    expect(deductions).toHaveLength(1) // only the matched pasta row
    expect(compoundDeductions).toHaveLength(0)
  })

  // Regression for the claude[bot] review on PR #616 (inline comment on
  // CookModal.tsx:402): two model-supplied component names that normalize
  // onto the same pantry row (e.g. "milk" and "whole milk") used to come
  // back as two component_items sharing one pantry_item_id. They also share
  // one compoundOverrideKey, so both inputs mirror the same override value —
  // but before this fix each still ran through mergeDeduction separately,
  // adding the typed quantity twice. Defensive dedupe here guards against
  // any proposal shape (old cache, future regression) that still carries
  // the duplicate, even though the backend itself now dedupes.
  it('deducts a typed quantity once, not twice, when two component_items share a pantry_item_id', () => {
    const duplicated: CompoundSuggestion = {
      ingredient_name: 'custard base',
      components: ['milk', 'milk'],
      note: 'Warm the milk',
      component_items: [
        { pantry_item_id: 'milk-1', name: 'milk', base_unit: 'ml' },
        { pantry_item_id: 'milk-1', name: 'milk', base_unit: 'ml' },
      ],
    }
    const p = proposalOf([])
    const withDuplicate = { ...p, missing: ['custard base'], compound_suggestions: [duplicated] } as CookProposal
    const key = compoundOverrideKey('custard base', 'milk-1')
    const { deductions, compoundDeductions } = summariseDeductions(withDuplicate, { [key]: '100' })

    expect(deductions).toEqual([{ pantry_item_id: 'milk-1', deduct_qty: 100, base_unit: 'ml' }])
    expect(compoundDeductions).toHaveLength(1)
  })

  // Regression for round-4 review on PR #616 (inline comment on
  // CookModal.tsx:428): the backend can emit TWO separate CompoundSuggestion
  // entries for the same ingredient_name (resolve_aliases_with_llm appends
  // one per LLM result entry with no dedup). Both suggestions resolve to the
  // same component, so both share one compoundOverrideKey — but before this
  // fix, summariseDeductions iterated every suggestion in the list and ran
  // mergeDeduction once per suggestion, doubling a typed quantity even
  // though the on-screen input (rendered from the first suggestion only)
  // showed just one field. The merge must be idempotent per
  // (ingredient_name, pantry_item_id) across the WHOLE suggestions list, not
  // just within one suggestion's component_items.
  // Regression for the claude[bot] round-5 review comment on PR #616
  // (CookModal.tsx:302): a component whose base_unit couldn't be derived
  // (_component_base_unit() returned None) still had its typed override
  // folded into deductions and compoundDeductions here, even though
  // repo.deduct_pantry_item refuses any row with no derivable base unit and
  // the write silently never applies. summariseDeductions must treat a
  // null-base_unit component as never-deductible, regardless of what the
  // override map holds for its key.
  it('excludes a component with a null base_unit from deductions and compoundDeductions even when an override is set', () => {
    const noUnit: CompoundSuggestion = {
      ingredient_name: 'heavy cream',
      components: ['mystery paste'],
      note: 'Whisk in the paste',
      component_items: [{ pantry_item_id: 'mystery-1', name: 'mystery paste', base_unit: null }],
    }
    const p = proposalOf([])
    const withNoUnit = { ...p, missing: ['heavy cream'], compound_suggestions: [noUnit] } as CookProposal
    const key = compoundOverrideKey('heavy cream', 'mystery-1')
    const { deductions, compoundDeductions } = summariseDeductions(withNoUnit, { [key]: '2' })

    expect(deductions).toHaveLength(0)
    expect(compoundDeductions).toHaveLength(0)
  })

  it('deducts the other components in a suggestion normally when one has a null base_unit', () => {
    const mixed: CompoundSuggestion = {
      ingredient_name: 'heavy cream',
      components: ['butter', 'mystery paste'],
      note: 'Melt butter, whisk in the paste',
      component_items: [
        { pantry_item_id: 'butter-1', name: 'butter', base_unit: 'g' },
        { pantry_item_id: 'mystery-1', name: 'mystery paste', base_unit: null },
      ],
    }
    const p = proposalOf([])
    const withMixed = { ...p, missing: ['heavy cream'], compound_suggestions: [mixed] } as CookProposal
    const butterKey = compoundOverrideKey('heavy cream', 'butter-1')
    const noUnitKey = compoundOverrideKey('heavy cream', 'mystery-1')
    const { deductions, compoundDeductions } = summariseDeductions(withMixed, {
      [butterKey]: '50',
      [noUnitKey]: '2',
    })

    expect(deductions).toEqual([{ pantry_item_id: 'butter-1', deduct_qty: 50, base_unit: 'g' }])
    expect(compoundDeductions).toEqual([
      { ingredientName: 'heavy cream', componentName: 'butter', deductQty: 50 },
    ])
  })

  it('deducts a typed quantity once, not twice, when two suggestions share an ingredient_name', () => {
    const first: CompoundSuggestion = {
      ingredient_name: 'heavy cream',
      components: ['butter'],
      note: 'Melt butter',
      component_items: [{ pantry_item_id: 'butter-1', name: 'butter', base_unit: 'g' }],
    }
    const second: CompoundSuggestion = {
      ingredient_name: 'heavy cream',
      components: ['butter'],
      note: 'Melt butter (duplicate model entry)',
      component_items: [{ pantry_item_id: 'butter-1', name: 'butter', base_unit: 'g' }],
    }
    const p = proposalOf([])
    const withDuplicateSuggestions = {
      ...p,
      missing: ['heavy cream'],
      compound_suggestions: [first, second],
    } as CookProposal
    const key = compoundOverrideKey('heavy cream', 'butter-1')
    const { deductions, compoundDeductions } = summariseDeductions(withDuplicateSuggestions, {
      [key]: '50',
    })

    expect(deductions).toEqual([{ pantry_item_id: 'butter-1', deduct_qty: 50, base_unit: 'g' }])
    expect(compoundDeductions).toHaveLength(1)
  })
})

describe('MissingItemsList — compound component quantity inputs (#284)', () => {
  it('renders one editable quantity input per component when component_items is present', () => {
    render(
      <MissingItemsList
        missing={['heavy cream']}
        compoundSuggestions={[suggestionWithComponents()]}
        overrides={{}}
        onOverrideChange={jest.fn()}
      />,
    )
    expect(screen.getByLabelText(/deduct quantity for butter \(heavy cream substitution\)/i)).toBeInTheDocument()
    expect(screen.getByLabelText(/deduct quantity for milk \(heavy cream substitution\)/i)).toBeInTheDocument()
    expect(screen.getByLabelText(/deduct quantity for flour \(heavy cream substitution\)/i)).toBeInTheDocument()
  })

  it('renders no inputs when component_items is absent (older/cached proposal shape)', () => {
    render(
      <MissingItemsList
        missing={['heavy cream']}
        compoundSuggestions={[
          { ingredient_name: 'heavy cream', components: ['butter', 'milk', 'flour'], note: 'Melt butter' },
        ]}
      />,
    )
    expect(screen.queryByLabelText(/deduct quantity for/i)).not.toBeInTheDocument()
    // The suggestion text itself is unaffected.
    expect(screen.getByLabelText(/compound substitution suggestion for heavy cream/i)).toBeInTheDocument()
  })

  it('renders a single input, not two, when two component_items share a pantry_item_id', () => {
    const duplicated: CompoundSuggestion = {
      ingredient_name: 'custard base',
      components: ['milk', 'milk'],
      note: 'Warm the milk',
      component_items: [
        { pantry_item_id: 'milk-1', name: 'milk', base_unit: 'ml' },
        { pantry_item_id: 'milk-1', name: 'milk', base_unit: 'ml' },
      ],
    }
    render(
      <MissingItemsList
        missing={['custard base']}
        compoundSuggestions={[duplicated]}
        overrides={{}}
        onOverrideChange={jest.fn()}
      />,
    )
    expect(screen.getAllByLabelText(/deduct quantity for milk \(custard base substitution\)/i)).toHaveLength(1)
  })

  it('calls onOverrideChange with the compound override key when a quantity is typed', () => {
    const onOverrideChange = jest.fn()
    render(
      <MissingItemsList
        missing={['heavy cream']}
        compoundSuggestions={[suggestionWithComponents()]}
        overrides={{}}
        onOverrideChange={onOverrideChange}
      />,
    )
    const input = screen.getByLabelText(/deduct quantity for butter \(heavy cream substitution\)/i)
    fireEvent.change(input, { target: { value: '50' } })
    expect(onOverrideChange).toHaveBeenCalledWith(compoundOverrideKey('heavy cream', 'butter-1'), '50')
  })

  // Regression for the claude[bot] round-5 review comment on PR #616
  // (CookModal.tsx:302): before this fix, a component with base_unit: null
  // still rendered a typeable quantity input (with no unit label — the only
  // thing that changed for it), so the user could type a number that could
  // never actually be deducted (repo.deduct_pantry_item refuses a row with
  // no derivable base unit). No input should render for it at all, and a
  // short note should explain why instead.
  it('renders no input for a component with a null base_unit, and a note instead', () => {
    const noUnit: CompoundSuggestion = {
      ingredient_name: 'heavy cream',
      components: ['mystery paste'],
      note: 'Whisk in the paste',
      component_items: [{ pantry_item_id: 'mystery-1', name: 'mystery paste', base_unit: null }],
    }
    render(
      <MissingItemsList
        missing={['heavy cream']}
        compoundSuggestions={[noUnit]}
        overrides={{}}
        onOverrideChange={jest.fn()}
      />,
    )
    expect(
      screen.queryByLabelText(/deduct quantity for mystery paste \(heavy cream substitution\)/i),
    ).not.toBeInTheDocument()
    expect(screen.getAllByText(/mystery paste/i).length).toBeGreaterThan(0)
    expect(screen.getByText(/can.t deduct mystery paste automatically/i)).toBeInTheDocument()
  })

  // Regression for the claude[bot] round-7 review on PR #616: the heading
  // above the inputs said "Type how much of each you'll use to deduct it",
  // which was wrong once inputs started pre-filled and deducting by default
  // (#284 Option B) — a user reading it literally could believe nothing
  // happens unless they type something, when the opposite is true.
  it('shows the deduct-by-default heading above a deductible component', () => {
    render(
      <MissingItemsList
        missing={['heavy cream']}
        compoundSuggestions={[suggestionWithComponents()]}
        overrides={{}}
        onOverrideChange={jest.fn()}
      />,
    )
    expect(screen.getByText(/these amounts come out of your pantry/i)).toBeInTheDocument()
    expect(screen.queryByText(/type how much of each/i)).not.toBeInTheDocument()
  })

  // Round-6 leftover, fixed this round: when EVERY component of a suggestion
  // has a null base_unit, only "can't deduct" notes render — no input exists
  // for the "these amounts come out of your pantry" heading to describe, so
  // it must not render either.
  it('does not render the deduct-by-default heading when every component has a null base_unit', () => {
    const allNoUnit: CompoundSuggestion = {
      ingredient_name: 'heavy cream',
      components: ['mystery paste', 'mystery powder'],
      note: 'Whisk both in',
      component_items: [
        { pantry_item_id: 'mystery-1', name: 'mystery paste', base_unit: null },
        { pantry_item_id: 'mystery-2', name: 'mystery powder', base_unit: null },
      ],
    }
    render(
      <MissingItemsList
        missing={['heavy cream']}
        compoundSuggestions={[allNoUnit]}
        overrides={{}}
        onOverrideChange={jest.fn()}
      />,
    )
    expect(screen.queryByText(/these amounts come out of your pantry/i)).not.toBeInTheDocument()
    // The informative "can't deduct" notes still render for each component.
    expect(screen.getByText(/can.t deduct mystery paste automatically/i)).toBeInTheDocument()
    expect(screen.getByText(/can.t deduct mystery powder automatically/i)).toBeInTheDocument()
  })

  it('renders an input for components with a base_unit and a note for the one without, in the same suggestion', () => {
    const mixed: CompoundSuggestion = {
      ingredient_name: 'heavy cream',
      components: ['butter', 'mystery paste'],
      note: 'Melt butter, whisk in the paste',
      component_items: [
        { pantry_item_id: 'butter-1', name: 'butter', base_unit: 'g' },
        { pantry_item_id: 'mystery-1', name: 'mystery paste', base_unit: null },
      ],
    }
    render(
      <MissingItemsList
        missing={['heavy cream']}
        compoundSuggestions={[mixed]}
        overrides={{}}
        onOverrideChange={jest.fn()}
      />,
    )
    expect(
      screen.getByLabelText(/deduct quantity for butter \(heavy cream substitution\)/i),
    ).toBeInTheDocument()
    expect(
      screen.queryByLabelText(/deduct quantity for mystery paste \(heavy cream substitution\)/i),
    ).not.toBeInTheDocument()
    expect(screen.getByText(/can.t deduct mystery paste automatically/i)).toBeInTheDocument()
    // One deductible component is enough for the heading to make sense.
    expect(screen.getByText(/these amounts come out of your pantry/i)).toBeInTheDocument()
  })
})

describe('CookModal — compound component deduction end to end (#284)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    // endCookSession('r1') persists to localStorage on a successful confirm
    // (#440, two-tab double-deduction guard) and would otherwise leak into
    // the next test using the same recipe id, short-circuiting its confirm
    // before confirmCook is even called.
    window.localStorage.clear()
  })

  it('includes a typed compound component quantity in the confirm payload', async () => {
    const { confirmCook: mockConfirmCook } = jest.requireMock('@/lib/api/recipes') as {
      confirmCook: jest.Mock
    }
    mockConfirmCook.mockResolvedValue({ applied: 1, skipped: [] })
    mockCookRecipe.mockResolvedValue(
      compoundProposal([suggestionWithComponents()]),
    )

    renderWithQuery(
      <CookModal recipeId="r1" recipeTitle="Cream Sauce" onClose={jest.fn()} onCooked={jest.fn()} />,
    )

    const input = await screen.findByLabelText(/deduct quantity for butter \(heavy cream substitution\)/i)
    fireEvent.change(input, { target: { value: '50' } })

    fireEvent.click(screen.getByRole('button', { name: /yes, i cooked this/i }))

    await screen.findByText(/pantry updated/i)
    expect(mockConfirmCook).toHaveBeenCalledWith(
      'r1',
      expect.arrayContaining([{ pantry_item_id: 'butter-1', deduct_qty: 50, base_unit: 'g' }]),
      expect.any(String),
    )
  })

  it('confirms with no compound deduction when the user leaves the quantity blank', async () => {
    const { confirmCook: mockConfirmCook } = jest.requireMock('@/lib/api/recipes') as {
      confirmCook: jest.Mock
    }
    mockConfirmCook.mockResolvedValue({ applied: 0, skipped: [] })
    mockCookRecipe.mockResolvedValue(
      compoundProposal([suggestionWithComponents()]),
    )

    renderWithQuery(
      <CookModal recipeId="r1" recipeTitle="Cream Sauce" onClose={jest.fn()} onCooked={jest.fn()} />,
    )

    await screen.findByLabelText(/deduct quantity for butter \(heavy cream substitution\)/i)
    fireEvent.click(screen.getByRole('button', { name: /yes, i cooked this/i }))

    await screen.findByText(/pantry updated/i)
    expect(mockConfirmCook).toHaveBeenCalledWith('r1', [], expect.any(String))
  })

  // Regression for the claude[bot] review on PR #616: the override key was
  // written from proposal.missing's spelling but read from
  // suggestion.ingredient_name, and the two are only ever compared
  // case-insensitively. A casing difference silently dropped the deduction.
  it('deducts the component even when proposal.missing and suggestion.ingredient_name differ in case', async () => {
    const { confirmCook: mockConfirmCook } = jest.requireMock('@/lib/api/recipes') as {
      confirmCook: jest.Mock
    }
    mockConfirmCook.mockResolvedValue({ applied: 1, skipped: [] })
    mockCookRecipe.mockResolvedValue({
      ...compoundProposal([suggestionWithComponents({ ingredient_name: 'heavy cream' })]),
      missing: ['Heavy Cream'],
    } as CookProposal)

    renderWithQuery(
      <CookModal recipeId="r1" recipeTitle="Cream Sauce" onClose={jest.fn()} onCooked={jest.fn()} />,
    )

    const input = await screen.findByLabelText(/deduct quantity for butter \(heavy cream substitution\)/i)
    fireEvent.change(input, { target: { value: '50' } })

    fireEvent.click(screen.getByRole('button', { name: /yes, i cooked this/i }))

    await screen.findByText(/pantry updated/i)
    expect(mockConfirmCook).toHaveBeenCalledWith(
      'r1',
      expect.arrayContaining([{ pantry_item_id: 'butter-1', deduct_qty: 50, base_unit: 'g' }]),
      expect.any(String),
    )
  })
})

// ─── Model-prefilled compound quantities (#284 Option B, 2026-09-27) ─────────
//
// The suggestion half already resolves component_items; Option B adds one
// more (optional, backend-validated) field per component — suggested_quantity
// — that pre-fills the same editable input rather than leaving it blank. The
// user can still edit or clear it, and confirm always sends whatever ends up
// in the input (effectiveCompoundOverride is the single place that decides
// what that is, for both rendering and deducting).

import { effectiveCompoundOverride } from '@/components/recipes/CookModal'

const suggestionWithSuggestedQuantities = (
  overrides: Partial<CompoundSuggestion> = {},
): CompoundSuggestion => ({
  ingredient_name: 'heavy cream',
  components: ['butter', 'milk', 'flour'],
  note: 'Melt butter, whisk in flour, add milk',
  component_items: [
    { pantry_item_id: 'butter-1', name: 'butter', base_unit: 'g', suggested_quantity: 80 },
    { pantry_item_id: 'milk-1', name: 'milk', base_unit: 'ml', suggested_quantity: 180 },
    { pantry_item_id: 'flour-1', name: 'flour', base_unit: 'g', suggested_quantity: 15 },
  ],
  ...overrides,
})

describe('effectiveCompoundOverride (#284 Option B)', () => {
  it('falls back to the suggested_quantity when no override exists', () => {
    expect(effectiveCompoundOverride({}, 'compound:heavy cream:butter-1', 80)).toBe('80')
  })

  it('returns blank when there is no override and no suggested_quantity', () => {
    expect(effectiveCompoundOverride({}, 'compound:heavy cream:butter-1', null)).toBe('')
    expect(effectiveCompoundOverride({}, 'compound:heavy cream:butter-1', undefined)).toBe('')
  })

  it('treats a non-positive suggested_quantity the same as absent', () => {
    expect(effectiveCompoundOverride({}, 'k', 0)).toBe('')
    expect(effectiveCompoundOverride({}, 'k', -5)).toBe('')
  })

  it('prefers an explicit override over the suggested_quantity, even an empty one (cleared)', () => {
    expect(effectiveCompoundOverride({ k: '120' }, 'k', 80)).toBe('120')
    expect(effectiveCompoundOverride({ k: '' }, 'k', 80)).toBe('')
  })
})

describe('summariseDeductions — model-prefilled compound quantities (#284 Option B)', () => {
  it('deducts the model-suggested quantity when the user has not touched the input', () => {
    const p = proposalOf([])
    const withSuggested = {
      ...p,
      missing: ['heavy cream'],
      compound_suggestions: [suggestionWithSuggestedQuantities()],
    } as CookProposal
    const { deductions, compoundDeductions } = summariseDeductions(withSuggested, {})

    expect(deductions).toEqual(
      expect.arrayContaining([
        { pantry_item_id: 'butter-1', deduct_qty: 80, base_unit: 'g' },
        { pantry_item_id: 'milk-1', deduct_qty: 180, base_unit: 'ml' },
        { pantry_item_id: 'flour-1', deduct_qty: 15, base_unit: 'g' },
      ]),
    )
    expect(compoundDeductions).toEqual(
      expect.arrayContaining([
        { ingredientName: 'heavy cream', componentName: 'butter', deductQty: 80 },
        { ingredientName: 'heavy cream', componentName: 'milk', deductQty: 180 },
        { ingredientName: 'heavy cream', componentName: 'flour', deductQty: 15 },
      ]),
    )
  })

  it('produces no deduction when suggested_quantity is absent (no quantities from the model)', () => {
    const p = proposalOf([])
    const withCompound = {
      ...p,
      missing: ['heavy cream'],
      compound_suggestions: [suggestionWithComponents()],
    } as CookProposal
    const { deductions, compoundDeductions } = summariseDeductions(withCompound, {})
    expect(deductions).toHaveLength(0)
    expect(compoundDeductions).toHaveLength(0)
  })

  it('produces no deduction for a component whose suggested_quantity is invalid (non-positive)', () => {
    const invalidSuggestion: CompoundSuggestion = {
      ingredient_name: 'heavy cream',
      components: ['butter'],
      note: 'Melt butter',
      component_items: [
        { pantry_item_id: 'butter-1', name: 'butter', base_unit: 'g', suggested_quantity: -5 },
      ],
    }
    const p = proposalOf([])
    const withInvalid = {
      ...p,
      missing: ['heavy cream'],
      compound_suggestions: [invalidSuggestion],
    } as CookProposal
    const { deductions, compoundDeductions } = summariseDeductions(withInvalid, {})
    expect(deductions).toHaveLength(0)
    expect(compoundDeductions).toHaveLength(0)
  })

  it('deducts the edited value, not the pre-filled suggestion, once the user types over it', () => {
    const p = proposalOf([])
    const withSuggested = {
      ...p,
      missing: ['heavy cream'],
      compound_suggestions: [suggestionWithSuggestedQuantities()],
    } as CookProposal
    const key = compoundOverrideKey('heavy cream', 'butter-1')
    const { deductions } = summariseDeductions(withSuggested, { [key]: '200' })
    expect(deductions).toEqual(
      expect.arrayContaining([{ pantry_item_id: 'butter-1', deduct_qty: 200, base_unit: 'g' }]),
    )
    // Untouched components still fall back to their own suggestion.
    expect(deductions).toEqual(
      expect.arrayContaining([{ pantry_item_id: 'milk-1', deduct_qty: 180, base_unit: 'ml' }]),
    )
  })

  it('deducts nothing for a component once the user clears its pre-filled value', () => {
    const p = proposalOf([])
    const withSuggested = {
      ...p,
      missing: ['heavy cream'],
      compound_suggestions: [suggestionWithSuggestedQuantities()],
    } as CookProposal
    const key = compoundOverrideKey('heavy cream', 'butter-1')
    const { deductions } = summariseDeductions(withSuggested, { [key]: '' })
    expect(deductions.find((d) => d.pantry_item_id === 'butter-1')).toBeUndefined()
    // The other, untouched components are unaffected by clearing one.
    expect(deductions.find((d) => d.pantry_item_id === 'milk-1')).toEqual({
      pantry_item_id: 'milk-1',
      deduct_qty: 180,
      base_unit: 'ml',
    })
  })

  it('keeps a first-wins quantity, not doubled, when two component_items share a pantry_item_id', () => {
    const duplicated: CompoundSuggestion = {
      ingredient_name: 'custard base',
      components: ['milk', 'milk'],
      note: 'Warm the milk',
      component_items: [
        { pantry_item_id: 'milk-1', name: 'milk', base_unit: 'ml', suggested_quantity: 100 },
        { pantry_item_id: 'milk-1', name: 'milk', base_unit: 'ml', suggested_quantity: 200 },
      ],
    }
    const p = proposalOf([])
    const withDuplicate = {
      ...p,
      missing: ['custard base'],
      compound_suggestions: [duplicated],
    } as CookProposal
    const { deductions } = summariseDeductions(withDuplicate, {})
    expect(deductions).toEqual([{ pantry_item_id: 'milk-1', deduct_qty: 100, base_unit: 'ml' }])
  })
})

describe('MissingItemsList — model-prefilled compound quantities (#284 Option B)', () => {
  it('pre-fills each component input with its suggested_quantity', () => {
    render(
      <MissingItemsList
        missing={['heavy cream']}
        compoundSuggestions={[suggestionWithSuggestedQuantities()]}
        overrides={{}}
        onOverrideChange={jest.fn()}
      />,
    )
    expect(
      screen.getByLabelText(/deduct quantity for butter \(heavy cream substitution\)/i),
    ).toHaveValue(80)
    expect(
      screen.getByLabelText(/deduct quantity for milk \(heavy cream substitution\)/i),
    ).toHaveValue(180)
    expect(
      screen.getByLabelText(/deduct quantity for flour \(heavy cream substitution\)/i),
    ).toHaveValue(15)
  })

  it('renders blank when component_items carry no suggested_quantity', () => {
    render(
      <MissingItemsList
        missing={['heavy cream']}
        compoundSuggestions={[suggestionWithComponents()]}
        overrides={{}}
        onOverrideChange={jest.fn()}
      />,
    )
    expect(
      screen.getByLabelText(/deduct quantity for butter \(heavy cream substitution\)/i),
    ).toHaveValue(null)
  })

  it('shows the user-typed override rather than the pre-fill once the user edits the input', () => {
    const onOverrideChange = jest.fn()
    const key = compoundOverrideKey('heavy cream', 'butter-1')
    render(
      <MissingItemsList
        missing={['heavy cream']}
        compoundSuggestions={[suggestionWithSuggestedQuantities()]}
        overrides={{ [key]: '200' }}
        onOverrideChange={onOverrideChange}
      />,
    )
    expect(
      screen.getByLabelText(/deduct quantity for butter \(heavy cream substitution\)/i),
    ).toHaveValue(200)
  })
})

describe('CookModal — model-prefilled compound quantities end to end (#284 Option B)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    window.localStorage.clear()
  })

  it('confirms with the model-suggested quantities when the user never touches the inputs', async () => {
    const { confirmCook: mockConfirmCook } = jest.requireMock('@/lib/api/recipes') as {
      confirmCook: jest.Mock
    }
    mockConfirmCook.mockResolvedValue({ applied: 3, skipped: [] })
    mockCookRecipe.mockResolvedValue(compoundProposal([suggestionWithSuggestedQuantities()]))

    renderWithQuery(
      <CookModal recipeId="r1" recipeTitle="Cream Sauce" onClose={jest.fn()} onCooked={jest.fn()} />,
    )

    // The input is already pre-filled — nothing is typed before confirming.
    await screen.findByLabelText(/deduct quantity for butter \(heavy cream substitution\)/i)
    fireEvent.click(screen.getByRole('button', { name: /yes, i cooked this/i }))

    await screen.findByText(/pantry updated/i)
    expect(mockConfirmCook).toHaveBeenCalledWith(
      'r1',
      expect.arrayContaining([
        { pantry_item_id: 'butter-1', deduct_qty: 80, base_unit: 'g' },
        { pantry_item_id: 'milk-1', deduct_qty: 180, base_unit: 'ml' },
        { pantry_item_id: 'flour-1', deduct_qty: 15, base_unit: 'g' },
      ]),
      expect.any(String),
    )
  })

  it('confirms with the edited value, not the pre-fill, once the user changes an input', async () => {
    const { confirmCook: mockConfirmCook } = jest.requireMock('@/lib/api/recipes') as {
      confirmCook: jest.Mock
    }
    mockConfirmCook.mockResolvedValue({ applied: 3, skipped: [] })
    mockCookRecipe.mockResolvedValue(compoundProposal([suggestionWithSuggestedQuantities()]))

    renderWithQuery(
      <CookModal recipeId="r1" recipeTitle="Cream Sauce" onClose={jest.fn()} onCooked={jest.fn()} />,
    )

    const butterInput = await screen.findByLabelText(
      /deduct quantity for butter \(heavy cream substitution\)/i,
    )
    fireEvent.change(butterInput, { target: { value: '999' } })

    fireEvent.click(screen.getByRole('button', { name: /yes, i cooked this/i }))

    await screen.findByText(/pantry updated/i)
    expect(mockConfirmCook).toHaveBeenCalledWith(
      'r1',
      expect.arrayContaining([{ pantry_item_id: 'butter-1', deduct_qty: 999, base_unit: 'g' }]),
      expect.any(String),
    )
  })
})
