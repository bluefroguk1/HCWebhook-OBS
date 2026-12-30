// Run with: node --test
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), http = require('node:http');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hcobs-'));
Object.assign(process.env, { PUBLIC_URL: 'https://health.example', TWITCH_CLIENT_ID: 'client', TWITCH_CLIENT_SECRET: 'secret', ALLOWED_USERS: 'Streamer, other' });
process.env.TZ = 'Europe/London';
const S = require('../server.js');
const { startOfDay, totalOf, copyLook, readItem, server, config, users, openUser, userIdOf } = S;

const iso = ms => new Date(ms).toISOString();
const me = openUser(userIdOf('id-streamer')), { store } = me;
const ingest = p => S.ingest(me, p), stats = key => S.statsFor(me, key), hookToken = () => me.cfg.hook;
const reset = () => { for (const k of Object.keys(store.metrics)) delete store.metrics[k]; for (const d of Object.keys(store.rings)) delete store.rings[d]; for (const k of Object.keys(store.seen)) delete store.seen[k]; store.last = null; };

// Stands in for Twitch. The code it accepts is the username to log in as.
const twitch = http.createServer(async (req, res) => {
  const form = new URLSearchParams((await req.toArray()).join(''));
  const reply = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  if (req.url === '/oauth2/token') return form.get('client_secret') === 'secret' && form.get('redirect_uri') === 'https://health.example/auth/callback' && form.get('code') !== 'bad' ? reply(200, { access_token: form.get('code') }) : reply(400, {});
  const login = req.headers.authorization.replace('OAuth ', '');
  return reply(200, { client_id: 'client', login, user_id: 'id-' + login });
});
test.before(async () => { await new Promise(r => twitch.listen(0, '127.0.0.1', r)); config.twitchUrl = 'http://127.0.0.1:' + twitch.address().port; });
test.after(() => { for (const s of [twitch, server]) { s.closeAllConnections(); s.close(); } });
async function login(base, code, forcedState) {
  const cookieOf = (res, name) => res.headers.getSetCookie().find(c => c.startsWith(name + '='));
  const begin = await fetch(base + '/auth/login', { redirect: 'manual' });
  const state = forcedState ?? new URL(begin.headers.get('location')).searchParams.get('state');
  const res = await fetch(`${base}/auth/callback?${new URLSearchParams({ state, code })}`, { redirect: 'manual', headers: { Cookie: cookieOf(begin, 'login').split(';')[0] } });
  const raw = cookieOf(res, 'session');
  return { to: res.headers.get('location'), raw, cookie: raw && raw.split(';')[0] };
}


test('startOfDay is local midnight, also on a clock-change day', () => {
  assert.equal(startOfDay('Europe/London', new Date('2026-03-29T12:00:00Z')).toISOString(), '2026-03-29T00:00:00.000Z');
  assert.equal(startOfDay('Europe/London', new Date('2026-07-01T12:00:00Z')).toISOString(), '2026-06-30T23:00:00.000Z');
});

test('saving settings copies only what people can change', () => {
  const [rings, steps] = structuredClone(me.cfg.sources);
  for (const junk of [null, [], 'x', { style: 1, modules: 2 }, { modules: [null] }, { modules: [{ caption: 1, rings: 'x' }] }, JSON.parse('{"__proto__":{"x":1},"style":{"__proto__":{"x":1}}}')]) { copyLook(rings, junk); copyLook(steps, junk); }
  assert.deepEqual([rings, steps], me.cfg.sources); assert.equal({}.x, undefined);
  copyLook(steps, { token: 'x', style: { bg: '#123456', bgOpacity: 'x', extra: 1 }, modules: [{ type: 'rings', key: 'move', label: 'Walked', thousands: false }] });
  assert.deepEqual(steps.style, { bg: '#123456', bgOpacity: 0.72 });
  assert.deepEqual(steps.modules[0], { ...me.cfg.sources[1].modules[0], label: 'Walked', thousands: false });
  assert.equal(steps.token, me.cfg.sources[1].token);
  copyLook(rings, { behavior: { celebrate: false }, modules: [{ caption: { enabled: false } }] });
  assert.equal(rings.behavior.celebrate, false); assert.equal(rings.modules[0].caption.enabled, false);
});

