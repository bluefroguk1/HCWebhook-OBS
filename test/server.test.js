// Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hcobs-'));
process.env.STUDIO_PASSWORD = 'pw';
process.env.TZ = 'Europe/London';
const { startOfDay, totalOf, makeSession, loggedIn, clean, validOverlay, metricStats, statCache, ingest, store, readItem, server, hookToken } = require('../server.js');

const iso = ms => new Date(ms).toISOString();
const reset = () => { for (const k of Object.keys(store.metrics)) delete store.metrics[k]; store.last = null; statCache.clear(); };

test('startOfDay is local midnight, also on a clock-change day', () => {
  assert.equal(startOfDay('Europe/London', new Date('2026-03-29T12:00:00Z')).toISOString(), '2026-03-29T00:00:00.000Z');
  assert.equal(startOfDay('Europe/London', new Date('2026-07-01T12:00:00Z')).toISOString(), '2026-06-30T23:00:00.000Z');
  assert.equal(startOfDay('Not/AZone', new Date('2026-06-15T15:00:00Z')).toISOString(), '2026-06-15T00:00:00.000Z');
});

test('session cookie: valid is accepted, tampered or expired is not', () => {
  const req = c => ({ headers: { cookie: c } });
  const good = makeSession();
  assert.equal(loggedIn(req('studio=' + good)), true);
  assert.equal(loggedIn(req('studio=' + good.slice(0, -1) + (good.endsWith('0') ? '1' : '0'))), false);
  assert.equal(loggedIn(req('studio=1.abc')), false);
  assert.equal(loggedIn(req('')), false);
});

test('clean strips prototype keys and limits depth and string length', () => {
  const o = clean(JSON.parse('{"a":{"__proto__":{"x":1},"constructor":2,"ok":"y"},"s":"' + 'z'.repeat(600) + '"}'));
  assert.deepEqual(Object.keys(o.a), ['ok']);
  assert.equal(o.s.length, 500);
});

test('validOverlay rejects shapes that would break the editor', () => {
  assert.equal(validOverlay({ modules: [null] }), false);
  assert.equal(validOverlay({ modules: [{ type: 'rings' }] }), false);
  assert.equal(validOverlay([]), false);
  assert.equal(validOverlay({ name: 'x', style: {}, behavior: {}, modules: [{ type: 'rings', rings: [] }, { type: 'metric' }] }), true);
});

test('readItem understands the documented shapes and ignores junk', () => {
  const r = readItem('steps', { count: 9842, start_time: '2026-04-15T00:00:00Z', end_time: '2026-04-15T23:59:59Z' });
  assert.equal(r.v, 9842); assert.ok(r.e > r.s);
  const h = readItem('heart_rate', { bpm: 62, time: '2026-04-15T14:00:00Z' });
  assert.equal(h.v, 62); assert.equal(h.s, h.e);
  assert.equal(readItem('distance', { meters: 7340, start_time: '2026-04-15T00:00:00Z', end_time: '2026-04-15T01:00:00Z' }).v, 7340);
  assert.equal(readItem('steps', { count: 'x', start_time: '2026-04-15T00:00:00Z' }), null);
  assert.equal(readItem('steps', { count: 5 }), null);   // no time at all
  assert.equal(readItem('steps', null), null);
});

test('totalOf never counts a reading twice', () => {
  const r = (s, e, v) => ({ s, e, v });
  assert.equal(totalOf([r(0, 10, 100), r(10, 20, 50), r(20, 30, 25)]), 175);        // separate intervals add up
  assert.equal(totalOf([r(0, 100, 900), r(0, 10, 100), r(10, 20, 50)]), 900);       // a day total that already contains them
  assert.equal(totalOf([r(0, 100, 100), r(0, 10, 100), r(10, 20, 50)]), 150);       // the pieces are bigger: they win
  assert.equal(totalOf([]), 0);
});

test('a resent reading replaces the old one, and only today counts', () => {
  reset();
  const now = Date.now(), midnight = startOfDay('Europe/London').getTime();
  ingest({ steps: [{ count: 1000, start_time: iso(midnight), end_time: iso(now - 600000) }] });
  ingest({ steps: [{ count: 1500, start_time: iso(midnight), end_time: iso(now - 600000) }] });   // same interval, newer count
  ingest({ steps: [{ count: 7777, start_time: iso(midnight - 864e5), end_time: iso(midnight - 1000) }] });   // yesterday
  const v = metricStats('steps');
  assert.equal(v.sum, 1500);
  assert.equal(v.n, 1);
});

test('nothing today is a real zero; an unknown kind is an error', () => {
  reset();
  const now = Date.now();
  ingest({ heart_rate: [{ bpm: 70, time: iso(now - 864e5 * 1.2) }] });
  assert.equal(metricStats('heart_rate').latest.value, 70);
  assert.equal(metricStats('heart_rate').sum, 0);
  assert.equal(metricStats('resting_heart_rate').error, 404);
});

test('workout minutes come from sessions, and active hours from short readings', () => {
  reset();
  const now = Date.now();
  ingest({ exercise_sessions: [{ type: 'RUNNING', start_time: iso(now - 7200000), end_time: iso(now - 5400000), duration_seconds: 1800, distance_meters: 4000, active_calories_kcal: 300 }],
    steps: [{ count: 300, start_time: iso(now - 3600000), end_time: iso(now - 3000000) }] });
  statCache.clear();
  assert.equal(metricStats('exercise_minutes').sum, 30);
  assert.equal(metricStats('exercise_sessions').sum, 1);
  assert.ok(metricStats('steps').hours >= 1);
});

test('the webhook checks its token, accepts three ways of sending it, and rejects bad JSON', async () => {
  reset();
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port, tok = hookToken();
  const body = JSON.stringify({ timestamp: iso(Date.now()), steps: [{ count: 42, start_time: iso(Date.now() - 60000), end_time: iso(Date.now()) }] });
  const post = (url, headers = {}, b = body) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: b });
  assert.equal((await post('/hook')).status, 401);
  assert.equal((await post('/hook/' + 'x'.repeat(20))).status, 401);
  assert.equal((await post('/hook/' + tok)).status, 200);
  assert.equal((await post('/hook', { Authorization: 'Bearer ' + tok })).status, 200);
  assert.equal((await post('/hook', { 'X-API-Key': tok })).status, 200);
  assert.equal((await post('/hook/' + tok, {}, 'not json')).status, 400);
  const ok = await (await post('/hook/' + tok)).json();
  assert.deepEqual(ok.stored, { steps: 1 });
  assert.equal(store.last.kinds.steps, 1);
  await new Promise(r => server.close(r));
});
