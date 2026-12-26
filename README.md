# HC Webhook OBS

Shows your health data in OBS: fitness rings, steps, heart rate and more. Your phone sends the data with the [HC Webhook](https://hcwebhook.com/) app (Health Connect on Android, HealthKit on iOS), and this self-hosted server turns it into **OBS Browser Source** overlays.

* One Docker container, no database.
* Make as many overlays as you like, each with its own private URL.
* Edit content, layout and colours with a live preview.
* Works without internet access. The number animations ([NumberFlow](https://number-flow.barvian.me)) are bundled.

## Install

You need Docker with Compose v2. The image runs on amd64 and arm64, including a 64-bit Raspberry Pi.

```bash
mkdir hcwebhook-obs && cd hcwebhook-obs
curl -fsSLO https://raw.githubusercontent.com/bluefroguk1/hcwebhook-obs/main/docker-compose.yml
docker compose up -d
```

Or paste `docker-compose.yml` into a Docker manager such as Arcane.

Then open `http://<this-machine>:8091`.

## Connect the phone

1. Copy the address from the **Webhook** panel on the left, for example `http://192.168.1.50:8091/hook/<secret>`.
2. In the HC Webhook app, add it as a webhook URL.
3. Run a sync in the app. The status dot turns green.

The phone must be able to reach this machine: same Wi-Fi, or a VPN such as Tailscale. Use the IP address, because names like `pie5.local` often fail on Android.

To keep the secret out of the address, post to `/hook` and send it as a header instead: `Authorization: Bearer <secret>`, `X-API-Key` or `X-Webhook-Token`.

To test without a phone, run this from a checkout:

```bash
node dev/send-sample.js http://localhost:8091/hook/<secret> 6400
```

## What the app sends

One JSON object per sync, in these documented shapes:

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

The app doesn't document its other types (HRV, weight, SpO2 and so on), so the server looks for a numeric field to use as the value. If something is missing, open an issue with what **Show last raw payload** shows in the Webhook panel, leaving out anything private. Once connected, click the status at the top left to open the panel.

### How totals are worked out

* Only readings from today (in `TZ`) count towards "today" figures.
* **iOS** sends the steps, distance, calories and flights added since its last sync, so these are added to the day's total. A sync covering several days is a full re-sync and replaces the totals.
* **Android** readings replace earlier ones for the same period. If periods overlap, the newest wins.
* An identical delivery sent twice counts once.
* **Rings** use the Apple Watch's own totals and goals. To set your own goals, untick **Use goals from Apple Watch**. Without Watch data, Move uses active calories, Exercise uses workout time and Stand counts hours with steps.
* **Sleep** counts on the day you wake up. On iOS, time awake is left out.

To correct today's total on iOS, add or subtract an amount:

```bash
curl -H 'Content-Type: application/json' -d '{"kind":"steps","add":420}' http://localhost:8091/api/adjust
```

If you set `STUDIO_PASSWORD`, this also needs the cookie from a signed-in browser.

## How often it updates

Overlays refresh every 15 seconds, but new data only arrives when the phone syncs. Android syncs at an interval of 15 minutes or longer, or at fixed times each day. iOS syncs from a Shortcuts automation you set up. "Latest" values more than 60 minutes old are dimmed.

## Configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOOK_TOKEN` | generated | Secret in the webhook address. 8 to 64 letters, digits, `-` or `_`. |
| `STUDIO_PASSWORD` | none | Password for the web page. Empty means no sign-in. |
| `STUDIO_PORT` | `8091` | Port for the web page, webhook and overlays. |
| `TZ` | `Europe/London` | Decides when "today" starts. |
| `STUDIO_VERSION` | `latest` | Image tag to run. |

Overlays, readings and the generated secret are stored in the `studio_data` volume.

## Security notes

* Keep the port on your home network. To expose it, set `STUDIO_PASSWORD` and use a reverse proxy with HTTPS.
* Without `STUDIO_PASSWORD`, anyone who can reach the port can edit overlays and see your data.
* Anyone with an overlay's URL can view it, even with a password set, because OBS cannot sign in. **New link** replaces the URL.
* The server never sends your health data anywhere else.

## Develop

```bash
# run the server with a throwaway data folder
DATA_DIR=./data PORT=8091 TZ=Europe/London node server.js
# in another terminal, post fake readings (use the address shown in the web page)
node dev/send-sample.js http://localhost:8091/hook/<secret> 6400
# tests
node --test
# build and run the Docker image from this checkout
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

```
server.js         webhook receiver, readings store, today's totals, overlay endpoints
public/           editor (admin.js) and overlay (overlay.js, overlay.html)
dev/send-sample.js  posts fake HC Webhook payloads
test/             node --test suite
```

Every push to `main` runs the tests and publishes the image.

## Licence

NumberFlow, bundled in `public/number-flow.js`, is MIT licensed.
