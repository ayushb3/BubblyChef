/**
 * Types for AI recipe generation and refinement.
 */

/**
 * A structured recipe step (issue #648 / #647 "Structured steps").
 *
 * Stored in the new nullable `recipes.steps` JSONB column, alongside the
 * unchanged `instructions` string list — `text` here always matches the
 * corresponding `instructions` entry verbatim. `steps: null` on a recipe
 * means "not yet structured"; every string reader of `instructions` keeps
 * working unchanged whether or not `steps` is present.
 *
 * Wire format is snake_case, as specced and as the AI service sends it —
 * left as-is here rather than remapped to camelCase so payloads pass through
 * untouched.
 */
export interface Step {
  /** Full instruction text — identical to the matching `instructions` entry. */
  text: string
  /** Short imperative, 2-5 words, e.g. "Boil the pasta". */
  label: string
  /** Short subject-plus-verb clause for a step in progress, e.g. "the pasta boils". Required for hands-off steps. */
  ongoing_label: string | null
  /** Whole minutes, 1-240. */
  duration_minutes: number
  /** True when code (not the model) supplied `duration_minutes`. */
  duration_estimated: boolean
  hands_on: boolean
  /** Indices of earlier steps in the same recipe that must finish first. Always an explicit array. */
  depends_on: number[]
  /** Kitchen-limit tags (e.g. "pan"), usually empty. */
  exclusive: string[]
}

export interface RecipeConstraints {
  prompt: string
  cuisine?: string | null
  max_time_minutes?: number | null
  dietary?: string[]
  difficulty?: string | null
  servings?: number | null
  use_pantry?: boolean
}

export interface RecipeIngredient {
  name: string
  /** Matches the backend contract (`quantity: float | None`) — never a string. */
  quantity?: number | null
  unit?: string | null
  preparation?: string | null
  optional?: boolean
}

export interface IngredientStatus {
  name: string
  status: 'have' | 'missing' | 'partial'
  pantry_item_name?: string | null
}

export interface GeneratedRecipe {
  id?: string
  title: string
  description?: string | null
  prep_time_minutes?: number | null
  cook_time_minutes?: number | null
  total_time_minutes?: number | null
  servings?: number | null
  /**
   * Ingredients are stored as `RecipeIngredient` objects when a recipe is
   * AI-generated or URL-imported, but `RecipeEditModal` flattens them to
   * plain strings on save — both shapes exist in the DB (#315). Use
   * `ingredientLabel()` from `@/lib/recipe-helpers` to render either.
   */
  ingredients: (string | RecipeIngredient)[]
  instructions: string[]
  /**
   * Structured steps alongside `instructions` (issue #648). `null` means the
   * generation path hasn't produced them yet, or (for an older/URL-imported
   * recipe) they haven't been derived — same "not yet structured" meaning as
   * the DB column.
   */
  steps?: Step[] | null
  cuisine?: string | null
  meal_type?: string | null
  dietary_tags?: string[]
  difficulty?: string | null
  tips?: string[]
  source_url?: string | null
  source_platform?: string | null
  /** The saved allergies couldn't be read for this recipe (issue #968). Never saved. */
  allergies_unchecked?: boolean
}

export interface GenerateRecipeResponse {
  recipe: GeneratedRecipe
  ingredients_status: IngredientStatus[]
  missing_count: number
  have_count: number
  partial_count: number
  pantry_match_score: number
  /**
   * Set by a refine (issue #500) when the user's own saved recipe still carries an
   * ingredient on their allergy list. The recipe is kept as they made it; this says so.
   */
  allergy_warning?: string | null
}

export interface RefineRecipeRequest {
  recipe: Record<string, unknown>
  prompt: string
}

// ---------------------------------------------------------------------------
// Cook-a-recipe / pantry deduction types
// ---------------------------------------------------------------------------

export type IngredientMatchStatus =
  | 'ready'
  | 'substitute'
  | 'shortfall'
  /**
   * The pantry has the ingredient, but the recipe counts pieces of it
   * (4 slices) against a row counting packages (1 loaf). Satisfied for
   * cook-readiness; nothing is deducted. See #222.
   */
  | 'imprecise'
  | 'unit_conflict'
  | 'missing'
  /**
   * A culinary staple (salt, pepper, oil, …) presumed on hand even when not
   * in the pantry. Collapsed into one summary line in the cook UI (#305).
   * Never counted as missing — a recipe whose only absent ingredients are
   * staples is fully makeable.
   */
  | 'assumed'
  /**
   * A seasoning line with no amount ("salt and pepper", "to taste"). Never
   * matched to a pantry row, nothing is deducted or asked for. Shown as one quiet
   * "Not deducted: to taste" line and left out of the footer counts (#756).
   */
  | 'to_taste'

