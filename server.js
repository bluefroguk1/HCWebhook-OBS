'use strict';
// HealthKit Webhook OBS: a small, dependency-free server that
//  * receives the JSON that the HC Webhook phone app posts (Health Connect on Android, HealthKit on iOS),
//  * keeps the readings it needs on disk,
//  * serves two OBS browser-source overlays: Fitness Rings and Steps.
// People sign in with Twitch, and each account has its own overlays, readings and webhook address.
// Without the Twitch settings there is no login, and everyone shares one set.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = +process.env.PORT || 8090;
const DATA = process.env.DATA_DIR || '/data';
const PUB = path.join(__dirname, 'public');
fs.mkdirSync(DATA, { recursive: true });

const rnd = n => crypto.randomBytes(n).toString('hex');
// The key in an overlay URL or webhook address: 8 characters, leaving out the look-alikes 0/o and 1/l.
const shortKey = () => Array.from(crypto.randomBytes(8), b => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
const readJSON = (f, d) => {
  try { return JSON.parse(fs.readFileSync(f, 'utf8')); }
  catch (e) {   // keep an unreadable file instead of letting the next save overwrite it with defaults
    if (e.code !== 'ENOENT') { try { fs.copyFileSync(f, f + '.bad'); console.error(`Could not read ${f} (${e.message}); copied to ${f}.bad`); } catch { /* nothing to keep */ } }
    return d;
  }
};
const writeJSON = (f, o) => { const t = f + '.tmp'; fs.writeFileSync(t, JSON.stringify(o), { mode: 0o600 }); fs.renameSync(t, f); };

// ---------------------------------------------------------------- config
const env = name => (process.env[name] || '').trim();
const config = {
  publicUrl: URL.canParse(env('PUBLIC_URL')) ? new URL(env('PUBLIC_URL')).origin : '',
  clientId: env('TWITCH_CLIENT_ID'), clientSecret: env('TWITCH_CLIENT_SECRET'),
  allowedUsers: env('ALLOWED_USERS').toLowerCase().split(',').map(n => n.trim()).filter(Boolean),   // anyone can have a Twitch account, so login alone keeps nobody out
  twitchUrl: 'https://id.twitch.tv',
};
const loginOn = () => !!(config.clientId || config.clientSecret || config.allowedUsers.length);
const TZ = (() => { const z = process.env.TZ || 'UTC'; try { new Intl.DateTimeFormat('en', { timeZone: z }); return z; } catch { return 'UTC'; } })();

// ---------------------------------------------------------------- users
// One folder per Twitch account: config.json holds the overlays and webhook secret, readings.json the health data.
const USERS = path.join(DATA, 'users');
const LEGACY = 'legacy';   // data saved without a login; it keeps working until the first allowed user signs in and takes it over
const users = new Map();
const save = user => writeJSON(path.join(user.dir, 'config.json'), user.cfg);

function openUser(id) {
  if (users.has(id)) return users.get(id);
  const dir = path.join(USERS, id);
  fs.mkdirSync(dir, { recursive: true });
  const cfg = readJSON(path.join(dir, 'config.json'), {}), old = cfg.sources || [];
  const user = { dir, cfg, store: openStore(path.join(dir, 'readings.json')), replays: new Map(), saveT: null };
  const setUp = old.length === 2 && old[0].kind === 'rings' && old[1].kind === 'steps';
  if (!setUp && old.length) writeJSON(path.join(dir, 'config.json.old'), cfg);   // from when people built their own overlays
  if (!setUp) cfg.sources = twoOverlays(old);
  if (!cfg.hook) cfg.hook = shortKey();   // the secret in the webhook address
  save(user);
  users.set(id, user);
  return user;
}

function migrate() {
  const old = f => path.join(DATA, f), dir = path.join(USERS, LEGACY);
  if (!fs.existsSync(old('auth.json'))) return;
  fs.mkdirSync(dir, { recursive: true });
  writeJSON(path.join(dir, 'config.json'), { ...readJSON(old('config.json'), {}), hook: env('HOOK_TOKEN') || readJSON(old('auth.json'), {}).hook });
  if (fs.existsSync(old('readings.json'))) fs.renameSync(old('readings.json'), path.join(dir, 'readings.json'));
  fs.renameSync(old('auth.json'), old('auth.json.old'));   // before config.json, so an interrupted move can safely run again
  if (fs.existsSync(old('config.json'))) fs.renameSync(old('config.json'), old('config.json.old'));
}
function claimLegacy(id) {
  const legacy = users.get(LEGACY), mine = users.get(id);
  if (!legacy || (mine && mine.store.last)) return;   // never replace real data
  if (mine) { clearTimeout(mine.saveT); fs.renameSync(mine.dir, path.join(DATA, id + '.old')); }
  const dir = path.join(USERS, id);
  fs.renameSync(legacy.dir, dir);
  legacy.dir = dir;
  users.delete(LEGACY); users.set(id, legacy);
}

// ---------------------------------------------------------------- Twitch sign-in
const SESSION_MS = 90 * 864e5;
const SESSIONS_FILE = path.join(DATA, 'sessions.json');
const hash = t => crypto.createHash('sha256').update(t).digest('hex');
const safeEq = (a, b) => crypto.timingSafeEqual(Buffer.from(hash(String(a))), Buffer.from(hash(String(b))));
let sessions = readJSON(SESSIONS_FILE, {});   // hashed session token -> { userId, login, expires }; hashes, so the file can't be used to sign in
const saveSessions = () => {
  sessions = Object.fromEntries(Object.entries(sessions).filter(([, x]) => x.expires > Date.now()));
  writeJSON(SESSIONS_FILE, sessions);
};
// Lax, not Strict: Strict would drop the cookie when arriving from Twitch.
const cookie = (value, p, ms) => `${value}; HttpOnly; SameSite=Lax; Path=${p}; Max-Age=${ms / 1000}${config.publicUrl.startsWith('https:') ? '; Secure' : ''}`;
const readCookie = (req, name) => new RegExp(`(?:^|; )${name}=([0-9a-f]{32})(?:;|$)`).exec(req.headers.cookie || '')?.[1];
const userIdOf = twitchId => hash('twitch:' + twitchId).slice(0, 32);
function getSession(req) {
  const token = readCookie(req, 'session'), key = token && hash(token);
  const x = key && Object.hasOwn(sessions, key) ? sessions[key] : null;
  if (!x || x.expires < Date.now() || !config.allowedUsers.includes(x.login)) return null;
  return { ...x, key, token };
}
async function twitchUser(code) {
  const get = async (p, options) => {
    const r = await fetch(config.twitchUrl + p, { ...options, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`${p} answered ${r.status}`);
    return r.json();
  };
  const { access_token: token } = await get('/oauth2/token', { method: 'POST', body: new URLSearchParams({
    client_id: config.clientId, client_secret: config.clientSecret, code, grant_type: 'authorization_code', redirect_uri: config.publicUrl + '/auth/callback' }) });
  const t = await get('/oauth2/validate', { headers: { Authorization: 'OAuth ' + token } });   // the token only tells us who signed in, then it is forgotten
  if (t.client_id !== config.clientId || !t.user_id || !t.login) throw new Error('unexpected account details');
  return { userId: t.user_id, login: t.login.toLowerCase() };
}

// ---------------------------------------------------------------- readings store
// The readings the overlays use, per kind of data, keyed by the interval it covers so that a resent reading
// replaces the old one instead of adding to it. Only a few days are kept.
const KEEP_MS = 3 * 864e5, MAX_RECS = 6000;
const KINDS = { steps: 'count', active_calories: 'kcal', exercise_sessions: 'duration_seconds' };   // kind -> the field holding its number. Other health data is not stored.
const KEPT = [...Object.keys(KINDS), 'activity_rings'];
const pick = (o, keys) => Object.fromEntries(keys.filter(k => o[k] !== undefined).map(k => [k, o[k]]));
function openStore(file) {
  const store = readJSON(file, {});
  const outdated = 'raw' in store;          // from when every kind of data was stored
  store.metrics = pick(store.metrics || {}, Object.keys(KINDS));   // kind -> { recs: { 's|e': { s, e, v, t } } }
  store.rings = store.rings || {};          // date -> Apple Activity ring totals and goals
  store.log = store.log || [];              // recent deliveries, newest first
  store.last = store.last || null;          // { t, platform, kinds: { steps: 3 } }
  for (const l of [store.last, ...store.log]) if (l) l.kinds = pick(l.kinds || {}, KEPT);
  store.seen = pick(store.seen || {}, KEPT);   // when each kind last arrived, so it shows zero, not "--", once its readings are deleted
  store.payloads = store.payloads || [];    // last few deliveries (trimmed), to see exactly what the app sends
  store.hashes = store.hashes || [];        // recent deliveries' checksums
  delete store.raw;
  if (outdated) writeJSON(file, store);     // remove the rest from disk now, not at the next sync
  return store;
}
const persist = user => { if (user.saveT) return; user.saveT = setTimeout(() => { user.saveT = null; try { writeJSON(path.join(user.dir, 'readings.json'), user.store); } catch (e) { console.error('Could not save readings:', e.message); } }, 2000); };

const ms = x => { const t = typeof x === 'number' ? (x < 1e12 ? x * 1000 : x) : Date.parse(x); return Number.isFinite(t) ? t : null; };
const num = x => { const n = typeof x === 'string' && x.trim() !== '' ? +x : x; return typeof n === 'number' && Number.isFinite(n) ? n : null; };

// One item of one array in the payload, e.g. { count: 812, start_time, end_time }.
function readItem(kind, it) {
  if (!it || typeof it !== 'object') return null;
  const v = num(it[KINDS[kind]]), s = ms(it.start_time ?? it.start ?? it.time ?? it.timestamp ?? it.date);
  if (v == null || s == null) return null;
  return { s, e: Math.max(ms(it.end_time ?? it.end) ?? s, s), v };
}

function ingest(user, payload) {
  const { store } = user;
  const items = Array.isArray(payload) ? payload : [payload];
  const kinds = {}, now = Date.now();
  let platform = '';
  for (const p of items) {
    if (!p || typeof p !== 'object') continue;
    if (typeof p.platform === 'string') platform = p.platform.slice(0, 20);
    for (const r of Array.isArray(p.activity_rings) ? p.activity_rings : []) {   // the Watch's own Move / Exercise / Stand totals and goals
      if (!r || typeof r.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) continue;
      store.rings[r.date] = { t: now, move: num(r.move_kilocalories), moveGoal: num(r.move_goal_kilocalories), exercise: num(r.exercise_minutes), exerciseGoal: num(r.exercise_goal_minutes), stand: num(r.stand_hours), standGoal: num(r.stand_goal_hours) };
      kinds.activity_rings = (kinds.activity_rings || 0) + 1;
    }
    for (const kind of Object.keys(KINDS)) {
      const arr = p[kind]; if (!Array.isArray(arr)) continue;
      const m = store.metrics[kind] = store.metrics[kind] || { recs: {} };
      const dayBuckets = arr.filter(x => x && ms(x.end_time) - ms(x.start_time) >= 20 * 36e5).length;
      for (const it of arr) {
        const r = readItem(kind, it); if (!r) continue; r.t = now;
        // iOS: a single whole-day bucket holds only what is new since the last sync, so add it to the stored one.
        // Several day buckets are a full re-sync with complete totals, so they replace.
        const old = m.recs[r.s + '|' + r.e];
        if (old && p.platform === 'ios' && kind !== 'exercise_sessions' && r.e - r.s >= 20 * 36e5 && dayBuckets < 2) r.v += old.v;
        m.recs[r.s + '|' + r.e] = r; kinds[kind] = (kinds[kind] || 0) + 1; }
      const keys = Object.keys(m.recs);
      if (keys.length > MAX_RECS) { keys.sort((a, b) => m.recs[a].e - m.recs[b].e).slice(0, keys.length - MAX_RECS).forEach(k => delete m.recs[k]); }
    }
  }
  for (const d of Object.keys(store.rings)) if (now - Date.parse(d) > 8 * 864e5) delete store.rings[d];
  for (const m of Object.values(store.metrics)) for (const [k, r] of Object.entries(m.recs)) if (now - r.e > KEEP_MS) delete m.recs[k];
  for (const k of Object.keys(kinds)) store.seen[k] = now;
  store.last = { t: now, platform, kinds };
  store.log.unshift({ t: now, platform, kinds }); store.log.length = Math.min(store.log.length, 20);
  store.payloads.unshift({ t: now, body: JSON.stringify(items.map(p => pick(p || {}, ['timestamp', 'platform', ...KEPT]))).slice(0, 20000) }); store.payloads.length = Math.min(store.payloads.length, 3);
  persist(user);
  return kinds;
}

// ---------------------------------------------------------------- today's numbers
// Start of the current day in `tz`, correct on days the clocks change.
function startOfDay(tz, now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const wall = d => { const p = Object.fromEntries(fmt.formatToParts(d).map(x => [x.type, x.value])); return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second); };
  const offset = d => wall(d) - Math.floor(d.getTime() / 1000) * 1000;   // zone offset at that instant
  const local = wall(now), midnight = local - local % 864e5;
  return new Date(midnight - offset(new Date(midnight - offset(now))));
}
// Tells whether a reading belongs to today, by its middle. 36 hours after midnight is always tomorrow, even when the clocks change.
const inToday = () => { const from = +startOfDay(TZ), to = +startOfDay(TZ, new Date(from + 36 * 36e5)); return r => { const mid = (r.s + r.e) / 2; return mid >= from && mid < to; }; };
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }), hourFormat = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false });