test('readItem understands the documented shapes and ignores junk', () => {
  const r = readItem('steps', { count: 9842, start_time: '2026-04-15T00:00:00Z', end_time: '2026-04-15T23:59:59Z' });
  assert.equal(r.v, 9842); assert.ok(r.e > r.s);
  const h = readItem('steps', { count: 62, time: '2026-04-15T14:00:00Z' });
  assert.equal(h.v, 62); assert.equal(h.s, h.e);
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
  assert.equal(stats('steps').sum, 1500);
});

test('nothing today is a real zero; a kind never sent has no number', () => {
  reset();
  ingest({ steps: [{ count: 70, time: iso(Date.now() - 864e5 * 1.2) }] });
  assert.equal(stats('steps').sum, 0);
  assert.equal(stats('move').sum, undefined);
});

test('workout minutes come from sessions, and active hours from short readings', () => {
  reset();
  const now = Date.now();
  ingest({ exercise_sessions: [{ type: 'RUNNING', start_time: iso(now - 7200000), end_time: iso(now - 5400000), duration_seconds: 1800, distance_meters: 4000, active_calories_kcal: 300 }],
    steps: [{ count: 300, start_time: iso(now - 3600000), end_time: iso(now - 3000000) }] });
  assert.equal(stats('exercise').sum, 30);
  assert.ok(stats('stand').hours >= 1);
});

test('the webhook checks its token, accepts three ways of sending it, and rejects bad JSON', async () => {
  reset();
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port, tok = hookToken();
  assert.match(tok, /^[a-km-np-z2-9]{8}$/);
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
  const mv = stats('move'), ex = stats('exercise'), st = stats('stand');
  assert.equal(mv.sum, 80.28); assert.equal(mv.goal, 450);
  assert.equal(ex.sum, 12); assert.equal(ex.goal, 30);
  assert.equal(st.hours, 2); assert.equal(st.goal, 12);
  assert.equal(store.metrics.activity_rings, undefined);   // not mistaken for a metric of its own
});

test('iOS payload: a ring day with no entry is a zero that keeps the goal', () => {
  reset();
  const now = Date.now();
  const yesterday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date(now - 864e5));
  ingest({ activity_rings: [{ date: yesterday, move_kilocalories: 500, move_goal_kilocalories: 450 }] });
  const mv = stats('move');
  assert.equal(mv.sum, 0); assert.equal(mv.goal, 450);
});

test('only the data the overlays use is stored, and old readings are pruned', () => {
  reset();
  const now = Date.now(), at = t => ({ start_time: iso(t), end_time: iso(t + 1000) });
  ingest({ steps: [{ count: 5, ...at(now - 5 * 864e5) }, { count: 6, ...at(now - 2000) }], weight: [{ kg: 80, time: iso(now) }], constructor: [{ count: 1, time: iso(now) }] });
  assert.deepEqual(Object.keys(store.metrics), ['steps']);
  assert.deepEqual(Object.values(store.metrics.steps.recs).map(r => r.v), [6]);
  assert.doesNotMatch(store.payloads[0].body, /weight|constructor/);
});

test('a whole-day iOS total is as old as its last sync, not "just now"', () => {
  reset();
  const d0 = startOfDay('Europe/London').getTime();
  ingest({ platform: 'ios', steps: [{ count: 500, start_time: iso(d0), end_time: iso(d0 + 864e5) }] });
  Object.values(store.metrics.steps.recs)[0].t = Date.now() - 36e5;
  assert.ok(Math.abs(Date.now() - 36e5 - Date.parse(stats('steps').latest.t)) < 1000);
});

