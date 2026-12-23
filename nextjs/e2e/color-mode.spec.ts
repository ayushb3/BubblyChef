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
const radio = (page, name) => page.getByRole('radio', { name });
// The radio itself is visually hidden; a person taps its segment.
const choose = (page, name) =>
  page.locator('label').filter({ has: radio(page, name) }).click();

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

  test('nothing stored on a dark OS stays light, controls included', async ({ page }) => {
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
      await expect(radio(page, 'Light')).toBeChecked();

      await choose(page, 'Dark');
      await expect(mode(page)).toHaveAttribute('data-mode', 'dark');
      await page.reload();
      await page.waitForLoadState('networkidle');
      await expect(radio(page, 'Dark')).toBeChecked();
      await expect.poll(() => bodyBg(page)).toBe(DARK_BG);

      // A chosen Light beats a dark OS.
      await page.emulateMedia({ colorScheme: 'dark' });
      await choose(page, 'Light');
      await page.reload();
      await page.waitForLoadState('networkidle');
      await expect(radio(page, 'Light')).toBeChecked();
      await expect.poll(() => bodyBg(page)).toBe(LIGHT_BG);

      await choose(page, 'System');
      await expect(mode(page)).toHaveAttribute('data-mode', 'dark');
      await page.emulateMedia({ colorScheme: 'light' });
      await expect(mode(page)).toHaveAttribute('data-mode', 'light');
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(mode(page)).toHaveAttribute('data-mode', 'dark');
      await page.reload();
      await page.waitForLoadState('networkidle');
      await expect(radio(page, 'System')).toBeChecked();

      expect(errors).toEqual([]);
    });
  });
}
