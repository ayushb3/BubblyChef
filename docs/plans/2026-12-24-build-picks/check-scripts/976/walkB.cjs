const { chromium, WEB, FAKE, user, seed, open } = require('/home/user/harness/lib.cjs');
const jwtOf = (u) => u.session.access_token;
const MODE = process.argv[2]; const OUT = '/tmp/claude-0/s/596636491394/scratchpad/check-976/'+MODE; require('fs').mkdirSync(OUT, { recursive: true });
const AT = '2026-12-24T11:00:00Z';
const cons = { kitchen_limits: [], exclusive_tags: [], recipe_constraints: {} };
const R = (title, extra = {}) => ({ title, servings: 2, ingredients: [{ name: 'noodles', quantity: 200, unit: 'g' }, { name: 'peanuts', quantity: 40, unit: 'g' }], instructions: ['Boil the noodles.', 'Toss with peanuts.'], ...extra });
const F = { allergies_unchecked: true };
const say = (role, content, x = {}) => ({ role, content, intent: null, proposal: null, metadata: null, created_at: AT, ...x });
const cors = { 'access-control-allow-origin': '*' };
const NOTE = /couldn't check your saved/;
(async () => {
  const br = await chromium.launch(); const u = await user(); await seed(u);
  const log = (...a) => console.log(`[${MODE}]`, ...a);
  const rows = async () => (await u.db('GET', `recipes?user_id=eq.${u.id}&select=*&order=created_at`)).map((r) => `${r.title}: a=${r.allergies_unchecked} d=${r.diet_unchecked} draft=${r.is_draft}`);
  const chat = async (thread, o = {}) => { const p = await open(br, u, { scale: 2, ...o }); await p.addInitScript(() => localStorage.setItem('bubblychef:chat:conversationId', 'c-976b')); await p.route('**/v1/chat/history/**', (x) => x.request().method() === 'OPTIONS' ? x.fallback() : x.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(thread) })); await p.goto(WEB + '/chat'); return p; };
  const notes = (p) => p.getByText(NOTE).allInnerTexts();
  // 1. save a chat card, open it, reload
  let p = await chat([say('user', 'noodles'), say('assistant', 'Try this one.', { intent: 'recipe_card', proposal: { recipe: R('Satay Noodles', F) } })]);
  const saved = p.waitForResponse((r) => r.url().endsWith('/api/recipes') && r.request().method() === 'POST');
  await p.getByRole('button', { name: 'Save to Library' }).click(); const sr = await saved; const id = (await sr.json()).id;
  log('save card', sr.status()); await p.context().close();
  p = await open(br, u, { scale: 2 }); await p.goto(`${WEB}/recipes/${id}`); await p.getByRole('heading', { name: 'Satay Noodles' }).waitFor(); await p.waitForTimeout(800); await p.reload(); await p.getByRole('heading', { name: 'Satay Noodles' }).waitFor(); await p.waitForTimeout(1200);
  log('recipe page after reload', await notes(p)); await p.screenshot({ path: `${OUT}/${MODE}-recipe.png` });
  // 2. refine, unread then read
  if (MODE === 'with') {
    const flags = async () => (await u.db('GET', `recipes?id=eq.${id}&select=allergies_unchecked,diet_unchecked,title`))[0];
    let next; await p.route('**/api/ai/recipes/refine', (x) => x.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ recipe: next, ingredients_status: [], missing_count: 0, have_count: 0, partial_count: 0, pantry_match_score: 0 }) }));
    log('favourite', (await u.api('PUT', `/api/recipes/${id}`, { is_favorite: true })).status, 'edit', (await u.api('PUT', `/api/recipes/${id}`, { title: 'Satay Noodles', ingredients: ['noodles', 'peanuts'], instructions: ['Boil.'] })).status, await flags());
    next = { ...R('Satay Noodles'), allergies_unchecked: false };
    await p.getByRole('button', { name: 'Edit with AI' }).click(); await p.getByLabel('Refinement prompt').fill('less salt'); await p.getByRole('button', { name: 'Send' }).click(); await p.getByText(/1 refinement applied/i).waitFor();
    const put = p.waitForResponse((r) => r.request().method() === 'PUT'); await p.getByRole('button', { name: 'Save Changes' }).click(); await put; await p.waitForTimeout(1200);
    log('after a checked refine', await flags(), await notes(p));
    await u.db('PATCH', `recipes?id=eq.${id}`, { allergies_unchecked: true, diet_unchecked: true });
    for (const [n, o] of [['recipe-dark', { dark: true }], ['recipe-desktop-dark', { dark: true, mobile: false }]]) { const q = await open(br, u, { scale: 2, ...o }); await q.goto(`${WEB}/recipes/${id}`); await q.getByText(NOTE).waitFor(); await q.waitForTimeout(800); log(n, await notes(q)); await q.screenshot({ path: `${OUT}/${n}.png` }); await q.context().close(); }
    const c = await open(br, u, { scale: 2 }); await c.goto(`${WEB}/recipes`); await c.getByText('Satay Noodles').first().click(); await c.getByText(NOTE).waitFor(); log('opened in Saved', await notes(c)); await c.waitForTimeout(700); await c.screenshot({ path: `${OUT}/book.png` });
    await c.goto(`${WEB}/recipes/${id}/cook`); await c.waitForTimeout(2500); log('cook prep', await notes(c)); await c.screenshot({ path: `${OUT}/cook.png` }); await c.context().close();
  }
  await p.context().close();
  // 3. a meal opened from chat (draft), reloaded, side swapped, reloaded
  const meal = { proposal_type: 'meal', title: 'Noodle night', servings: 2, constraints: cons, missing_ingredients: [], ...F, dishes: [{ role: 'main', position: 0, recipe: R('Satay Main') }, { role: 'side', position: 1, recipe: R('Quick Slaw', F) }] };
  p = await chat([say('user', 'dinner'), say('assistant', 'Here is your meal.', { intent: 'meal_plan', proposal: meal })]);
  await p.getByRole('button', { name: /Open meal/ }).click(); await p.waitForURL(/\/meals\//, { timeout: 20000 }); await p.getByRole('heading', { name: 'Satay Main' }).first().waitFor(); await p.reload(); await p.getByRole('heading', { name: 'Satay Main' }).first().waitFor(); await p.waitForTimeout(1200);
  log('meal after reload', await notes(p)); if (MODE === 'with') { await p.getByText(NOTE).first().scrollIntoViewIfNeeded(); await p.screenshot({ path: `${OUT}/meal.png` }); }
  await p.route('**/api/ai/meals/side-alternatives', (x) => x.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ alternatives: ['Greens', 'Pickles', 'Edamame'].map((name) => ({ role: 'side', name, blurb: 'Crisp.', key_ingredients: [], est_total_minutes: 10, est_hands_on_minutes: 5 })), allergies_unchecked: false }) }));
  let dishFlags = {}; await p.route('**/api/ai/meals/expand-dish', (x) => x.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ proposal_type: 'meal_dish', role: 'side', position: 1, recipe: R(dishFlags.allergies_unchecked ? 'Pickles' : 'Greens', dishFlags) }) }));
  for (const [name, f] of [['Greens', {}], ['Pickles', F]]) { dishFlags = f; await p.getByRole('button', { name: 'Swap' }).first().click(); await p.getByRole('listitem', { name: `Pick ${name}` }).click(); await p.getByRole('heading', { name, level: 3 }).waitFor(); await p.waitForTimeout(500); const live = (await notes(p)).length; await p.reload(); await p.getByRole('heading', { name, level: 3 }).waitFor(); await p.waitForTimeout(1000); log(`swapped in ${name} ${JSON.stringify(f)}: notes live`, live, 'after reload', (await notes(p)).length); }
  log('errors', p.errors); await p.context().close();
  // 4. the AI service's own write
  const ap = await fetch(`${process.env.AI}/v1/workflows/apply`, { method: 'POST', headers: { authorization: `Bearer ${jwtOf(u)}`, 'content-type': 'application/json' }, body: JSON.stringify({ request_id: '6f1f4a4e-7e0a-4a39-9d9c-0f3e6f0f2b11', intent: 'recipe_card', proposal: { ...R('Applied Noodles'), ...F } }) });
  log('apply', ap.status, JSON.stringify(await ap.json()).slice(0, 200)); log((await rows()).join(' | ')); await br.close();
})().catch((e) => { console.error(e); process.exit(1); });
