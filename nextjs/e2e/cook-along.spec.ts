/**
 * One cook path e2e (Kitchen Answers PRD): every Cook button leads to the
 * cook-along, and the cook-along runs pantry check → steps with timers →
 * finish → deduction → feedback.
 *
 * Deterministic and CI-safe like cook-confirm.spec.ts 4b: the recipe list, the
 * single recipe, the cook match, the confirm, the steps ensure and the AI
 * service's /v1/feedback are all stubbed with page.route(), so nothing touches
 * real pantry data or the model. The feedback stub answers 404, the way the
 * endpoint answers before it ships, to prove finishing never waits on it.
 *
 * Traced files:
 *   - components/recipes/RecipeBook.tsx      — "Cook this recipe" opens RecipeCookAlong
 *   - app/recipes/[id]/cook/page.tsx         — the route chat's "Cook with me" opens
 *   - components/cook/RecipeCookAlong.tsx    — the phases
 *   - components/cook/CookPantryCheck.tsx    — have / swap / missing, grocery key
 *   - components/cook/CookFeedbackStep.tsx   — thumbs, would make again, Skip
 *   - lib/api/feedback.ts                    — POST {AI}/v1/feedback, fail-soft
 */

import type { Page } from '@playwright/test';
import { test, expect } from './fixtures/auth';

interface Seen {
  confirm: { recipe_id: string; deductions: Array<{ pantry_item_id: string }> } | null;
  feedback: unknown[];
}

const RECIPE_ID = 'e2e-cook-along-1';

const RECIPE = {
  id: RECIPE_ID,
  user_id: 'e2e-user',
  title: 'E2E Garlic Noodles',
  description: 'Fixture recipe for the one cook path.',
  ingredients: ['200 g noodles', '3 cloves garlic', '50 ml cream'],
  instructions: ['Boil the noodles for 1 minute.', 'Toss with the garlic.'],
  servings: 2,
  created_at: '2026-01-01T00:00:00Z',
};

function match(overrides: Record<string, unknown> = {}) {
  return {
    ingredient_name: 'noodles',
    ingredient_qty: 200,
    ingredient_unit: 'g',
    pantry_item_id: 'pantry-noodles',
    pantry_item_name: 'Noodles',
    pantry_qty_available: 500,
    deduct_qty: 200,
    base_unit: 'g',
    status: 'ready',
    shortfall: null,
    match_type: 'exact',
    substitution_note: null,
    ...overrides,
  };
}

const PROPOSAL = {
  recipe_id: RECIPE_ID,
  recipe_title: RECIPE.title,
  matches: [
    match(),
    match({
      ingredient_name: 'garlic',
      ingredient_qty: 3,
      ingredient_unit: 'cloves',
      pantry_item_id: 'pantry-shallot',
      pantry_item_name: 'Shallot',
      deduct_qty: 1,
      base_unit: 'count',
      status: 'substitute',
      match_type: 'substitute',
      substitution_note: 'A shallot gives a milder bite.',
    }),
    match({
      ingredient_name: 'cream',
      pantry_item_id: null,
      pantry_item_name: null,
      deduct_qty: null,
      base_unit: null,
      status: 'missing',
      match_type: 'none',
    }),
  ],
  missing: ['cream'],
  unit_conflicts: [],
};

async function stubCookAlong(page: Page): Promise<Seen> {
  const seen: Seen = { confirm: null, feedback: [] };

  // The list is fetched paginated (`/api/recipes?limit=…&offset=…`), which an
  // exact '/api/recipes' glob never matches: match on the path instead.
  await page.route((url) => url.pathname === '/api/recipes', async (route) => {
    if (route.request().method() === 'GET') {
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ recipes: [RECIPE] }) });
    } else {
      await route.continue();
    }
  });
  await page.route(`/api/recipes/${RECIPE_ID}`, async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(RECIPE) });
  });
  // No structured steps: the regex timer chip ("1 minute") is the one shown.
  await page.route(`/api/ai/recipes/${RECIPE_ID}/steps/ensure`, async (route) => {
    await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'stub' }) });
  });
  await page.route('/api/ai/recipes/cook', async (route) => {
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(PROPOSAL) });
  });
  await page.route('/api/ai/recipes/cook/confirm', async (route) => {
    seen.confirm = JSON.parse(route.request().postData() ?? '{}');
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, deductions_applied: 2, deductions_requested: 2, deductions_skipped: [] }),
    });
  });
  await page.route('**/v1/feedback', async (route) => {
    seen.feedback.push(JSON.parse(route.request().postData() ?? '{}'));
    await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ detail: 'Not Found' }) });
  });
  return seen;
}

