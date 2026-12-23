// Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hcobs-'));
process.env.STUDIO_PASSWORD = 'pw';
process.env.TZ = 'Europe/London';
const { startOfDay, totalOf, makeSession, loggedIn, clean, validOverlay, metricStats, statCache, ingest, store, readItem, server, hookToken } = require('../server.js');

const iso = ms => new Date(ms).toISOString();
const reset = () => { for (const k of Object.keys(store.metrics)) delete store.metrics[k]; for (const d of Object.keys(store.rings)) delete store.rings[d]; for (const k of Object.keys(store.seen)) delete store.seen[k]; store.last = null; statCache.clear(); };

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
  const r = (s, e, v, t) => ({ s, e, v, t });
  assert.equal(totalOf([r(0, 10, 100), r(10, 20, 50), r(20, 30, 25)]), 175);                 // separate intervals add up
  assert.equal(totalOf([r(0, 100, 900), r(0, 10, 100), r(10, 20, 50)]), 900);                // no arrival times: the widest wins
  assert.equal(totalOf([r(0, 100, 100, 1), r(0, 10, 100, 2), r(10, 20, 50, 3)]), 150);       // newer pieces beat an older whole
  assert.equal(totalOf([r(0, 100, 1234, 1), r(20, 100, 234, 2)]), 234);                      // the newest reading wins over an older overlapping one
  assert.equal(totalOf([r(5, 5, 70), r(6, 6, 72)]), 142);                                    // single moments just add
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
  const ok = await (await post('/hook/' + tok, {}, body.replace('42', '43'))).json();   // a different body: an identical one would count as a repeat
  assert.deepEqual(ok.stored, { steps: 1 });
  assert.equal(store.last.kinds.steps, 1);
  await new Promise(r => server.close(r));
});

test('iOS payload: ring totals and goals come straight from activity_rings', () => {
  reset(); for (const d of Object.keys(store.rings)) delete store.rings[d];
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
  ingest({ platform: 'ios', activity_rings: [{ date: day, exercise_goal_minutes: 30, exercise_minutes: 12, move_goal_kilocalories: 450, move_kilocalories: 80.28, stand_goal_hours: 12, stand_hours: 2 }] });
  statCache.clear();
  const mv = metricStats('ring_move'), ex = metricStats('ring_exercise'), st = metricStats('ring_stand');
  assert.equal(mv.sum, 80.28); assert.equal(mv.goal, 450);
  assert.equal(ex.sum, 12); assert.equal(ex.goal, 30);
  assert.equal(st.hours, 2); assert.equal(st.goal, 12);
  assert.equal(store.metrics.activity_rings, undefined);   // not mistaken for a metric of its own
});

test('iOS payload: sleep sessions count time asleep, and a ring day with no entry is a zero that keeps the goal', () => {
  reset();
  const now = Date.now();
  ingest({ sleep: [{ duration_seconds: 22682, session_end_time: iso(now - 3600000), stages: [{ stage: 'LIGHT', duration_seconds: 20000 }, { stage: 'AWAKE', duration_seconds: 682 }] }] });
  statCache.clear();
  assert.equal(Math.round(metricStats('sleep').latest.value), 367);   // (22682 - 682) s in minutes
  const yesterday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date(now - 864e5));
  ingest({ activity_rings: [{ date: yesterday, move_kilocalories: 500, move_goal_kilocalories: 450 }] });
  statCache.clear();
  const mv = metricStats('ring_move');
  assert.equal(mv.sum, 0); assert.equal(mv.goal, 450);
});

test('old readings are pruned, except the newest few of each kind (weight, resting heart rate)', () => {
  reset();
  const now = Date.now();
  ingest({ weight: [{ kg: 107.26, time: iso(now - 70 * 864e5) }] });
  ingest({ steps: [{ count: 5, start_time: iso(now - 600000), end_time: iso(now - 300000) }] });   // a later sync triggers pruning
  statCache.clear();
  assert.equal(metricStats('weight').latest.value, 107.26);
});

test('a kind the app has sent stays available after its readings are cleared, showing zero', () => {
  reset();
  ingest({ steps: [{ count: 234, start_time: iso(Date.now() - 3600000), end_time: iso(Date.now()) }] });
  ingest({ activity_rings: [] });
  for (const k of Object.keys(store.metrics)) delete store.metrics[k];   // what Clear does
  statCache.clear();
  const v = metricStats('steps');
  assert.equal(v.error, undefined); assert.equal(v.sum, 0);
});

