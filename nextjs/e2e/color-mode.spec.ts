// @ts-nocheck
// NOTE: @ts-nocheck matches the other specs — '@playwright/test' has no type
// declarations in this repo yet (issue #149).
/**
 * Issue #919 — dark mode: no flash on first paint, the choice persists, and
 * System follows the OS live. Guest (no stored session, so the middleware
 * starts an anonymous one) and the signed-in test user.
 *
 * "First paint" is checked with the app's JavaScript blocked: only the inline
 * script in <head> and the CSS run, so what the page shows then is what it
 * shows before hydration.
 */
import { test, expect } from './fixtures/auth';

const LIGHT_BG = 'rgb(255, 240, 245)'; // sakura --color-bg
const DARK_BG = 'rgb(31, 24, 32)'; // sakura dark --color-bg

const bodyBg = (page) => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
const mode = (page) => page.locator('html');
const option = (page, name) =>
  page.getByRole('group', { name: 'Light or dark mode' }).getByRole('button', { name });
const expectChosen = (page, name) =>
  expect(option(page, name)).toHaveAttribute('aria-pressed', 'true');
const choose = (page, name) => option(page, name).click();
const storedMode = (page) => page.evaluate(() => localStorage.getItem('bubbly-color-mode'));

test.describe('color mode: first paint, light OS', () => {
  test.use({ colorScheme: 'light' });

  test.beforeEach(async ({ page }) => {
    await page.route('**/_next/static/**/*.js', (route) => route.abort());
  });

  test('nothing stored is light', async ({ page }) => {
    await page.goto('/profile', { waitUntil: 'domcontentloaded' });
    await expect(mode(page)).toHaveAttribute('data-mode', 'light');
    await expect.poll(() => bodyBg(page)).toBe(LIGHT_BG);
    await expect(page.locator('meta[name="theme-color"]').first()).toHaveAttribute('content', '#ffb5c5');
  });

  test('a stored "dark" stays dark on a light OS', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('bubbly-color-mode', 'dark'));
    await page.goto('/profile', { waitUntil: 'domcontentloaded' });
    await expect(mode(page)).toHaveAttribute('data-mode', 'dark');
    await expect.poll(() => bodyBg(page)).toBe(DARK_BG);
  });
});

test.describe('color mode: first paint', () => {
  test.use({ colorScheme: 'dark' });

  test.beforeEach(async ({ page }) => {
    await page.route('**/_next/static/**/*.js', (route) => route.abort());
  });

  test('stored "system" on a dark OS paints dark before any app JavaScript', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('bubbly-color-mode', 'system'));
    await page.goto('/profile', { waitUntil: 'domcontentloaded' });
    await expect(mode(page)).toHaveAttribute('data-mode', 'dark');
    await expect.poll(() => bodyBg(page)).toBe(DARK_BG);
    await expect(page.locator('meta[name="theme-color"]').first()).toHaveAttribute('content', '#1F1820');
  });

  test('nothing stored on a dark OS paints dark before any app JavaScript', async ({ page }) => {
    await page.goto('/profile', { waitUntil: 'domcontentloaded' });
    await expect(mode(page)).toHaveAttribute('data-mode', 'dark');
    await expect.poll(() => bodyBg(page)).toBe(DARK_BG);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('dark');
    await expect(page.locator('meta[name="theme-color"]').first()).toHaveAttribute('content', '#1F1820');
    expect(await storedMode(page)).toBeNull();
  });

  test('a stored "light" stays light on a dark OS, controls included', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('bubbly-color-mode', 'light'));
    await page.goto('/profile', { waitUntil: 'domcontentloaded' });
    await expect(mode(page)).toHaveAttribute('data-mode', 'light');
    await expect.poll(() => bodyBg(page)).toBe(LIGHT_BG);
    expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe('light');
    await expect(page.locator('meta[name="theme-color"]').first()).toHaveAttribute('content', '#ffb5c5');
  });
});

