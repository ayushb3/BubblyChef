/**
 * Issue #951 — the tab bar stays with Ask Bubbles.
 *
 * In a real browser, what jsdom cannot show: the message box and the tabs meet
 * with no gap or overlap, the tabs slide away while typing and the reader at the
 * end of a thread stays there, the timer card pushes messages down, and the
 * phone's Back closes the chat on one clean history entry through Next's router.
 *
 * The keyboard is a stand-in: `visualViewport` is replaced by one the test
 * resizes. The model is never called: every /v1/ route is blocked, then stubbed.
 *
 * Set VERIFY_SHOTS=<dir> to also write screenshots there.
 */

// @ts-nocheck
// NOTE: @ts-nocheck matches the other specs — '@playwright/test' has no type
// declarations in this repo yet (issue #149). Do NOT fix here.
import { test, expect } from './fixtures/auth';
import { isAiServiceRoute } from './support/ai-routes';
import { replyStream } from './support/dark-audit-data';

const turns = Array.from({ length: 12 }, (_, i) => ({
  role: i % 2 === 0 ? 'user' : 'assistant',
  content:
    i % 2 === 0
      ? `Question ${i / 2 + 1}: what can I make with eggs and spinach?`
      : `Answer ${(i + 1) / 2}: try a spinach omelette. Whisk the eggs, wilt the spinach, fold it in and serve warm.`,
  intent: i % 2 === 0 ? null : 'cooking_question',
  created_at: new Date(Date.now() - (12 - i) * 60_000).toISOString(),
}));

const timer = (id, label, seconds) => ({
  id,
  label,
  durationSeconds: 900,
  endAt: Date.now() + seconds * 1000,
  frozenRemaining: seconds,
  status: 'running',
  eventFired: false,
});

async function setup(page, { timers = [], keyboard = false } = {}) {
  await page.route(isAiServiceRoute, (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }),
  );
  await page.route('**/v1/chat/history/**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(turns) }),
  );
  await page.route('**/health/ai', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ai_available: true, providers: [] }),
    }),
  );
  await page.addInitScript(
    ([stored, fakeKeyboard]) => {
      localStorage.setItem('bubblychef:chat:conversationId', 'e2e-951');
      localStorage.setItem('bubblychef:timers:v1', JSON.stringify(stored));
      if (!fakeKeyboard) return;
      const vv = Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0, scale: 1 });
      Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
      window.setKeyboard = (px, offsetTop = 0) => {
        Object.assign(vv, { height: window.innerHeight - px, offsetTop });
        vv.dispatchEvent(new Event('resize'));
      };
    },
    [timers, keyboard],
  );
}

const shot = async (page, name) => {
  const dir = process.env.VERIFY_SHOTS;
  if (dir) await page.screenshot({ path: `${dir}/${name}.png` });
};

const nav = (page) => page.getByRole('navigation', { name: 'Main' });
const sheet = (page) => page.getByRole('dialog', { name: 'Ask Bubbles' });
const box = (page) => page.getByLabel('Message Bubbly');
const lastAnswer = (page) => page.getByText('Answer 6:').first();

async function openChat(page) {
  await nav(page).getByRole('button', { name: 'Ask Bubbles' }).click();
  await expect(sheet(page)).toBeVisible();
  await expect(lastAnswer(page)).toBeInViewport({ ratio: 1 });
}

const settle = (page) => page.waitForTimeout(400);
const isMarked = (page) => page.evaluate(() => Boolean(history.state?.askBubbles));

/** Bottom of the composer to the top of the nav, and the list's end to the panel. */
const seams = (page) =>
  page.evaluate(() => {
    const at = (s) => document.querySelector(s).getBoundingClientRect();
    const panel = at('[data-testid="chat-panel"]');
    return {
      composerToNav: Math.round(at('nav[aria-label="Main"]').top - at('[data-testid="chat-composer"]').bottom),
      panelToScreenEnd: Math.round(window.innerHeight - panel.bottom),
    };
  });

