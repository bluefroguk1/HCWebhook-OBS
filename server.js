'use strict';
// HC Webhook OBS: a small, dependency-free server that
//  * receives the JSON that the HC Webhook phone app posts (Health Connect on Android, HealthKit on iOS),
//  * keeps the readings it needs on disk,
//  * lets you build several OBS browser-source overlays and serves them.
// People sign in with Twitch, and each account has its own overlays, readings and webhook address.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = +process.env.PORT || 8090;
const DATA = process.env.DATA_DIR || '/data';
const PUB = path.join(__dirname, 'public');
fs.mkdirSync(DATA, { recursive: true });

const rnd = n => crypto.randomBytes(n).toString('hex');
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
const tzName = () => process.env.TZ || 'UTC';

// ---------------------------------------------------------------- users
// One folder per Twitch account: config.json holds the overlays and webhook secret, readings.json the health data.
const USERS = path.join(DATA, 'users');
const LEGACY = 'legacy';   // data from before accounts existed; it keeps working until the first allowed user signs in and takes it over
const users = new Map();
const save = user => writeJSON(path.join(user.dir, 'config.json'), user.cfg);

function openUser(id) {
  if (users.has(id)) return users.get(id);
  const dir = path.join(USERS, id);
  fs.mkdirSync(dir, { recursive: true });
  const cfg = readJSON(path.join(dir, 'config.json'), {});
  cfg.sources = cfg.sources || [];
  const user = { dir, cfg, store: openStore(path.join(dir, 'readings.json')), statCache: new Map(), saveT: null };
  if (!cfg.hook) { cfg.hook = rnd(16); save(user); }   // the secret in the webhook address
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
  if (!legacy || (mine && (mine.cfg.sources.length || mine.store.last))) return;   // never replace real data
  if (mine) { clearTimeout(mine.saveT); fs.rmSync(mine.dir, { recursive: true }); }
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
// Everything the phone has sent, per kind of data, keyed by the interval it covers so that a resent reading
// replaces the old one instead of adding to it. Only a few days are kept.
const KEEP_MS = 3 * 864e5, MAX_RECS = 6000;
function openStore(file) {
  const store = readJSON(file, {});
  store.metrics = store.metrics || {};      // kind -> { recs: { 's|e': { s, e, v, x? } } }
  store.last = store.last || null;          // { t, platform, kinds: { steps: 3 } }
  store.seen = store.seen || {};            // every kind of data the app has ever sent, so it stays in the menu even with nothing stored
  for (const l of store.log || []) for (const k of Object.keys(l.kinds || {})) store.seen[k] = Math.max(store.seen[k] || 0, l.t);
  store.rings = store.rings || {};          // date -> Apple Activity ring totals and goals
  store.log = store.log || [];              // recent deliveries, newest first
  store.raw = store.raw || [];              // last few raw payloads (trimmed), to see exactly what the app sends
  delete store.metrics.activity_rings;      // an older version stored the ring block as if it were a metric
  return store;
}
const persist = user => { if (user.saveT) return; user.saveT = setTimeout(() => { user.saveT = null; try { writeJSON(path.join(user.dir, 'readings.json'), user.store); } catch (e) { console.error('Could not save readings:', e.message); } }, 2000); };

const INCREMENTAL = new Set(['steps', 'distance', 'active_calories', 'total_calories', 'flights_climbed']);
const TIME_FIELDS = new Set(['time', 'timestamp', 'start_time', 'end_time', 'start', 'end', 'date', 'datetime']);
const VALUE_FIELD = { steps: 'count', heart_rate: 'bpm', resting_heart_rate: 'bpm', active_calories: 'kcal', total_calories: 'kcal', distance: 'meters', exercise_sessions: 'duration_seconds' };
const VALUE_GUESS = ['count', 'bpm', 'kcal', 'meters', 'kg', 'value', 'percentage', 'percent', 'duration_seconds', 'duration_minutes'];
const ms = x => { const t = typeof x === 'number' ? (x < 1e12 ? x * 1000 : x) : Date.parse(x); return Number.isFinite(t) ? t : null; };
const num = x => { const n = typeof x === 'string' && x.trim() !== '' ? +x : x; return typeof n === 'number' && Number.isFinite(n) ? n : null; };

// One item of one array in the payload, e.g. { count: 812, start_time, end_time } or { bpm: 64, time }.
function readItem(kind, it) {
  if (!it || typeof it !== 'object') return null;
  if (kind === 'sleep' && it.session_end_time) {   // iOS: one item per night, with stages; time asleep = everything but AWAKE
    const e = ms(it.session_end_time), dur = num(it.duration_seconds);
    if (e == null || !dur) return null;
    const stages = Array.isArray(it.stages) ? it.stages : [];
    const awake = stages.filter(x => /awake/i.test(x && x.stage)).reduce((a, x) => a + (num(x.duration_seconds) || 0), 0);
    return { s: e - dur * 1000, e, v: Math.max(0, dur - awake) / 60 };   // minutes
  }
  const f = VALUE_FIELD[kind], fields = Object.keys(it);
  let key = f && num(it[f]) != null ? f : VALUE_GUESS.find(k => num(it[k]) != null);
  if (!key) key = fields.find(k => !TIME_FIELDS.has(k) && num(it[k]) != null);
  const s = ms(it.start_time ?? it.start ?? it.time ?? it.timestamp ?? it.date), e = ms(it.end_time ?? it.end ?? it.time ?? it.timestamp ?? it.date) ?? s;
  if (s == null) return null;
  let v = key ? num(it[key]) : null;
  if (v == null) { if (kind === 'sleep' && e > s) v = (e - s) / 60000; else return null; }   // sleep: minutes between start and end
  const r = { s, e: Math.max(e ?? s, s), v };
  if (kind === 'exercise_sessions') r.x = { type: it.type, km: num(it.distance_meters) != null ? it.distance_meters / 1000 : undefined, kcal: num(it.active_calories_kcal) };
  return r;
}

function ingest(user, payload, meta = {}) {
  const { store } = user;
  const items = Array.isArray(payload) ? payload : [payload];
  const kinds = {}, now = Date.now();
  let platform = '';
  for (const p of items) {
    if (!p || typeof p !== 'object') continue;
    if (typeof p.platform === 'string') platform = p.platform.slice(0, 20);
    for (const [kind, arr] of Object.entries(p)) {
      if (!Array.isArray(arr) || !/^[a-z][a-z0-9_]{0,40}$/i.test(kind)) continue;
      if (kind === 'activity_rings') {   // the Watch's own Move / Exercise / Stand totals and goals
        for (const r of arr) {
          if (!r || typeof r.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(r.date)) continue;
          store.rings[r.date] = { t: now, move: num(r.move_kilocalories), moveGoal: num(r.move_goal_kilocalories), exercise: num(r.exercise_minutes), exerciseGoal: num(r.exercise_goal_minutes), stand: num(r.stand_hours), standGoal: num(r.stand_goal_hours) };
          kinds[kind] = (kinds[kind] || 0) + 1;
        }
        continue;
      }
      const m = store.metrics[kind] = store.metrics[kind] || { recs: {} };
      const dayBuckets = arr.filter(x => x && ms(x.end_time) - ms(x.start_time) >= 20 * 36e5).length;
      for (const it of arr) {
        const r = readItem(kind, it); if (!r) continue; r.t = now;
        // iOS: a single whole-day bucket holds only what is new since the last sync, so add it to the stored one.
        // Several day buckets are a full re-sync with complete totals, so they replace.
        const old = m.recs[r.s + '|' + r.e];
        if (old && p.platform === 'ios' && INCREMENTAL.has(kind) && r.e - r.s >= 20 * 36e5 && dayBuckets < 2) r.v += old.v;
        m.recs[r.s + '|' + r.e] = r; kinds[kind] = (kinds[kind] || 0) + 1; }
      const keys = Object.keys(m.recs);
      if (keys.length > MAX_RECS) { keys.sort((a, b) => m.recs[a].e - m.recs[b].e).slice(0, keys.length - MAX_RECS).forEach(k => delete m.recs[k]); }
    }
  }
  for (const d of Object.keys(store.rings)) if (now - Date.parse(d) > 8 * 864e5) delete store.rings[d];
  for (const [kind, m] of Object.entries(store.metrics)) {   // forget what is older than a few days
    const newest = new Set(Object.keys(m.recs).sort((a, b) => m.recs[b].e - m.recs[a].e).slice(0, 30));   // always keep the latest few, however old
    for (const [k, r] of Object.entries(m.recs)) if (now - r.e > KEEP_MS && !newest.has(k)) delete m.recs[k];
    if (!Object.keys(m.recs).length && !kinds[kind]) delete store.metrics[kind];
  }
  for (const k of Object.keys(kinds)) store.seen[k] = now;
  store.last = { t: now, platform, kinds };
  store.log.unshift({ t: now, platform, kinds }); store.log.length = Math.min(store.log.length, 20);
  store.raw.unshift({ t: now, body: meta.raw }); store.raw.length = Math.min(store.raw.length, 3);
  user.statCache.clear(); persist(user);
  return kinds;
}

// ---------------------------------------------------------------- what the app can send, in plain words
const NAMES = { ring_move: 'Move ring', ring_exercise: 'Exercise ring', ring_stand: 'Stand ring', flights_climbed: 'Flights climbed', walking_heart_rate: 'Walking heart rate', steps: 'Steps', heart_rate: 'Heart rate', resting_heart_rate: 'Resting heart rate', heart_rate_variability: 'Heart-rate variability', active_calories: 'Active calories',
  total_calories: 'Total calories', basal_metabolic_rate: 'Basal metabolic rate', distance: 'Distance', exercise_sessions: 'Workouts', exercise_minutes: 'Workout minutes', sleep: 'Sleep', weight: 'Weight', height: 'Height',
  body_fat: 'Body fat', lean_body_mass: 'Lean body mass', bone_mass: 'Bone mass', blood_pressure: 'Blood pressure', blood_glucose: 'Blood glucose', oxygen_saturation: 'Blood oxygen',
  body_temperature: 'Body temperature', skin_temperature: 'Skin temperature', respiratory_rate: 'Respiratory rate', hydration: 'Hydration', nutrition: 'Nutrition', vo2_max: 'VO2 max' };
const UNITS = { ring_move: 'kcal', ring_exercise: 'min', ring_stand: 'h', flights_climbed: '', steps: '', heart_rate: 'bpm', resting_heart_rate: 'bpm', active_calories: 'kcal', total_calories: 'kcal', distance: 'm', exercise_minutes: 'min', sleep: 'min', weight: 'kg', oxygen_saturation: '%', vo2_max: 'ml/kg/min' };
const humanise = k => { const t = String(k).replace(/_/g, ' ').trim(); return t.charAt(0).toUpperCase() + t.slice(1); };

// Kinds derived from others. Health Connect has no "exercise minutes" ring, so it is the time spent in logged workouts.
const DERIVED = { exercise_minutes: { from: 'exercise_sessions', f: r => r.v / 60 } };
const RING = { ring_move: ['move', 'moveGoal'], ring_exercise: ['exercise', 'exerciseGoal'], ring_stand: ['stand', 'standGoal'] };
const available = ({ store }) => {
  const ids = new Set(Object.keys(store.metrics).filter(k => Object.keys(store.metrics[k].recs).length));
  if (Object.keys(store.rings).length || store.seen.activity_rings) Object.keys(RING).forEach(k => ids.add(k));
  for (const k of Object.keys(store.seen)) if (k !== 'activity_rings') ids.add(k);
  for (const [d, o] of Object.entries(DERIVED)) if (ids.has(o.from)) ids.add(d);
  return ids;
};
const recsOf = ({ store }, id) => {
  const d = DERIVED[id];
  if (d) return Object.values((store.metrics[d.from] || { recs: {} }).recs).map(r => ({ ...r, v: d.f(r) }));
  return Object.values((store.metrics[id] || { recs: {} }).recs);
};
const catalog = user => [...available(user)].map(id => ({ id, label: NAMES[id] || humanise(id), unit: UNITS[id] ?? '' })).sort((a, b) => a.label.localeCompare(b.label));

// ---------------------------------------------------------------- stats for one kind of data
// Start of the current day in `tz`, correct on days the clocks change.
function startOfDay(tz, now = new Date()) {
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const wall = d => { const p = Object.fromEntries(fmt.formatToParts(d).map(x => [x.type, x.value])); return Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second); };
    const offset = d => wall(d) - Math.floor(d.getTime() / 1000) * 1000;   // zone offset at that instant
    const local = wall(now), midnight = local - local % 864e5;
    return new Date(midnight - offset(new Date(midnight - offset(now))));
  } catch { return new Date(now.getTime() - now.getTime() % 864e5); }   // unknown zone: UTC midnight
}
const dayIn = (ts, zone) => { try { return new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date(ts)); } catch { return new Date(ts).toISOString().slice(0, 10); } };
const hourIn = (ts, zone) => { try { return +new Intl.DateTimeFormat('en-GB', { timeZone: zone, hour: '2-digit', hour12: false }).format(new Date(ts)) % 24; } catch { return new Date(ts).getUTCHours(); } };