for (const who of ['guest', 'signed-in user']) {
  test.describe(`color mode: ${who}`, () => {
    if (who === 'guest') test.use({ storageState: { cookies: [], origins: [] } });

    test('the choice persists across reload and System follows the OS', async ({ page }) => {
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message.slice(0, 200)));
      await page.emulateMedia({ colorScheme: 'light' });
      await page.goto('/profile');
      await page.waitForLoadState('networkidle');
      // Nothing chosen: System, and the app wrote no default of its own.
      await expectChosen(page, 'System');
      expect(await storedMode(page)).toBeNull();

      await choose(page, 'Dark');
      await expect(mode(page)).toHaveAttribute('data-mode', 'dark');
      await page.reload();
      await page.waitForLoadState('networkidle');
      await expectChosen(page, 'Dark');
      await expect.poll(() => bodyBg(page)).toBe(DARK_BG);

      // A chosen Light beats a dark OS.
      await page.emulateMedia({ colorScheme: 'dark' });
      await choose(page, 'Light');
      await page.reload();
      await page.waitForLoadState('networkidle');
      await expectChosen(page, 'Light');
      await expect.poll(() => bodyBg(page)).toBe(LIGHT_BG);

      await choose(page, 'System');
      await expect(mode(page)).toHaveAttribute('data-mode', 'dark');
      await page.emulateMedia({ colorScheme: 'light' });
      await expect(mode(page)).toHaveAttribute('data-mode', 'light');
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(mode(page)).toHaveAttribute('data-mode', 'dark');
      await page.reload();
      await page.waitForLoadState('networkidle');
      await expectChosen(page, 'System');

      expect(errors).toEqual([]);
    });
  });
}

// Client navigation re-renders the metadata Next owns. The browser-bar colour
// has to survive that: browsers take the first theme-color meta in the document.
test.describe('color mode: browser bar colour across client navigation', () => {
  const DARK_BAR = '#1F1820';
  const LIGHT_BAR = '#ffb5c5';

  const barColours = (page) =>
    page.evaluate(() =>
      [...document.querySelectorAll('meta[name="theme-color"]')].map((m) => m.getAttribute('content')),
    );

  // The marker proves the move was client-side: a full load would drop it.
  const navigate = async (page, move, url) => {
    await page.evaluate(() => (window.__sameDocument = true));
    await move();
    await page.waitForURL(url);
    await page.waitForLoadState('networkidle');
    expect(await page.evaluate(() => window.__sameDocument)).toBe(true);
  };
  const toSaved = (page) =>
    navigate(
      page,
      () => page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Saved' }).click(),
      '**/recipes',
    );
  const back = (page) => navigate(page, () => page.goBack(), '**/profile');

  const expectDark = async (page) => expect.poll(async () => (await barColours(page))[0]).toBe(DARK_BAR);
  const expectOnlyLight = async (page) => {
    await expect.poll(async () => [...new Set(await barColours(page))]).toEqual([LIGHT_BAR]);
    await expect(page.locator('meta[data-color-mode]')).toHaveCount(0);
  };

  test('Dark chosen after a light load survives navigation, and Light restores the page', async ({ page }) => {
    await page.goto('/profile');
    await page.waitForLoadState('networkidle');
    await expectOnlyLight(page);

    await choose(page, 'Dark');
    await expectDark(page);
    await toSaved(page);
    await expect(mode(page)).toHaveAttribute('data-mode', 'dark');
    await expectDark(page);
    await back(page);
    await expectDark(page);

    await choose(page, 'Light');
    await expectOnlyLight(page);
    await toSaved(page);
    await expectOnlyLight(page);
  });

  test('a page loaded in dark keeps the dark bar across navigation', async ({ page }) => {
    await page.addInitScript(() => {
      if (!sessionStorage.getItem('seeded')) localStorage.setItem('bubbly-color-mode', 'dark');
      sessionStorage.setItem('seeded', '1');
    });
    await page.goto('/profile');
    await page.waitForLoadState('networkidle');
    await expectDark(page);
    await toSaved(page);
    await expectDark(page);
    await back(page);
    await choose(page, 'Light');
    await expectOnlyLight(page);
    await toSaved(page);
    await expectOnlyLight(page);
  });
});
