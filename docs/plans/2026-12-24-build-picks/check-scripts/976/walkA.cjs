const { chromium, WEB, FAKE, user, seed, open } = require('/home/user/harness/lib.cjs');
const OUT = '/tmp/claude-0/s/596636491394/scratchpad/check-976/A';
const fault = (b) => fetch(`${FAKE}/__fault`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
const AT = '2026-12-24T11:00:00Z';
const r = { title: 'Peanut Satay Noodles', servings: 2, ingredients: [{ name: 'noodles', quantity: 200, unit: 'g' }, { name: 'peanuts', quantity: 40, unit: 'g' }], instructions: ['Boil.', 'Toss.'] };
const say = (role, content, extra = {}) => ({ role, content, intent: null, proposal: null, metadata: null, created_at: AT, ...extra });
const opt = (id, t) => ({ option_id: id, title: t, blurb: 'Quick and warm.', dishes: [{ role: 'main', name: r.title, key_ingredients: ['noodles'], est_total_minutes: 20, est_hands_on_minutes: 10 }], est_total_minutes: 25, est_hands_on_minutes: 15, coverage: null, rescues: [] });
const cons = { kitchen_limits: [], exclusive_tags: [], recipe_constraints: {} };
const threads = {
  diet: [say('user', 'noodles please'), say('assistant', 'Try this one.', { intent: 'recipe_card', proposal: { recipe: { ...r, diet_unchecked: true } } })],
  both: [say('user', 'noodles please'), say('assistant', 'Try this one.', { intent: 'recipe_card', proposal: { recipe: { ...r, diet_unchecked: true, allergies_unchecked: true } } })],
  main: [say('user', 'Make this a meal'), say('assistant', "Three meals around it. Peanut Satay Noodles contains peanut, which is on your allergy list.", { intent: 'meal_plan', proposal: { proposal_type: 'meal_options', options: [opt('a', 'Noodle night'), opt('b', 'Green night'), opt('c', 'Crunchy night')], servings: 2, constraints: cons } })],
};
(async () => {
  const br = await chromium.launch();
  const mk = async (prefs) => { const u = await user(); await seed(u); await fetch(`${FAKE}/rest/v1/user_profiles`, {}); const got = await u.db('GET', `user_profiles?user_id=eq.${u.id}`); const res = got.length ? await u.db('PATCH', `user_profiles?user_id=eq.${u.id}`, prefs) : await u.db('POST', 'user_profiles', { user_id: u.id, username: 'u' + u.id.slice(0, 8), email: u.id + '@x.test', ...prefs }); if (!res[0]) console.log('profile', JSON.stringify(res)); return u; };
  const home = async (name, u, { mobile = true, dark = false, date } = {}) => {
    const p = await open(br, u, { mobile, dark, scale: 2 });
    if (date) await p.clock.setFixedTime(new Date(date));
    const daily = p.waitForResponse((x) => x.url().includes('/dashboard/daily'));
    await p.goto(WEB); const d = await (await daily).json();
    const m = p.getByTestId('bubbles-card-message'); await m.waitFor(); await p.waitForTimeout(700);
    await m.scrollIntoViewIfNeeded(); await p.screenshot({ path: `${OUT}/${name}.png` });
    const seen = [await m.innerText()];
    for (let i = 0; i < 8; i++) { const k = p.getByRole('button', { name: 'Another tip' }); if (!(await k.count())) break; await k.click(); await p.waitForTimeout(120); seen.push(await m.innerText()); }
    console.log(name, 'season_ok', d.season_ok, d.source, p.errors.join()); console.log('  ', [...new Set(seen)].join('\n   '));
    await p.context().close();
  };
  const allergic = await mk({ allergies: ['wheat', 'clementine'] });
  const none = await mk({});
  const at = '2026-12-24T15:30:00', next = '2026-12-25T15:30:00';
  await home('home-none', none, { date: at });
  await home('home-none-season', none, { date: next });
  await home('home-allergic', allergic, { date: at, mobile: false, dark: true });
  await home('home-allergic-season', allergic, { date: next });
  const down = await mk({ allergies: ['wheat'] });
  await fault([{ method: 'GET', table: 'user_profiles', times: 200 }]);
  await home('home-unread', down, { date: next });
  await fault([]);
  await fetch(`${FAKE}/__fault`, { method: 'DELETE' }).catch(() => {});
  for (const [name, t, o] of [['chat-diet', 'diet', { dark: false }], ['chat-both', 'both', { dark: true }], ['chat-diet-desktop', 'diet', { mobile: false, dark: true }], ['chat-main', 'main', {}]]) {
    const p = await open(br, none, { ...o, scale: 2 });
    await p.addInitScript(() => localStorage.setItem('bubblychef:chat:conversationId', 'c-976'));
    await p.route('**/v1/chat/history/**', (x) => x.request().method() === 'OPTIONS' ? x.fallback() : x.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*' }, contentType: 'application/json', body: JSON.stringify(threads[t]) }));
    await p.goto(WEB + '/chat'); await p.getByText(t === 'main' ? /Three meals/ : 'Try this one.').waitFor({ timeout: 15000 }); await p.waitForTimeout(1200);
    if (t === 'main') { await p.getByText(/Three meals/).evaluate((e) => e.scrollIntoView({ block: 'center' })); await p.waitForTimeout(500); }
    console.log(name, await p.getByText(/couldn't check|allergy list/).allInnerTexts(), p.errors.join());
    await p.screenshot({ path: `${OUT}/${name}.png` }); await p.context().close();
  }
  await br.close();
})().catch((e) => { console.error(e); process.exit(1); });