for (const viewport of [
  { width: 375, height: 812 },
  { width: 320, height: 640 },
  { width: 1280, height: 900 },
]) {
  test(`the message box and the tabs are one panel at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await setup(page);
    await page.goto('/');
    await openChat(page);
    await settle(page);
    expect(await seams(page)).toEqual({ composerToNav: 0, panelToScreenEnd: 0 });
    for (const name of ['Kitchen', 'Saved', 'Pantry']) {
      await expect(nav(page).getByRole('link', { name })).toBeInViewport({ ratio: 1 });
    }
    // The last message ends above the panel, not under it.
    const clear = await lastAnswer(page).evaluate(
      (el) => document.querySelector('[data-testid="chat-panel"]').getBoundingClientRect().top - el.getBoundingClientRect().bottom,
    );
    expect(clear).toBeGreaterThanOrEqual(0);
    await shot(page, `chat-${viewport.width}`);
  });
}

test('the tabs slide away while typing, and the end of the thread stays in view', async ({ page }) => {
  await setup(page, { keyboard: true });
  await page.goto('/');
  await openChat(page);

  await box(page).click();
  await expect(nav(page)).toBeHidden();
  await settle(page);
  await expect(lastAnswer(page)).toBeInViewport({ ratio: 1 });

  // The keyboard: the sheet is exactly the part of the screen it leaves free.
  await page.evaluate(() => window.setKeyboard(300, 30));
  await settle(page);
  const fit = await page.evaluate(() => {
    const composer = document.querySelector('[data-testid="chat-composer"]').getBoundingClientRect();
    const dialog = document.querySelector('[data-testid="ask-bubbles"]').getBoundingClientRect();
    return { top: dialog.top, gap: Math.round(window.innerHeight - 300 + 30 - composer.bottom) };
  });
  expect(fit).toEqual({ top: 30, gap: 0 });
  const answer = await lastAnswer(page).boundingBox();
  const panel = await page.getByTestId('chat-panel').boundingBox();
  expect(answer.y + answer.height).toBeLessThanOrEqual(panel.y);
  await shot(page, 'typing');

  // Android puts the keyboard away and leaves the box focused: the tabs return.
  await page.evaluate(() => window.setKeyboard(0));
  await expect(nav(page)).toBeVisible();
  await expect(box(page)).toBeFocused();
  await settle(page);
  expect(await seams(page)).toEqual({ composerToNav: 0, panelToScreenEnd: 0 });
  await expect(lastAnswer(page)).toBeInViewport({ ratio: 1 });
});

test('Send works though the tabs come back when the box loses focus', async ({ page }) => {
  await setup(page);
  const sent = [];
  await page.route('**/v1/chat/stream', (route) => {
    sent.push(route.request().postDataJSON().message);
    return route.abort();
  });
  await page.goto('/');
  await openChat(page);
  await box(page).fill('More ideas');
  await expect(nav(page)).toBeHidden();
  await settle(page);
  // A slow press: the button must not move out from under it.
  const send = await page.getByRole('button', { name: 'Send', exact: true }).boundingBox();
  await page.mouse.move(send.x + send.width / 2, send.y + send.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(500);
  await page.mouse.up();
  await expect.poll(() => sent).toEqual(['More ideas']);
  await expect(nav(page)).toBeVisible();
});

test('tabs: the page underneath closes the chat, another page takes its place, Back is clean', async ({ page }) => {
  await setup(page);
  await page.goto('/profile');
  await page.goto('/');
  await openChat(page);

  await nav(page).getByRole('link', { name: 'Kitchen' }).click();
  await expect(sheet(page)).toBeHidden();
  await expect(page).toHaveURL(/\/$/);
  await expect.poll(() => isMarked(page)).toBe(false);

  await openChat(page);
  await nav(page).getByRole('link', { name: 'Saved' }).click();
  await expect(page).toHaveURL(/\/recipes$/);
  await expect(sheet(page)).toBeHidden();
  await page.goBack();
  await expect(page).toHaveURL(/\/$/);
  await expect(sheet(page)).toBeHidden();
  await page.goBack();
  await expect(page).toHaveURL(/\/profile$/);
});

test('Back closes the chat, keeps the page and the conversation', async ({ page }) => {
  await setup(page);
  await page.goto('/profile');
  await page.goto('/recipes');
  await openChat(page);
  await box(page).fill('half a thought');
  await page.goBack();
  await expect(sheet(page)).toBeHidden();
  await expect(nav(page)).toBeVisible();
  await expect(page).toHaveURL(/\/recipes$/);

  await openChat(page);
  await expect(box(page)).toHaveValue('half a thought');
  await page.getByRole('button', { name: 'Close Ask Bubbles' }).click();
  await expect(sheet(page)).toBeHidden();
  await expect.poll(() => isMarked(page)).toBe(false);
  await page.goBack();
  await expect(page).toHaveURL(/\/profile$/);
});

test('a /chat link and a reload both leave one clean Back', async ({ page }) => {
  await setup(page);
  await page.goto('/profile');
  await page.goto('/chat');
  await expect(sheet(page)).toBeVisible();
  await expect(page).toHaveURL(/\/$/);
  await expect.poll(() => isMarked(page)).toBe(true);
  await page.reload();
  await expect(nav(page)).toBeVisible();
  await expect.poll(() => isMarked(page)).toBe(false);
  await page.goBack();
  await expect(page).toHaveURL(/\/profile$/);
});

for (const width of [375, 360, 320]) {
  test(`timers sit in the header at ${width}px and their card pushes messages down`, async ({ page }) => {
    await page.setViewportSize({ width, height: 740 });
    await setup(page, { timers: [timer('a', 'Simmer the tomato sauce', 725), timer('b', 'Rest the dough', 400)] });
    await page.goto('/');
    await expect(page.getByTestId('timer-dock')).toBeVisible();
    await openChat(page);
    await expect(page.getByTestId('timer-dock')).toBeHidden();

    const pill = page.getByTestId('chat-timer-pill');
    await expect(pill).toContainText(/6:\d\d\+1/);
    const header = [
      pill,
      page.getByRole('button', { name: 'New Chat' }),
      sheet(page).getByTestId('notification-bell'),
      page.getByRole('button', { name: 'Close Ask Bubbles' }),
    ];
    let edge = 0;
    for (const control of header) {
      await expect(control).toBeInViewport({ ratio: 1 });
      const b = await control.boundingBox();
      expect(b.x).toBeGreaterThanOrEqual(edge);
      edge = b.x + b.width;
    }
    expect((await pill.boundingBox()).height).toBeGreaterThanOrEqual(44);

    await pill.click();
    const card = page.getByTestId('chat-timer-card');
    await expect(card).toContainText('Simmer the tomato sauce');
    const cardBox = await card.boundingBox();
    const list = await sheet(page).locator('div.overflow-y-auto').first().boundingBox();
    expect(list.y).toBeGreaterThanOrEqual(cardBox.y + cardBox.height);
    await expect(lastAnswer(page)).toBeInViewport({ ratio: 1 });
    await shot(page, `timers-${width}`);

    await page.getByRole('button', { name: 'Stop Rest the dough timer' }).click();
    await expect(pill).toContainText(/1[12]:\d\d$/);
    await box(page).click();
    await expect(card).toBeHidden();
  });
}

test('an hours-long timer and two more still leave New Chat, the bell and X clear', async ({ page }) => {
  await setup(page, { timers: [timer('a', 'Braise', 7500), timer('b', 'Stock', 8000), timer('c', 'Bread', 9000)] });
  await page.goto('/');
  await openChat(page);
  for (const width of [320, 360, 375, 390]) {
    await page.setViewportSize({ width, height: 740 });
    const pill = await page.getByTestId('chat-timer-pill').locator('span').first().boundingBox();
    const newChat = await page.getByRole('button', { name: 'New Chat' }).boundingBox();
    expect(pill.x + pill.width, `at ${width}px`).toBeLessThanOrEqual(newChat.x);
  }
});

const replyWith = (page, key) =>
  page.route('**/v1/chat/stream', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: replyStream(key, route.request().postDataJSON().conversation_id),
    }),
  );

test('a recipe opened from the chat takes its place: Back returns to the page underneath', async ({ page }) => {
  await setup(page);
  const envelope = {
    request_id: 'req-951',
    workflow_id: '',
    conversation_id: 'e2e-951',
    intent: 'saved_recipe_lookup',
    assistant_message: 'You have this saved.',
    proposal: null,
    confidence: { overall: 0.9 },
    requires_review: false,
    next_action: 'none',
    metadata: { follow_ups_pending: false, saved_recipe_matches: [{ id: 'r1', title: 'Miso soup' }] },
  };
  await page.route('**/v1/chat/stream', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: `event: envelope\ndata: ${JSON.stringify({ type: 'envelope', data: envelope })}\n\n`,
    }),
  );
  await page.goto('/profile');
  await page.goto('/');
  await openChat(page);
  await box(page).fill('what have I saved');
  await box(page).press('Enter');
  await sheet(page).getByRole('link', { name: 'Open recipe' }).click();
  await expect(page).toHaveURL(/\/recipes\/r\d/);
  await expect(sheet(page)).toBeHidden();
  await page.goBack();
  await expect(page).toHaveURL(/\/$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/profile$/);
});

test('the cook sheet covers the tabs, and Back closes it with the chat', async ({ page }) => {
  await setup(page);
  await replyWith(page, 'card');
  await page.route('**/api/recipes', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: 'r-951', title: 'x' }) })
      : route.fallback(),
  );
  await page.route('**/api/ai/recipes/cook**', () => {}); // never answers: the sheet stays on its first stage
  await page.goto('/');
  await openChat(page);
  await box(page).fill('a salad');
  await box(page).press('Enter');
  await sheet(page).getByRole('button', { name: 'I already made this' }).click();
  const cook = sheet(page).getByRole('dialog');
  await expect(cook).toBeVisible();
  await settle(page);
  // Nothing of the nav can be tapped through it.
  const onTop = await page.evaluate(() => {
    const b = document.querySelector('nav[aria-label="Main"]').getBoundingClientRect();
    return Boolean(document.elementFromPoint(b.left + 40, b.top + 40).closest('nav[aria-label="Main"]'));
  });
  expect(onTop).toBe(false);

  await page.goBack();
  await expect(sheet(page)).toBeHidden();
  await nav(page).getByRole('button', { name: 'Ask Bubbles' }).click();
  await expect(sheet(page)).toBeVisible();
  await expect(cook).toHaveCount(0);
});