test('a full hour of steps is one stand hour, and the rings stop using a Watch once its data is gone', () => {
  reset();
  const d0 = startOfDay('Europe/London').getTime(), hour = { start_time: iso(d0), end_time: iso(d0 + 36e5) };
  ingest({ activity_rings: [{ date: new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date()), move_kilocalories: 80, stand_hours: 5 }] });
  assert.equal(stats('stand').hours, 5);
  ingest({ platform: 'android', steps: [{ count: 500, ...hour }], active_calories: [{ kcal: 350, ...hour }] });
  for (const d of Object.keys(store.rings)) delete store.rings[d];
  assert.equal(stats('stand').hours, 1); assert.equal(stats('move').sum, 350);
});

test('a kind the app has sent stays available after its readings are cleared, showing zero', () => {
  reset();
  ingest({ steps: [{ count: 234, start_time: iso(Date.now() - 3600000), end_time: iso(Date.now()) }] });
  ingest({ activity_rings: [] });
  for (const k of Object.keys(store.metrics)) delete store.metrics[k];   // what Clear does
  const v = stats('steps');
  assert.equal(v.error, undefined); assert.equal(v.sum, 0);
});

test('iOS sends only what is new in a day bucket, so repeats add up; other platforms replace', () => {
  reset();
  const day = [startOfDay('Europe/London').getTime(), startOfDay('Europe/London').getTime() + 864e5], b = n => ({ count: n, start_time: iso(day[0]), end_time: iso(day[1]) });
  ingest({ platform: 'ios', steps: [b(234)] }); ingest({ platform: 'ios', steps: [b(186)] }); ingest({ platform: 'ios', steps: [b(59)] });
  assert.equal(stats('steps').sum, 479);
  reset();
  ingest({ platform: 'android', steps: [b(100)] }); ingest({ platform: 'android', steps: [b(150)] });
  assert.equal(stats('steps').sum, 150);
});

test('the same delivery sent twice is counted once, and a total can be corrected', async () => {
  reset();
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port, tok = hookToken(), d0 = startOfDay('Europe/London').getTime();
  const body = JSON.stringify({ platform: 'ios', steps: [{ count: 100, start_time: iso(d0), end_time: iso(d0 + 864e5) }] });
  const post = () => fetch(base + '/hook/' + tok, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).then(r => r.json());
  await post(); const again = await post();
  assert.equal(again.duplicate, true);
  assert.equal(stats('steps').sum, 100);
  const { cookie } = await login(base, 'streamer');
  const fix = await fetch(base + '/api/adjust', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify({ kind: 'steps', add: 25 }) }).then(r => r.json());
  assert.equal(fix.total, 125);
  await new Promise(r => server.close(r));
});

test('a full re-sync (several day buckets) replaces totals instead of adding to them', () => {
  reset();
  const d0 = startOfDay('Europe/London').getTime(), b = (n, k) => ({ count: n, start_time: iso(d0 + k * 864e5), end_time: iso(d0 + (k + 1) * 864e5) });
  ingest({ platform: 'ios', steps: [b(59, 0)] });
  ingest({ platform: 'ios', steps: [b(4473, -1), b(479, 0)] });   // full re-sync
  assert.equal(stats('steps').sum, 479);
  ingest({ platform: 'ios', steps: [b(30, 0)] });                  // then a normal increment
  assert.equal(stats('steps').sum, 509);
});

test('a malformed address gets a 400 and the server keeps running', async () => {
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  assert.equal((await fetch(base + '//')).status, 400);
  assert.equal((await fetch(base + '/healthz')).status, 200);
  await new Promise(r => server.close(r));
});

