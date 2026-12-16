// Posts fake HC Webhook payloads so you can develop without a phone.
//   node dev/send-sample.js http://localhost:8090/hook/<token> [steps-so-far]
// Run it again with a bigger number to watch the overlay update.
const url = process.argv[2];
if (!url) { console.error('Usage: node dev/send-sample.js <webhook url> [steps]'); process.exit(1); }
const steps = +process.argv[3] || 3200;
const now = new Date(), iso = d => d.toISOString().replace(/\.\d+Z$/, 'Z');
const midnight = new Date(now); midnight.setUTCHours(0, 0, 0, 0);
const ago = m => new Date(now.getTime() - m * 60000);
const payload = {
  timestamp: iso(now), platform: 'android',
  steps: [{ count: steps, start_time: iso(midnight), end_time: iso(now) }],
  heart_rate: Array.from({ length: 12 }, (_, i) => ({ bpm: Math.round(68 + 10 * Math.sin(i / 2) + (i % 3)), time: iso(ago((11 - i) * 5)) })),
  active_calories: [{ kcal: Math.round(steps * 0.06), start_time: iso(midnight), end_time: iso(now) }],
  distance: [{ meters: Math.round(steps * 0.75), start_time: iso(midnight), end_time: iso(now) }],
  exercise_sessions: [{ type: 'WALKING', start_time: iso(ago(90)), end_time: iso(ago(60)), duration_seconds: 1800, distance_meters: 2100, active_calories_kcal: 140 }],
};
fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
  .then(async r => console.log(r.status, await r.text())).catch(e => { console.error(e.message); process.exit(1); });