// Add up readings without counting anything twice: where they overlap, only the most recently received counts.
function totalOf(recs) {
  if (recs.every(r => r.e === r.s)) return recs.reduce((a, r) => a + r.v, 0);   // single moments, e.g. heart rate: nothing to overlap
  const order = [...recs].sort((a, b) => (b.t || 0) - (a.t || 0) || (b.e - b.s) - (a.e - a.s) || b.v - a.v), taken = [];
  for (const r of order) if (!taken.some(x => r.s < x.e && x.s < r.e)) taken.push(r);
  return taken.reduce((a, r) => a + r.v, 0);
}

function metricStats(user, id) {
  const { store, statCache } = user;
  const hit = statCache.get(id);
  if (hit && Date.now() - hit.t < 3000) return hit.v;
  const zone = tzName(), today = dayIn(Date.now(), zone), all = recsOf(user, id).sort((a, b) => a.e - b.e || a.s - b.s);
  let v;
  if (!available(user).has(id)) v = { error: 404 };
  else if (RING[id]) {   // ring totals come ready-made from the phone, with the goal you set on the Watch
    const [f, g] = RING[id], days = Object.keys(store.rings).sort(), cur = store.rings[today], last = store.rings[days[days.length - 1]];
    const val = cur && cur[f] != null ? cur[f] : 0;
    v = { n: cur ? 1 : 0, unit: UNITS[id], sum: val, hours: val, spark: [], latest: (cur || last) ? { value: val, t: new Date((cur || last).t).toISOString() } : undefined };
    if (last && last[g]) v.goal = (cur && cur[g]) || last[g];
  } else {
    const mid = r => (r.s + r.e) / 2;
    const pts = all.filter(r => dayIn(mid(r), zone) === today);   // only today counts towards totals
    const last = all[all.length - 1], day = all.filter(r => Date.now() - r.e < 864e5), vals = day.map(r => r.v), step = Math.max(1, Math.ceil(day.length / 48));
    const hrs = new Set(); pts.filter(r => r.v > 0 && r.e - r.s <= 90 * 60000).forEach(r => { hrs.add(hourIn(r.s, zone)); hrs.add(hourIn(r.e, zone)); });
    v = {
      n: pts.length, unit: UNITS[id] ?? '',
      sum: totalOf(pts),                       // nothing recorded yet today is a real zero, not "no data"
      hours: hrs.size,                         // hours with any activity today
      spark: day.map(r => r.v).filter((_, i) => i % step === 0),
    };
    if (last) v.latest = { value: last.v, t: new Date(last.e).toISOString() };
    if (vals.length) { v.avg = vals.reduce((a, b) => a + b, 0) / vals.length; v.min = Math.min(...vals); v.max = Math.max(...vals); }
    if (id === 'exercise_sessions') v.sum = pts.length;   // how many workouts today
  }
  statCache.set(id, { t: Date.now(), v });
  return v;
}