test('labels survive a character split across chunks, and a link only changes on POST', async () => {
  await new Promise(r => server.listen(0, r));
  const { port } = server.address(), base = 'http://127.0.0.1:' + port, headers = { 'Content-Type': 'application/json', Cookie: (await login(base, 'streamer')).cookie };
  const buf = Buffer.from(JSON.stringify({ modules: [{ label: 'Café', key: 'weight', type: 'rings' }] })), cut = buf.indexOf(0xc3) + 1;   // in the middle of the é
  const s = me.cfg.sources[1], token = s.token;
  const req = http.request({ port, host: '127.0.0.1', path: '/api/sources/' + s.id, method: 'PUT', headers });
  req.write(buf.subarray(0, cut)); setTimeout(() => req.end(buf.subarray(cut)), 50);
  const [res] = await once(req, 'response'); await res.toArray();
  assert.equal(s.modules[0].label, 'Café');
  assert.equal(s.modules[0].key, 'steps'); assert.equal(s.modules[0].type, 'metric');   // what an overlay shows cannot be changed
  assert.equal((await fetch(`${base}/api/sources/${s.id}/regenerate`, { headers })).status, 404);
  assert.notEqual((await (await fetch(`${base}/api/sources/${s.id}/regenerate`, { method: 'POST', headers, body: '{}' })).json()).token, token);
  assert.match(s.token, /^[a-km-np-z2-9]{8}$/);
  assert.equal((await (await fetch(`${base}/o/${s.token}/data`)).json()).ok, true);
  await new Promise(r => server.close(r));
});

test('only allowed Twitch accounts can log in, and only from a login they started', async () => {
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const state = cookie => fetch(base + '/api/state', { headers: cookie ? { Cookie: cookie } : {} });
  const ok = await login(base, 'streamer');
  assert.equal(ok.to, '/');
  assert.match(ok.raw, /HttpOnly; SameSite=Lax; Path=\/; Max-Age=7776000; Secure/);
  assert.equal((await (await state(ok.cookie)).json()).login, 'streamer');
  assert.equal((await login(base, 'stranger')).to, '/?error=not-allowed');
  assert.equal((await login(base, 'bad')).to, '/?error=failed');
  const forged = await login(base, 'streamer', '0'.repeat(32));
  assert.equal(forged.to, '/?error=failed'); assert.equal(forged.cookie, undefined);
  assert.equal((await state()).status, 401);
  assert.equal((await state('session=' + '0'.repeat(32))).status, 401);
  assert.match(await (await fetch(base + '/')).text(), /Log in with Twitch/);
  config.allowedUsers.shift();   // removed from the list: signed out at once
  assert.equal((await state(ok.cookie)).status, 401);
  config.allowedUsers.unshift('streamer');
  await fetch(base + '/api/logout', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: ok.cookie }, body: '{}' });
  assert.equal((await state(ok.cookie)).status, 401);
  await new Promise(r => server.close(r));
});

test('each account has its own overlays, readings and webhook address', async () => {
  reset();
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const as = async who => { const { cookie } = await login(base, who); return async (p, method = 'GET', body = '{}') => { const r = await fetch(base + p, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, ...(method === 'GET' ? {} : { body }) }); return { status: r.status, json: await r.json() }; }; };
  const a = await as('streamer'), b = await as('other');
  const mine = (await a('/api/state')).json.sources[1], theirs = (await b('/api/state')).json.sources[1];
  assert.deepEqual((await b('/api/state')).json.sources.map(s => s.name), ['Fitness Rings', 'Steps']);
  assert.notEqual(mine.token, theirs.token);
  assert.equal((await b('/api/sources/' + mine.id, 'PUT', '{"style":{}}')).status, 404);

  const hook = (await b('/api/state')).json.hook.path;
  const send = path => fetch(base + path, { method: 'POST', body: JSON.stringify({ steps: [{ count: 77, start_time: iso(Date.now() - 1000), end_time: iso(Date.now()) }] }) });
  assert.equal((await send(hook)).status, 200);
  assert.equal((await (await fetch(`${base}/o/${theirs.token}/data`)).json()).ok, true);
  assert.equal((await (await fetch(`${base}/o/${mine.token}/data`)).json()).ok, false);
  assert.deepEqual((await a('/api/payloads')).json.payloads.filter(p => (p.body || '').includes('77')), []);

  await b('/api/hook', 'POST');   // a regenerated address replaces the old one
  assert.equal((await send(hook)).status, 401);
  await new Promise(r => server.close(r));
});

