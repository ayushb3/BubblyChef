// @ts-nocheck
// NOTE: @ts-nocheck matches the other specs — '@playwright/test' has no type
// declarations in this repo yet (issue #149).
/**
 * Issue #922 — no WCAG AA text-contrast failure on any screen in dark mode.
 *
 * Each screen is opened on "System" with a light OS, driven to the state under
 * audit, then the OS is switched to dark mid-session. axe-core's
 * colour-contrast rule (plus a placeholder check, which axe does not do) then
 * runs under all five app palettes and with no palette set.
 *
 * All data is made up (support/dark-audit-data.ts): the app's API and the AI
 * service are answered in the browser. It fails closed: an AI-service request or
 * a write that no stub handles is aborted and fails the test, so no model is
 * called and nothing is changed on the shared test user. Only the session itself
 * and Supabase reads are real.
 *
 * AUDIT_SHOTS=<dir> also saves a screenshot per screen and axe's "incomplete"
 * list (text over images and gradients, which it cannot judge) for review.
 */
import fs from 'fs';
import path from 'path';
import { test, expect } from './fixtures/auth';
import { apiAnswer, EXPORT_FILE, HISTORY, replyStream } from './support/dark-audit-data';

const AXE = require.resolve('axe-core/axe.min.js');
const PALETTES = ['sakura', 'mint', 'lavender', 'yuzu', 'bluebell', null];
const SHOTS = process.env.AUDIT_SHOTS;
const RECEIPT = path.join(__dirname, 'fixtures/receipts/grocery-mart-stub.png');

const json = (body, status = 200) => ({
  status,
  contentType: 'application/json',
  headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' },
  body: JSON.stringify(body),
});

const AI_ORIGIN = new URL(process.env.AI_SERVICE_URL || `http://127.0.0.1:${process.env.AI_PORT || '8888'}`).origin;
const isAi = (url) =>
  url.origin === AI_ORIGIN || url.pathname === '/health/ai' || (url.pathname.startsWith('/v1/') && !url.hostname.endsWith('supabase.co'));

// Per test (a worker runs one test at a time).
let held = []; // stubbed chat streams left open
let blocked = []; // requests no stub handled: method and path only
let ending = false;

// A service worker's own requests would slip past the routes.
test.use({ serviceWorkers: 'block' });

test.beforeEach(async ({ context }) => {
  held = [];
  blocked = [];
  ending = false;
  // Backstop behind every page stub. It is on the context, so it also outlives
  // the fixture's page.unrouteAll() at teardown.
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    if (!isAi(url) && ['GET', 'HEAD', 'OPTIONS'].includes(method)) return route.fallback();
    blocked.push(`${method} ${url.pathname}`);
    return route.abort();
  });
});

test.afterEach(async () => {
  // Abort held streams while the page is open: a request still pending when its
  // handler is removed goes on to the network.
  ending = true;
  await Promise.all(held.map((route) => route.abort()));
  expect(blocked, 'requests no stub handles (aborted)').toEqual([]);
});

async function stub(page, opts) {
  await page.route((u) => u.pathname.startsWith('/api/') && u.pathname !== '/api/health', (route) => {
    const answer = apiAnswer(new URL(route.request().url()), route.request().method(), route.request().postData());
    return answer ? route.fulfill(json(answer.body, answer.status)) : route.fallback();
  });
  // The AI service, on its own origin.
  await page.route((u) => u.pathname.startsWith('/v1/') && !u.hostname.endsWith('supabase.co'), (route) => {
    const request = route.request();
    const p = new URL(request.url()).pathname;
    if (request.method() === 'OPTIONS') return route.fulfill(json({}));
    if (p.startsWith('/v1/chat/history/')) return route.fulfill(json(opts.history ?? []));
    if (p === '/v1/chat/sessions') return route.fulfill(json({ sessions: [] }));
    if (p === '/v1/chat/stream') {
      // No reply configured: leave the request open, so the thread stays "thinking".
      if (!opts.reply) return ending ? route.abort() : void held.push(route);
      const { conversation_id } = JSON.parse(request.postData() ?? '{}');
      return route.fulfill({ status: 200, contentType: 'text/event-stream', headers: { 'access-control-allow-origin': '*' }, body: replyStream(opts.reply, conversation_id ?? 'c1') });
    }
    return route.fallback();
  });
  await page.route('**/health/ai', (route) => route.fulfill(json({ ai_available: true, providers: [] })));
  // Supabase: reads and the session are real; a write reaches the backstop.
  await page.route('**/auth/v1/user**', async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const user = await response.json().catch(() => null);
    if (!user?.id) return route.fulfill({ response });
    user.user_metadata = { ...user.user_metadata, onboarding_completed: true, kitchen_theme: 'pastel' };
    if (opts.guest) Object.assign(user, { is_anonymous: true, email: '' });
    return route.fulfill({ response, json: user });
  });
}

