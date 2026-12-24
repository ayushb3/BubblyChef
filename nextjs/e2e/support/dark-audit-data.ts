/**
 * Made-up data for the dark contrast audit (e2e/dark-contrast.spec.ts). Every
 * data call the screens make is answered from here, so nothing is read from or
 * written to the shared account and no model is called.
 */

const day = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

const item = (id: string, name: string, category: string, location: string, days: number, quantity = 1, unit = 'item') => ({
  id, user_id: 'u', name, category, location, quantity, unit,
  expiry_date: day(days), estimated_expiry: days > 5,
  days_until_expiry: days, is_expired: days < 0, is_expiring_soon: days >= 0 && days <= 3,
  created_at: '2026-01-01T00:00:00Z', added_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
});

export const PANTRY = [
  item('p1', 'Milk', 'dairy', 'fridge', -1, 1, 'gallon'),
  item('p2', 'Spinach', 'produce', 'fridge', 1, 1, 'bag'),
  item('p3', 'Chicken thighs', 'meat', 'fridge', 2, 500, 'g'),
  item('p4', 'Eggs', 'dairy', 'fridge', 14, 12),
  item('p5', 'Salmon', 'seafood', 'freezer', 60, 2),
  item('p6', 'Peas', 'frozen', 'freezer', 90, 1, 'bag'),
  item('p7', 'Rice', 'dry_goods', 'pantry', 200, 2, 'kg'),
  item('p8', 'Soy sauce', 'condiments', 'pantry', 300),
  item('p9', 'Crackers', 'snacks', 'pantry', 4),
  item('p10', 'Orange juice', 'beverages', 'fridge', 8),
  item('p11', 'Bananas', 'produce', 'counter', 3, 5),
];

const step = (text: string, label: string, duration_minutes: number, hands_on: boolean, depends_on: number[] = []) => ({
  text, label, duration_minutes, hands_on, ongoing_label: hands_on ? null : `${label} continues`,
  duration_estimated: false, depends_on, exclusive: [],
});

const recipe = (id: string, title: string, extra: object = {}) => ({
  id, user_id: 'u', title, description: 'A quick weeknight plate with what you have.',
  ingredients: ['200 g rice', '2 eggs', '1 bag spinach', '50 ml cream'],
  instructions: ['Boil the rice for 12 minutes.', 'Fry the eggs for 3 minutes.', 'Fold in the spinach.'],
  steps: [
    step('Boil the rice for 12 minutes.', 'Boil rice', 12, false),
    step('Fry the eggs for 3 minutes.', 'Fry eggs', 3, true),
    step('Fold in the spinach.', 'Fold spinach', 2, true, [0, 1]),
  ],
  servings: 2, total_time_minutes: 20, prep_time_minutes: 5, cook_time_minutes: 15,
  difficulty: 'Easy', tags: ['vegetarian', 'quick'], cuisine: 'Japanese', is_favorite: false, is_draft: false,
  created_at: '2026-01-01T00:00:00Z', ...extra,
});

export const R1 = recipe('r1', 'Spinach egg fried rice', { is_favorite: true });
const R2 = recipe('r2', 'Sesame cucumber salad');
const R3 = recipe('r3', 'Miso soup');
const RECIPES = [R1, R2, R3];

const MEAL = {
  id: 'm1', user_id: 'u', title: 'Fried rice night', servings: 2, is_draft: false,
  constraints: { kitchen_limits: [], exclusive_tags: [], recipe_constraints: {} },
  created_at: '2026-01-01T00:00:00Z',
  dishes: [
    { role: 'main', position: 0, recipe: R1 },
    { role: 'side', position: 1, recipe: R2 },
    { role: 'side', position: 2, recipe: R3 },
  ],
};
const MEALS = [{
  id: 'm1', title: MEAL.title, servings: 2, is_draft: false,
  dishes: MEAL.dishes.map((d) => ({ role: d.role, position: d.position, recipe_id: d.recipe.id, title: d.recipe.title, total_time_minutes: 20 })),
}];