// Data offered in the menu. `id` is the kind the phone app sends; an entry appears once the app has sent it.
const LIB = [
  { key: 'hr', group: 'Heart', label: 'Heart rate', desc: 'Latest reading, with a sparkline', id: 'heart_rate', agg: 'latest', unit: 'BPM', color: '#ff375f', spark: true },
  { key: 'resting_hr', group: 'Heart', label: 'Resting heart rate', desc: 'Latest resting HR', id: 'resting_heart_rate', agg: 'latest', unit: 'BPM', color: '#ff9f0a' },
  { key: 'hrv', group: 'Heart', label: 'Heart-rate variability', desc: 'Latest HRV', id: 'heart_rate_variability', agg: 'latest', unit: 'ms', color: '#bf5af2' },
  { key: 'spo2', group: 'Heart', label: 'Blood oxygen', desc: 'Latest SpO2', id: 'oxygen_saturation', agg: 'latest', unit: '%', color: '#64d2ff' },
  { key: 'resp', group: 'Heart', label: 'Respiratory rate', desc: 'Latest breaths per minute', id: 'respiratory_rate', agg: 'latest', unit: '/MIN', color: '#5ac8fa' },
  { key: 'steps', group: 'Activity', label: 'Steps today', desc: 'Total steps since midnight', id: 'steps', agg: 'sum', unit: '', color: '#ffffff' },
  { key: 'distance', group: 'Activity', label: 'Distance today', desc: 'Distance since midnight', id: 'distance', agg: 'sum', unit: 'KM', color: '#30d158', decimals: 2, convert: 'm_to_km' },
  { key: 'move', group: 'Rings', label: 'Move (active calories)', desc: 'Move ring (or active calories)', ids: ['ring_move', 'active_calories'], agg: 'sum', unit: 'KCAL', color: '#fa114f' },
  { key: 'flights', group: 'Activity', label: 'Flights climbed', desc: 'Floors climbed today', id: 'flights_climbed', agg: 'sum', unit: 'FLOORS', color: '#ffd60a' },
  { key: 'calories', group: 'Activity', label: 'Total calories today', desc: 'Active plus resting calories', id: 'total_calories', agg: 'sum', unit: 'KCAL', color: '#ff9500' },
  { key: 'exercise', group: 'Rings', label: 'Exercise minutes', desc: 'Exercise ring (or time in workouts)', ids: ['ring_exercise', 'exercise_minutes'], agg: 'sum', unit: 'MIN', color: '#a6ff00' },
  { key: 'stand', group: 'Rings', label: 'Stand hours', desc: 'Stand ring hours (or hours with steps)', ids: ['ring_stand', 'steps'], agg: 'hours', unit: 'HRS', color: '#00d4ff' },
  { key: 'workouts', group: 'Activity', label: 'Workouts today', desc: 'Number of logged workouts', id: 'exercise_sessions', agg: 'sum', unit: '', color: '#ff9500' },
  { key: 'sleep', group: 'Body', label: 'Sleep', desc: 'Time asleep last night', id: 'sleep', agg: 'sum', unit: 'H', color: '#5e5ce6', decimals: 1, convert: 'min_to_h' },
  { key: 'weight', group: 'Body', label: 'Weight', desc: 'Latest weight', id: 'weight', agg: 'latest', unit: 'KG', color: '#ffffff', decimals: 1 },
  { key: 'vo2', group: 'Body', label: 'VO2 max', desc: 'Latest cardio fitness', id: 'vo2_max', agg: 'latest', unit: 'ML/KG/MIN', color: '#32ade6', decimals: 1 },
];
LIB.forEach(l => { if (!l.ids) l.ids = [l.id]; });
const LIBK = Object.fromEntries(LIB.map(l => [l.key, l]));
const firstAvailable = (user, l) => l.ids.find(i => available(user).has(i)) || null;
const guessId = (user, key) => { const l = LIBK[key]; return l ? firstAvailable(user, l) || l.ids[l.ids.length - 1] : null; };