// Add up readings without counting anything twice: where they overlap, only the most recently received counts.
function totalOf(recs) {
  const order = [...recs].sort((a, b) => (b.t || 0) - (a.t || 0) || (b.e - b.s) - (a.e - a.s) || b.v - a.v), taken = [];
  for (const r of order) if (!taken.some(x => r.s < x.e && x.s < r.e)) taken.push(r);
  return taken.reduce((a, r) => a + r.v, 0);
}

// The numbers for one ring or for steps. Rings use the Watch's own totals while there are any, otherwise the closest kind the phone sends.
const KIND_FOR = { move: 'active_calories', exercise: 'exercise_sessions', stand: 'steps', steps: 'steps' };
function statsFor({ store }, key) {
  const days = Object.keys(store.rings).sort(), kind = KIND_FOR[key], v = {};   // left empty for a kind never sent: the overlay shows "--"
  if (key !== 'steps' && days.length) {
    const cur = store.rings[dayFormat.format(new Date())] || {}, last = store.rings[days.at(-1)], goal = key + 'Goal';
    v.sum = v.hours = cur[key] ?? 0;
    v.goal = cur[goal] || last[goal] || undefined;
  } else if (store.seen[kind]) {
    const all = Object.values((store.metrics[kind] || { recs: {} }).recs), today = all.filter(inToday());
    const hours = new Set();   // hours with any activity today
    for (const r of today) if (r.v > 0 && r.e - r.s <= 90 * 60000) for (const t of [r.s, Math.max(r.s, r.e - 1)]) hours.add(hourFormat.format(t));   // 09:00 to 10:00 is one hour, not two
    const total = totalOf(today), last = all.reduce((a, r) => (!a || r.e > a.e ? r : a), null);
    v.sum = key === 'exercise' ? total / 60 : total;   // workouts are in seconds
    v.hours = hours.size;
    if (last) v.latest = { t: new Date(Math.min(last.e, last.t || last.e)).toISOString() };   // a whole-day reading ends tonight, so use when it arrived
  }
  return v;
}

