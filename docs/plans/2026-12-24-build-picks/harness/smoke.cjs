const { chromium, user, seed, open, WEB } = require('./lib.cjs');
(async () => {
  const u = await user(); const rows = await seed(u); console.log('seeded', rows.length ?? rows);
  const p = await u.api('GET', '/api/pantry'); console.log('api', p.status, p.body.items?.length);
  const b = await u.api('POST', '/api/pantry/bulk', { items: [{ name: 'Butter', quantity: 1, unit: 'item' }] }); console.log('bulk', b.status, JSON.stringify(b.body).slice(0, 300));
  const br = await chromium.launch();
  await Promise.all([[true, false], [false, true]].map(async ([mobile, dark]) => { const page = await open(br, u, { mobile, dark }); await page.goto(WEB); await page.waitForTimeout(5000); await page.screenshot({ path: `/tmp/claude-0/s/596636491394/scratchpad/home-${mobile ? 'm' : 'd'}.png` }); console.log(page.url(), page.errors); }));
  await br.close();
})();