// ---------------------------------------------------------------- overlay templates
const uid = () => rnd(4);
const ring = (key, label, color, goal, unit, guess) => ({ key, label, color, goal, unit, guess, metric: '', agg: 'sum', convert: 'auto', enabled: true });
const T = {
  rings: () => ({
    id: uid(), type: 'rings', enabled: true, display: 'rings', size: 170, thickness: 15,
    caption: { enabled: true, cycleSec: 4, showGoal: true }, celebrate: true, autoGoal: true,
    rings: [ring('move', 'Move', '#fa114f', 500, 'KCAL', 'move'), ring('exercise', 'Exercise', '#a6ff00', 30, 'MIN', 'exercise'), { ...ring('stand', 'Stand', '#00d4ff', 12, 'HRS', 'stand'), agg: 'hours' }],
  }),
  metric: o => ({
    id: uid(), type: 'metric', enabled: true, label: 'Metric', metric: '', guess: '', agg: 'latest', unit: '', decimals: 0,
    color: '#ffffff', showLabel: true, showUpdated: true, spark: false, countUp: true, thousands: true, size: 'md', convert: 'auto', ...o,
  }),
};
const libModule = key => { const l = LIBK[key]; return T.metric({ label: l.label.replace(/ \(.*\)$/, ''), guess: key, agg: l.agg, unit: l.unit, color: l.color, spark: !!l.spark, decimals: l.decimals || 0, convert: l.convert || 'auto' }); };
const EXTRAS = [
  { key: 'sync', group: 'Status', label: 'Last sync', desc: 'How long ago the phone last sent data',
    module: () => ({ id: uid(), type: 'status', enabled: true, kind: 'sync', label: 'Last sync', showDot: true, warnMin: 60, badMin: 1440 }) },
];
const PRESETS = {
  fitness: { name: 'Fitness rings', modules: () => [T.rings()] },
  steps: { name: 'Steps', modules: () => [libModule('steps')] },
  heartrate: { name: 'Heart rate', modules: () => [libModule('hr')] },
  full: { name: 'Rings + heart rate + steps', modules: () => [T.rings(), libModule('hr'), libModule('steps')] },
  blank: { name: 'Blank', modules: () => [] },
};
const newSource = preset => {
  const p = PRESETS[preset] || PRESETS.fitness;
  return {
    id: uid(), token: rnd(10), name: p.name, createdAt: Date.now(),
    style: { theme: 'card', bg: '#000000', bgOpacity: 0.72, radius: 22, padding: 16, margin: 30, gap: 22, scale: 1, font: 'rounded', text: '#ffffff', direction: 'row', stackMetrics: true },
    behavior: { refreshSec: 15, staleMin: 60, introSweep: true, introSpeed: 1, celebrate: true, celebrateText: 'Rings closed!', replayOnActive: true, demo: false, numberFlow: true, numberMs: 900, numberContinuous: false },
    modules: p.modules(),
  };
};