// ---------------------------------------------------------------- overlays
const MODULES = {
  rings: () => ({ type: 'rings', caption: { enabled: true }, rings: [
    { key: 'move', label: 'Move', color: '#fa114f', goal: 500, unit: 'KCAL', agg: 'sum' },
    { key: 'exercise', label: 'Exercise', color: '#a6ff00', goal: 30, unit: 'MIN', agg: 'sum' },
    { key: 'stand', label: 'Stand', color: '#00d4ff', goal: 12, unit: 'HRS', agg: 'hours' }] }),   // goals are used when the phone sends none
  steps: () => ({ type: 'metric', key: 'steps', label: 'Steps today', agg: 'sum', color: '#ffffff', size: 'md', showLabel: true, showUpdated: true, countUp: true, thousands: true }),
};
const newOverlay = kind => ({
  kind, id: rnd(4), token: shortKey(), name: kind === 'rings' ? 'Fitness Rings' : 'Steps',
  style: { bg: '#000000', bgOpacity: 0.72 },
  behavior: { celebrate: true },
  modules: [MODULES[kind]()],
});

// Copies the settings people can change, and nothing else, so anything unexpected in `from` is ignored.
function copyLook(overlay, from, was = from?.modules?.[0]) {
  const copy = (to, src, keys = Object.keys(to)) => { for (const k of keys) if (src && typeof src[k] === typeof to[k]) to[k] = src[k]; };
  const m = overlay.modules[0];
  copy(overlay.style, from?.style); copy(overlay.behavior, from?.behavior);
  if (m.type === 'metric') return copy(m, was, ['label', 'color', 'size', 'showLabel', 'showUpdated', 'countUp', 'thousands']);
  copy(m.caption, was?.caption);
  for (const r of m.rings) copy(r, Array.isArray(was?.rings) && was.rings.find(x => x?.key === r.key), ['label', 'color', 'goal']);
}

