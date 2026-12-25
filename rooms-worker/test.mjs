// End-to-end test of the room registry. Usage: node test.mjs https://...workers.dev
const base = (process.argv[2] || '').replace(/\/+$/, '');
if (!base) { console.error('usage: node test.mjs <base-url>'); process.exit(2); }

const post = (p, body) => fetch(base + p, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
}).then(async (r) => ({ status: r.status, body: await r.json() }));

const get = (p) => fetch(base + p).then(async (r) => ({ status: r.status, body: await r.json() }));

const codes = new Set();
let fails = 0;
const check = (name, cond, extra) => {
  if (cond) console.log('PASS', name);
  else { fails++; console.log('FAIL', name, extra === undefined ? '' : JSON.stringify(extra)); }
};

const a = String(Math.floor(100000 + Math.random() * 900000));
const b = String(Math.floor(100000 + Math.random() * 900000));
codes.add(a); codes.add(b);

const h = await get('/api/health');
check('health ok', h.status === 200 && h.body.ok === true, h);

const r1 = await post('/api/rooms', { code: a, name: 'tester-a', players: 1 });
check('register A', r1.status === 200 && r1.body.ok && r1.body.created === true, r1);

const l1 = await get('/api/rooms');
check('A in list', l1.body.rooms.some((r) => r.code === a && r.name === 'tester-a'), l1.body.rooms);

const r2 = await post('/api/rooms', { code: b, name: 'tester-b', players: 3 });
check('register B', r2.status === 200 && r2.body.created === true, r2);

const l2 = await get('/api/rooms');
check('both in list', l2.body.rooms.some((r) => r.code === a) && l2.body.rooms.some((r) => r.code === b), l2.body.rooms);
check('newest first', l2.body.rooms.findIndex((r) => r.code === b) <= l2.body.rooms.findIndex((r) => r.code === a), l2.body.rooms.map((r) => r.code));

const hb = await post('/api/rooms', { code: a, name: 'tester-a', players: 2 });
check('heartbeat updates players', hb.body.room.players === 2 && hb.body.created === false, hb.body);
const l3 = await get('/api/rooms');
check('heartbeat age small', l3.body.rooms.find((r) => r.code === a).age < 5000, l3.body.rooms.find((r) => r.code === a));

const del = await post('/api/rooms/leave', { code: a });
check('leave A', del.body.ok && del.body.removed === true, del);
const l4 = await get('/api/rooms');
check('A gone', !l4.body.rooms.some((r) => r.code === a), l4.body.rooms);
check('B still there', l4.body.rooms.some((r) => r.code === b), l4.body.rooms);

const del2 = await fetch(base + '/api/rooms/' + b, { method: 'DELETE' }).then(async (r) => ({ status: r.status, body: await r.json() }));
check('DELETE /api/rooms/{code}', del2.body.ok && del2.body.removed === true, del2);
const l5 = await get('/api/rooms');
check('B gone', !l5.body.rooms.some((r) => r.code === b), l5.body.rooms);

const bad = await post('/api/rooms', { code: 'abc' });
check('rejects bad code', bad.status === 400 && bad.body.ok === false, bad);
const nf = await get('/api/nope');
check('404 unknown route', nf.status === 404, nf);

// cleanup any leftovers
for (const c of codes) await post('/api/rooms/leave', { code: c }).catch(() => {});

console.log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