// ---------------------------------------------------------------- demo data
function demoData(src) {
  const t = Date.now(), metrics = {}, resolved = {};
  const demoFor = (id, guess) => {
    const base = { hr: 72, steps: 6400, move: 610, exercise: 21, stand: 9 }[guess] ?? 50;
    const wob = guess === 'hr' ? Math.round(Math.sin(t / 4000) * 6) : 0;
    const val = base + wob;
    metrics[id] = { n: 24, unit: '', hours: val, latest: { value: val, t: new Date(t - 3 * 60000).toISOString() }, sum: val, avg: val, min: val * 0.6, max: val * 1.2,
      spark: Array.from({ length: 30 }, (_, i) => Math.round(base * (0.85 + 0.2 * Math.sin(i / 3 + (guess === 'hr' ? t / 9000 : 0))))) };
  };
  for (const m of src.modules) {
    const items = m.type === 'rings' ? m.rings : m.type === 'metric' ? [m] : [];
    for (const r of items) { const id = r.metric || ('demo.' + (r.guess || r.key || 'x')); resolved[r.guess] = id; demoFor(id, r.guess || r.key); }
  }
  const extras = { sync: { t: new Date(t - 7 * 60000).toISOString(), status: 'completed' } };
  return { ok: true, demo: true, now: t, metrics, resolved, extras };
}