/** axe's colour-contrast rule plus placeholders, on the top dialog if one is open. */
async function scan(page) {
  return page.evaluate(async () => {
    const dialogs = [...document.querySelectorAll('[aria-modal="true"]')].filter((d) => d.getClientRects().length);
    const root = dialogs.at(-1) ?? document.body;
    const result = await window.axe.run(root, { runOnly: { type: 'rule', values: ['color-contrast'] }, resultTypes: ['violations', 'incomplete'] });
    const nodes = (list) => list.flatMap((rule) => rule.nodes).map((n) => ({ target: n.target.join(' '), why: n.any[0]?.message ?? '' }));

    const canvas = document.createElement('canvas');
    const g = canvas.getContext('2d', { willReadFrequently: true });
    const rgba = (s) => {
      g.clearRect(0, 0, 1, 1);
      g.fillStyle = s;
      g.fillRect(0, 0, 1, 1);
      const d = g.getImageData(0, 0, 1, 1).data;
      return [d[0], d[1], d[2], d[3] / 255];
    };
    const over = (top, under) => [0, 1, 2].map((i) => top[i] * top[3] + under[i] * (1 - top[3])).concat(1);
    const lum = (c) => {
      const [r, gr, b] = c.slice(0, 3).map((v) => (v / 255 <= 0.03928 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r + 0.7152 * gr + 0.0722 * b;
    };
    const placeholders = [];
    for (const el of root.querySelectorAll('input[placeholder], textarea[placeholder]')) {
      if (el.value || el.disabled || !el.getClientRects().length || el.closest('.sr-only')) continue;
      const layers = [];
      for (let e = el; e; e = e.parentElement) layers.unshift(rgba(getComputedStyle(e).backgroundColor));
      const bg = layers.reduce((under, top) => over(top, under), rgba(getComputedStyle(document.body).backgroundColor));
      const fg = over(rgba(getComputedStyle(el, '::placeholder').color), bg);
      const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
      const ratio = (hi + 0.05) / (lo + 0.05);
      if (ratio < 4.5) placeholders.push({ target: `placeholder "${el.placeholder}"`, why: ratio.toFixed(2) });
    }
    // axe gives no verdict on text near an overlap or a gradient ("incomplete"),
    // which is a lot of a phone screen. Judge the text a second way: its colour
    // against the background colours of it and its ancestors. Text off screen is
    // scrolled into view first, and the scroll positions put back afterwards.
    const scrolled = new Map();
    const opaqueText = [];
    for (const el of root.querySelectorAll('*')) {
      const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(' ').trim();
      if (!/[\p{L}\p{N}]/u.test(own) || el.closest('svg, :disabled, [aria-disabled="true"], .sr-only')) continue;
      let box = el.getBoundingClientRect();
      if (box.width < 2 || box.height < 2) continue;
      if (box.left < 0 || box.top < 0 || box.right > innerWidth || box.bottom > innerHeight) {
        for (let e = el.parentElement; e; e = e.parentElement) if (!scrolled.has(e)) scrolled.set(e, [e.scrollLeft, e.scrollTop]);
        el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        box = el.getBoundingClientRect();
      }
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) continue;
      const hit = document.elementFromPoint(x, y);
      if (!hit || !(el.contains(hit) || hit.contains(el))) continue;
      const layers = [];
      let opacity = 1;
      for (let e = el; e; e = e.parentElement) {
        const style = getComputedStyle(e);
        opacity *= Number(style.opacity);
        let fill = rgba(style.backgroundColor);
        // The bottom nav draws its active fill as an absolute sibling.
        const sibling = e.parentElement?.querySelector(':scope > span[aria-hidden].absolute.inset-0');
        if (!fill[3] && sibling && sibling !== e) fill = rgba(getComputedStyle(sibling).backgroundColor);
        layers.unshift(fill);
      }
      if (opacity < 0.1 || getComputedStyle(el).visibility === 'hidden') continue;
      const bg = layers.reduce((under, top) => over(top, under), rgba(getComputedStyle(document.body).backgroundColor));
      const style = getComputedStyle(el);
      const color = rgba(style.color);
      const fg = over([color[0], color[1], color[2], color[3] * opacity], bg);
      const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
      const ratio = (hi + 0.05) / (lo + 0.05);
      const size = parseFloat(style.fontSize);
      const large = size >= 24 || (size >= 18.66 && Number(style.fontWeight) >= 700);
      if (ratio < (large ? 3 : 4.5)) opaqueText.push({ target: `"${own.slice(0, 40)}"`, why: `${ratio.toFixed(2)}:1 (computed)` });
    }
    for (const [e, [left, top]] of scrolled) e.scrollTo({ left, top, behavior: 'instant' });

    return { violations: [...nodes(result.violations), ...placeholders, ...opaqueText], incomplete: nodes(result.incomplete) };
  });
}

/** Failures that are still there a moment later (a fade-in in flight is not one). */
async function settledScan(page) {
  let found = await scan(page);
  for (let i = 0; i < 4 && found.violations.length; i++) {
    await page.waitForTimeout(500);
    found = await scan(page);
  }
  return found;
}

async function audit(page, name, screen) {
  const palettes = screen.palettes ?? PALETTES;
  await stub(page, screen);
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  // The banner also reads the session held in the cookie, not only the user call.
  if (screen.guest) await asGuest(page.context());
  await page.addInitScript(
    ([storage]) => {
      localStorage.setItem('bubbly-color-mode', 'system');
      localStorage.setItem('bubbly-theme', 'sakura');
      for (const [key, value] of Object.entries(storage)) {
        if (value === null) localStorage.removeItem(key);
        else localStorage.setItem(key, value);
      }
    },
    [{ 'bubbly-bubbles-guide-seen': '1', 'bubblychef:chat:conversationId': 'c1', ...screen.storage }],
  );
  await page.goto(screen.url);
  await page.addStyleTag({ content: '*,*::before,*::after{animation:none!important;transition:none!important}' });
  await screen.act(page);
  await expect(page.locator('html')).toHaveAttribute('data-mode', 'light');
  await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
  // The static offline page reads the choice on load only.
  if (screen.reload) await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-mode', 'dark');
  await page.addScriptTag({ path: AXE });
  await page.waitForTimeout(600);

  const failures = [];
  const incomplete = {};
  for (const palette of palettes) {
    await page.evaluate((p) => (p ? document.documentElement.setAttribute('data-theme', p) : document.documentElement.removeAttribute('data-theme')), palette);
    const found = await settledScan(page);
    failures.push(...found.violations.map((v) => `${palette ?? 'no palette'}: ${v.target} — ${v.why}`));
    incomplete[palette ?? 'none'] = found.incomplete;
    if (SHOTS && palette === 'sakura') await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  }
  if (SHOTS) fs.writeFileSync(path.join(SHOTS, `${name}.json`), JSON.stringify({ failures, incomplete }, null, 1));
  expect(failures, `AA contrast failures on "${name}" in dark`).toEqual([]);
}

async function asGuest(context) {
  const cookies = await context.cookies();
  await context.addCookies(
    cookies
      .filter((c) => c.name.endsWith('-auth-token') && c.value.startsWith('{'))
      .map((c) => {
        const session = JSON.parse(c.value);
        Object.assign(session.user, { is_anonymous: true, email: '' });
        return { ...c, value: JSON.stringify(session) };
      }),
  );
}

// ── driving the screens ─────────────────────────────────────────────────────

const see = (locator) => expect(locator.first()).toBeVisible({ timeout: 15_000 });
const tap = (locator) => locator.first().click();
const button = (scope, name) => scope.getByRole('button', { name });
const text = (scope, t) => scope.getByText(t);
const dialog = (page) => page.getByRole('dialog');

const at = (url, ready, extra = {}) => ({ url, act: async (page) => see(ready(page)), ...extra });
const flow = (url, act, extra = {}) => ({ url, act, ...extra });

const openSheet = async (page) => see(page.getByTestId('storage-row'));
const openRecipe = async (page) => {
  await tap(button(page, /open recipe: spinach/i));
  await see(button(page, /more options for spinach/i));
};
const cookNext = async (page, times) => {
  await see(page.getByTestId('guided-cook-next'));
  for (let i = 0; i < times; i++) await tap(page.getByTestId('guided-cook-next'));
};
const putAway = async (page) => {
  await page.locator('input[type="file"][accept="image/*"]').first().setInputFiles(RECEIPT);
  await see(page.getByTestId('put-away-sheet'));
};
const ask = async (page, message) => {
  const box = page.getByLabel('Message Bubbly');
  await see(box);
  await box.fill(message);
  await tap(button(page, 'Send'));
};
const chat = (reply, ready, then) => ({
  url: reply === 'amendment' ? '/chat?cooking=r1' : '/chat',
  reply,
  act: async (page) => {
    await ask(page, 'what should I do');
    await see(ready(page));
    if (then) await then(page);
  },
});
const startMealCook = async (page) => {
  await tap(button(page, /start cooking/i));
  await see(page.getByTestId('meal-now-card'));
};
// Every step marked done in the stored session, then a reload: the cook is over,
// and the page opens the pantry review by itself.
const finishMealCook = async (page) => {
  await startMealCook(page);
  await page.evaluate(() => {
    const key = 'bubblychef:mealcook:activeSession';
    const session = JSON.parse(localStorage.getItem(key));
    for (const id of session.dish_ids) {
      for (let i = 0; i < 3; i++) session.steps[`${id}:${i}`] = { status: 'done', started_at_minutes: 0, ended_at_minutes: 1, extra_minutes: 0 };
    }
    localStorage.setItem(key, JSON.stringify(session));
  });
  await page.reload();
  await see(page.getByTestId('meal-cook-finished'));
};

const SCREENS = {
  // The kitchen
  home: at('/', (p) => p.getByTestId('weekly-recap')),
  'home-answers': at('/', (p) => p.getByTestId('rescue-strip')),
  'home-bubbles-card': at('/', (p) => p.getByTestId('bubbles-guide-card'), { storage: { 'bubbly-bubbles-guide-seen': null } }),
  'notification-bell': flow('/', async (p) => {
    await tap(button(p, /notification/i));
    await see(text(p, /notifications/i));
  }),
  'sheet-list': at('/?place=fridge&view=list', (p) => p.getByTestId('storage-row')),
  'sheet-scene': at('/?place=fridge&view=scene', (p) => p.getByTestId('storage-tile')),
  'sheet-freezer': at('/?place=freezer&view=list', (p) => p.getByTestId('storage-row')),
  'sheet-shelves': at('/?place=shelves&view=scene', (p) => dialog(p)),
  'sheet-basket': at('/?place=basket&view=list', (p) => dialog(p)),
  pantry: at('/pantry', (p) => p.getByTestId('use-soon')),
  'pantry-expired': at('/pantry?expiry=expired', (p) => text(p, /^Showing 1 of/)),
  'pantry-search': flow('/pantry', async (p) => {
    await see(p.getByTestId('use-soon'));
    await p.getByPlaceholder(/^Search all/).fill('spin');
    await see(text(p, /1 match in every place/i));
  }),
  'pantry-select': flow('/pantry', async (p) => {
    await see(p.getByTestId('use-soon'));
    await tap(button(p, 'Select'));
    await tap(button(p, 'Select all'));
    await see(p.getByTestId('pantry-bulk-bar'));
  }),
  'sheet-search-ticked': flow('/?place=fridge&view=list', async (p) => {
    await openSheet(p);
    await p.getByPlaceholder(/^Search all/).fill('spin');
    await tap(button(p, /^select/i));
    const box = p.getByRole('checkbox', { name: /spinach/i });
    await box.check({ force: true });
    await expect(box).toBeChecked();
    await see(p.locator('mark'));
  }),
  'sheet-item': flow('/?place=fridge&view=list', async (p) => {
    await openSheet(p);
    await tap(dialog(p).getByText('Spinach', { exact: true }));
    await see(button(p, /save|delete/i));
  }),
  'sheet-toast': flow('/?place=fridge&view=list', async (p) => {
    await openSheet(p);
    await tap(button(p, /mark spinach as used up/i));
    await see(button(p, /undo/i));
  }, { palettes: ['sakura', 'mint'] }),
  'add-type': at('/?add=type', (p) => dialog(p)),
  'add-scan': at('/?add=scan', (p) => text(p, /drop your receipt/i)),
  scan: at('/scan', (p) => p.getByRole('heading')),
  'put-away': flow('/?add=scan', putAway),
  'put-away-fix': flow('/?add=scan', async (p) => {
    await putAway(p);
    await tap(button(p.getByTestId('put-away-sheet'), /^fix/i));
    await see(button(p, /^done/i));
  }),
  'put-away-done': flow('/?add=scan', async (p) => {
    await putAway(p);
    await tap(p.getByTestId('put-away-key'));
    await expect(p.getByTestId('put-away-sheet')).toBeHidden();
  }, { palettes: ['sakura', 'yuzu'] }),

  // Recipes and cooking
  recipes: at('/recipes', (p) => button(p, /open recipe: spinach/i)),
  meals: flow('/recipes', async (p) => {
    await tap(p.getByRole('tab', { name: /meals/i }));
    await see(text(p, 'Fried rice night'));
  }),
  'import-modal': flow('/recipes', async (p) => {
    await tap(button(p, /import recipe/i));
    await see(text(p, /TikTok data/i));
  }),
  'recipe-open': flow('/recipes', openRecipe),
  'recipe-menu': flow('/recipes', async (p) => {
    await openRecipe(p);
    await tap(button(p, /more options for spinach/i));
    await see(button(p, /delete/i).or(p.getByRole('menuitem', { name: /delete/i })));
  }),
  'recipe-delete-confirm': flow('/recipes', async (p) => {
    await openRecipe(p);
    await tap(button(p, /more options for spinach/i));
    await tap(button(p, /delete/i).or(p.getByRole('menuitem', { name: /delete/i })));
    await see(text(p, /delete.*\?/i));
  }),
  'recipe-edit': flow('/recipes', async (p) => {
    await openRecipe(p);
    await tap(button(p, /more options for spinach/i));
    await tap(button(p, /edit/i).or(p.getByRole('menuitem', { name: /edit/i })));
    await see(button(p, /save/i));
  }),
  'recipe-page': at('/recipes/r1', (p) => text(p, 'Spinach egg fried rice')),
  'recipe-refine': flow('/recipes/r1', async (p) => {
    await tap(button(p, /edit with ai/i));
    await see(dialog(p));
  }),
  'recipe-imported': at('/recipes/r1?saved=new', (p) => p.getByTestId('import-saved-banner')),
  'share-success': at('/share?url=https%3A%2F%2Fwww.tiktok.com%2F%40a%2Fvideo%2F1', (p) => p.getByTestId('import-saved-banner')),
  'share-no-link': at('/share', (p) => text(p, /couldn't find a link/i)),
  'import-saves': flow('/recipes/import-saves', async (p) => {
    await p.getByTestId('export-file').setInputFiles({ name: 'user_data_tiktok.json', mimeType: 'application/json', buffer: Buffer.from(EXPORT_FILE) });
    await see(text(p, /crispy rice with egg/i));
    await tap(p.getByRole('checkbox'));
  }),
  'cook-check': at('/recipes/r1/cook', (p) => p.getByTestId('cook-pantry-check-have')),
  'cook-step': flow('/recipes/r1/cook', async (p) => {
    await cookNext(p, 1);
    await see(p.getByTestId('guided-cook-step-text'));
  }),
  'cook-ask': flow('/recipes/r1/cook', async (p) => {
    await cookNext(p, 1);
    await tap(p.getByTestId('guided-cook-ask-bubbles'));
    await see(dialog(p).getByRole('textbox'));
  }),
  'cook-timer-dock': flow('/recipes/r1/cook', async (p) => {
    await cookNext(p, 1);
    await tap(button(p, /boil rice/i));
    await tap(p.getByTestId('guided-cook-exit-header'));
    await see(text(p, /boil rice/i));
  }),
  'cook-done': flow('/recipes/r1/cook', async (p) => {
    await cookNext(p, 4);
    await see(p.getByTestId('guided-cook-done'));
  }),
  'cook-review': flow('/recipes/r1/cook', async (p) => {
    await cookNext(p, 4);
    await tap(p.getByTestId('guided-cook-deduct'));
    await see(button(p, /yes, i cooked this/i));
  }),
  'cook-feedback': flow('/recipes/r1/cook', async (p) => {
    await cookNext(p, 4);
    await tap(p.getByTestId('guided-cook-deduct'));
    await tap(button(p, /yes, i cooked this/i));
    await see(button(p, /skip/i));
  }),
  meal: at('/meals/m1', (p) => button(p, /start cooking/i)),
  'meal-cook': flow('/meals/m1', startMealCook),
  'meal-cook-timeline': flow('/meals/m1', async (p) => {
    await startMealCook(p);
    await tap(button(p, 'Timeline'));
    await see(dialog(p));
  }),
  'meal-cook-finished': flow('/meals/m1', async (p) => {
    await finishMealCook(p);
    await see(dialog(p));
    await p.keyboard.press('Escape');
    await expect(dialog(p)).toBeHidden();
  }),
  'meal-cook-review': flow('/meals/m1', async (p) => {
    await finishMealCook(p);
    await see(button(dialog(p), /yes|confirm|update|cooked/i));
  }),

  // Ask Bubbles
  'chat-empty': at('/chat', (p) => p.getByLabel('Message Bubbly')),
  'chat-messages': at('/chat', (p) => text(p, /four days/i), { history: HISTORY }),
  'chat-thinking': flow('/chat', async (p) => {
    await ask(p, 'what can I cook?');
    await see(text(p, 'what can I cook?'));
  }),
  'chat-pantry-card': chat('pantry', (p) => button(p, 'Add to Pantry')),
  'chat-pantry-applied': chat('pantry', (p) => button(p, 'Add to Pantry'), async (p) => {
    await tap(button(p, 'Add to Pantry'));
    await expect(button(p, 'Add to Pantry')).toHaveCount(0);
  }),
  'chat-saved-recipes': chat('saved', (p) => text(p, 'Miso soup')),
  'chat-ideas': chat('brainstorm', (p) => p.getByRole('listitem', { name: /pick miso noodle soup/i })),
  'chat-recipe-card': chat('card', (p) => text(p, 'Sesame cucumber salad')),
  'chat-confirm-band': chat('choice', (p) => button(p, /start fresh/i)),
  'chat-amendment': chat('amendment', (p) => p.getByTestId('cooking-amendment-card')),
  'chat-amendment-applied': chat('amendment', (p) => p.getByTestId('cooking-amendment-card'), async (p) => {
    const update = button(p, /update what i'm cooking/i);
    await tap(update);
    await expect(update).toHaveCount(0);
  }),

  // Everything else
  grocery: flow('/grocery', async (p) => {
    const first = p.getByRole('checkbox').first();
    await see(first);
    await first.check({ force: true });
  }),
  profile: at('/profile', (p) => p.getByRole('group', { name: 'Light or dark mode' })),
  'profile-guest': at('/profile', (p) => p.getByTestId('guest-expiry-notice'), { guest: true }),
  'bubbles-guide': flow('/profile', async (p) => {
    await tap(button(p, /bubbles/i));
    await see(p.getByTestId('bubbles-guide'));
  }),
  staples: flow('/profile', async (p) => {
    await tap(button(p, /staples/i));
    await see(dialog(p));
  }),
  tour: flow('/profile', async (p) => {
    await tap(button(p, /tour/i));
    await see(dialog(p));
  }),
  'offline-page': at('/offline.html', (p) => p.getByRole('button', { name: 'Try again' }), { reload: true }),
};

test.describe('dark contrast audit', () => {
  for (const [name, screen] of Object.entries(SCREENS)) {
    test(name, async ({ page }) => audit(page, name, screen));
  }
});

test.describe('dark contrast audit, signed out', () => {
  test.use({ storageState: { cookies: [], origins: [] } });
  const signedOut = {
    login: at('/login', (p) => p.locator('input[type="password"]')),
    'login-sign-up': flow('/login', async (p) => {
      await tap(button(p, /sign up|create/i));
      await see(button(p, /sign up|create account/i));
    }),
  };
  for (const [name, screen] of Object.entries(signedOut)) {
    test(name, async ({ page }) => audit(page, name, screen));
  }
});

