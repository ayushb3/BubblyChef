/**
 * The /pantry page (issue #952), end to end.
 *
 * Saved → the Pantry tab opens a page of its own, with "Use soon" first → the place
 * chips and the search narrow it → an edit or a typed add shows without a reload →
 * one Back returns to Saved. Also: the old addresses, a failed read, and a running
 * timer that must not cover the last row or the bulk actions.
 *
 * Deterministic and CI-safe: the pantry is a list held in this file, served and
 * changed through page.route(), so nothing touches real data or a model.
 *
 * Traced files:
 *   - app/pantry/page.tsx                   — redirects, ?expiry=
 *   - components/pantry/PantryPage.tsx      — the page
 *   - hooks/usePantryData.ts, useStorageList.ts — reads, edits, list state
 *   - components/layout/BottomNav.tsx       — the tab
 *   - components/timers/TimerDock.tsx       — publishes --timer-dock-h
 */

import type { Locator, Page } from '@playwright/test';
import { test, expect } from './fixtures/auth';

function item(id: string, name: string, category: string, location: string, days: number) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return {
    id, name, category, location, quantity: 2, unit: 'item',
    expiry_date: d.toISOString().slice(0, 10), estimated_expiry: false, days_until_expiry: days,
    is_expired: days < 0, is_expiring_soon: days >= 0 && days <= 3,
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  };
}
type Item = ReturnType<typeof item>;

const startingPantry = () => [
  item('e2e-p1', 'Yogurt', 'dairy', 'fridge', -2),
  item('e2e-p2', 'Spinach', 'produce', 'fridge', 1),
  item('e2e-p3', 'Eggs', 'dairy', 'fridge', 20),
  item('e2e-p4', 'Carrots', 'produce', 'fridge', 15),
  item('e2e-p5', 'Rice', 'dry_goods', 'pantry', 200),
  item('e2e-p6', 'Rice noodles', 'dry_goods', 'pantry', 200),
  item('e2e-p7', 'Pasta', 'dry_goods', 'pantry', 200),
  item('e2e-p8', 'Oats', 'dry_goods', 'pantry', 200),
  item('e2e-p9', 'Black beans', 'canned', 'pantry', 300),
  item('e2e-p10', 'Onions', 'produce', 'counter', 12),
  item('e2e-p11', 'Garlic', 'produce', 'counter', 18),
];

const json = (body: unknown, status = 200) => ({ status, contentType: 'application/json', body: JSON.stringify(body) });

/** The pantry API over a list in this file. */
async function stubPantry(page: Page) {
  const pantry: { items: Item[]; down: boolean } = { items: startingPantry(), down: false };
  // Whatever else home and the header ask for: answered, so nothing leaves the browser.
  await page.route((u) => u.pathname.startsWith('/api/') && u.pathname !== '/api/health', (route) =>
    route.fulfill(json({}, 404)),
  );
  await page.route((u) => u.pathname === '/api/pantry', (route) => {
    return pantry.down
      ? route.fulfill(json({ error: 'down' }, 500))
      : route.fulfill(json({ items: pantry.items, total_count: pantry.items.length }));
  });
  await page.route((u) => u.pathname === '/api/pantry/bulk', (route) => {
    const { items } = route.request().postDataJSON() as {
      items: { name: string; storage_location: string }[];
    };
    const made = items.map((sent, i) =>
      item(`e2e-new-${pantry.items.length + i}`, sent.name, 'other', sent.storage_location, 60),
    );
    pantry.items.push(...made);
    return route.fulfill(json({ items: made, count: made.length }, 201));
  });
  await page.route(/\/api\/pantry\/e2e-[^/]+(\/resolve)?$/, (route) => {
    const [, id, resolve] = /\/api\/pantry\/([^/]+)(\/resolve)?$/.exec(new URL(route.request().url()).pathname)!;
    if (resolve) {
      pantry.items = pantry.items.filter((i) => i.id !== id);
      return route.fulfill(json({ success: true }));
    }
    const sent = (route.request().postDataJSON() ?? {}) as Partial<Item>;
    pantry.items = pantry.items.map((i) => (i.id === id ? { ...i, ...sent } : i));
    return route.fulfill(json(pantry.items.find((i) => i.id === id)));
  });
  return pantry;
}

const nav = (page: Page, name: string) => page.getByRole('navigation').getByRole('link', { name });
const row = (page: Page, name: string) => page.getByRole('button', { name: new RegExp(`^${name},`, 'i') });
const chip = (page: Page, name: string) =>
  page.getByRole('group', { name: 'Place' }).getByRole('button', { name: new RegExp(`^${name}`) });

/** The top edge of the first is at or below the bottom edge of the second. */
async function expectClear(above: Locator, below: Locator) {
  await expect
    .poll(async () => {
      const [a, b] = [await above.boundingBox(), await below.boundingBox()];
      return a && b ? b.y - (a.y + a.height) : -1;
    })
    .toBeGreaterThanOrEqual(0);
}

