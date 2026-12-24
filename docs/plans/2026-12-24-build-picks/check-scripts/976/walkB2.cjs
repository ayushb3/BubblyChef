// B edge cases: API-level + meal page dark/desktop
const { chromium, WEB, FAKE, user, seed, open } = require('/home/user/harness/lib.cjs');
const MODE = process.argv[2]; const OUT = `/tmp/claude-0/s/596636491394/scratchpad/check-976/${MODE}`;
const NOTE = /couldn't check your saved/;
const R = (t, x = {}) => ({ title: t, servings: 2, ingredients: [{ name: 'noodles', quantity: 200, unit: 'g' }, { name: 'peanuts', quantity: 40, unit: 'g' }], instructions: ['Boil.', 'Toss.'], ...x });
const F = { allergies_unchecked: true, diet_unchecked: true };
const fault = (b) => fetch(`${FAKE}/__fault`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
(async () => {
  const u = await user(); await seed(u); const log = (...a) => console.log(`[${MODE}]`, ...a.map((x) => typeof x === 'string' ? x : JSON.stringify(x)));
  const row = async (id) => { const r = (await u.db('GET', `recipes?id=eq.${id}&select=*`))[0]; return r && [r.title, r.allergies_unchecked, r.diet_unchecked, r.is_favorite, r.is_draft]; };
  const count = async () => (await u.db('GET', `recipes?user_id=eq.${u.id}&select=id`)).length;
  let r = await u.api('POST', '/api/recipes', { ...R('One'), ...F }); const id = r.body.id; log('create', r.status, await row(id), 'n', await count());
  for (const [n, b] of [['fav', { is_favorite: true }], ['edit', { title: 'One b', ingredients: ['a'], instructions: ['z'] }], ['draft', { is_draft: false }], ['null flags', { title: 'One c', allergies_unchecked: null, diet_unchecked: 'false' }], ['refine unread allergies only', { ...R('One d'), allergies_unchecked: true, diet_unchecked: false }], ['refine read', { ...R('One e'), allergies_unchecked: false, diet_unchecked: false }]]) { r = await u.api('PUT', `/api/recipes/${id}`, b); log(n, r.status, r.body.error || '', await row(id)); }
  r = await u.api('PUT', '/api/recipes/11111111-1111-4111-8111-111111111111', { ...F, title: 'x' }); log('put missing row', r.status);
  // unrelated errors not masked / no double save
  let n = await count();
  await fault([{ method: 'POST', table: 'recipes', times: 1, when: 'before' }]); r = await u.api('POST', '/api/recipes', { ...R('Fault before'), ...F }); log('fault before', r.status, 'added', (await count()) - n);
  n = await count(); await fault([{ method: 'POST', table: 'recipes', times: 1, when: 'after' }]); r = await u.api('POST', '/api/recipes', { ...R('Fault after'), ...F }); log('fault after', r.status, 'added', (await count()) - n); await fault([]);
  n = await count(); r = await u.api('POST', '/api/recipes', { ...R('Bad'), servings: 'abc', ...F }); log('bad value', r.status, JSON.stringify(r.body).slice(0, 120), 'added', (await count()) - n);
  n = await count(); r = await u.api('POST', '/api/recipes', { ...R('Imported'), source_type: 'url', source_url: 'https://example.com/a', allergies_unchecked: false, diet_unchecked: false }); log('import', r.status, 'added', (await count()) - n);
  // meals: linked saved main + unread; then edits
  const main = (await u.api('POST', '/api/recipes', R('Linked Main'))).body.id;
  n = await count(); r = await u.api('POST', '/api/meals', { title: 'Noodle night', servings: 2, is_draft: true, source_type: 'chat', constraints: { kitchen_limits: [], exclusive_tags: [], recipe_constraints: {}, diet_unchecked: true }, dishes: [{ role: 'main', position: 0, recipe: R('Copied Main', F) }, { role: 'side', position: 1, recipe: R('Quick Slaw', { diet_unchecked: true }) }, { role: 'side', position: 2, recipe: R('Clean Side') }] });
  const mid = r.body.id; log('meal create', r.status, 'recipes added', (await count()) - n, r.body.constraints);
  const dishes = async (m) => (await u.api('GET', `/api/meals/${m}`)).body.dishes?.map((d) => [d.recipe.title, d.recipe.allergies_unchecked, d.recipe.diet_unchecked]);
  log('dishes', await dishes(mid));
  r = await u.api('PUT', `/api/meals/${mid}`, { is_draft: false }); log('keep meal', r.status, await dishes(mid));
  r = await u.api('PUT', `/api/meals/${mid}`, { title: 'Renamed' }); log('rename', r.status, await dishes(mid));
  r = await u.api('POST', '/api/meals', { title: 'Linked', servings: 2, is_draft: true, dishes: [{ role: 'main', position: 0, recipe_id: main }, { role: 'side', position: 1, recipe: R('Slaw', F) }] }); log('linked main meal', r.status, await dishes(r.body.id)); const lid = r.body.id;
  const br = await chromium.launch();
  const shoot = async (name, path, o, wait) => { const p = await open(br, u, { scale: 2, ...o }); await p.goto(WEB + path); await p.getByText(wait).first().waitFor({ timeout: 15000 }); await p.waitForTimeout(1500); const t = p.getByText(NOTE); const c = await t.count(); const w = await p.evaluate(() => [document.documentElement.scrollWidth, innerWidth]); log(name, 'notes', await t.allInnerTexts(), 'width', w, 'errors', p.errors); if (c) { await t.first().scrollIntoViewIfNeeded(); await p.waitForTimeout(300); } await p.screenshot({ path: `${OUT}/${name}.png` }); await p.context().close(); };
  await u.api('PUT', `/api/recipes/${id}`, { ...F });
  const jobs = [];
  for (const [s, o] of [['m-light', {}], ['m-dark', { dark: true }], ['d-light', { mobile: false }], ['d-dark', { mobile: false, dark: true }]]) { await shoot(`meal-${s}`, `/meals/${mid}`, o, 'Quick Slaw'); await shoot(`recipe-${s}`, `/recipes/${id}`, o, 'One e'); await shoot(`cook-${s}`, `/recipes/${id}/cook`, o, /noodles/i).catch((e) => log('cook', String(e).slice(0, 100))); }
  await shoot('meal-linked', `/meals/${lid}`, {}, 'Linked Main');
  await br.close();
})().catch((e) => { console.error(e); process.exit(1); });