async function pantryCheckThenCook(page: Page) {
  // Step one: the pantry check.
  await expect(page.getByTestId('guided-cook-prep')).toContainText('pantry check', { timeout: 10_000 });
  await expect(page.getByTestId('cook-pantry-check-have')).toContainText('noodles');
  await expect(page.getByTestId('cook-pantry-check-swap')).toContainText('garlic → Shallot');
  await expect(page.getByTestId('cook-pantry-check-missing')).toContainText('cream');
  await page.getByTestId('cook-pantry-check-add').click();
  await expect(page.getByTestId('cook-pantry-check-added')).toContainText('Added 1');

  // The steps, with a timer.
  await page.getByTestId('guided-cook-next').click();
  await expect(page.getByTestId('guided-cook-step-1')).toBeVisible();
  // Scoped to the flow: the recipe page underneath has its own timer chips.
  await page.getByTestId('guided-cook-flow').getByTestId('step-timer-chip').first().click();
  await expect(page.getByTestId('timer-dock')).toBeVisible();
  await page.getByTestId('guided-cook-next').click();
  await expect(page.getByTestId('guided-cook-step-2')).toBeVisible();
  await page.getByTestId('guided-cook-next').click();
  await expect(page.getByTestId('guided-cook-done')).toBeVisible();
}

test.describe('one cook path (stubbed, CI-safe)', () => {
  test('recipe → Cook → pantry check → steps with a timer → finish → deduction → feedback', async ({ page }) => {
    const seen = await stubCookAlong(page);

    await page.goto('/recipes');
    await page.getByRole('button', { name: `Open recipe: ${RECIPE.title}` }).click();
    await page.getByRole('button', { name: 'Cook this recipe' }).click();

    await pantryCheckThenCook(page);

    // Finish: the existing deduction path.
    await page.getByTestId('guided-cook-deduct').click();
    await page.getByRole('button', { name: 'Yes, I cooked this' }).click();
    await expect.poll(() => seen.confirm).not.toBeNull();
    expect(seen.confirm?.recipe_id).toBe(RECIPE_ID);
    expect(seen.confirm?.deductions.map((d) => d.pantry_item_id).sort()).toEqual(['pantry-noodles', 'pantry-shallot']);

    // Feedback: sent, and a 404 from the endpoint does not hold the cook up.
    await expect(page.getByTestId('cook-feedback')).toContainText('Pantry updated!', { timeout: 8_000 });
    await page.getByTestId('cook-feedback-up').click();
    await page.getByTestId('cook-feedback-again-yes').click();
    await page.getByTestId('cook-feedback-submit').click();
    await expect.poll(() => seen.feedback.length).toBe(1);
    expect(seen.feedback[0]).toEqual({
      recipe_id: RECIPE_ID,
      thumb: 'up',
      would_make_again: true,
    });
    await expect(page.getByTestId('guided-cook-flow')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Cook this recipe' })).toBeVisible();
  });

  test("chat's Cook route: the same cook-along, abandoned from the ✕ with no deduction", async ({ page }) => {
    const seen = await stubCookAlong(page);

    await page.goto(`/recipes/${RECIPE_ID}/cook?from=chat`);
    await expect(page.getByTestId('guided-cook-prep')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('guided-cook-next').click();
    await expect(page.getByTestId('guided-cook-step-1')).toBeVisible();

    await page.getByTestId('guided-cook-exit-header').click();
    // Back to the conversation: `/chat` hands off to the Ask Bubbles overlay over
    // the kitchen home (Kitchen Answers PRD), resuming the thread.
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByRole('dialog', { name: 'Ask Bubbles' })).toBeVisible();
    expect(seen.confirm).toBeNull();
    expect(seen.feedback).toHaveLength(0);
  });
});
