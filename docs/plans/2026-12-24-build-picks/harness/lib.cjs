// Shared Playwright helpers for the local throwaway stack. Usage: . <name>.env; node script.cjs
const { chromium, devices } = require('playwright');
const { WEB, FAKE, NEXT_PUBLIC_SUPABASE_ANON_KEY: ANON, SUPABASE_SERVICE_ROLE_KEY: SVC } = process.env;
if (!/^http:\/\/127\.0\.0\.1/.test(FAKE || '')) throw new Error('local stack only');
const H = (t) => ({ apikey: ANON, authorization: `Bearer ${t}`, 'content-type': 'application/json' });
/** Creates a local user (guest unless email given); returns {session, cookie, api, db}. */
async function user({ email, meta = {} } = {}) {
  const s = await (await fetch(`${FAKE}/auth/v1/signup`, { method: 'POST', headers: H(ANON), body: JSON.stringify({ ...(email ? { email, password: 'pw-local' } : {}), data: { onboarding_completed: true, staples_step_done: true, ...meta } }) })).json();
  const value = 'base64-' + Buffer.from(JSON.stringify(s)).toString('base64url');
  const name = 'sb-127-auth-token';
  const cookies = value.length <= 3180 ? [[name, value]] : value.match(/.{1,3180}/g).map((v, i) => [`${name}.${i}`, v]);
  const cookieHeader = cookies.map(([n, v]) => `${n}=${v}`).join('; ');
  return { session: s, id: s.user.id, cookies,
    /** Next.js API as this user */ api: async (method, path, body) => { const r = await fetch(WEB + path, { method, headers: { cookie: cookieHeader, 'content-type': 'application/json' }, body: body && JSON.stringify(body) }); const t = await r.text(); let j; try { j = JSON.parse(t) } catch { j = t } return { status: r.status, body: j }; },
    /** direct REST as service role: db('GET','pantry_items?select=*') */ db: async (method, q, body) => { const r = await fetch(`${FAKE}/rest/v1/${q}`, { method, headers: { ...H(SVC), prefer: 'return=representation' }, body: body && JSON.stringify(body) }); return r.json(); } };
}
const day = (n) => { const d = new Date(); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); };
const PANTRY = [['Spinach', 'fridge', 1, 'produce', 1, 'bag'], ['Milk', 'fridge', 2, 'dairy', 1, 'l'], ['Eggs', 'fridge', 12, 'dairy', 12, 'item'], ['Old Yogurt', 'fridge', -2, 'dairy', 1, 'cup'], ['Peas', 'freezer', 90, 'frozen', 500, 'g'], ['Rice', 'pantry', 200, 'dry_goods', 1, 'kg'], ['Pasta', 'pantry', 300, 'dry_goods', 500, 'g'], ['Bananas', 'counter', 3, 'produce', 5, 'item'], ['Apples', 'counter', 9, 'produce', 4, 'item']];
/** seeds the sample pantry straight into the scratch DB */
async function seed(u, rows = PANTRY) { return u.db('POST', 'pantry_items', rows.map(([name, location, exp, category, quantity, unit]) => ({ user_id: u.id, name, name_normalized: name.toLowerCase(), location, category, quantity, unit, expiry_date: day(exp) }))); }
/** page signed in as u. opts: {mobile=true, dark=false, reducedMotion, scale} */
async function open(browser, u, { mobile = true, dark = false, reducedMotion = 'no-preference', scale = 1, theme } = {}) {
  const ctx = await browser.newContext({ viewport: mobile ? { width: 375, height: 812 } : { width: 1280, height: 900 }, isMobile: mobile, hasTouch: mobile, deviceScaleFactor: scale, colorScheme: dark ? 'dark' : 'light', reducedMotion });
  await ctx.addCookies(u.cookies.map(([name, value]) => ({ name, value, url: WEB })));
  if (theme) await ctx.addInitScript((t) => localStorage.setItem('bubbly-theme', t), theme);
  const page = await ctx.newPage();
  page.errors = []; page.on('pageerror', (e) => page.errors.push(String(e)));
  return page;
}
module.exports = { chromium, devices, WEB, FAKE, user, seed, open, day, PANTRY };