// Everyone has exactly two overlays. The first matching ones from earlier versions keep their URL and look.
function twoOverlays(old) {
  const isRings = m => m.type === 'rings', isSteps = m => m.type === 'metric' && (m.metric || m.guess) === 'steps';
  const adopt = (kind, is, not = () => false) => {
    const all = old.filter(o => o.modules.some(is) && !o.modules.some(not)), from = all.find(o => o.modules.length === 1) || all[0], o = newOverlay(kind);
    if (from) { Object.assign(o, pick(from, ['id', 'token'])); copyLook(o, from, from.modules.find(is)); }
    return o;
  };
  return [adopt('rings', isRings), adopt('steps', isSteps, isRings)];
}

const DEMO = { steps: 6400, move: 610, exercise: 21, stand: 9 };
function overlayData(user, src, demo) {
  const config = pick(src, ['style', 'behavior', 'modules']);
  if (!demo && !user.store.last) return { ok: false, config };   // nothing has arrived from the phone yet
  const stat = key => demo ? { sum: DEMO[key], hours: DEMO[key], latest: { t: new Date(Date.now() - 3 * 60000).toISOString() } } : statsFor(user, key);
  return { ok: true, config, replay: user.replays.get(src.id) || 0, metrics: Object.fromEntries((src.modules[0].rings || src.modules).map(r => [r.key, stat(r.key)])) };
}

