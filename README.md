# HealthKit Webhook OBS

Shows your fitness rings and steps in OBS. An app on your phone ([HC Webhook](https://hcwebhook.com/) with Health Connect on Android, [Health Webhook](https://apps.apple.com/us/app/health-webhook/id6763619597) with HealthKit on iOS) sends the data to this self-hosted server, which has two Browser Source overlays: Fitness Rings and Steps.

You can turn on Twitch login so that several people can use one server, each with their own overlays and readings.

## Host it on a Raspberry Pi

You need a 64-bit Raspberry Pi OS with [Docker](https://docs.docker.com/engine/install/), and a domain on Cloudflare. The Cloudflare Tunnel gives the app an HTTPS address without opening ports on your router.

### 1. Create the Twitch app (optional)

**Without login, anyone who can open the site can see your health data and change your overlays.** You can turn it on later.

1. In the [Twitch developer console](https://dev.twitch.tv/console/apps), register an application. Your account needs two-factor authentication.
2. Set the OAuth Redirect URL to your address followed by `/auth/callback`, for example `https://health.example.com/auth/callback`.
3. Choose the **Confidential** client type if asked.
4. Copy the client ID, then create a client secret.

If you already run OBS Quick Show, you can add the redirect URL to its Twitch app instead.

### 2. Create the tunnel

1. In the [Cloudflare dashboard](https://dash.cloudflare.com/?to=/:account/tunnels), create a tunnel and choose Docker. Copy the long text after `--token` in the command it shows.
2. Add a published application route for your address, with the service URL `http://studio:8090`.

If the Pi already runs a tunnel, add the route there with the service URL `http://<pi-ip-address>:8091`. Then leave out `TUNNEL_TOKEN` and `--profile tunnel` below.

### 3. Start it

```bash
mkdir hcwebhook-obs && cd hcwebhook-obs
curl -fsSLO https://raw.githubusercontent.com/bluefroguk1/hcwebhook-obs/main/docker-compose.yml
curl -fsSL -o .env https://raw.githubusercontent.com/bluefroguk1/hcwebhook-obs/main/.env.example
nano .env
docker compose --profile tunnel up -d
```

| Setting in `.env` | What it does |
| --- | --- |
| `PUBLIC_URL` | The address people open. Needed for login |
| `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET` | From the Twitch developer console. Needed for login |
| `ALLOWED_USERS` | Twitch usernames allowed to log in, separated by commas. Needed for login |
| `TUNNEL_TOKEN` | From the Cloudflare dashboard. Needed for the tunnel |
| `TZ` | Decides when "today" starts, for everyone. Default: `Europe/London` |
| `STUDIO_PORT` | Port on your home network. Default: `8091` |
| `STUDIO_VERSION` | Image tag to run. Default: `latest` |

After changing `.env`, run the `up` command again.

### 4. Connect the phone and OBS

1. Open your address and copy the webhook address from **Settings**.
2. Add it as a webhook URL in the app, then run a sync. The status dot turns green.
3. Copy each overlay's URL into a Browser Source in OBS, with the width and height shown on the page.

### Turn on login later

Follow step 1 and fill in the login settings, with your own username first in `ALLOWED_USERS`. That account gets the existing overlays, readings and webhook address when it logs in. If the site was public, regenerate the webhook address and overlay URLs afterwards.

### Update

```bash
docker compose --profile tunnel pull
docker compose --profile tunnel up -d
```

Then refresh the Browser Sources in OBS. Your data is in the `studio_data` volume, so it survives updates.

If you're coming from an older version:

* Download the new `docker-compose.yml` too.
* Remove `STUDIO_PASSWORD` from `.env`. The app won't start while it is set.
* Your first rings overlay and first steps overlay keep their URLs, colours and labels. Other overlays stop working, and your old settings are saved as `config.json.old`.
* **Stored health data that the overlays don't use, such as sleep and weight, is permanently deleted.**

### If something goes wrong

`docker compose logs studio` shows why the app didn't start.

* **Twitch says the redirect doesn't match:** the redirect URL in the Twitch console must be exactly `PUBLIC_URL` followed by `/auth/callback`.
* **"That Twitch account isn't allowed":** add the username to `ALLOWED_USERS`.

## Privacy

* Anyone with an overlay's URL can see its data, because OBS cannot log in. **Regenerate URL** replaces it.
* Whoever runs the server can read everyone's stored readings. With a tunnel, the data also passes through Cloudflare.
* The server uses Twitch only to check who you are. It gets no access to your channel.
* Someone removed from `ALLOWED_USERS` can't log in, but their overlays and webhook address keep working.

## How it works

Overlays refresh every 15 seconds, including any changes you make on the settings page. New readings only arrive when the phone syncs. Android can sync every 15 minutes or longer, or at set times. iOS syncs from a Shortcuts automation you set up.

The server stores rings, steps, active calories and workouts, and ignores everything else the app sends. Only today's readings count:

* **iOS** sends the steps and calories added since its last sync, so the server adds them to the day's total. A sync covering several days replaces the totals.
* **Android** readings replace earlier ones for the same period. If periods overlap, the newest wins.
* **Rings** use the Apple Watch's totals and goals. Without a Watch, Move uses active calories (goal 500 kcal), Exercise uses workout time (30 minutes) and Stand counts hours with steps (12 hours). If you stop using a Watch, this starts about a week later, or as soon as you use **Delete readings**.

To correct today's total on iOS, open the web page and run this in the browser console, with the amount to add or subtract:

```js
await fetch('/api/adjust', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"kind":"steps","add":420}' })
```

To keep the webhook secret out of the address, post to `/hook` and send the secret in an `Authorization: Bearer <secret>`, `X-API-Key` or `X-Webhook-Token` header.

If a reading is missing, open an issue with what **Show last raw payload** shows in Settings, leaving out anything private.

## Develop

```bash
# run the server with a throwaway data folder and no login
DATA_DIR=./data PORT=8091 node server.js
# in another terminal, post fake readings (use the address shown in Settings)
node dev/send-sample.js http://localhost:8091/hook/<secret> 6400
# tests
node --test
# build and run the Docker image from this checkout
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

To test login, add `http://localhost:8091/auth/callback` as a redirect URL on your Twitch app, set `PUBLIC_URL=http://localhost:8091` in `.env`, and start the server with `node --env-file=.env server.js`.

Every push to `main` runs the tests and publishes the image.

## Licence

[NumberFlow](https://number-flow.barvian.me), bundled in `public/number-flow.js`, is MIT licensed.