// Runs the real server on its own folder, which holds the data of a version from before accounts existed.
async function runOld(t, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hcobs-')), port = 20000 + Math.floor(Math.random() * 20000), put = (f, o) => fs.writeFileSync(path.join(dir, f), JSON.stringify(o));
  put('auth.json', { secret: 'x', hook: 'old-secret' });
  put('config.json', { sources: [
    { id: 'aaaaaaaa', token: 'a'.repeat(20), name: 'Heart', style: {}, behavior: {}, modules: [{ type: 'metric', guess: 'hr', metric: '' }] },
    { id: 'bbbbbbbb', token: 'b'.repeat(20), name: 'All', style: { bg: '#123456' }, behavior: {}, modules: [{ type: 'rings', display: 'bars', caption: { enabled: false }, rings: [{ key: 'stand', label: 'Active', color: '#ffffff', goal: 10 }] }, { type: 'metric', guess: 'steps', metric: '' }] },
    { id: 'cccccccc', token: 'c'.repeat(20), name: 'My steps', style: {}, behavior: {}, modules: [{ type: 'metric', guess: 'steps', metric: '', label: 'Walked' }] }] });
  put('readings.json', { last: { t: Date.now(), platform: 'ios', kinds: { sleep: 1 } }, seen: { sleep: 1 }, raw: [{ t: 1, body: 'sleep' }], metrics: { sleep: { recs: { '1|2': { s: 1, e: 2, v: 400 } } }, steps: { recs: {} } } });
  const child = spawn(process.execPath, [path.join(__dirname, '../server.js')], { env: { ...process.env, DATA_DIR: dir, PORT: port, HOOK_TOKEN: '', ...env } });
  t.after(() => { child.kill('SIGKILL'); fs.rmSync(dir, { recursive: true, force: true }); });
  let out = ''; for await (const c of child.stdout.iterator({ destroyOnReturn: false })) { out += c; if (out.includes('listening')) break; }
  return { child, dir, base: 'http://127.0.0.1:' + port };
}

test('after an upgrade old links keep working, and SIGTERM saves readings that are still waiting to be written', async t => {
  const { child, dir, base } = await runOld(t);
  const get = async t => { const r = await fetch(`${base}/o/${t.repeat(20)}/data`); return r.ok ? (await r.json()).config : r.status; };
  const rings = await get('b'), steps = await get('c');
  assert.equal(rings.style.bg, '#123456'); assert.equal(rings.modules.length, 1); assert.equal(rings.modules[0].caption.enabled, false);
  assert.deepEqual(rings.modules[0].rings.map(r => [r.label, r.goal]), [['Move', 500], ['Exercise', 30], ['Active', 10]]);
  assert.equal(steps.modules[0].label, 'Walked');
  assert.doesNotMatch(fs.readFileSync(path.join(dir, 'users/legacy/readings.json'), 'utf8'), /sleep/);   // health data the overlays don't use is gone from disk
  assert.equal(await get('a'), 404);   // neither rings nor steps
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'users/legacy/config.json.old'))).sources.length, 3);
  const body = JSON.stringify({ steps: [{ count: 42, start_time: iso(Date.now() - 60000), end_time: iso(Date.now()) }] });
  assert.equal((await fetch(base + '/hook/old-secret', { method: 'POST', body })).status, 200);
  child.kill('SIGTERM');
  assert.equal((await once(child, 'exit'))[0], 0);
  assert.equal(Object.values(JSON.parse(fs.readFileSync(path.join(dir, 'users/legacy/readings.json'))).metrics.steps.recs)[0].v, 42);
});