// ---------------------------------------------------------------- http helpers
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8' };
const send = (res, code, body, headers = {}) => { const isObj = typeof body === 'object' && !Buffer.isBuffer(body); res.writeHead(code, { 'Cache-Control': 'no-store', ...(isObj ? { 'Content-Type': 'application/json' } : {}), ...headers }); res.end(isObj ? JSON.stringify(body) : body); };
const redirect = (res, to, ...set) => send(res, 302, '', { Location: to, 'Set-Cookie': set });
const rawBody = (req, max) => new Promise((ok, no) => { let b = ''; req.setEncoding('utf8'); req.on('data', c => { b += c; if (b.length > max) { no(new Error('too large')); req.destroy(); } }); req.on('end', () => ok(b)); req.on('error', no); });
const body = async req => JSON.parse(await rawBody(req, 1e5) || '{}');
function serveFile(res, file) {
  const f = path.normalize(path.join(PUB, file));
  if (!f.startsWith(PUB + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return send(res, 404, 'Not found');
  send(res, 200, fs.readFileSync(f), { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
}

// ---------------------------------------------------------------- routes
const server = http.createServer(async (req, res) => {
  if (!URL.canParse(req.url, 'http://x')) return send(res, 400, 'Bad request');   // e.g. "//"; new URL would throw outside the try and stop the server
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');   // the settings page shows the preview in a frame
  try {
    if (p === '/healthz') return send(res, 200, { ok: true });

    // ---- the phone app posts here. The secret is in the address, or in a header (Authorization: Bearer, X-API-Key, X-Webhook-Token).
    const hm = p.match(/^\/hook(?:\/([A-Za-z0-9_-]{8,64}))?$/);
    if (hm) {
      if (req.method === 'GET' || req.method === 'HEAD') return send(res, 200, { ok: true, service: 'hc-webhook-obs' });   // lets you test the address in a browser
      if (req.method !== 'POST' && req.method !== 'PUT') return send(res, 405, { error: 'POST only' });
      const h = req.headers, bearer = String(h.authorization || '').replace(/^Bearer\s+/i, '').trim();
      const given = [hm[1], u.searchParams.get('token'), bearer, h['x-api-key'], h['x-webhook-token'], h['x-auth-token']].filter(Boolean);
      const user = [...users.values()].find(x => given.some(g => safeEq(g, x.cfg.hook)));   // the secret decides whose data this is
      if (!user) return send(res, 401, { error: 'Bad or missing webhook token' });
      const { store } = user;
      const raw = await rawBody(req, 8e6); let payload;
      try { payload = JSON.parse(raw || 'null'); } catch { return send(res, 400, { error: 'Body is not JSON' }); }
      if (!payload || typeof payload !== 'object') return send(res, 400, { error: 'Expected a JSON object' });
      const sig = crypto.createHash('sha1').update(raw).digest('hex');   // a resent identical delivery (a retry) must not be counted twice
      if (store.hashes.includes(sig)) return send(res, 200, { ok: true, duplicate: true });
      const kinds = ingest(user, payload);
      store.hashes.unshift(sig); store.hashes.length = Math.min(store.hashes.length, 60);
      return send(res, 200, { ok: true, stored: kinds });
    }

    // ---- public overlay routes (token = capability URL, read-only)
    let m = p.match(/^\/o\/([a-z2-9]{8}|[a-f0-9]{20})(\/data)?$/);   // 20 characters: URLs made by earlier versions
    if (m) {
      let src; const user = [...users.values()].find(x => (src = x.cfg.sources.find(s => s.token === m[1])));
      if (!src) return send(res, 404, '');   // blank, because an error message would show up on stream
      if (!m[2]) return serveFile(res, 'overlay.html');
      return send(res, 200, overlayData(user, src, u.searchParams.get('demo') === '1'));
    }

    // ---- signing in
    if (p.startsWith('/auth/') && !loginOn()) return redirect(res, '/');
    if (p === '/auth/login' && req.method === 'GET') {
      const state = rnd(16);
      const query = new URLSearchParams({ client_id: config.clientId, redirect_uri: config.publicUrl + '/auth/callback', response_type: 'code', scope: 'openid', state,
        force_verify: String(u.search === '?switch') });   // lets people pick a different account
      return redirect(res, `${config.twitchUrl}/oauth2/authorize?${query}`, cookie('login=' + state, '/auth', 600000));
    }
    if (p === '/auth/callback' && req.method === 'GET') {
      const state = readCookie(req, 'login'), forget = cookie('login=', '/auth', 0), code = u.searchParams.get('code');
      if (!state || u.searchParams.get('state') !== state) return redirect(res, '/?error=failed', forget);   // the state proves this login was started in this browser
      if (!code) return redirect(res, '/?error=cancelled', forget);
      let who;
      try { who = await twitchUser(code); } catch (e) { console.error('Twitch login failed:', e.message); return redirect(res, '/?error=failed', forget); }
      if (!config.allowedUsers.includes(who.login)) return redirect(res, '/?error=not-allowed', forget);
      const id = userIdOf(who.userId), token = rnd(16);
      if (who.login === config.allowedUsers[0]) claimLegacy(id);
      openUser(id);
      sessions[hash(token)] = { ...who, expires: Date.now() + SESSION_MS }; saveSessions();
      return redirect(res, '/', forget, cookie('session=' + token, '/', SESSION_MS));
    }

    // ---- admin api
    if (p.startsWith('/api/')) {
      const session = loginOn() ? getSession(req) : { login: null };
      if (!session) return send(res, 401, { error: 'Log in again to continue.' });
      if (req.method !== 'GET' && !(req.headers['content-type'] || '').includes('application/json')) return send(res, 415, { error: 'JSON only' });
      const user = openUser(session.login ? userIdOf(session.userId) : LEGACY), { cfg, store } = user;
      if (p === '/api/logout' && session.key && req.method === 'POST') {
        delete sessions[session.key]; saveSessions();
        return send(res, 200, { ok: true }, { 'Set-Cookie': cookie('session=', '/', 0) });
      }
      if (p === '/api/hook' && req.method === 'POST') { cfg.hook = shortKey(); save(user); return send(res, 200, { path: '/hook/' + cfg.hook }); }

      if (p === '/api/state') return send(res, 200, {
        sources: cfg.sources,
        login: session.login, hook: { path: '/hook/' + cfg.hook },
      });
      if (p === '/api/syncs') return send(res, 200, { last: store.last, recent: store.log.slice(0, 5) });
      if (p === '/api/clear' && req.method === 'POST') {   // wipe stored readings (e.g. the app's test samples); overlays and the webhook address stay
        store.metrics = {}; store.rings = {}; store.payloads = []; persist(user);
        return send(res, 200, { ok: true });
      }
      if (p === '/api/adjust' && req.method === 'POST') {   // correct today's running total, e.g. {"kind":"steps","add":420}
        const b = await body(req), m = store.metrics[b.kind], add = num(b.add), today = inToday();
        const rec = Object.hasOwn(KINDS, b.kind) && m && Object.values(m.recs).find(r => today(r) && r.e - r.s >= 20 * 36e5);
        if (!rec || add == null) return send(res, 400, { error: 'No whole-day total for that kind today, or no number given' });
        rec.v += add; persist(user);
        return send(res, 200, { ok: true, total: rec.v });
      }
      if (p === '/api/payloads') return send(res, 200, { payloads: store.payloads });
      m = p.match(/^\/api\/sources\/([a-f0-9]{8})(\/regenerate|\/replay)?$/);
      if (m) {
        const s = cfg.sources.find(x => x.id === m[1]); if (!s) return send(res, 404, { error: 'Not found' });
        if (m[2] === '/replay' && req.method === 'POST') { user.replays.set(s.id, Date.now()); return send(res, 200, { ok: true }); }   // OBS picks it up on its next refresh
        if (m[2] === '/regenerate' && req.method === 'POST') { s.token = shortKey(); save(user); return send(res, 200, s); }
        if (!m[2] && req.method === 'PUT') {
          copyLook(s, await body(req));
          save(user); return send(res, 200, { ok: true });
        }
      }
      return send(res, 404, { error: 'Unknown endpoint' });
    }

    // ---- static admin UI
    if (p === '/' && !loginOn()) return serveFile(res, 'index.html');
    if (p === '/') {
      const x = getSession(req);
      if (!x) return serveFile(res, 'login.html');
      if (x.expires - Date.now() < SESSION_MS - 864e5) {   // regular visitors stay signed in: extend the session, at most once a day
        sessions[x.key].expires = Date.now() + SESSION_MS; saveSessions();
        res.setHeader('Set-Cookie', cookie('session=' + x.token, '/', SESSION_MS));
      }
      return serveFile(res, 'index.html');
    }
    return serveFile(res, p);
  } catch (e) {
    console.error(e);
    send(res, 500, { error: 'Something went wrong on the server.' });
  }
});
if (require.main === module) {
  // Login is all or nothing, so a forgotten setting can't leave the site open.
  const missing = Object.entries({ PUBLIC_URL: config.publicUrl, TWITCH_CLIENT_ID: config.clientId, TWITCH_CLIENT_SECRET: config.clientSecret, ALLOWED_USERS: config.allowedUsers.length }).filter(([, v]) => !v).map(([k]) => k);
  if (loginOn() && missing.length) { console.error(`Missing or invalid settings: ${missing.join(', ')}. See README.md.`); process.exit(1); }
  if (!loginOn() && env('STUDIO_PASSWORD')) { console.error('STUDIO_PASSWORD no longer works. Set up Twitch login, or remove it to run without a login. See README.md.'); process.exit(1); }
  migrate();
  if (fs.existsSync(USERS)) for (const d of fs.readdirSync(USERS, { withFileTypes: true })) if (d.isDirectory()) openUser(d.name);
  if (!loginOn()) { openUser(LEGACY); console.log('Login is off: anyone who can open this site can see and change everything. See README.md to turn it on.'); }
  else if (users.has(LEGACY)) console.log(`Overlays saved without a login will move to ${config.allowedUsers[0]} when they log in.`);
  server.listen(PORT, () => console.log(`HealthKit Webhook OBS listening on :${PORT}. Open ${config.publicUrl || 'http://localhost:' + PORT}`));
  // As PID 1 in a container node ignores these signals unless handled. A pending save still runs before the process exits.
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => server.close());
}
module.exports = { startOfDay, totalOf, copyLook, statsFor, overlayData, ingest, readItem, server, config, users, openUser, userIdOf };