/** How the pantry item was found, recorded separately from status. */
export type IngredientMatchType = 'exact' | 'substitute' | 'none'

export interface IngredientMatch {
  ingredient_name: string
  ingredient_qty: number | null
  ingredient_unit: string | null
  pantry_item_id: string | null
  pantry_item_name: string | null
  pantry_qty_available: number | null
  deduct_qty: number | null
  base_unit: string | null
  status: IngredientMatchStatus
  shortfall: number | null
  /**
   * True when `deduct_qty` rests on a typical figure rather than an exact
   * conversion (an onion is ~150 g, a cup of flour ~127 g, a can of tomatoes
   * 14.5 oz). It is still deducted; the review shows it as "≈". Absent on
   * older responses, which means exact.
   */
  approximate?: boolean
  /**
   * A substitute with too little stock is status 'shortfall' but still
   * match_type 'substitute', so the swap note shows alongside the shortfall.
   */
  match_type: IngredientMatchType
  substitution_note: string | null
}

/**
 * One pantry item backing a compound substitution, ready to deduct.
 *
 * The user types (or, since Option B, edits/confirms a pre-filled) an
 * amount per component in the cook modal — nothing deducts until they
 * confirm, the same pattern as a unit_conflict row. See
 * `suggested_quantity` below for the pre-fill itself (#284 Option B).
 */
export interface CompoundComponent {
  pantry_item_id: string
  /** Matches the corresponding entry in CompoundSuggestion.components. */
  name: string
  /** Base unit the user's typed quantity is interpreted in (count | ml | g). */
  base_unit: string | null
  /**
   * Model-suggested quantity in base_unit, pre-filling this component's
   * editable input (#284 Option B). Null/absent when the model gave no
   * quantity, or one the backend's validation dropped — the input then
   * starts blank, same as before Option B. The user can edit or clear a
   * pre-filled value; whatever ends up in the input is what confirm sends.
   */
  suggested_quantity?: number | null
}

/**
 * A multi-item substitution the model proposes for a missing ingredient.
 * The suggestion is advisory — the ingredient stays in CookProposal.missing —
 * but component_items lets the user opt into deducting the components once
 * they type a quantity for each and confirm (#284). Since Option B
 * (2026-09-27) each component's input starts pre-filled with its
 * `suggested_quantity` where the model provided a valid one.
 */
export interface CompoundSuggestion {
  ingredient_name: string
  /** Pantry item names to combine — all exist in the user's pantry. */
  components: string[]
  /** Short instruction for the cook, e.g. "Melt butter, whisk in flour, add milk" */
  note: string
  /** Same items as `components`, resolved to pantry rows for deduction. May be empty. */
  component_items?: CompoundComponent[]
}

/**
 * An ingredient match that is backed by an expired pantry row.
 * Returned inside CookProposal.expired_items — never empty unless all
 * matched ingredients come from fresh rows.
 */
export interface ExpiredMatchedItem {
  /** Ingredient name from the recipe */
  ingredient_name: string
  /** Name of the expired pantry row */
  pantry_item_name: string
  /** How many days past expiry (always >= 1) */
  days_expired: number
}

export interface CookProposal {
  recipe_id: string
  recipe_title: string
  matches: IngredientMatch[]
  missing: string[]
  unit_conflicts: Array<{ ingredient: string; recipe_unit: string; pantry_unit: string }>
  /** Advisory compound substitutions — never deducted. Default: []. */
  compound_suggestions?: CompoundSuggestion[]
  /** Sparse map of ingredient name → short explanation for why no pantry substitute exists. */
  missing_notes?: Record<string, string>
  /**
   * Matched ingredients whose backing pantry row is expired.
   * Non-blocking — show a warning banner; user can still proceed.
   * Absent / empty array when all matches come from fresh rows.
   */
  expired_items?: ExpiredMatchedItem[]
}

export interface DeductionItem {
  pantry_item_id: string
  deduct_qty: number
  base_unit: string
}

/**
 * Response from `POST /v1/recipes/cook/confirm` (proxied via
 * `/api/ai/recipes/cook/confirm`). `deductions_skipped` lists the pantry item
 * ids the server refused to deduct (row gone, no base unit) — issue #621.
 */
export interface CookConfirmResponse {
  success: true
  deductions_applied: number
  deductions_requested: number
  deductions_skipped: string[]
  /** This cook was saved by an earlier try, so this one deducted nothing more (#966). */
  already_confirmed: boolean
}

/**
 * Response from `POST /v1/recipes/{recipe_id}/steps/ensure` (proxied via
 * `/api/ai/recipes/[id]/steps/ensure`). `derived` is true the first time the
 * model actually supplied step metadata for this recipe; false when the
 * route just returned steps that already existed (idempotent re-call).
 */
export interface EnsureStepsResponse {
  recipe_id: string
  steps: Step[]
  derived: boolean
}