test('iOS sends only what is new in a day bucket, so repeats add up; other platforms replace', () => {
  reset();
  const day = [startOfDay('Europe/London').getTime(), startOfDay('Europe/London').getTime() + 864e5], b = n => ({ count: n, start_time: iso(day[0]), end_time: iso(day[1]) });
  ingest({ platform: 'ios', steps: [b(234)] }); ingest({ platform: 'ios', steps: [b(186)] }); ingest({ platform: 'ios', steps: [b(59)] });
  statCache.clear(); assert.equal(metricStats('steps').sum, 479);
  reset();
  ingest({ platform: 'android', steps: [b(100)] }); ingest({ platform: 'android', steps: [b(150)] });
  statCache.clear(); assert.equal(metricStats('steps').sum, 150);
});

test('the same delivery sent twice is counted once, and a total can be corrected', async () => {
  reset();
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port, tok = hookToken(), d0 = startOfDay('Europe/London').getTime();
  const body = JSON.stringify({ platform: 'ios', steps: [{ count: 100, start_time: iso(d0), end_time: iso(d0 + 864e5) }] });
  const post = () => fetch(base + '/hook/' + tok, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).then(r => r.json());
  await post(); const again = await post();
  assert.equal(again.duplicate, true);
  statCache.clear(); assert.equal(metricStats('steps').sum, 100);
  const fix = await fetch(base + '/api/adjust', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: 'studio=' + makeSession() }, body: JSON.stringify({ kind: 'steps', add: 25 }) }).then(r => r.json());
  assert.equal(fix.total, 125);
  await new Promise(r => server.close(r));
});

test('a full re-sync (several day buckets) replaces totals instead of adding to them', () => {
  reset();
  const d0 = startOfDay('Europe/London').getTime(), b = (n, k) => ({ count: n, start_time: iso(d0 + k * 864e5), end_time: iso(d0 + (k + 1) * 864e5) });
  ingest({ platform: 'ios', steps: [b(59, 0)] });
  ingest({ platform: 'ios', steps: [b(4473, -1), b(479, 0)] });   // full re-sync
  statCache.clear(); assert.equal(metricStats('steps').sum, 479);
  ingest({ platform: 'ios', steps: [b(30, 0)] });                  // then a normal increment
  statCache.clear(); assert.equal(metricStats('steps').sum, 509);
});

test('a malformed address gets a 400 and the server keeps running', async () => {
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  assert.equal((await fetch(base + '//')).status, 400);
  assert.equal((await fetch(base + '/healthz')).status, 200);
  await new Promise(r => server.close(r));
});

test('names survive a character split across chunks, and a link only changes on POST', async () => {
  await new Promise(r => server.listen(0, r));
  const { port } = server.address(), base = 'http://127.0.0.1:' + port, headers = { 'Content-Type': 'application/json', Cookie: 'studio=' + makeSession() };
  const buf = Buffer.from(JSON.stringify({ name: 'Café' })), cut = buf.indexOf(0xc3) + 1;   // in the middle of the é
  const req = http.request({ port, host: '127.0.0.1', path: '/api/sources', method: 'POST', headers });
  req.write(buf.subarray(0, cut)); setTimeout(() => req.end(buf.subarray(cut)), 50);
  const [res] = await once(req, 'response'), s = JSON.parse((await res.toArray()).join(''));
  assert.equal(s.name, 'Café');
  assert.equal((await fetch(`${base}/api/sources/${s.id}/regenerate`, { headers })).status, 404);
  assert.notEqual((await (await fetch(`${base}/api/sources/${s.id}/regenerate`, { method: 'POST', headers, body: '{}' })).json()).token, s.token);
  await new Promise(r => server.close(r));
});

test('SIGTERM saves readings that are still waiting to be written', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hcobs-')), port = 20000 + process.pid % 20000;
  const child = spawn(process.execPath, [path.join(__dirname, '../server.js')], { env: { ...process.env, DATA_DIR: dir, PORT: port, HOOK_TOKEN: 'test-token' } });
  try {
    let out = ''; for await (const c of child.stdout.iterator({ destroyOnReturn: false })) { out += c; if (out.includes('listening')) break; }
    const body = JSON.stringify({ steps: [{ count: 42, start_time: iso(Date.now() - 60000), end_time: iso(Date.now()) }] });
    assert.equal((await fetch(`http://127.0.0.1:${port}/hook/test-token`, { method: 'POST', body })).status, 200);
    child.kill('SIGTERM');
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
    assert.equal(Object.values(JSON.parse(fs.readFileSync(path.join(dir, 'readings.json'))).metrics.steps.recs)[0].v, 42);
  } finally { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); }
});