function overlayData(user, src, forceDemo) {
  const { store } = user;
  if (forceDemo) return demoData(src);   // sample data only when explicitly requested (preview switch)
  if (!store.last) return { ok: false, error: 'waiting' };   // nothing has arrived from the phone yet
  const resolved = {}, wanted = new Set();
  for (const m of src.modules) for (const r of (m.type === 'rings' ? m.rings : m.type === 'metric' ? [m] : [])) {
    if (m.enabled === false || r.enabled === false) continue;
    const id = r.metric || guessId(user, r.guess || r.key);
    if (r.guess) resolved[r.guess] = id;
    if (id) wanted.add(id);
  }
  const metrics = {};
  for (const id of wanted) metrics[id] = metricStats(user, id);
  const extras = { sync: { t: new Date(store.last.t).toISOString(), status: '' } };
  return { ok: true, now: Date.now(), metrics, resolved, extras };
}

// ---------------------------------------------------------------- http helpers
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
const send = (res, code, body, headers = {}) => { const isObj = typeof body === 'object' && !Buffer.isBuffer(body); res.writeHead(code, { 'Cache-Control': 'no-store', ...(isObj ? { 'Content-Type': 'application/json' } : {}), ...headers }); res.end(isObj ? JSON.stringify(body) : body); };
const redirect = (res, to, ...set) => send(res, 302, '', { Location: to, 'Set-Cookie': set });
const rawBody = (req, max) => new Promise((ok, no) => { let b = ''; req.setEncoding('utf8'); req.on('data', c => { b += c; if (b.length > max) { no(new Error('too large')); req.destroy(); } }); req.on('end', () => ok(b)); req.on('error', no); });
const body = async req => JSON.parse(await rawBody(req, 1e6) || '{}');
function serveFile(res, file) {
  const f = path.normalize(path.join(PUB, file));
  if (!f.startsWith(PUB + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return send(res, 404, 'Not found');
  send(res, 200, fs.readFileSync(f), { 'Content-Type': MIME[path.extname(f)] || 'application/octet-stream' });
}
const publicSource = s => ({ id: s.id, token: s.token, name: s.name, style: s.style, behavior: s.behavior, modules: s.modules });
const isObj = x => !!x && typeof x === 'object' && !Array.isArray(x);
const MODULE_TYPES = ['rings', 'metric', 'text', 'status'];
const validOverlay = b => isObj(b)
  && (b.style === undefined || isObj(b.style)) && (b.behavior === undefined || isObj(b.behavior))
  && (b.modules === undefined || (Array.isArray(b.modules) && b.modules.every(m => isObj(m) && MODULE_TYPES.includes(m.type) && (m.type !== 'rings' || Array.isArray(m.rings)))));
const clean = (o, depth = 0) => { // strip prototype-pollution keys from client JSON
  if (depth > 8) return undefined;
  if (Array.isArray(o)) return o.slice(0, 200).map(x => clean(x, depth + 1));
  if (o && typeof o === 'object') { const r = {}; for (const k of Object.keys(o)) if (!['__proto__', 'constructor', 'prototype'].includes(k)) r[k] = clean(o[k], depth + 1); return r; }
  return typeof o === 'string' ? o.slice(0, 500) : o;
};

// ---------------------------------------------------------------- connection status
// Connected = the phone has sent something.
const agoText = t => { const m = Math.max(0, Math.round((Date.now() - t) / 60000)); return m < 1 ? 'just now' : m < 60 ? m + ' min ago' : m < 2880 ? Math.round(m / 60) + ' h ago' : Math.round(m / 1440) + ' d ago'; };
function connectionStatus(user) {
  const l = user.store.last;
  return {
    connected: !!l, url: l ? `Last data ${agoText(l.t)}${l.platform ? ' (' + l.platform + ')' : ''}` : '',
    reason: l ? '' : 'No data yet. Copy your webhook address from Settings into the HC Webhook app, then run a sync.',
    metrics: available(user).size, extras: { sync: !!l }, last: l, recent: user.store.log.slice(0, 5),
  };
}

// ---------------------------------------------------------------- routes
const server = http.createServer(async (req, res) => {
  if (!URL.canParse(req.url, 'http://x')) return send(res, 400, 'Bad request');   // e.g. "//"; new URL would throw outside the try and stop the server
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');   // the editor's preview is a frame of this site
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
      store.hashes = store.hashes || [];
      if (store.hashes.includes(sig)) return send(res, 200, { ok: true, duplicate: true });
      store.hashes.unshift(sig); store.hashes.length = Math.min(store.hashes.length, 60);
      const kinds = ingest(user, payload, { raw: raw.length > 20000 ? raw.slice(0, 20000) + ' …' : raw });
      return send(res, 200, { ok: true, stored: kinds });
    }

    // ---- public overlay routes (token = capability URL, read-only)
    let m = p.match(/^\/o\/([a-f0-9]{20})(?:\/(config|data))?$/);
    if (m) {
      let src; const user = [...users.values()].find(x => (src = x.cfg.sources.find(s => s.token === m[1])));
      if (!src) return send(res, 404, 'Unknown source');
      if (!m[2]) return serveFile(res, 'overlay.html');
      if (m[2] === 'config') return send(res, 200, publicSource(src));
      return send(res, 200, overlayData(user, src, u.searchParams.get('demo') === '1'));
    }

    // ---- signing in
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
      const session = getSession(req);
      if (!session) return send(res, 401, { error: 'Log in again to continue.' });
      if (req.method !== 'GET' && !(req.headers['content-type'] || '').includes('application/json')) return send(res, 415, { error: 'JSON only' });
      const user = openUser(userIdOf(session.userId)), { cfg, store } = user;
      if (p === '/api/logout' && req.method === 'POST') {
        delete sessions[session.key]; saveSessions();
        return send(res, 200, { ok: true }, { 'Set-Cookie': cookie('session=', '/', 0) });
      }
      if (p === '/api/hook' && req.method === 'POST') { cfg.hook = rnd(16); save(user); return send(res, 200, { path: '/hook/' + cfg.hook }); }

      if (p === '/api/state') return send(res, 200, {
        sources: cfg.sources,
        presets: Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, v.name])),
        templates: { rings: T.rings(), metric: T.metric({}) },
        login: session.login, hook: { path: '/hook/' + cfg.hook },
        extras: EXTRAS.map(e => ({ key: e.key, group: e.group, label: e.label, desc: e.desc, module: e.module() })),
        lib: LIB.map(l => ({ key: l.key, group: l.group, label: l.label, desc: l.desc, module: libModule(l.key) })),
      });
      if (p === '/api/test' && req.method === 'POST') return send(res, 200, connectionStatus(user));
      if (p === '/api/stats') return send(res, 200, { now: Date.now(), tz: tzName(), rings: store.rings, stats: Object.fromEntries([...available(user)].map(id => { const v = metricStats(user, id); return [id, { today: v.sum, n: v.n, hours: v.hours, latest: v.latest, goal: v.goal, avg24h: v.avg, min24h: v.min, max24h: v.max }]; })) });
      if (p === '/api/clear' && req.method === 'POST') {   // wipe stored readings (e.g. the app's test samples); overlays and the webhook address stay
        for (const k of Object.keys(store.metrics)) delete store.metrics[k];
        for (const d of Object.keys(store.rings)) delete store.rings[d];
        store.raw.length = 0; user.statCache.clear(); persist(user);
        return send(res, 200, { ok: true });
      }
      if (p === '/api/adjust' && req.method === 'POST') {   // correct today's running total, e.g. {"kind":"steps","add":420}
        const b = await body(req), m = store.metrics[b.kind], add = num(b.add);
        const today = dayIn(Date.now(), tzName());
        const rec = m && Object.values(m.recs).find(r => dayIn((r.s + r.e) / 2, tzName()) === today && r.e - r.s >= 20 * 36e5);
        if (!rec || add == null) return send(res, 400, { error: 'No whole-day total for that kind today, or no number given' });
        rec.v += add; user.statCache.clear(); persist(user);
        return send(res, 200, { ok: true, total: rec.v });
      }
      if (p === '/api/payloads') return send(res, 200, { payloads: store.raw });
      if (p === '/api/metrics') return send(res, 200, { metrics: catalog(user), guesses: Object.fromEntries(LIB.map(l => [l.key, firstAvailable(user, l)])) });
      if (p === '/api/sources' && req.method === 'POST') {
        const b = await body(req); const s = newSource(b.preset); if (b.name) s.name = String(b.name).slice(0, 80);
        cfg.sources.push(s); save(user); return send(res, 200, s);
      }
      m = p.match(/^\/api\/sources\/([a-f0-9]{8})(?:\/(duplicate|regenerate))?$/);
      if (m) {
        const i = cfg.sources.findIndex(s => s.id === m[1]); if (i < 0) return send(res, 404, { error: 'Not found' });
        const s = cfg.sources[i];
        if (req.method === 'DELETE') { cfg.sources.splice(i, 1); save(user); return send(res, 200, { ok: true }); }
        if (m[2] === 'duplicate' && req.method === 'POST') { const c = structuredClone(s); c.id = uid(); c.token = rnd(10); c.name += ' copy'; c.createdAt = Date.now(); cfg.sources.push(c); save(user); return send(res, 200, c); }
        if (m[2] === 'regenerate' && req.method === 'POST') { s.token = rnd(10); save(user); return send(res, 200, s); }
        if (req.method === 'PUT') {
          const b = clean(await body(req));
          if (!validOverlay(b)) return send(res, 400, { error: 'Invalid overlay' });
          cfg.sources[i] = { ...s, name: String(b.name || s.name).slice(0, 80), style: { ...s.style, ...b.style }, behavior: { ...s.behavior, ...b.behavior }, modules: Array.isArray(b.modules) ? b.modules : s.modules };
          save(user); return send(res, 200, { ok: true });
        }
      }
      return send(res, 404, { error: 'Unknown endpoint' });
    }

    // ---- static admin UI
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
  const missing = Object.entries({ PUBLIC_URL: config.publicUrl, TWITCH_CLIENT_ID: config.clientId, TWITCH_CLIENT_SECRET: config.clientSecret, ALLOWED_USERS: config.allowedUsers.length }).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) { console.error(`Missing or invalid settings: ${missing.join(', ')}. See README.md.`); process.exit(1); }
  migrate();
  if (fs.existsSync(USERS)) for (const d of fs.readdirSync(USERS, { withFileTypes: true })) if (d.isDirectory()) openUser(d.name);
  if (users.has(LEGACY)) console.log(`Overlays from before accounts existed will move to ${config.allowedUsers[0]} when they log in.`);
  server.listen(PORT, () => console.log(`HC Webhook OBS listening on :${PORT}. Open ${config.publicUrl}`));
  // As PID 1 in a container node ignores these signals unless handled. A pending save still runs before the process exits.
  for (const sig of ['SIGTERM', 'SIGINT']) process.once(sig, () => server.close());
}
module.exports = { startOfDay, totalOf, clean, validOverlay, metricStats, ingest, readItem, server, config, users, openUser, userIdOf };
