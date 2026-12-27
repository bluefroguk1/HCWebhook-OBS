# HC Webhook OBS

Shows your health data in OBS: fitness rings, steps, heart rate and more. Your phone sends the data with the [HC Webhook](https://hcwebhook.com/) app (Health Connect on Android, HealthKit on iOS), and this self-hosted server turns it into **OBS Browser Source** overlays.

* Log in with Twitch, limited to the usernames you allow. Each person gets their own overlays, readings and webhook address.
* Make as many overlays as you like, each with its own private URL.
* Edit content, layout and colours with a live preview.
* One Docker container, no database.

## Host it on a Raspberry Pi

You need a 64-bit Raspberry Pi OS with [Docker](https://docs.docker.com/engine/install/), and an HTTPS address for the app. These steps use a Cloudflare Tunnel, which needs a domain on Cloudflare but no open ports on your router.

### 1. Create the Twitch app

1. In the [Twitch developer console](https://dev.twitch.tv/console/apps), register an application. Your account needs two-factor authentication.
2. Set the OAuth Redirect URL to your address followed by `/auth/callback`, for example `https://health.example.com/auth/callback`.
3. Choose the **Confidential** client type if asked.
4. Note the client ID, then create a client secret.

You can also reuse your OBS Quick Show app: add this redirect URL to it.

### 2. Create the tunnel

1. In the [Cloudflare dashboard](https://dash.cloudflare.com/?to=/:account/tunnels), create a tunnel and choose Docker. Copy the token from the command it shows, which is the long text after `--token`.
2. Add a published application route for your address, with the service URL `http://studio:8090`.

If the Pi already runs a tunnel, add the route to that one instead, with the service URL `http://<pi-ip-address>:8091`. Then leave out `TUNNEL_TOKEN` and `--profile tunnel` below.

### 3. Start it

```bash
mkdir hcwebhook-obs && cd hcwebhook-obs
curl -fsSLO https://raw.githubusercontent.com/bluefroguk1/hcwebhook-obs/main/docker-compose.yml
curl -fsSL -o .env https://raw.githubusercontent.com/bluefroguk1/hcwebhook-obs/main/.env.example
nano .env
docker compose --profile tunnel up -d
```

### Update

```bash
docker compose --profile tunnel pull
docker compose --profile tunnel up -d
```

### Upgrading from a version without accounts

Twitch login replaces `STUDIO_PASSWORD`, and the app won't start until the new settings are filled in. In the same folder as before, download the new `docker-compose.yml` and add the settings from `.env.example` to your `.env`.

Existing overlay URLs and the webhook address keep working. The first name in `ALLOWED_USERS` gets the old overlays and readings when they log in, so put your own name first. If you chose a short `HOOK_TOKEN`, regenerate the address in Settings.

### Troubleshooting

```bash
docker compose logs studio
```

* **Twitch says the redirect doesn't match:** the redirect URL in the Twitch console must be exactly `PUBLIC_URL` followed by `/auth/callback`.
* **"That Twitch account isn't allowed":** add the username to `ALLOWED_USERS` in `.env`, then run the `up` command again.

## Connect the phone

1. Open your address, log in, then copy the webhook address from **Settings**.
2. In the HC Webhook app, add it as a webhook URL.
3. Run a sync in the app. The status dot turns green.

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

The app doesn't document its other types (HRV, weight, SpO2 and so on), so the server looks for a numeric field to use as the value. If something is missing, open an issue with what **Show last raw payload** shows in Settings, leaving out anything private.

### How totals are worked out

* Only readings from today (in `TZ`) count towards "today" figures.
* **iOS** sends the steps, distance, calories and flights added since its last sync, so these are added to the day's total. A sync covering several days is a full re-sync and replaces the totals.
* **Android** readings replace earlier ones for the same period. If periods overlap, the newest wins.
* An identical delivery sent twice counts once.
* **Rings** use the Apple Watch's own totals and goals. To set your own goals, untick **Use goals from Apple Watch**. Without Watch data, Move uses active calories, Exercise uses workout time and Stand counts hours with steps.
* **Sleep** counts on the day you wake up. On iOS, time awake is left out.

To correct today's total on iOS, open the web page while logged in and run this in the browser console, with the amount to add or subtract:

```js
await fetch('/api/adjust', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"kind":"steps","add":420}' })
```

## How often it updates

Overlays refresh every 15 seconds, but new data only arrives when the phone syncs. Android syncs at an interval of 15 minutes or longer, or at fixed times each day. iOS syncs from a Shortcuts automation you set up. "Latest" values more than 60 minutes old are dimmed.

## Configuration

| Name | Needed | What it does |
| --- | --- | --- |
| `PUBLIC_URL` | Yes | The address people open |
| `TWITCH_CLIENT_ID` | Yes | From the Twitch developer console |
| `TWITCH_CLIENT_SECRET` | Yes | From the Twitch developer console |
| `ALLOWED_USERS` | Yes | Twitch usernames allowed to log in, separated by commas |
| `TUNNEL_TOKEN` | Tunnel only | From the Cloudflare dashboard |
| `TZ` | No | Decides when "today" starts, for everyone. Default: `Europe/London` |
| `STUDIO_PORT` | No | Port on your home network. Default: `8091` |
| `STUDIO_VERSION` | No | Image tag to run. Default: `latest` |

Everything is stored in the `studio_data` volume, so it survives updates and restarts.

## Good to know

* Logging in only tells the app who you are. It gets no access to your channel, and it doesn't keep the Twitch token.
* Anyone with an overlay's URL can see the data in it, because OBS cannot log in. **Regenerate URL** replaces it.
* Whoever runs the server can read everyone's stored readings. With a tunnel, the data also passes through Cloudflare.
* Removing someone from `ALLOWED_USERS` stops them logging in. Their overlays and webhook address keep working.

## Develop

```bash
# run the server with a throwaway data folder
# add http://localhost:8091/auth/callback as a redirect URL on your Twitch app, and set PUBLIC_URL=http://localhost:8091 in .env
DATA_DIR=./data PORT=8091 node --env-file=.env server.js
# in another terminal, post fake readings (use the address shown in Settings)
node dev/send-sample.js http://localhost:8091/hook/<secret> 6400
# tests
node --test
# build and run the Docker image from this checkout
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

```
server.js         Twitch login, webhook receiver, readings store, today's totals, overlay endpoints
public/           login page, editor (admin.js) and overlay (overlay.js, overlay.html)
dev/send-sample.js  posts fake HC Webhook payloads
test/             node --test suite
```

Every push to `main` runs the tests and publishes the image.

## Licence

[NumberFlow](https://number-flow.barvian.me), bundled in `public/number-flow.js`, is MIT licensed.