const match = (name: string, id: string | null, status: string, extra: object = {}) => ({
  ingredient_name: name, ingredient_qty: 1, ingredient_unit: 'item', pantry_item_id: id,
  pantry_item_name: id ? name : null, pantry_qty_available: id ? 5 : null, deduct_qty: id ? 1 : null,
  base_unit: id ? 'count' : null, status, shortfall: null, match_type: id ? 'exact' : 'none',
  substitution_note: null, ...extra,
});
const MATCHES = [
  match('rice', 'p7', 'ready'),
  match('eggs', 'p4', 'ready'),
  match('spinach', 'p2', 'substitute', { match_type: 'substitute', substitution_note: 'Kale also works.' }),
  match('cream', null, 'missing'),
];
const COOK = { recipe_id: 'r1', recipe_title: R1.title, matches: MATCHES, missing: ['cream'], unit_conflicts: [] };
const MEAL_COOK = {
  proposal_type: 'meal_cook', meal_id: 'm1', meal_title: MEAL.title, servings: 2,
  dishes: MEAL.dishes.map((d) => ({ recipe_id: d.recipe.id, title: d.recipe.title, role: d.role, position: d.position, ingredients_source: 'recipe' })),
  matches: MATCHES.map((m) => ({
    ...m,
    sources: ['r1', 'r2'].map((id, i) => ({ recipe_id: id, dish_title: RECIPES[i].title, ingredient_name: m.ingredient_name, ingredient_qty: 1, ingredient_unit: 'item' })),
  })),
  missing: ['cream'], missing_sources: { cream: ['r1', 'r2'] }, missing_notes: {},
  unit_conflicts: [], compound_suggestions: [], expired_items: [],
};

export const SUGGESTIONS = {
  state: 'ok', window: 'dinner', window_date: day(0), variant: 0, generated_at: new Date().toISOString(),
  allergies_unchecked: true,
  picks: [
    { kind: 'saved', generated: false, recipe_id: 'r1', title: R1.title, why: 'uses your spinach', total_time_minutes: 20, uses: ['spinach'], missing_count: 0, ingredients: [] },
    { kind: 'generated', generated: true, recipe_id: null, title: 'Herb omelette', why: 'a quick idea', total_time_minutes: 10, uses: [], missing_count: null, ingredients: ['eggs', 'chives'] },
  ],
};

const scanned = (name: string, category: string, confidence: number) => ({
  name, quantity: 1, unit: 'item', category, location: 'fridge', confidence, raw_text: `${name.toUpperCase()} 1.99`,
});
const SCAN = {
  ocr_text: 'GROCERY MART', total_items: 4,
  ready_to_add: [scanned('Eggs', 'dairy', 0.95), scanned('Whole Milk', 'dairy', 0.92)],
  needs_review: [scanned('Org Cane Sugar', 'dry_goods', 0.55)],
  skipped: ['BAG FEE 0.10'], warnings: ['One line was hard to read.'],
};

const VIDEO_IDS = ['7400000000000000001', '7400000000000000002', '7400000000000000003'];
export const EXPORT_FILE = JSON.stringify({
  'Likes and Favorites': {
    'Favorite Videos': {
      FavoriteVideoList: VIDEO_IDS.map((id, i) => ({ Date: `2026-01-0${i + 1} 10:00:00`, Link: `https://www.tiktokv.com/share/video/${id}/` })),
    },
  },
});

/** The answer to a CRUD route (`/api/...` on the app's own origin); null for a write with no stub. */
export function apiAnswer(url: URL, method: string, sent: string | null): { status?: number; body: unknown } | null {
  const p = url.pathname;
  if (p === '/api/pantry/expiring') return { body: { items: PANTRY.filter((i) => i.days_until_expiry <= 3), count: 4 } };
  if (p === '/api/pantry/bulk') return { status: 201, body: { count: 3, items: PANTRY.slice(0, 3) } };
  if (p.startsWith('/api/pantry/')) return { body: PANTRY[1] };
  // The recipe page's ingredient tags: one of each, so all three are drawn.
  if (p === '/api/ai/pantry/match-ingredients') {
    const { ingredients } = JSON.parse(sent ?? '{}') as { ingredients: (string | { name: string })[] };
    return {
      body: {
        matches: ingredients.map((line, i) => ({
          name: typeof line === 'string' ? line : line.name,
          status: ['have', 'low', 'missing'][i % 3], pantry_qty_available: 1, shortfall: 1,
        })),
      },
    };
  }
  if (p === '/api/pantry') return { body: { items: PANTRY, total_count: PANTRY.length, expiring_soon_count: 3, expired_count: 1 } };
  if (p === '/api/recipes/import/preview') {
    return { body: { previews: VIDEO_IDS.map((video_id) => ({ video_id, caption: 'Crispy rice with egg', author: 'made_up' })) } };
  }
  if (p === '/api/recipes/import') return { body: { title: 'Crispy rice', source_platform: 'tiktok', ingredients: ['rice'], instructions: ['Fry it.'] } };
  if (p === '/api/recipes') {
    return method === 'GET' ? { body: { recipes: RECIPES, total_count: 3, limit: 50, offset: 0 } } : { status: 201, body: R1 };
  }
  if (p.startsWith('/api/recipes/')) return { body: RECIPES.find((r) => p.endsWith(r.id)) ?? R1 };
  if (p === '/api/meals') return { body: { meals: url.searchParams.get('drafts') ? [] : MEALS } };
  if (p.startsWith('/api/meals/')) return { body: MEAL };
  if (p === '/api/decorations') return { body: { decorations: [], total: 0 } };
  if (p === '/api/bubbles') return { body: { balance: 320, recent: [], streak_weeks: 2, wasted_this_week: 0 } };
  if (p === '/api/recap') {
    return { body: { recap: { week: '2026-W50', start: day(-9), end: day(-3), cooks: 3, dishes: [R1.title, R3.title], rescued: 2 } } };
  }
  if (p === '/api/kitchen/offer') return { body: null };
  if (p === '/api/ai/suggestions') return { body: SUGGESTIONS };
  if (p === '/api/ai/dashboard/daily') {
    return { body: { tip: { text: 'Salt your pasta water well.', category: 'technique' }, suggestion: null, generated_at: new Date().toISOString(), source: 'fallback' } };
  }
  if (p === '/api/ai/scan') return { body: SCAN };
  if (p === '/api/ai/recipes/cook') return { body: COOK };
  if (p === '/api/ai/meals/cook') return { body: MEAL_COOK };
  if (p.endsWith('/confirm')) return { body: { success: true, deductions_applied: 2, deductions_requested: 2, deductions_skipped: [] } };
  if (p.endsWith('/steps/ensure')) return { body: { steps: R1.steps } };
  if (p.endsWith('meal-to-buy')) return { body: { items: ['cream'], meal_to_buy: ['cream'] } };
  if (p.startsWith('/api/ai/workflows/apply')) return { body: { success: true, applied_count: 2, failed_count: 0, errors: [] } };
  return method === 'GET' ? { status: 404, body: {} } : null;
}

