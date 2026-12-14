# flock relay and Mini App

The relay between pi-flock lead sessions and the Telegram Mini App, and the app it serves (TG-7). The design, API,
Snapshot and security model: [docs/miniapp.md](../docs/miniapp.md).

## Build and run

```sh
docker build -t flock-relay miniapp/                                   # from the repo root
docker buildx build --platform linux/arm64 -t flock-relay miniapp/     # for the ARM64 homelab from another machine
```

The image is `node:22-alpine`, runs as the non-root `node` user, writes nothing (a read-only root filesystem works),
and listens on `:8080` over plain HTTP: Traefik terminates TLS. `GET /healthz` answers `ok`.

| Variable | Required | Value |
| --- | --- | --- |
| `FLOCK_RELAY_SECRET_SHA256` | yes | sha256 (hex) of the relay secret: `/fl telegram relay-secret` in pi prints it. Not the secret. |
| `FLOCK_BOT_ID` | yes | The bot's numeric id (@flock27_bot): its token's part before the `:`. |
| `FLOCK_ALLOWED_USER_ID` | yes | The paired Telegram user id: `/fl telegram status` in pi shows it. |
| `PORT` | no | `8080`. |
| `HOST` | no | `0.0.0.0`. |
| `FLOCK_WEB_DIR` | no | The built app; `dist/web` beside the relay. |

A missing or malformed variable stops the relay at start with a message naming it (never its value).

## Upgrading to M2 (actions)

No new variables and no new storage: rebuild the image from the new tag and restart it. The new routes are
`POST /api/v1/app/sessions/:id/actions`, `GET /api/v1/app/sessions/:id/actions/:actionId`,
`GET /api/v1/pi/sessions/:id/actions?wait=<s>` (Pi's long poll, held up to 30 s: keep Traefik's response timeouts
above that, the defaults are) and `POST /api/v1/pi/sessions/:id/actions/:actionId/result`. Until the relay is upgraded,
a new pi keeps the app read-only (its action poll gets 404 and asks again, backing off to every 30 s).

## Upgrading to M3 (artifacts)

No new variables: rebuild and restart. New routes: `PUT /api/v1/pi/sessions/:id/artifacts/:artifactId` (Pi, up to 1 MB)
and `GET /api/v1/app/sessions/:id/artifacts/:artifactId` (the app). Artifacts live in memory, 10 min, 20 MB at most:
budget about 20 MB more memory for the container. Traefik's default body size is fine for 1 MB uploads.

## Compose and Traefik

[`compose.example.yml`](compose.example.yml) runs it at `https://flock.hat.monster` behind Traefik with Let's Encrypt.
Adjust the network (`traefik`), entrypoint (`websecure`) and certresolver (`letsencrypt`) to the homelab's names, put
the three variables in an `.env` beside it, then `docker compose up -d --build`. Check:

```sh
curl -s https://flock.hat.monster/healthz                      # ok
curl -s -o /dev/null -w '%{http_code}\n' https://flock.hat.monster/api/v1/app/sessions   # 401 (no initData)
```

No compress or buffering middleware on this router: it would hold back the event stream (`/api/v1/app/events`); the
app then falls back to polling every 3 s.

Then in pi: `flock.telegram.miniApp.url` = `https://flock.hat.monster` in config.json, `/reload`, `/fl telegram on`;
`/fl telegram status` shows the last push. The relay keeps snapshots in memory only: a restart forgets them until each
lead pushes again (within 30 s).

## Development

```sh
npm run build:miniapp          # dist/web/ and dist/relay.mjs
FLOCK_RELAY_SECRET_SHA256=… FLOCK_BOT_ID=… FLOCK_ALLOWED_USER_ID=… PORT=8080 node miniapp/relay/main.ts
node --test test/miniapp-*.test.ts
```

`node miniapp/relay/main.ts` runs the TypeScript directly (Node ≥ 22.18); the container runs the esbuild bundle (Node ≥ 20).
The app needs Telegram's `initData`, so it only shows data inside Telegram; outside it says to open it from there.
