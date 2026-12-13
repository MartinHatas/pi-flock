# Telegram Mini App

A read-only dashboard of your lead sessions inside Telegram (TG-7 M1): the sessions, each one's goal, switches, children and Feed, and a child's questions, reviews, order and branch. It opens from the bot chat's **Flock** menu button and from the `📊 dashboard` button on each topic's pinned card. M2 adds actions, M3 diff, timeline and report views.

- [How it works](#how-it-works)
- [Setup](#setup)
- [Relay API v1](#relay-api-v1)
- [Snapshot v1](#snapshot-v1)
- [Security model](#security-model)
- [The app](#the-app)
- [Files](#files)

## How it works

Pi runs behind a filter that lets it call out over HTTPS but takes no inbound connections, so the phone can't reach it. Both meet at a small relay on the homelab, at `https://flock.hat.monster`. The relay also serves the app.

```mermaid
flowchart LR
    subgraph laptop["Laptop (outbound HTTPS only)"]
        lead["Lead Pi session<br/>/fl telegram on"]
    end
    subgraph homelab["Homelab (Docker, Traefik + Let's Encrypt)"]
        relay["flock relay :8080<br/>snapshots in memory<br/>serves the app"]
    end
    subgraph phone["Phone"]
        tg["Telegram"]
        app["Mini App (WebView)"]
    end
    bot["Bot API proxy<br/>tg.hat.monster"]

    lead -- "PUT/DELETE /api/v1/pi/sessions/:id<br/>Bearer secret" --> relay
    lead -- "setChatMenuButton, card button" --> bot --> tg
    tg -- "opens with initData" --> app
    app -- "GET /api/v1/app/…<br/>X-Telegram-Init-Data" --> relay
    relay -. "SSE: a snapshot changed" .-> app
```

1. While a lead publishes to its topic (`/fl telegram on`) and `flock.telegram.miniApp.url` is set, Pi builds a [Snapshot](#snapshot-v1) of the flock and `PUT`s it to the relay: at most one every 2 s, only when it changed (a change inside the wait goes at its end), plus a keepalive every 30 s so the relay keeps the session online. A keepalive builds the snapshot again: unchanged since the relay took it, the same body goes; changed (a failed push included), the new one goes, so the relay never gets a stale body after a failure. A quit `DELETE`s it; `off` and a reload just stop pushing.
2. The relay keeps the latest snapshot per session in memory. It never writes them to disk.
3. The app loads the session list and the open session, then listens to the relay's event stream and fetches what changed. Without the stream it polls every 3 s.

## Setup

### 1. The relay secret

```text
/fl telegram relay-secret
```

It makes 32 random bytes (hex), stores them in the macOS Keychain (service `pi-flock-relay`, replacing an earlier one) and shows only their sha256:

```text
Relay secret stored in the Keychain (pi-flock-relay); any earlier one is replaced.
Set this on the relay (a hash, not the secret), then restart it:
  FLOCK_RELAY_SECRET_SHA256=3b1f…
```

Without a Keychain, set `PI_FLOCK_RELAY_SECRET` in the environment pi starts in, and give the relay its hash: `printf %s "$PI_FLOCK_RELAY_SECRET" | shasum -a 256`. Pi reads the Keychain first, then the variable; never config.

### 2. Deploy the relay

See [`miniapp/README.md`](../miniapp/README.md): `miniapp/Dockerfile` and [`miniapp/compose.example.yml`](../miniapp/compose.example.yml) with Traefik labels for `flock.hat.monster`. It needs three variables:

| Variable | Value |
| --- | --- |
| `FLOCK_RELAY_SECRET_SHA256` | The hash from step 1 (64 hex characters). |
| `FLOCK_BOT_ID` | The bot's numeric id: the part of its token before the `:`. |
| `FLOCK_ALLOWED_USER_ID` | Your Telegram user id: `/fl telegram status` shows it (`paired yes · user <id>`). |

Optional: `PORT` (8080), `HOST` (`0.0.0.0`), `FLOCK_WEB_DIR` (the built app; `dist/web` beside the relay).

### 3. Point Pi at it

In pi-flock's [`config.json`](reference.md#config-file):

```json
{ "flock": { "telegram": { "baseUrl": "https://tg.hat.monster", "miniApp": { "url": "https://flock.hat.monster" } } } }
```

`https` only (`http` for `localhost`, `127.0.0.1` and `[::1]`), since the secret goes with every push; a trailing slash is dropped. Then `/reload` and `/fl telegram on` in a lead. The bot sets the paired chat's menu button to **Flock**, and the card gets `📊 dashboard`, which opens that session. `/fl telegram status` shows `mini app  flock.hat.monster · last push 3 s ago`, or the last error.

## Relay API v1

The base is the relay's origin. Every response carries the [security headers](#security-model). Any auth failure is `401` with an empty body.

### Pi → relay

`Authorization: Bearer <relay secret>`.

| Request | Body | Response |
| --- | --- | --- |
| `PUT /api/v1/pi/sessions/:sessionId` | A [Snapshot](#snapshot-v1) with the same `sessionId`, JSON, at most 256 KB. | `204`; `400` `{"error": "<why>"}` for bad JSON or a bad shape; `413` over 256 KB; `429` over 2 per second for the session. |
| `DELETE /api/v1/pi/sessions/:sessionId` | none | `204`, also when it wasn't there. |

`sessionId` matches `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`. A `PUT` with the same body as the stored one only keeps the session online.

### Mini App → relay

`X-Telegram-Init-Data: <Telegram.WebApp.initData>`. At most 10 requests per second per user, else `429`.

| Request | Response |
| --- | --- |
| `GET /api/v1/app/sessions` | `200` `[{ sessionId, title, updatedAt, online, needsYou, counts }]`, newest first. `online`: pushed within 90 s. `needsYou`: how many things wait on you. `counts`: `{ children, working, asking, reported, done, failed }`. |
| `GET /api/v1/app/sessions/:sessionId` | `200` the Snapshot; `404` `{"error": "not found"}`. |
| `GET /api/v1/app/events` | `200` `text/event-stream`. One `data:` line per change: `{ sessionId, updatedAt }` when a snapshot changed, `{ sessionId, updatedAt, online: false }` when it went offline, `{ sessionId, updatedAt, removed: true }` when deleted or expired. A comment every 25 s keeps proxies from closing it; the relay ends a stream after 30 min (the app reconnects). At most 4 streams per user. |

Polling `GET /api/v1/app/sessions` (and the open session) every 3 s works as well; the app does that while the stream is down. `EventSource` can't send the header, so the app reads the stream with `fetch`.

### Other

| Request | Response |
| --- | --- |
| `GET /`, `/index.html`, `/app.js`, `/app.css` | The app, with an `ETag` (`304` on `If-None-Match`). |
| `GET /healthz` | `200` `ok`. |
| anything else | `404`. |

Sessions offline for 24 h are dropped. M2 adds actions as new paths and new optional fields; nothing above changes.

## Snapshot v1

The TypeScript type is `Snapshot` in [`miniapp/shared/snapshot.ts`](../miniapp/shared/snapshot.ts), shared by Pi, the relay and the app.

```jsonc
{
  "v": 1,
  "sessionId": "0b7c…",                // Pi's session id
  "title": "TG-7 · pi-flock",           // the topic's title
  "cwd": "pi-flock",                    // basename only
  "updatedAt": 1797170000000,           // when Pi built it (ms), on a 15 s step
  "switches": { "flock": true, "autospawn": false, "autoclose": true, "review": "ask", "telegram": "on" },
  "goal": { "objective": "Ship v2", "status": "active", "checks": [{ "text": "tests pass", "accepted": true }] },
  "children": [{
    "name": "api", "profile": "repo",
    "state": "asking",                  // the panel's state (CHILD_STATES has its emoji and tone)
    "label": "asking · question 2 → YOU",
    "elapsedSec": 1265,                 // at updatedAt; the app ticks it
    "order": "wo-3", "branch": "feat/TG-7", "commit": "4f2a9c1",
    "questions": [{ "id": "q-2", "text": "Ship v1 or v2?", "toUser": true }],
    "reviews": [{ "id": "rv-1", "verdict": "BLOCK", "p0": 1, "p1": 2, "model": "openai/gpt-5" }]
  }],
  "feed": [{ "at": 1797169990000, "child": "api", "kind": "report", "text": "api reported partial on order 2 · feat/TG-7@4f2a9c1" }],
  "unread": 2,
  "needsYou": [{ "kind": "question", "child": "api", "text": "Ship v1 or v2?" }]
}
```

- `goal` is absent without a goal; `order`, `branch` and `commit` without one.
- `state`: `starting`, `active`, `working`, `waiting`, `idle`, `stalled`, `asking`, `approval`, `reported`, `leadReading`, `nextQueued`, `parked`, `reportedLocal`, `ready`, `unmerged`, `interrupted` or `failed`, as on the panel.
- A review's `verdict` is `OK`, `OK with notes`, `BLOCK` or `unknown` once done, else its state: `starting`, `running`, `failed`, `lost`.
- `feed`: the last 50 flock events, oldest first, each the Feed's own line (`kind` as in the Feed: `report`, `review`, `question`, `order`, …).
- `needsYou`: what waits on you, at most 20: a child's question to you, a child's launch approval in its pane, and the TUI's launch approvals (`approval`), review decisions (`review`) and the lead's own question (`lead`).
- What never goes: secrets, environment, file contents, report bodies (only the Feed's line), local paths. Every text is one plain line (no ANSI), redacted, then cut to 300 characters (so a cut never leaves half a credential), and the pusher redacts every string of the snapshot again as it serializes it (`pi-extension/telegram/snapshot-redact.ts`):
  - **Assignments:** `NAME=value`, `NAME: value`, `"name": "value"`, `--name value` where NAME contains KEY, TOKEN, SECRET, PASSWORD, PASSWD, PWD, AUTH, CREDENTIAL, PRIVATE, SESSION, COOKIE or BEARER (any case): the value becomes `‹redacted›`.
  - **Known shapes anywhere:** `sk-…`, Stripe `sk_/rk_/pk_live|test_…`, `ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`, `github_pat_`, `xox?-`, `AKIA…`/`ASIA…`, JWTs, PEM private key blocks, Telegram bot tokens, `Bearer …`, `scheme://user:pass@`, 64+ hex, and runs of 32+ base64-ish characters mixing upper case, lower case and digits. The known bot token and relay secret are cut out by value too.
  - **Paths:** `file://` URIs, Windows `C:\…`, and absolute or `~/` paths (`/Users/…`, `/home/…`, `/root/…`, `/private/…`, `/var/folders/…`) keep only their last segment, as `…/name`; URLs, `/fl` commands and `2/5` stay.
  - A report's `Branch/commit:` is redacted before it is parsed. `sessionId` is the one string left as it is (Pi's own id, the relay's key).
- A snapshot over 256 KB drops its oldest feed lines, then its last children.

## Security model

| Threat | Answer |
| --- | --- |
| Someone pushes fake sessions | Pi's `PUT`/`DELETE` need the bearer secret. The relay holds only its sha256 and compares sha256(bearer) to it with `timingSafeEqual`: both sides are 32 bytes whatever was sent, so the time says nothing. |
| Someone reads the dashboard | Every app request carries Telegram's `initData`, checked the third-party way ([Validating data for Third-Party Use](https://core.telegram.org/bots/webapps#validating-data-for-third-party-use)): the data-check-string is `<FLOCK_BOT_ID>:WebAppData`, a line feed, and every field but `hash` and `signature` as `key=value`, sorted by key, joined by line feeds; its Ed25519 `signature` (base64url) must verify with Telegram's production key, pinned in [`initdata.ts`](../miniapp/relay/initdata.ts). Then `auth_date` must be at most 24 h old, and `user.id` must be `FLOCK_ALLOWED_USER_ID`. The relay holds no bot token. Any failure: `401`, no detail. |
| A stolen secret or initData in logs | The relay logs method, path template, status and time only (`PUT /api/v1/pi/sessions/:sessionId 204 2ms`): no session id, header, query or body. Pi logs push failures to `telegram.log` redacted, and refuses to push while `NODE_DEBUG` logs fetch requests. |
| The secret goes elsewhere | `https` only (loopback aside), no redirects followed. |
| Script injection in the app | The app renders every text as a text node (no `innerHTML`). `Content-Security-Policy: default-src 'none'; script-src 'self' https://telegram.org; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' https://web.telegram.org` (Telegram Web shows Mini Apps in a frame; the `<style>` it may inject there is refused, which only costs cosmetics), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`. |
| Too much on the relay | 256 KB per snapshot, 2 `PUT`s per second per session, 10 app requests per second per user, 4 streams per user, offline sessions dropped after 24 h, nothing on disk. The container runs as `node`, read-only root filesystem, no capabilities. |
| What a snapshot could leak | See [Snapshot v1](#snapshot-v1): basename cwd, scrubbed one-line texts, no bodies. |

## The app

- **Sessions:** a card per lead: title, online dot, `🙋 n` when something needs you, the children by state (`🦆 2 ❓ 1 🏁 1`), last update. Needs-you first, then online, then newest.
- **Session:** title, cwd, online and last update; what needs you; the goal with its checks (tap to expand; they stay open through live updates) and a progress bar; the switches; tabs **Children** (state emoji, label, elapsed time ticking, question and review chips) and **Feed** (newest first, filter by child, unread badge).
- **Child:** state, label and elapsed time; order and `branch@commit`; its questions; its reviews with verdict colours and models; its recent events.
- Telegram: `ready()`, `expand()`, full screen on phones (Bot API 8.0+), the theme as CSS variables (light and dark, live), header and background colours, safe-area insets, the native **Back** button, a haptic warning when something new needs you.
- States: loading skeletons, empty lists, Pi offline (`💤 Pi is offline · last update 5 min ago`), relay unreachable (last data kept, retrying), a session that ended, and opened outside Telegram or with initData over 24 h old (`🔒 Open this from Telegram`). A dot at the top right says `live` (stream), `polling` or `offline`.

## Files

| File | Holds |
| --- | --- |
| `miniapp/shared/snapshot.ts` | `Snapshot` and the list/event types, `CHILD_STATES`, limits, `snapshotProblem` (the relay's shape check), `snapshotCounts`, `snapshotKey`. |
| `miniapp/relay/initdata.ts` | Third-party `initData` verification, the pinned key. |
| `miniapp/relay/server.ts` | The relay: routes, auth, store, limits, SSE, static files, headers, log. |
| `miniapp/relay/main.ts` | Its entry point (env). |
| `miniapp/web/` | The app: `index.html`, `app.css`, `app.ts` (DOM, data, Telegram), `model.ts` (the DOM-free view-model). |
| `miniapp/build.mjs` | esbuild: `dist/web/` and `dist/relay.mjs` (Node ≥ 20). `npm run build:miniapp`. |
| `pi-extension/subagents/miniapp-snapshot.ts` | Builds the Snapshot from the panel's rows, the goal and the event log, and scrubs it. |
| `pi-extension/telegram/snapshot-redact.ts` | `redactText` (credentials, local paths) and `redactSnapshot` (every string of a snapshot). |
| `pi-extension/telegram/miniapp.ts` | The pusher (throttle, keepalive, DELETE), the relay secret and `relay-secret`, the menu and card buttons. |

The relay has no dependencies beyond Node; esbuild (a dev dependency) only builds it.