test('overlays show the Watch rings and goals, or stand-ins when the phone has none', () => {
  reset();
  const [rings, steps] = me.cfg.sources, day = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(new Date());
  assert.equal(S.overlayData(me, rings).ok, false);
  ingest({ steps: [{ count: 300, start_time: iso(Date.now() - 2000), end_time: iso(Date.now() - 1000) }], active_calories: [{ kcal: 50, start_time: iso(Date.now() - 2000), end_time: iso(Date.now() - 1000) }] });
  assert.equal(S.overlayData(me, steps).metrics.steps.sum, 300);
  assert.equal(S.overlayData(me, rings).metrics.move.sum, 50);
  ingest({ activity_rings: [{ date: day, move_kilocalories: 80, move_goal_kilocalories: 450, exercise_minutes: 12, stand_hours: 2 }] });
  const m = S.overlayData(me, rings).metrics;
  assert.equal(m.move.sum, 80); assert.equal(m.move.goal, 450); assert.equal(m.exercise.sum, 12); assert.equal(m.stand.hours, 2);
});

const noLogin = { PUBLIC_URL: '', TWITCH_CLIENT_ID: '', TWITCH_CLIENT_SECRET: '', ALLOWED_USERS: '' };
test('without Twitch settings there is no login, and the old overlays and address are used', async t => {
  const { base } = await runOld(t, noLogin);
  assert.match(await (await fetch(base + '/')).text(), /id="settings"/);
  const st = await (await fetch(base + '/api/state')).json();
  assert.equal(st.login, null); assert.equal(st.hook.path, '/hook/old-secret'); assert.equal(st.sources[1].modules[0].label, 'Walked');
  assert.equal((await fetch(base + '/auth/login', { redirect: 'manual' })).headers.get('location'), '/');
  const put = type => fetch(`${base}/api/sources/${st.sources[0].id}`, { method: 'PUT', headers: { 'Content-Type': type }, body: '{"style":{"bg":"#abcdef"}}' });
  assert.equal((await put('text/plain')).status, 415);   // what another website could send
  assert.equal((await put('application/json')).status, 200);
});

test('half-finished login settings, or an old password, stop the app instead of leaving it open', async () => {
  for (const env of [{ ...noLogin, ALLOWED_USERS: 'streamer' }, { ...noLogin, STUDIO_PASSWORD: 'pw' }]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hcobs-'));
    const child = spawn(process.execPath, [path.join(__dirname, '../server.js')], { env: { ...process.env, DATA_DIR: dir, PORT: 0, ...env } });
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    assert.equal((await once(child, 'exit'))[0], 1); clearTimeout(timer); fs.rmSync(dir, { recursive: true });
  }
});

test('Replay Animations reaches only the overlay it was pressed for', async () => {
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port, { cookie } = await login(base, 'streamer'), [rings, steps] = me.cfg.sources;
  ingest({ steps: [] });
  const replay = async s => (await (await fetch(`${base}/o/${s.token}/data`)).json()).replay;
  assert.equal(await replay(rings), 0);
  assert.equal((await fetch(`${base}/api/sources/${rings.id}/replay`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: '{}' })).status, 200);
  assert.ok(await replay(rings) > 0); assert.equal(await replay(steps), 0);
  await new Promise(r => server.close(r));
});

test('data from before accounts goes to the first allowed user, and to nobody else', async () => {
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const old = openUser('legacy');
  openUser(userIdOf('id-first'));   // logged in once before being put first in the list
  config.allowedUsers.unshift('first');
  await login(base, 'other');
  assert.equal(users.get('legacy'), old);
  await login(base, 'first');
  assert.equal(users.get(userIdOf('id-first')), old);
  assert.equal(users.has('legacy'), false);
  assert.ok(fs.existsSync(path.join(process.env.DATA_DIR, 'users', userIdOf('id-first'), 'config.json')));
  config.allowedUsers.shift();
  await new Promise(r => server.close(r));
});