test.describe('/pantry', () => {
  test('the Pantry tab opens the page, chips and search narrow it, one Back returns', async ({ page }) => {
    await stubPantry(page);
    await page.goto('/recipes');
    await nav(page, 'Pantry').click();
    await expect(page).toHaveURL(/\/pantry$/);
    await expect(page.getByRole('heading', { level: 1, name: 'Pantry' })).toBeVisible();
    await expect(page.getByTestId('pantry-count')).toHaveText('11 items');
    await expect(nav(page, 'Pantry')).toHaveAttribute('aria-current', 'page');
    await expect(nav(page, 'Kitchen')).not.toHaveAttribute('aria-current', 'page');

    // Use soon first: the expired one, then tomorrow's. Neither is repeated below.
    const soon = page.getByTestId('use-soon');
    await expect(soon.getByRole('listitem')).toHaveCount(2);
    await expect(row(page, 'Yogurt')).toHaveCount(1);

    await expect(chip(page, 'All')).toHaveAttribute('aria-pressed', 'true');
    await chip(page, 'Shelves').click();
    await expect(row(page, 'Oats')).toBeVisible();
    await expect(row(page, 'Eggs')).toHaveCount(0);
    await chip(page, 'Freezer').click();
    await expect(page.getByText('Nothing in the freezer yet')).toBeVisible();

    // Search looks in every place, whichever chip is on.
    await page.getByRole('searchbox').fill('rice');
    await expect(page.getByText('2 matches in every place')).toBeVisible();
    await expect(row(page, 'Rice noodles')).toBeVisible();

    await page.goBack();
    await expect(page).toHaveURL(/\/recipes$/);
  });

  test('edits and a typed add show without a reload', async ({ page }) => {
    const pantry = await stubPantry(page);
    await page.goto('/pantry');
    const count = page.getByTestId('pantry-count');
    await expect(count).toHaveText('11 items');

    await page.getByRole('button', { name: /mark spinach as used up/i }).click();
    await expect(count).toHaveText('10 items');
    await page.getByRole('button', { name: /undo marking spinach/i }).click();
    await expect(count).toHaveText('11 items');

    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.getByRole('checkbox', { name: /^Eggs/ }).check({ force: true });
    await page.getByRole('checkbox', { name: /^Carrots/ }).check({ force: true });
    await page.getByRole('button', { name: /^Move to/ }).click();
    await page.getByTestId('pantry-bulk-bar').getByRole('button', { name: 'Basket' }).click();
    await expect(chip(page, 'Basket')).toContainText('4');
    expect(pantry.items.filter((i) => i.location === 'counter')).toHaveLength(4);

    await chip(page, 'Freezer').click();
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    await page.getByLabel('Item name').fill('Ice cream');
    await page.getByRole('button', { name: /^Add 1 Item/ }).click();
    await expect(row(page, 'Ice cream')).toBeVisible({ timeout: 10_000 });
    await expect(count).toHaveText('12 items');
  });

  test('the addresses that mean the pantry still work', async ({ page }) => {
    await stubPantry(page);
    await page.goto('/pantry?expiry=expired');
    await expect(page.getByText('Showing 1 of 11 items')).toBeVisible();
    await expect(row(page, 'Yogurt')).toBeVisible();
    await expect(row(page, 'Eggs')).toHaveCount(0);

    for (const tab of ['scan', 'type']) {
      await page.goto(`/pantry?add=${tab}`);
      await expect(page).toHaveURL(new RegExp(`/\\?add=${tab}$`));
      await expect(page.getByRole('heading', { name: 'Add to Pantry' })).toBeVisible();
    }
    await page.goto('/?place=fridge&view=list');
    await expect(page.getByRole('dialog', { name: 'Fridge' })).toBeVisible();
  });

  test('a failed read says so and can be retried; it never says "empty"', async ({ page }) => {
    const pantry = await stubPantry(page);
    pantry.down = true;
    await page.goto('/pantry');
    await expect(page.getByText("Couldn't load your pantry.")).toBeVisible();
    await expect(page.getByText(/pantry is empty/i)).toHaveCount(0);
    pantry.down = false;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByTestId('pantry-count')).toHaveText('11 items');
  });

  test('a running timer covers neither the last row nor the bulk actions', async ({ page }) => {
    await stubPantry(page);
    await page.setViewportSize({ width: 375, height: 812 });
    await page.addInitScript(() => {
      localStorage.setItem(
        'bubblychef:timers:v1',
        JSON.stringify([{
          id: 't1', label: 'Rice', durationSeconds: 600, endAt: Date.now() + 600_000,
          frozenRemaining: 0, status: 'running', eventFired: false,
        }]),
      );
    });
    await page.goto('/pantry');
    const dock = page.getByTestId('timer-dock-list');
    await expect(dock).toBeVisible();
    await expect(row(page, 'Garlic')).toBeAttached();

    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    await expectClear(row(page, 'Garlic'), dock);

    await page.getByRole('button', { name: 'Select', exact: true }).click();
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    const bar = page.getByTestId('pantry-bulk-bar');
    await expectClear(bar, dock);
    await expectClear(page.getByRole('checkbox', { name: /^Garlic/ }), bar);
  });
});
