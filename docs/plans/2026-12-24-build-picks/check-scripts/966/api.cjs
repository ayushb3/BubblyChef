const { user, seed, FAKE, WEB } = require('/home/user/harness/lib.cjs');
const fault = (f) => fetch(`${FAKE}/__fault`, { method: 'POST', body: JSON.stringify(f) });
const { randomUUID: id } = require('crypto');
const add = (u, op, items) => u.api('POST', '/api/pantry/bulk', { ...(op ? { operation_id: op } : {}), items: items.map(([ref, name, extra]) => ({ ...(ref ? { item_ref: ref } : {}), name, quantity: 1, unit: 'item', source: 'scan', ...extra })) });
const names = async (u) => (await u.db('GET', `pantry_items?user_id=eq.${u.id}&select=name,quantity`)).map((r) => r.name + 'x' + r.quantity).sort().join(', ');
const bub = async (u) => { const r = await u.db('GET', `bubble_events?user_id=eq.${u.id}&select=event_type,ref_key`); const c = {}; r.forEach((e) => c[e.event_type] = (c[e.event_type] || 0) + 1); return JSON.stringify(c); };
const show = async (l, r, u) => console.log(`${l}: ${r?.status} count=${r?.body?.count} already=${r?.body?.already_added} err=${JSON.stringify(r?.body?.error)} | pantry: ${(await names(u)).slice(0, 150)} | ${await bub(u)}`);
module.exports = { fault, add, names, bub, show, id };
if (require.main === module) (async () => {
  let u = await user(); let op = id(); const L = [['a', 'Milk'], ['b', 'Milk'], ['c', 'Eggs']];
  await fault([{ method: 'POST', table: 'pantry_items', times: 1, when: 'after' }]);
  await show('lost(after pantry insert)', await add(u, op, L), u);
  await show('retry', await add(u, op, L), u);
  await show('retry2 edited qty', await add(u, op, [['a', 'Milk', { quantity: 3 }], ['b', 'Milk'], ['c', 'Eggs'], ['d', 'Jam']]), u);
  await show('second identical shop', await add(u, id(), L), u);
  await show('old client', await add(u, null, L), u);
  // odd ids
  u = await user();
  for (const [l, o, r] of [['odd', "x'\"),(or.%&\u0000é🥛", "ref'\",)%"], ['nullbyte ref', 'n', '\u0000'], ['lone surrogate', 'n2', '\ud83e'], ['blank op', '', 'a'], ['long op', 'x'.repeat(301), 'a'], ['numeric op', 5, 'a'], ['object op', {}, 'a'], ['missing ref', 'm', null]]) { await show(l, await add(u, o, [[r, 'Tea']]), u); }
  await show('dup refs', await add(u, 'q', [['a', 'Milk'], ['a', 'Milk']]), u);
  // big
  u = await user(); op = id(); const big = Array.from({ length: 300 }, (_, i) => ['r' + i, 'Thing ' + i]);
  let t = Date.now(); let r = await add(u, op, big); console.log('big', r.status, r.body.count, Date.now() - t, 'ms'); t = Date.now(); r = await add(u, op, big); console.log('big retry', r.status, r.body.count, r.body.already_added, Date.now() - t, 'ms');
  // concurrent
  u = await user(); op = id(); const rs = await Promise.all(Array.from({ length: 6 }, () => add(u, op, L))); console.log('concurrent', rs.map((x) => x.status + ':' + x.body.count).join(' '), await names(u), await bub(u));
  // another user same op/ref
  const v = await user(); await show('other user same ids', await add(v, op, L), v); 
  // deleted then retry; used then retry
  const rows = await u.db('GET', `pantry_items?user_id=eq.${u.id}`); await u.api('DELETE', '/api/pantry/' + rows[0].id); await show('after delete retry', await add(u, op, L), u);
  // ledger faults
  for (const [l, f] of [['ledger GET fails once', [{ method: 'GET', table: 'ingestion_logs', times: 1 }]], ['ledger GET always', [{ method: 'GET', table: 'ingestion_logs', times: 99 }]], ['ledger POST always', [{ method: 'POST', table: 'ingestion_logs', times: 99 }]], ['events GET always', [{ method: 'GET', table: 'pantry_events', times: 99 }]]]) {
    u = await user(); op = id(); await fault(f); await show(l + ' 1st', await add(u, op, L), u); await show(l + ' retry', await add(u, op, L), u); await fault([]); await show(l + ' healed retry', await add(u, op, L), u); }
})();
