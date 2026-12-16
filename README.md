# HC Webhook OBS

HC Webhook OBS is a small self-hosted web app, run as its own Docker container (one compose file), that turns the health data your phone sends with the [HC Webhook](https://hcwebhook.com/) app into **OBS Browser Source** overlays: fitness rings, steps, heart rate and more.

It is the same overlay editor as Observatory OBS, but the data source is different. Instead of reading from a HealthSave Observatory server, this container **receives** the JSON that HC Webhook posts (Health Connect on Android, HealthKit on iOS), keeps what it needs for the last few days, and serves overlays from that.

* No database and no other server to run. The phone posts straight to this container.
* Build as many independent overlays as you like, each with its own private URL.
* Customise content, layout, colours, fonts and animations with a live preview.
* Animated number changes use [NumberFlow](https://number-flow.barvian.me) (bundled, MIT licensed), so OBS needs no internet access.
* Zero runtime dependencies: plain Node.js and vanilla JavaScript.

## Install (compose only, no clone or build)

You need Docker with Compose v2. The image is published for amd64 and arm64, so it runs on a Raspberry Pi.

```bash
mkdir hcwebhook-obs && cd hcwebhook-obs
curl -fsSLO https://raw.githubusercontent.com/bluefroguk1/hcwebhook-obs/main/docker-compose.yml
docker compose up -d
```

Or paste `docker-compose.yml` into a Docker manager such as Arcane.

Open `http://<this-machine>:8091`. The **Webhook** panel on the left shows the address to give the phone app.

## Connect the phone

1. In the HC Webhook app, add a webhook URL and paste the address from the Webhook panel, for example `http://192.168.1.50:8091/hook/<secret>`.
2. Use the machine's IP address if the phone cannot resolve its name (`pie5.local` often does not resolve on Android). The phone must be able to reach this machine: same Wi-Fi, or a VPN such as Tailscale when you are away.
3. Run a sync in the app. The status dot turns green and the panel lists what arrived.

Authentication: the secret in the address is enough. If you prefer headers, the app's custom-headers option works too: send the same secret as `Authorization: Bearer <secret>`, `X-API-Key` or `X-Webhook-Token`. Set `HOOK_TOKEN` in your compose or `.env` to choose the secret yourself.

Test it from a computer:

```bash
node dev/send-sample.js http://localhost:8091/hook/<secret> 6400
```

## What the app sends

HC Webhook posts one JSON object per sync. These shapes come from its public documentation:

```json
{
  "timestamp": "2026-04-15T23:59:59Z",
  "platform": "ios",
  "steps":       [{ "count": 9842, "start_time": "...", "end_time": "..." }],
  "heart_rate":  [{ "bpm": 62, "time": "..." }],
  "active_calories": [{ "kcal": 487, "start_time": "...", "end_time": "..." }],
  "distance":    [{ "meters": 7340, "start_time": "...", "end_time": "..." }],
  "exercise_sessions": [{ "type": "RUNNING", "start_time": "...", "end_time": "...", "duration_seconds": 3600, "distance_meters": 8200, "active_calories_kcal": 620 }]
}
```

Types with no data in the sync window are left out. Other types the app supports (sleep, HRV, weight, SpO2 and so on) are read generically: the first numeric field is used as the value. Their exact field names are not published, so check **Show last raw payload** in the panel after a sync and open an issue if something is not picked up.

### How totals are worked out

* **iOS sends only what is new, except on a full re-sync.** For steps, distance and calories the iOS app sends the amount since its last sync, packed into a whole-day bucket. The same bucket arriving again is therefore added to the day's running total rather than replacing it. A delivery that contains several day buckets is a full re-sync (complete totals), so it replaces instead. (Android and other platforms replace.) An identical delivery sent twice, such as a retry, is counted once.
* **Correcting a total:** if the running total is off (for example after clearing readings), post `{"kind":"steps","add":420}` to `/api/adjust` from the signed-in web page's address.

* Only readings that fall on today (in `TZ`) count towards "today" figures.
* Otherwise a reading is stored by the interval it covers, so a resent interval replaces the old one. When readings overlap, the most recently received wins and the overlapped ones are dropped.
* **Rings:** the iOS app sends an `activity_rings` block with the Watch's own Move, Exercise and Stand totals and goals. The rings use those directly, and the goals follow what you set on the Watch (untick **Use goals from Health data when sent** to use your own). Without that block, Move falls back to active calories, Exercise to time in logged workouts (Health Connect has no exercise ring) and Stand to hours that contain steps.
* **Sleep** (iOS): one entry per night with stages; time asleep is everything except the awake stages, counted on the day the night ends.

## Real-time expectations

Data arrives when the phone syncs. On Android the app runs on a schedule (15 minutes or more, or fixed daily times); on iOS it runs from a Shortcuts automation you set up. Overlays refresh from this container every 15 seconds, but they cannot be fresher than the last sync. Values whose latest reading is older than 60 minutes are shown dimmed.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOOK_TOKEN` | generated | Secret in the webhook address. 8 to 64 letters, digits, `-` or `_`. |
| `STUDIO_PASSWORD` | none | Require a password for the web UI. Empty means no sign-in. |
| `STUDIO_PORT` | `8091` | Host port for the web UI, webhook and overlay URLs. |
| `TZ` | `Europe/London` | Decides when "today" starts. |
| `STUDIO_VERSION` | `latest` | Image tag to run. |

Data (overlays, received readings and the generated secret) lives in the `studio_data` volume. To build the image from a checkout: `docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`.

## Security notes

* The webhook secret is the only thing protecting `/hook`. Keep the port on your home network, or put a reverse proxy with HTTPS in front of it if you expose it. Wrong secrets are rate limited.
* The web UI has no sign-in by default; set `STUDIO_PASSWORD` to require one.
* Overlay URLs (`/o/<token>`) are unguessable but **not** password protected, because OBS cannot sign in. Use **New link** to revoke one.
* Health data stays on your machine: it is stored in the volume and never sent anywhere else.

## Develop

```bash
# run the server with a throwaway data folder
DATA_DIR=./data PORT=8091 TZ=Europe/London node server.js
# in another terminal, post fake readings (use the address shown in the web page)
node dev/send-sample.js http://localhost:8091/hook/<secret> 6400
# tests
node --test
```

```
server.js         webhook receiver, readings store, today's totals, overlay endpoints
public/           editor (admin.js) and overlay (overlay.js, overlay.html)
dev/send-sample.js  posts fake HC Webhook payloads
test/             node --test suite
```

GitHub Actions runs the tests and publishes the multi-arch image to GitHub Container Registry on every push to `main`.

## Licence

NumberFlow, bundled in `public/number-flow.js`, is MIT licensed.