// ── chat ────────────────────────────────────────────────────────────────────

const turn = (role: string, content: string, intent: string | null = null) =>
  ({ role, content, intent, proposal: null, metadata: null, created_at: '2026-01-01T11:00:00Z' });

export const HISTORY = [
  turn('user', 'how long does rice keep?'),
  turn('assistant', 'Cooked rice keeps **four days** in the fridge. Reheat it until steaming.\n\n- cool it fast\n- cover it', 'general_chat'),
];

const action = (action_type: string, name: string, quantity: number, unit: string) => ({
  action_type, confidence: 0.9, item: { name, quantity, unit, category: 'produce', location: 'fridge' },
});

/** One assistant reply per kind of card the thread can draw. */
export const REPLIES: Record<string, object> = {
  pantry: {
    intent: 'pantry_update',
    assistant_message: 'Here is what I would change.',
    proposal: { actions: [action('add', 'Apples', 4, 'item'), action('remove', 'Milk', 1, 'gallon'), action('use', 'Rice', 1, 'kg'), action('update', 'Eggs', 6, 'item')] },
    metadata: { clarification_suggestions: [{ term: 'veggies', suggestions: ['carrots', 'peppers'] }] },
  },
  saved: {
    intent: 'saved_recipe_lookup',
    assistant_message: 'You have these saved.',
    metadata: { saved_recipes: [R3, R2], matches: [R3, R2], recipes: [R3, R2] },
  },
  brainstorm: {
    intent: 'recipe_brainstorm',
    assistant_message: 'Three ideas for tonight.',
    metadata: { brainstorm_ideas: ['Miso noodle soup', 'Egg fried rice'], allergies_unchecked: true },
  },
  card: {
    intent: 'recipe_card',
    assistant_message: 'Try this one.',
    proposal: { recipe: R2 },
  },
  choice: {
    intent: 'recipe_card',
    assistant_message: 'Tweak this one, or start fresh?',
    next_action: 'confirm_choice',
    metadata: {
      confirm_options: [
        { label: 'Tweak it', forced_intent: 'recipe_refine' },
        { label: 'Start fresh', forced_intent: 'recipe_card' },
      ],
    },
  },
  amendment: {
    intent: 'cooking_help',
    assistant_message: 'Swapped the cream for yoghurt.',
    proposal: {
      proposal_type: 'recipe_amendment', recipe_id: 'r1', recipe_title: R1.title, change_summary: 'Yoghurt for cream.',
      amended_ingredients: [{ name: 'rice', quantity: 200, unit: 'g' }, { name: 'yoghurt', quantity: 50, unit: 'ml', optional: true }],
    },
  },
};

export function replyStream(key: string, conversationId: string): string {
  const reply = REPLIES[key] as { assistant_message: string };
  const envelope = {
    request_id: `req-${key}`, workflow_id: '', conversation_id: conversationId, proposal: null,
    confidence: { overall: 0.9 }, requires_review: false, next_action: 'none', ...reply,
    metadata: { follow_ups_pending: false, ...(REPLIES[key] as { metadata?: object }).metadata },
  };
  return (
    `event: token\ndata: ${JSON.stringify({ type: 'token', content: reply.assistant_message })}\n\n` +
    `event: envelope\ndata: ${JSON.stringify({ type: 'envelope', data: envelope })}\n\n`
  );
}
