/**
 * Kitchen Answers: the home answer card and rescue strip, end to end.
 *
 * home → the card shows the window's picks with their "why" → "Use this" on a
 * rescue item narrows the picks → tapping a pick opens the recipe, whose Cook
 * button leads to the cook-along.
 *
 * Deterministic and CI-safe: the picks (`/api/ai/suggestions`, the proxy for
 * the AI service's `GET /v1/suggestions`), the pantry, the daily tip and the
 * recipe are stubbed with page.route(), so nothing touches real data or a model.
 *
 * Traced files:
 *   - components/kitchen/KitchenAnswers.tsx  — picks, variant, rescue filter, tracking
 *   - components/kitchen/AnswerCard.tsx      — the card
 *   - components/kitchen/RescueStrip.tsx     — the strip
 *   - lib/api/suggestions.ts                 — GET /api/ai/suggestions
 */

import { test, expect } from './fixtures/auth';

const RECIPE_ID = 'e2e-answer-card-1';

const RECIPE = {
  id: RECIPE_ID,
  user_id: 'e2e-user',
  title: 'E2E Spinach Pasta',
  description: 'Fixture recipe for the answer card.',
  ingredients: ['200 g pasta', '100 g spinach'],
  instructions: ['Boil the pasta.', 'Stir in the spinach.'],
  servings: 2,
  created_at: '2026-01-01T00:00:00Z',
};

const SUGGESTIONS = {
  state: 'ok',
  window: 'dinner',
  window_date: '2026-12-03',
  variant: 0,
  generated_at: '2026-12-03T18:00:00Z',
  picks: [
    {
      kind: 'saved', generated: false, recipe_id: RECIPE_ID, title: RECIPE.title,
      why: 'uses your spinach', total_time_minutes: 20, uses: ['spinach', 'pasta'],
      missing_count: 0, ingredients: [],
    },
    {
      kind: 'saved', generated: false, recipe_id: 'e2e-answer-card-2', title: 'E2E Egg Fried Rice',
      why: 'you have everything for it', total_time_minutes: 15, uses: ['rice', 'eggs'],
      missing_count: 0, ingredients: [],
    },
    {
      kind: 'generated', generated: true, recipe_id: null, title: 'E2E Herb Omelette',
      why: 'a quick idea', total_time_minutes: 10, uses: [], missing_count: null,
      ingredients: ['eggs', 'chives'],
    },
  ],
};

function pantryItem(id: string, name: string, days: number) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return {
    id,
    name,
    quantity: 1,
    unit: 'bag',
    category: 'produce',
    location: 'fridge',
    expiry_date: d.toISOString().slice(0, 10),
    days_until_expiry: days,
    is_expired: false,
    is_expiring_soon: days <= 3,
  };
}

const PANTRY = [pantryItem('e2e-spinach', 'Spinach', 1), pantryItem('e2e-rice', 'Rice', 30)];

const json = (body: unknown) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });

test.describe('home answer card', () => {
  test.beforeEach(async ({ page }) => {
    await page.route('**/api/ai/suggestions**', (route) => route.fulfill(json(SUGGESTIONS)));
    await page.route('**/api/pantry', (route) =>
      route.request().method() === 'GET'
        ? route.fulfill(json({ items: PANTRY, total_count: PANTRY.length }))
        : route.continue(),
    );
    await page.route('**/api/ai/dashboard/daily**', (route) =>
      route.fulfill(
        json({
          tip: { text: 'Salt your pasta water well.', category: 'technique' },
          suggestion: null,
          generated_at: '2026-12-03T12:00:00.000Z',
          source: 'fallback',
        }),
      ),
    );
    await page.route(`**/api/recipes/${RECIPE_ID}`, (route) => route.fulfill(json(RECIPE)));
  });

  test('home → pick → recipe, with the rescue strip narrowing the picks', async ({ page }) => {
    await page.goto('/');

    const card = page.getByTestId('answer-card');
    await expect(card.getByRole('heading', { name: 'Dinner tonight' })).toBeVisible();
    const picks = card.getByTestId('answer-card-pick');
    await expect(picks).toHaveCount(3);
    await expect(picks.first()).toContainText('uses your spinach');
    await expect(picks.nth(2).getByTestId('pick-generated-label')).toHaveText('New idea');

    // The rescue strip: spinach expires tomorrow; rice is a month out and not listed.
    const strip = page.getByTestId('rescue-strip');
    await expect(strip).toContainText('Spinach');
    await expect(strip).toContainText('expires tomorrow');
    await expect(strip).not.toContainText('Rice');
    await strip.getByRole('button', { name: /use the spinach/i }).click();
    await expect(picks).toHaveCount(1);
    await expect(card).toContainText('Using your Spinach');

    await picks.first().click();
    await expect(page).toHaveURL(new RegExp(`/recipes/${RECIPE_ID}$`));
    await expect(page.getByText(RECIPE.title).first()).toBeVisible();
    const cook = page.getByRole('link', { name: 'Cook this recipe' });
    await expect(cook).toHaveAttribute('href', `/recipes/${RECIPE_ID}/cook`);
    await cook.click();
    await expect(page).toHaveURL(new RegExp(`/recipes/${RECIPE_ID}/cook$`));
  });

  test('an empty pantry asks to scan, and the scan button opens the scan sheet', async ({ page }) => {
    await page.route('**/api/ai/suggestions**', (route) =>
      route.fulfill(json({ ...SUGGESTIONS, state: 'empty_pantry', picks: [] })),
    );
    await page.goto('/');
    await expect(page.getByTestId('answer-card-empty')).toBeVisible();
    await page.getByRole('button', { name: /scan a receipt/i }).click();
    await expect(page.getByRole('dialog')).toBeVisible();
  });

  test('a failing endpoint shows a calm error, not a broken home', async ({ page }) => {
    await page.route('**/api/ai/suggestions**', (route) =>
      route.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"down"}' }),
    );
    await page.goto('/');
    await expect(page.getByTestId('answer-card-error')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  });
});
