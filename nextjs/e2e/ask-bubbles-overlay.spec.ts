/**
 * Ask Bubbles — the chat overlay (Kitchen Answers PRD, "Structure"): chat is no
 * longer a tab or a page, it is a sheet you open over whatever screen you are on.
 *
 * Covered here, in a real browser:
 *  - the nav's Ask Bubbles key opens it over the kitchen home AND over Saved,
 *    without leaving the page underneath;
 *  - a message sent from one screen is still there when it is reopened on the
 *    other (one conversation, resumed);
 *  - an in-app `/chat?…` seed link (the kitchen wall's Plan dinner door) opens
 *    it in place and auto-sends the seed, with no navigation to /chat;
 *  - close returns to the page as it was.
 *
 * The model is never called: every /v1/ route is blocked, then the chat stream,
 * history and health are stubbed with page.route().
 */

// @ts-nocheck
// NOTE: @ts-nocheck matches the other specs — '@playwright/test' has no type
// declarations in this repo yet (issue #149). Do NOT fix here.
import { test, expect } from './fixtures/auth';
import { isAiServiceRoute } from './support/ai-routes';

test.use({ viewport: { width: 390, height: 844 } });

const reply = (text) =>
  [
    `event: token\ndata: ${JSON.stringify({ type: 'token', content: text })}\n\n`,
    `event: envelope\ndata: ${JSON.stringify({
      type: 'envelope',
      data: {
        request_id: 'req-ask',
        workflow_id: '',
        conversation_id: 'ignored',
        intent: 'general_chat',
        assistant_message: text,
        proposal: null,
        confidence: { overall: 0.9 },
        requires_review: false,
        next_action: 'none',
        metadata: { follow_ups_pending: false },
      },
    })}\n\n`,
  ].join('');

async function stub(page) {
  await page.route(isAiServiceRoute, (route) => route.abort('blockedbyclient'));
  await page.route('**/health/ai', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ai_available: true }) }),
  );
  // No stored conversation to begin with; the history the overlay resumes is
  // whatever it sent in this test (the stub echoes nothing back, so a reopen
  // shows the thread still mounted, not a refetch).
  await page.route('**/v1/chat/history/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );
  await page.route('**/v1/chat/sessions', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );
  const sent = [];
  await page.route('**/v1/chat/stream', async (route) => {
    const body = JSON.parse(route.request().postData() ?? '{}');
    sent.push(body);
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: reply(`Bubbly heard: ${body.message}`),
    });
  });
  await page.addInitScript(() => localStorage.removeItem('bubblychef:chat:conversationId'));
  return sent;
}

const shot = async (page, name) => {
  const dir = process.env.VERIFY_SHOTS;
  if (!dir) return;
  // Let the sheet's 0.2s fade-in finish so the shot shows it at full strength.
  await page.waitForTimeout(400);
  await page.screenshot({ path: `${dir}/${name}.png` });
};

test.describe('Ask Bubbles overlay', () => {
  test('opens from the kitchen home and from Saved, one conversation across both', async ({ page }) => {
    const sent = await stub(page);
    const sheet = page.getByRole('dialog', { name: 'Ask Bubbles' });

    // 1. Kitchen home → nav key → the sheet over the kitchen, URL unchanged.
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Your kitchen' })).toBeVisible({ timeout: 15_000 });
    await shot(page, 'home-nav');
    await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Ask Bubbles' }).click();
    await expect(sheet).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
    await shot(page, 'ask-open-home');

    await sheet.getByLabel('Message Bubbly').fill('Is rice ok after 4 days?');
    await sheet.getByRole('button', { name: 'Send', exact: true }).click();
    await expect(sheet.getByText('Bubbly heard: Is rice ok after 4 days?')).toBeVisible();
    expect(sent).toHaveLength(1);

    // Close: back on the kitchen, nothing navigated.
    await sheet.getByRole('button', { name: 'Close Ask Bubbles' }).click();
    await expect(sheet).toBeHidden();
    await expect(page.getByRole('heading', { name: 'Your kitchen' })).toBeVisible();

    // 2. Saved → nav key → the same sheet over the library, same thread.
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Saved' }).click();
    await expect(page).toHaveURL(/\/recipes/);
    await expect(page.getByRole('button', { name: 'Import recipe from URL' })).toBeVisible({ timeout: 10_000 });
    await page.getByRole('navigation', { name: 'Main' }).getByRole('button', { name: 'Ask Bubbles' }).click();
    await expect(sheet).toBeVisible();
    await expect(page).toHaveURL(/\/recipes/);
    await expect(sheet.getByText('Bubbly heard: Is rice ok after 4 days?')).toBeVisible();
    await shot(page, 'ask-open-saved');

    await sheet.getByRole('button', { name: 'Close Ask Bubbles' }).click();
    await expect(sheet).toBeHidden();
    await expect(page.getByRole('button', { name: 'Import recipe from URL' })).toBeVisible();
    // No extra send happened by reopening.
    expect(sent).toHaveLength(1);
  });

  test("a /chat seed link on home opens the sheet in place and sends the seed once", async ({ page }) => {
    const sent = await stub(page);
    const sheet = page.getByRole('dialog', { name: 'Ask Bubbles' });

    await page.goto('/');
    const door = page.getByRole('link', { name: 'Plan dinner' });
    await expect(door).toBeVisible({ timeout: 15_000 });
    await expect(door).toHaveAttribute('href', '/chat?plan=dinner');
    await door.click();

    await expect(sheet).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
    await expect(sheet.getByText('Bubbly heard: Plan dinner for tonight')).toBeVisible();
    expect(sent).toHaveLength(1);
    expect(sent[0].message).toBe('Plan dinner for tonight');
    await shot(page, 'ask-seed-from-door');
  });

  test('an old /chat address still lands in Ask Bubbles, over the kitchen', async ({ page }) => {
    const sent = await stub(page);
    await page.goto('/chat?ask=What%20goes%20with%20salmon%3F');
    await expect(page).toHaveURL(/\/$/);
    const sheet = page.getByRole('dialog', { name: 'Ask Bubbles' });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByText('Bubbly heard: What goes with salmon?')).toBeVisible();
    expect(sent).toHaveLength(1);
  });
});
