# Telegram

Control pi-flock lead sessions from Telegram: one topic per lead session in your private chat with the bot. This page is the agreed design for TG-1…TG-6 and the setup. TG-1 (Bot API client, token, pairing, status), TG-2 (the shared poller), TG-3 (topic lifecycle and pinned card), TG-4 (events out) and TG-5 (messages in) are built; the rest is the spec. The read-only dashboard Mini App (TG-7) has its own page: [miniapp.md](miniapp.md).

- [Quick setup](#quick-setup)
- [Setup](#setup)
- [Commands](#commands)
- [Design](#design)
- [Slices](#slices)

## Quick setup

Run **`/fl telegram setup`** in a lead's TUI. It checks every step below live, in order, and prints one line each: ✓ done, ✗ wrong (with the exact fix under it), ! worth a look, – skipped (an earlier step is missing). It is safe to run again and again. It changes nothing on its own: it offers its few writes (setting the bot's settings, pairing, making a relay secret, publishing this session) one by one, each behind the TUI's confirm. The token and the relay secret never appear in what it prints. `/fl telegram setup --json` prints the same result as JSON (`{ v: 1, steps: [{ n, id, title, state, detail, fix?, offer? }], summary }`), offering nothing.

| # | Step | ✓ when | On ✗ |
| --- | --- | --- | --- |
| 1 | Token | in the Keychain (`pi-flock-telegram`) or `PI_FLOCK_TELEGRAM_TOKEN` | the `security add-generic-password … -U -w` line |
| 2 | Base URL | `getMe` answers through `flock.telegram.baseUrl` (https) | the host and why; an HTML 403 (a network filter) suggests a proxy; a 5xx names the proxy |
| 3 | Bot settings | `getMe`: topics on, no groups | offers `setMySettings` |
| 4 | Pairing | `pairing.json` | offers `/fl telegram pair` |
| 5 | Poller | the lock's holder runs this code's proto | names the session and its dir to `/reload` |
| 6 | Mini App URL | `flock.telegram.miniApp.url` (https) and its `/healthz` 200 | where to set it (or that `config.json` is missing), or what answered |
| 7 | Relay secret | in the Keychain (`pi-flock-relay`) or `PI_FLOCK_RELAY_SECRET` | offers `/fl telegram relay-secret` |
| 8 | Relay auth | a read with the real bearer: an empty actions poll (`GET …/sessions/setup-check-<hex>/actions?wait=0`) answers 200; nothing is published | a 401: the relay's `FLOCK_RELAY_SECRET_SHA256` to set (this Pi's hash) |
| 9 | Publishing | this lead's topic is on | offers `/fl telegram on` |
| 10 | Other leads | no open route of a lead on older code, one whose process is gone, or one too old to say whether it publishes | lists each with its dir: `/reload` it |

### Troubleshooting

Every failure met while setting this up, and the step that catches it:

| Seen | Step | Fix |
| --- | --- | --- |
| No Mini App, no proxy: `config.json` missing (the example is read instead) | 6 (and 2) | Create `config.json` in the pi-flock checkout with `flock.telegram.baseUrl` and `flock.telegram.miniApp.url`, then `/reload`. |
| `api.telegram.org answered HTTP 403 (not a Bot API reply)`: a network filter (Cato) blocks Telegram | 2 | Point `flock.telegram.baseUrl` at your proxy ([3. The base URL](#3-the-base-url-optional)). |
| The proxy answers 502 (IPv6 or TLS between it and its upstream) | 2 (Telegram's proxy), 6 (the relay's) | Fix the proxy's upstream (force IPv4, check its TLS); its logs say which. |
| An old poller holds the lock (a lead started before an update) | 5 | `/reload` the lead it names. |
| The app is read-only after a relay redeploy: the leads run older pi-flock code | 10 (and the app's Health › Fix this) | Update pi-flock, then `/reload` each lead it lists. |
| `git pull` of the relay fails on the homelab: a root-owned `.git` | (the deploy, before 6) | `sudo chown -R "$USER" <relay checkout>`, then pull and redeploy. |
| GitHub push protection blocks a push: a test fixture looked like a secret | (development) | Build fixture secrets from parts (`test/fake-secrets.ts`); `test/push-protection.test.ts` guards it. |
| `Telegram paused by flood control until HH:MM`: Telegram answered 429 and every lead waits it out ([flood control](#flood-control-tg-8)) | 2 (and `/fl telegram status`) | Wait. Any call before then can make Telegram's ban longer. After updating pi-flock, `/reload` every lead: code from before TG-8 ignores the gate and keeps calling. |

The Mini App's **Settings › Health** gives each failing check a **Fix this** with the step to look at ([miniapp.md](miniapp.md#setup-in-one-place-ma-18)).

## Setup

### 1. A bot with topics in private chats

Create a bot with [@BotFather](https://t.me/BotFather), then let it open topics in its private chats, keep users from creating topics, and stay out of groups (`setMySettings`, Bot API 10.5). Store the token first (step 2), then:

```sh
# The URL holds the token: curl reads it from stdin (-K -), so it stays out of `ps` and your shell history.
TOKEN=$(security find-generic-password -s pi-flock-telegram -w)
curl -s -K - -H 'content-type: application/json' \
  -d '{"has_topics_enabled":true,"has_topic_sidebar":true,"allows_users_to_create_topics":false,"can_join_groups":false}' \
  <<<"url = \"https://api.telegram.org/bot$TOKEN/setMySettings\""
unset TOKEN
```

### 2. The token

pi-flock reads the token at runtime, first from the macOS Keychain, then from the environment. It is never read from `config.json`, never saved by pi-flock, and never shown: errors and status lines replace it with `<token>`.

```sh
# Prompts for the token, so it stays out of your shell history. -U updates an existing entry.
security add-generic-password -a "$USER" -s pi-flock-telegram -U -w
```

Or set `PI_FLOCK_TELEGRAM_TOKEN` in the environment pi starts in. A token found once is kept in memory until pi exits; with none, `/fl telegram status` says how to store one.

### 3. The base URL (optional)

The Bot API is reached at `https://api.telegram.org` by default. To go through a proxy that forwards `/bot<TOKEN>/<method>` unchanged, set `flock.telegram.baseUrl` in pi-flock's [`config.json`](reference.md#config-file):

```json
{ "status": { "enabled": true }, "flock": { "telegram": { "baseUrl": "https://tg.example.net" } } }
```

It must be an `https` URL, since the token is part of every request path; plain `http` is accepted only for `localhost`, `127.0.0.1` and `[::1]`. A trailing slash is dropped. It is one setting per machine, not saved in sessions. A proxy that only forwards outgoing calls rules out webhooks, so pi-flock always long-polls `getUpdates`.

### 4. Pair

`/fl telegram pair` shows a one-time code: `send /pair k3xq7m2p to @your_bot in a private chat within 10 min`. Send exactly that to the bot. The bot replies `paired with pi-flock ✓`, the TUI says `Paired with Telegram user 123 (@you)`, and from then on only that user, in that private chat, reaches flock.

## Commands

| Command | Use |
| --- | --- |
| `/fl telegram` or `/fl telegram status` | Base URL host, token source (`keychain`, `env` or `none`; never the token), the bot's username (`getMe`), paired `yes · user <id> (@name)` or `no`, and the poller: `this session`, `session <id> (pid <n>)` or `none`, with `last poll <n> s ago`; in a lead session also `topic: <title> (#<thread>) on|off`. |
| `/fl telegram pair` | A one-time code (8 characters, 10 minutes, one use) to send as `/pair <code>`. The shared poller reads it (this session starts one when none runs); a second `pair` stops the first (and waits for it) before it shows a new code. A stopped attempt writes nothing and says nothing more. |
| `/fl telegram on` | Lead sessions, once paired: publish this session to its own topic (`<goal ticket> · <cwd basename>`, or the basename), created on first use, reused (reopened if closed) after that, with a pinned status card. Saved in the session, so a resume or `/reload` re-attaches. Again while on: nothing. |
| `/fl telegram off` | Stop publishing; the topic and its mapping stay, the card says `⏸ publishing off` once. Saved too. |
| `/fl telegram setup` | MA-18: every setup step checked live, the fix for each one that fails, the few writes offered behind a confirm ([Quick setup](#quick-setup)); `--json` for machines. |
| `/fl telegram notify` | MA-12: this session's [notification settings](#notifications-ma-12): ring, silent, asked (the lead's reply) or off per kind, and quiet hours (changed in the Mini App). |
| `/fl telegram revoke` | Forget the paired user (deletes `pairing.json`), stop a running pair and this session's poller; the others stop on their next round. |
| `/fl telegram relay-secret` | TG-7: a new [Mini App](miniapp.md#setup) relay secret in the Keychain (`pi-flock-relay`); shows only its sha256 for the relay's `FLOCK_RELAY_SECRET_SHA256`. `status` then also shows `mini app  <host> · last push <n> s ago` once `flock.telegram.miniApp.url` is set. |

Until you pair, nothing Telegram runs: no poller, no Keychain read. Once paired, every lead session started afterwards joins the [shared poller](#polling-implementation-tg-2); a session publishes to Telegram only after `/fl telegram on`.

## Design

### 1. Chat layout

One topic per lead session in your private chat with the bot (`createForumTopic` in a private chat). A supergroup with topics may come later as an option; only the chat ID would change.

### 2. Polling

Only one process may call `getUpdates` per token; a second gets `409 Conflict`.

- The first running lead session takes `~/.pi/flock/telegram/poller.lock` (pid plus heartbeat) and polls.
- It routes each update by `message_thread_id` into that session's inbox file.
- When it exits, another session takes over. Telegram keeps updates for 24 h.
- Any session sends messages itself.

See [Polling implementation](#polling-implementation-tg-2) for the lock rules, files and failure handling.

### 3. Lifecycle

Opt-in per session with `/fl telegram on`.

- The topic is created on first use and named `<goal ticket> · <cwd basename>`.
- Its thread ID is saved in the session's flock state; resuming reuses the topic, quietly (TG-10: the topic's name and card show it).
- When the session ends, the pinned card's last edit carries a summary, and the topic is closed.
- `off` stops publishing and keeps the topic. Writing in a closed topic gets the reply `session not running`.

### 4. What gets sent

TG-10: quiet by default. A message arrives only when it needs you, or when it answers something you asked from Telegram or the Mini App. Everything else is there when you look: the pinned card, the Mini App, and `/status`, `/children`, `/goal` in the chat.

- A pinned status card per topic, edited at most once a minute (TG-8). Edits never notify.
- Messages that ring: child questions to you, the lead's own questions, launch approvals, review-gate decisions and budget warnings.
- The lead's reply at the end of a turn, ringing, only for a turn your own remote input started or steered: a text in the topic, or a Mini App message, steer or launch request. A turn started in the TUI, or by a child's report or order, sends nothing ([turn origin](#turn-origin-tg-10)).
- Answers to what you asked in the chat: command answers, ⓘ details, 🧾 diffs (silent).
- Off by default: the one-liners for flock events (reports, verdicts, merges, launches, closes). They can be switched on per session.
- Never sent as a message: `↩ resumed` after a resume, the summary at a quit (the card's last edit carries it), and `⏸ N not sent` unless one of those messages would have rung.
- MA-12: every kind is [changeable](#notifications-ma-12) per session (ring, silent, asked, off; quiet hours).
- Not sent: tool calls, streaming, thinking. Anything over 4096 characters goes as an `.md` file.

### 5. What you can do from the chat

The same as in the terminal.

- Free text steers the lead, or queues a follow-up while it is busy. A reply to a child's message goes to that child.
- Buttons answer questions, the review gate and approvals.
- Commands: `/status`, `/stop`, `/children`, `/goal`.

### 6. Security

- Pairing: `/fl telegram pair` shows a one-time code in the TUI; `/pair <code>` to the bot saves your user ID as the only one allowed (`{ userId, chatId, username?, pairedAt }` in `~/.pi/flock/telegram/pairing.json`, file `0600`, directory `0700`).
- An update is allowed only from a private chat whose `chat.id` is the paired chat and whose `from.id` is the paired user (`isAllowed` in `pi-extension/telegram/pairing.ts`). Anything else is dropped and logged without a reply. During pairing, wrong codes and other chats are ignored the same way.
- Token: Keychain first, then `PI_FLOCK_TELEGRAM_TOKEN`; never in config. Every error and log line passes through redaction, because the request URL holds the token. The client also refuses a non-`https` base (loopback aside), never follows a redirect, and refuses to call while `NODE_DEBUG` includes `undici` or `fetch` (Node would log the raw URL).
- `/fl telegram revoke` clears the paired ID.

### 7. Phone and terminal at once

Both stay live and the first answer wins. The other side updates itself (`answered in Telegram` / `✓ answered in TUI: …`, buttons removed), and a late button press gets an `already answered` popup. Lead approval dialogs also go to Telegram as buttons.

### 8. v1 extras

- Reactions on your messages: 👀 received, 👍 delivered.
- The topic name shows the state (🙋/🦆/🏁), see [Extras (TG-6)](#extras-tg-6).
- A details button that expands and collapses a message.
- Diffs and long reports as files.
- A Mini App with a relay next to the proxy: [miniapp.md](miniapp.md) (TG-7). Dismissed: voice notes.

### 9. Packaging

A module `pi-extension/telegram/` inside pi-flock, behind a narrow interface to flock (`runTelegram` behind `/fl telegram`). It stays off until paired. Tests run against a local fake Bot API (`test/telegram-fake.ts`).

| File | Holds |
| --- | --- |
| `client.ts` | `createBotClient({ baseUrl, token, dir })`: `call(method, params)`, JSON over `fetch`, `ok: false` → `TelegramError`, a 429 waits `retry_after` only up to 5 s (an abort stops the wait) and sets the flood gate in `dir`, no call while it holds, a timeout per call, https only (loopback aside), no redirects, no calls under `NODE_DEBUG=undici`/`fetch`; `redact()`. |
| `token.ts` | Keychain (`security find-generic-password -s pi-flock-telegram -w`, no shell), then the env var; cached in memory. |
| `pairing.ts` | Pair codes, `waitForPair`, `pairing.json`, `isAllowed`. |
| `command.ts` | `/fl telegram status\|pair\|revoke`; `startTelegram`/`stopTelegram` for the session hooks. |
| `poller.ts` | The shared poller: lock, heartbeat, takeover, `getUpdates`, routing, pairing, 409 and network backoff. |
| `inbox.ts` | The topic routes (`registerTopic`, `closeTopic`, `readTopics`), the session inboxes and `readInbox`. |
| `files.ts` | 0600 files in 0700 directories, written through a temp file and a rename. |
| `flood.ts` | TG-8: the shared flood gate `flood.json` (`readFlood`, `noteFlood`), its one warning per gate. |
| `pace.ts` | TG-9: the chat-wide pacer `pace.json` (`reserveSlot`, `isPacedMethod`, `isPaced`). |

## Polling implementation (TG-2)

Every file lives in `~/.pi/flock/telegram/` (beside Pi's agent directory, so it moves with `PI_CODING_AGENT_DIR`): directories `0700`, files `0600`.

| File | Holds |
| --- | --- |
| `pairing.json` | `{ userId, chatId, username?, pairedAt }`. |
| `pair-pending.json` | `{ codeHash, expiresAt }` while `/fl telegram pair` waits: the code's sha256, never the code. |
| `poller.lock` | `{ pid, sessionId, heartbeatAt, generation, instance, lastPollAt?, pollDeadline?, released?, proto, version }`: who polls, at which generation, until when its open poll may run, and its code version (TG-2c). |
| `commit.lock` | Held for a few milliseconds around every change to `poller.lock`, every poll start and every batch commit. |
| `offset.json` | `{ offset, epoch, lastUpdateAt }`: the next update_id to ask for, the current update_id sequence and when the last update came (TG-2b). |
| `topics/<threadId>.json` | One route each: `{ sessionId, cwd, title, state: "open" \| "closed", chatId, publishing, pid, generalInput, attachment }` (`publishing` false after `off`, and after a session switch or reload stops reading it, the route staying open; `generalInput`: its consumer takes messages from General; `attachment`: which attachment wrote it, so a late detach of an earlier one changes nothing; TG-2c, rv-42); TG-3 writes them (`registerTopic`, `closeTopic`), each whole in one rename, so two leads starting together never lose a route (rv-35). Registration and closing take the commit lock, and a route naming its chat is written only while that chat is still the paired one (TG-2b); a close names the route's chat and session and leaves any other route alone (TG-5b: a stale lead quitting after a re-pair can't close the new chat's route with the same id). A route of another chat is no route; an older `topics.json` is still read, a route file wins over it. |
| `inbox/<sessionId>.jsonl` | One update per line for that session; `inbox/_unrouted.jsonl` for the rest. |
| `inbox/<sessionId>.cursor` | How far `readInbox(sessionId)` has read (bytes). |
| `telegram.log` | Errors, the one 409 line, pairs and dropped updates (kind, `from.id`, chat type; never text). |

**Who polls.** Lead sessions only, never child panes, and only while paired or while a pair is pending. A session paired after other leads started: those join at their next start (or `/reload`).

**The lock.**

- Every change to `poller.lock` happens under `commit.lock` (exclusive create; a holder dead for 5 s is broken), after reading `poller.lock` again from disk.
- Taking it: free when missing, `released`, without a heartbeat for 20 s, or when its pid is dead. The taker writes itself in with `generation` one higher, so takers can't race: the second one finds a fresh lock.
- The owner heartbeats every 5 s, on its own generation only; the other sessions check every 5 s.
- Fencing: a poll starts only after recording `pollDeadline` (start + 25 s timeout + 5 s; the client gives up by then) on the owner's own generation, and a batch is committed (inbox appends, pairing, `offset.json`) only while the lock on disk still holds that generation. A displaced owner can neither poll again nor commit; its batch is dropped and read again by the new owner.
- A taker of a stale lock waits until the previous owner's `pollDeadline` before its first `getUpdates`, so a frozen owner's open poll has ended. The deadline stays on the lock until the taker polls itself, also through its release, so a third poller taking over from a taker that never polled waits for it too.
- A `409` to a poller whose generation is no longer on disk means it lost the lock (Telegram ends the older of two polls): it stops, with no notice.
- On shutdown the owner aborts its poll, waits for it to end, and marks the lock `released` (keeping the generation, dropping `pollDeadline`): another session takes it within 5 s, without waiting.
- Remaining assumption: a request leaves the process within 5 s of recording its deadline. A lead frozen exactly in between can overlap its successor once; Telegram then ends the older poll with 409.

**Polling.** `getUpdates` with `timeout: 25` and `allowed_updates: ["message", "edited_message", "callback_query", "message_reaction"]`. Each batch goes to the inboxes first, then `offset.json`; a takeover resumes from `offset.json`. Delivery is at least once: a batch read again after a crash is skipped by update_id in each inbox. An append cut short leaves a partial last line; the next append cuts it off before it writes. A poll that comes back empty in under 1 s (a proxy that doesn't long-poll) is followed by a pause up to 1 s.

**Code versions (TG-2c).** A lead started before an update keeps its old poller code until `/reload`, and old code routes by old rules (before TG-4b, only `topics.json`: every press in a newer session's topic went to `_unrouted`). So the lock records the holder's `proto`, an integer bumped whenever routing, inbox or offset semantics change (now 5; a lock without one is 0), and the package `version`. A lead whose proto is higher than a live holder's takes the lock at once, as from a stale one: the next generation, and no getUpdates before the old holder's recorded `pollDeadline`, so polls never overlap; the old holder's next fenced step finds the lock gone. A lead that finds a live holder with a higher proto, or loses the lock to one, stops polling for good and says once: "Telegram: a newer pi-flock took over polling; /reload this session to update". A lower proto never takes a live higher one's lock (a released or stale one is free, as always). A holder from before TG-2c can't show that notice, and may poll again with its old routing once the newer holder exits: the lead taking over from an older holder says so instead, once per holder session, naming its session and cwd: "Telegram: took over polling from an older pi-flock (session …, …); /reload that session, or it may poll with old routing again after this one exits". `/fl telegram status` shows the holder's proto and version, warns when they differ from this session's, and counts the updates filed as unrouted since this session attached.

**Unrouted after the fact (TG-2c).** Routing reads the route files and the older `topics.json`. When a session attaches, it takes the updates for its topic (and chat) out of `inbox/_unrouted.jsonl` (an older poller that didn't know the route filed them there) and lists them with what waited in its inbox: listed, never run.

**Outside a topic (TG-2c).** A message the paired user writes in the bot's chat outside any topic (General, no `message_thread_id`): with exactly one session publishing (an open route in this chat, not off and still read, its pid alive; a route from before counts), it goes to that session as live input if its route takes messages from General (`generalInput`; an older pi-flock's consumer would drop it: General then gets that topic's link and a request to write there, and the message is filed unrouted), stamped `flock_thread` with its topic, under the same attach cutoff, and General gets "→ sent to <title>". With several, General gets their topics' links (`t.me/<bot>/<thread>`) and a request to write in one; with none, "no session is publishing". Either way it is filed unrouted and nothing runs. Button presses always have a topic.

**A week without updates (TG-2b).** Telegram may then start update ids again, lower and at random. After 6 days without an update the poller drops its offset, starts a new `epoch` (saved before it polls, so a takeover continues in it) and takes what comes as the new sequence. Each update filed in an inbox carries its epoch (`flock_epoch`, absent: 0); de-duplication and the attach cutoff compare (epoch, update_id), never update_id alone, so a lower id after the reset is delivered once, and an update from before the reset is never run again: within an epoch ids only grow, and a message's `date` still marks what was sent before the attach.

**Errors.** 409 Conflict (another program polls the bot): one log line and one TUI notice, then a retry every 30 s with the lock kept. Other failures: back off 1 s, 2 s, 4 s … up to 60 s. Every error is redacted.

**Filter and routing.**

- `/pair <code>` in a private chat while a pair is pending is the poller's: the right code writes `pairing.json`, then takes `pair-pending.json` in one rename, and replies `paired with pi-flock ✓` only if that rename got its own pending pair. If a revoke or a newer pair got there first, the pairing is rolled back (a newer pair keeps the pairing from before) and nothing is sent. A wrong code is dropped and logged.
- Anything else must pass `isAllowed` (paired user, paired private chat); the rest is dropped without a reply.
- An allowed update in a topic (`message_thread_id`; a button press: its message's) mapped to an open session goes to `inbox/<sessionId>.jsonl`. Without a topic, in an unknown or a closed one, it goes to `inbox/_unrouted.jsonl`; a closed topic also gets `session not running`, at most once per topic per 10 minutes (per poller). Reactions carry no topic: unrouted.
- `readInbox(sessionId)` returns the complete lines written since its cursor and moves the cursor. It never throws on a bad line: it skips it, moves past it and logs that it did (without the line).

## Topic implementation (TG-3)

- **State.** A `flock-telegram` session entry `{ v: 1, session, threadId, enabled, cardId?, title }`, latest wins; read back only by the session that wrote it, so a fork starts without a topic. Never sent to the model.
- **On.** `createForumTopic` in the paired chat with `icon_color` picked from the six allowed colours by a hash of the cwd; then `registerTopic` (open), the entry, and the card. A saved topic is reused instead: `reopenForumTopic` when `topics.json` has it closed (TG-10: no `↩ resumed` message, after a resume or a `/reload` alike; the card's edit finds out if the topic is gone). If Telegram no longer has the topic, a new one is made and the old mapping is closed. Two `on` calls at once share one start.
- **Session start.** A saved, enabled topic is re-attached the same way. A saved topic that is off stays off.
- **Session end.** Pi's `session_shutdown` says why: only `quit` (Ctrl+C, Ctrl+D, `/quit`, SIGTERM, SIGHUP) closes the topic: what is queued, `closeForumTopic`, then the card's final state (`■ session ended` and, TG-10, the summary `🏁 N children closed · N open · N unread · goal …` packed to the card's width, instead of a message) and the plain title (rv-72: the close beats the cosmetics; see [chat pacing](#chat-pacing-tg-9)). `topics.json` is marked closed first, before any Telegram call, so a quit that runs out of time still gets later messages in that topic the "session not running" reply. `reload`, `new`, `resume` and `fork` leave it open. A quit waits at most 8 s for this. In the bot's private chat (a positive chat id; only a supergroup forum's topics can be closed or reopened) no `closeForumTopic` or `reopenForumTopic` is sent (wo-3): the topic is closed in `topics.json` only and simply reused on the next `on`, and a 400 "not a supergroup forum" from either is taken as not modified.
- **Card.** One message per topic, sent with `disable_notification` and pinned with `disable_notification`; its `message_id` is in the entry. Text: the flock panel at 40 columns, plain (emoji glyphs when they're on), then `goal <status> · n/m checks · N unread` (or `no goal · …`), each line cut to 40 columns, HTML-escaped inside `<pre>` (`parse_mode: HTML`). The card is still: no spinner or pulse, and its clock is cut to the minute, so a working flock changes it at most once a minute plus real changes (states, snippets, goal), not on every tick. Checked every 60 s and edited only when the text changed, at most once per 60 s (TG-8: every lead shares one chat); a change inside the wait lands at its end. `message is not modified` is ignored; a deleted card is sent and pinned again.
- **Errors.** Bot API errors never reach the session: each is logged (redacted) in `telegram.log` and shown at most once a minute. A failed `on` says why.
- **Per chat (rv-35).** Telegram's thread and message ids are per chat: the saved topic records its `chatId`, and one saved for another chat (a re-pair since), or without one (from before), is never reopened, written to or edited; `on` makes a new topic in the current chat. Outbox entries record their `chat` likewise, and an entry of another chat is never edited, answered or taken for sent.
- **Pin.** The card is saved `pinned: false` before it is pinned; a pin that failed is tried again by a later refresh (at most once per 60 s), without sending the card again.
- **Revoke** stops publishing; the saved topic stays for the next pairing.
- **Bound to its pairing (rv-33).** A topic session is made under the pairing of that moment (`userId`, `chatId`), and its client checks `pairing.json` before every Bot API call, a 429 retry included (a stat per call, the file re-read only when it changed). Revoked or re-paired from any lead's pane, every other lead's topic stops at its next call (or when its switch is next drawn): the call is dropped, its queue goes, its switch turns off (hidden without a pairing), and it says `Telegram pairing changed: publishing stopped` once. It never resumes in the old chat; `/fl telegram on` after a new pairing starts over. The poller reads `pairing.json` afresh for every batch, so `isAllowed` always uses the current pairing.

## The telegram switch (TG-3b)

The lead's switches carry this session's Telegram state after autoclose, in the panel header, the one-line panel, the dashboard's top edge and Home, and the Settings tab:

```
╭ 🦆 ● flock · 1 working · 1 asking ──── ○ autospawn | ● autoclose | ● telegram | review ask ×1 ╮
```

| Switch | Meaning |
| --- | --- |
| green `● telegram` | This session publishes to its topic. |
| dim `○ telegram` | Paired (or a token is known) but not publishing: never `on`, or `off`. |
| red `● telegram` | Publishing, and the last Telegram call failed: the card or the topic, or the poller (409, network). The next success clears it. |
| no switch | No pairing and no token known; child panes. |

- A token counts as known when this process found one already (a `/fl telegram` command) or `PI_FLOCK_TELEGRAM_TOKEN` is set; the switch never runs the Keychain.
- The Settings row toggles through `/fl telegram on|off`; unpaired, `on` explains `/fl telegram pair`.
- It is read with the panel's state (once per slow tick and on changes), not on every frame, and drops with the other switches when the line is short.
- `/fl telegram status.` (a trailing `.`, `,` or `!`) is `status`; so is any `/fl` action word with one.
- A reply that isn't the Bot API (a filter's page, a wrong host) names the host and the setting: `Telegram getMe: api.telegram.org answered HTTP 403 (not a Bot API reply): is flock.telegram.baseUrl set to your proxy? (config.json)`.

## Events out (TG-4)

While a session publishes (`/fl telegram on`), flock sends its topic:

| What | Notification | Text | Buttons |
| --- | --- | --- | --- |
| A child's question to you (in its pane, or routed through the lead) | rings | `❓ api: Ship v1 or v2?` | one per choice (at most 8, labels cut to 40 characters), then `✍ reply` |
| The lead's own question (`ask_user_question`) | rings | `❓ lead: Which DB?` and its details (cut to 800 characters) | one per choice, then `✍ reply` (several picks show as plain buttons for now) |
| A launch approval waiting in the TUI | rings | `🛂 Launch api (repo)?`, its details, `Work order: <first line>` | `✅ yes` `❌ no` |
| A review-gate decision waiting in the TUI (`ask`) | rings | `🙋 Review api · order 3?` and the summary lines | `🦉 review` `⏭ skip` `👔 lead decides` |
| The lead's reply at the end of a run (once it has settled: a retry's earlier text doesn't go), TG-10: only when the run took in your Telegram text or Mini App message | rings | the Markdown as Telegram HTML (bold, italic, code, pre, http(s) links, headings as bold; the rest escaped); plain text if Telegram refuses it | none |
| Every other flock event (reports, verdicts, closes, failures, goal and gate notes…) | TG-10: off by default (silent when on) | the Feed's line and quip, plain: `api ✓ reported done on order 3 · feat/x@abc1234` | none |

- **MA-3, `📲 Open in app`:** with `flock.telegram.miniApp.url` set (https), every ringing message (a child's or the lead's question, a launch approval, a review decision, the lead's reply) gets one more row, a `web_app` button that opens the Mini App at what it is about (`?session=<id>&focus=<ref>`; a reply `focus=lead`; a review decision with its held report known adds `&view=report&child=<c>&eventAt=<t>`), and so does a report line (`focus=report:<child>:<eventAt>`). The other buttons stay as they were; settling the message drops it with the rest of the keyboard. `web_app` inline buttons work in the private chat with the bot, topics included (the pinned card's `📊 dashboard` is one), so no `t.me/…?startapp=` link is used. See [docs/miniapp.md](miniapp.md#open-in-app-ma-3).
- Not sent: tool calls, streaming, thinking; flock's own confirm dialogs you opened in the TUI; the question-to-you and answer events (the question rings, and its message is edited when it is settled).
- Text over 4096 characters goes as `reply.md` (`sendDocument`), its first line as the caption (at most 1024).
- **Settled in the TUI** (or cancelled, timed out, closed), publishing or off: the message is edited to its text plus `✓ answered in TUI: v2`, `✗ cancelled in TUI`, `✓ answered by the lead: …`, `✓ approved in TUI`, `✗ declined in TUI`, `✓ review chosen in TUI`, `✓ skipped in TUI`, `✓ left to the lead in TUI` or `✗ no longer waiting`, without its keyboard. Not sent yet: it never goes. A child question settled before its answer was recorded is edited `✓ no longer open` first, then again with the answer once it is.
- **Queue:** one per topic, sends in order at least 3 s apart (TG-8; a 429 of at most 5 s is waited out by the client, a longer one is the [flood gate](#flood-control-tg-8)); each send also waits for its slot in the whole chat ([chat pacing](#chat-pacing-tg-9)); at most 100 waiting. When full the oldest silent items go first; ringing items and edits never do; drops are logged. Off clears it; a reload drops it; a quit sends what is left in its part of the 8 s quit window. What off, a reload or a quit drops is counted and said later (rv-72), except what comes again by itself (an open child question, a budget warning, owed edits); TG-10: said only when one of them would have rung (see [flood control](#flood-control-tg-8)). Errors are logged redacted, turn the switch red, and never reach the session.

### Notifications (MA-12)

What the table above rings is the default; each session can change it from the Mini App ([Settings › Notifications](miniapp.md#notification-settings-ma-12)), stored on Pi as the session entry `flock-notify` `{ v: 2, session, kinds, quiet }` (that session's latest across all its branches; a fork starts from the defaults) and read by the publisher at every send (settings it can't read are the defaults, never a failed send):

| Kind | Messages | Default (TG-10) | Modes |
| --- | --- | --- | --- |
| `child-question` | a child's question to you | ring | ring, silent, off |
| `lead-question` | the lead's own question | ring | ring, silent, off |
| `approval` | a launch approval | ring | ring, silent (never off) |
| `gate` | a review-gate decision | ring | ring, silent (never off) |
| `budget` | MA-14: a budget warning (80 % and 100 % of a daily or weekly limit, once each per period) | ring | ring, silent (never off) |
| `lead-reply` | the lead's reply at the end of a turn (and its `reply.md`) | asked | ring, silent, asked, off |
| `events` | every other flock event line | off | ring, silent, off |

- **ring:** `disable_notification: false`; **silent:** `true`; **off:** not sent at all (the Mini App still shows it); **asked** (TG-10, `lead-reply` only): rings for a turn you asked for from Telegram or the Mini App, and isn't sent otherwise. The mode is read when a message goes: one queued as ring goes silent if it changed meanwhile, and one turned off meanwhile doesn't go (a child question goes later if its kind is turned back on while it is open).
- **Quiet hours** `{ start, end, tz }` (`HH:MM`, IANA zone): inside them a ring goes silent (an asked reply too). The zone's wall clock decides (DST included); a window may cross midnight; `end` is not in it.
- **Settlement is never off:** a message already sent is still edited when it is settled (`✓ answered in TUI: v2`) whatever its kind's mode now; so are its buttons' answers.
- Command answers, ⓘ details, 🧾 diffs and the pinned card stay silent as before; they answer a tap.
- `/fl telegram notify` shows the current values in the TUI.
- **TG-10, v2.** `flock-notify` entries are `v: 2`; a `v: 1` entry (before TG-10) is ignored, so every session went back to the defaults above once. Change them again in the Mini App. `asked` for any kind but `lead-reply` is refused (Pi, the relay's shape check, a stored entry: that kind's default).

#### Turn origin (TG-10)

A reply is *asked* when the run it ends took in a message you sent remotely (a text in the topic, or General routed to it; a Mini App message or steer; a Mini App launch request), or an answer you gave remotely to the lead's own question. The reply goes at `agent_settled`, and the turn's mark is cleared there. rv-73: each remote message is bound to the one delivery Pi takes in for it (`pi-extension/subagents/turn-origin.ts`), never to its text alone:

- flock leaves a mark (a digest of the text) as it hands the message to Pi; Pi's `input` event for it, from an extension, binds the mark; the user message Pi then delivers with that text (`message_start`) makes the turn asked and takes the mark.
- The same text from anywhere else while a mark waits (typed in the TUI, say, after Esc cleared the Telegram steer from the queue) drops the mark: which delivery is whose is unknown, so neither turn is asked.
- A run that settles with nothing queued drops every bound mark it didn't deliver (Esc cleared it, or an input handler took it). A mark Pi hasn't seen yet (Pi defers a message sent while a run settles) gets one more settle, then it goes too.
- An answer to the lead's own question (`ask_user_question`, `lead/…`) from Telegram or the Mini App makes the turn it continues asked: the tool's result, delivered in that turn, says where its answer came from (`via`). One answered in the TUI doesn't.
- A steer from Telegram into a turn started in the TUI makes that turn asked. Two remote messages in one turn give one reply.
- A turn that starts later (a child's report right after an asked turn, say) is not asked, even if your message is still queued: it counts for the run that takes it in.
- **Unknown origin: nothing is sent.** The marks live in memory: after a `/reload` mid-turn, for a message Pi changed on the way in (a skill or template expansion), or for one whose delivery can't be told apart from another's, the turn's origin is unknown and its reply isn't sent. Missing a reply you didn't ask for is better than ringing for one; the TUI and the Mini App have it.
- A reply not sent because it wasn't asked is by design, not a drop: it is never counted for `⏸`.

### callback_data (TG-5 reads it)

Every message with buttons gets a short key (6 random base-36 characters) and, once Telegram has accepted it, an entry in `outbox/<sessionId>.json` (0600). Only sent messages are there: one whose send failed, or that `off` or a reload dropped, has none, and a child question goes again at the next reconcile. Entries are written one key at a time, never the whole file over, so a send that lands after a reload still records itself next to the new run's.

```json
{ "k3f9a0": { "kind": "question", "ref": "api/q-2", "messageId": 5012, "text": "❓ api: Ship v1 or v2?", "open": true, "at": 1797036768012, "thread": 101 },
  "0x7b2c": { "kind": "approval", "ref": "launch-3", "messageId": 5013, "text": "…", "open": false, "resolution": "✓ approved in TUI", "edited": true, "at": 1797036769000, "thread": 101 } }
```

| Button | callback_data | `ref` |
| --- | --- | --- |
| a choice / `✍ reply` | `q:<key>:<index>` / `q:<key>:reply` | `<child>/<q-N>` |
| the lead's choice / `✍ reply` | `u:<key>:<index>` / `u:<key>:reply` | `lead/<toolCallId>` (this process's `ask_user_question`) |
| `✅ yes` / `❌ no` | `a:<key>:y` / `a:<key>:n` | `launch-<n>` (this process's launch dialog) |
| `🦉 review` / `⏭ skip` / `👔 lead decides` | `g:<key>:review` / `g:<key>:skip` / `g:<key>:lead` (`g:<key>:user`, the TG-4 label's, still means lead) | `review-<n>` (this process's review dialog) |
| `ⓘ details` / `▴ less` (TG-6) | `d:<key>` / `d:<key>:less` | `<child>`; the entry's `event` is the event's time in the log |
| `🧾 diff` (TG-6) | `f:<key>` | `<child>`; the entry's `sha` is the report's commit |

`open: false` means it was settled (`resolution` says how): a late press gets "already answered". Keys keep callback_data far under Telegram's 64 bytes whatever the child names and ids; anything longer is refused before it is sent. A new run marks approvals, gates and lead questions left open by an earlier one `✗ no longer waiting` (and drops any entry without a `messageId` an older version wrote). The newest 500 entries are kept.

- `options`: a question's choice labels (`q:`/`u:` presses name them by index).
- `kind: "event"`: a silent line about a child (`ref` the child, closed): a reply to it goes to that child.
- `thread`: the topic the message went to. When the topic is replaced (deleted in Telegram, a new one made), its open entries are closed `✗ topic replaced` without an edit, and an open child question is sent again to the new topic.
- `edited`: `false` while a settlement edit is owed. Owed edits survive `off` (the queue keeps them), a reload and a failure: the next reconcile or the next run sends them. A saved topic that is off still has its publisher, so settlements while off still edit.
- A child question to you routed through the lead (not asked in its pane) comes back after a reload from the lead's session, choices included, unless an answer or another send settled it; so the first reconcile neither closes its message nor misses sending it.

## Messages in (TG-5)

While a session publishes, it reads its inbox (the poller files the paired user's updates there by topic) every 0.5 s and acts on each update as the TUI would:

| In the topic | What happens |
| --- | --- |
| Text | Goes to the lead as your message: a new turn when it is idle, a steer while it works (Enter while it works in the TUI). Reactions: 👀 when read, 👍 when delivered. |
| A reply to a message about a child (an event line naming it, or a question of it already settled) | An order to that child through the `subagent_message` path; the TUI shows `↪ from Telegram → api: …`. A child that isn't running: the topic says so. |
| A reply to an open question (a child's, or the lead's own) | Its answer. |
| A choice button (`q:`, `u:`) | Its answer; `✍ reply` answers `reply to this message with your answer` and waits for that reply. |
| `✅ yes` / `❌ no` (`a:`) | Approves or declines the launch, as the dialog would. |
| `🦉 review` / `⏭ skip` / `👔 lead decides` (`g:`) | The review decision, as the REVIEW? dialog's Enter, `s` and `l`. |
| `/status` | Refreshes the card and answers with a summary. |
| `/stop` | Stops the lead's turn, like Esc. |
| `/children` | The children with their states. |
| `/goal` | The objective and its checks. |
| any other `/command` | A short help. |

- **First answer wins.** Each launch approval, review decision and lead question takes one decision, by the TUI dialog or by Telegram, whichever is first; the dialog still open closes itself and the TUI notes `answered in Telegram`. A child's question is answered once: its open entry in the lead is the lock, whatever answers it (the dashboard, the lead, Telegram). The loser sees `already answered: <how>` (a button press gets it as an alert). A question asked in a child's pane is answered there: the lead sends the answer, the child closes the dialog with it.
- **Settled from Telegram**, a message is edited to `✓ answered in Telegram: <answer>` without its keyboard; the press gets a short toast (`✓ v2`).
- **Settled already, or gone** (an earlier run's dialog, an unknown key): an alert `already answered: …` or `no longer waiting`, nothing done, and its buttons go.
- **Not acted on:** what waited in the inbox when the session attached (a resume, a reload, `on` after `off`) is listed in the TUI as `n messages arrived while this session was closed (not acted on)`; an update from another topic, another user or another chat; anything once the session's pairing no longer holds (rv-33): then it stops reading.
- **Poller candidate (TG-5b).** `/fl telegram on`, and the re-attach at session start, join the shared poller if this process has none yet: every publishing lead is a candidate, so when the lead that polls goes away (it paired, the others were open before), another takes over and every topic still gets its input.
- **Attach cutoff (rv-36).** When a session attaches, the poller's offset and the clock are its cutoff: an update the poller had fetched before (update_id below that offset) or a message sent before it (`date`) is listed, never run, even if a slow first poll brings it in later. A button press has no date: its update_id decides.
- **A reply first (rv-36).** A reply to an open question answers it and a reply to a message about a child orders it, whatever it starts with (`/tmp` is an answer); only a standalone `/command` is a command.
- **A press is checked against its message (rv-36):** the key must have been sent with that very message, in this chat, in this topic; otherwise `no longer waiting`.
- **A child's pane question (rv-36).** Telegram's answer goes to the child marked for its pane. If the dialog is still open, it closes with that answer; if the user answered in the pane first, the answer is dropped (never a message for the child's model), and the child's own note says who won. Until then the Telegram message reads `⏳ sent to its pane: <answer>`, then `✓ answered in Telegram: …` or `✓ answered in TUI`.
- **Markers stay inert (rv-36).** Telegram text never passes for flock's own: a line opening with `[orchestrator` gets a full-width `［`, and `__SUBAGENT_DONE_` is broken with a zero-width space, on the way to the lead and to a child. A child also takes which questions an answer settles from the inbox's own `re`, never from text in its body.
- **Off, reload, revoke (rv-36).** Receipts (👀/👍) never hold an action up; once the session stops reading (off, reload, quit, a changed pairing), no action of an update already read runs, and an `on` still waiting for Telegram when it stops starts nothing. A failed inbox read is logged and retried.
- **What the lead reads:** your message as you wrote it, no `[via Telegram]` prefix: the channel doesn't change what you mean, its reply reaches the phone anyway, and the transcript stays the same as a typed one.
- **On the record (MA-6).** Every message, reply, button press and `/stop` is one `remote` event in the lead's Feed (`💬 Telegram · answer api/q-2 · done`), a press on something settled or gone included (`already`, `expired`); a steer's, order's or answer's text only as a 60-character excerpt, redacted. `/status`, `/children`, `/goal`, ⓘ details and 🧾 diff are reads: one line in `telegram.log` each, no content ([miniapp.md](miniapp.md#the-audit-trail)).

## Extras (TG-6)

- **The topic's name shows the state.** `editForumTopic` names it `<state> <title>` (the title as before, `<ticket> · <cwd basename>`; at most 128 characters). Highest first: `🙋` something needs you (a child's question to you, a launch approval, a review decision, the lead's own question), `🦆` children working, `🏁` children ready to close or done and none working, and no emoji when idle. The state comes from the panel's (its refresh on changes and its slow tick; no polling of its own). A rename goes only while publishing, only on a change, and at most once per 60 s per topic (TG-8); a change inside the wait lands at its end. A lead's own question and a launch or review dialog update it at once (a solo lead has no panel tick). A rename that succeeds or gets "not modified" (the name is right already) clears the topic's error colour; one that fails leaves the name unknown and is tried again at the next slot. `off` stops publishing before its first wait (nothing new goes out while the title is restored or the card written; the final card and owed settlement edits still go), and `off` and a quit end renames at once, abort one under way, and put the plain title back in one try of at most 2 s with no 429 wait; rv-72: a quit does it last, after the topic is closed, in what is left of its window. A reload doesn't know what the name shows, so it writes its first state.
- **ⓘ details** (`d:<key>`), on the one-liners of reports, review verdicts, failures and closes that have more than their line: pressed, the message is edited to the line plus its full text (the report's body, the verdict with its findings), taken from the event log, and its button becomes `▴ less` (`d:<key>:less`), which puts the line back. Over 4096 characters the full text goes as a silent `<child>-details.md` file replying to the line, which stays as it is.
- **🧾 diff** (`f:<key>`), on report one-liners whose report has a commit (the parsed `Branch/commit:` sha, carried whole on the report event as `commit`; never a sha read back from the line, where a branch name may hold `@<hex>` and the commit is shortened): pressed, `git diff --stat` goes as the caption of a silent `<child>-<sha>.diff` file with `git diff <default>...<sha>` (from the merge-base with the default branch: origin's HEAD, else `main`, else `master`). It runs in the child's checkout: the running child's, else the one recorded at its launch (its saved loadout in the session's registry), so a closed child's separate clone still serves its old reports; if that checkout is gone, the press gets the alert. Only a child with no record falls back to the lead's repo. git runs with `execFile`, no shell, a 15 s timeout, and only a hex sha (never an option or a range from a message); only committed changes: nothing untracked, nothing outside the repo. Nothing of the repo's or the machine's runs: `--no-textconv --no-ext-diff`, `-c core.fsmonitor=false`, `GIT_CONFIG_NOSYSTEM=1`, `GIT_PAGER=cat` and no `GIT_EXTERNAL_DIFF`. Off, a reload, a quit or a changed pairing aborts the git still running for a press. Over 1 MB only the stat goes, with a note. An unknown sha, a missing checkout or a failing git answers the press with an alert that says why.
- **Checks.** Both buttons use TG-5's: the key must be the very message's, in this chat; otherwise, an unknown key, or an event gone from the log, the press gets the alert `no longer available`. Files and edits go through the publisher's queue, silent. An answer that only answers (an alert, an expand or collapse) is best effort and never waited for. A file (the diff, details over 4096 characters, or the stat over the cap) goes only once the press is answered, and both the answer and the upload carry the consumer's abort signal: off, a reload, a quit or a changed pairing aborts them, a 429 wait included, so a press cancelled that way uploads nothing. If the answer fails while the session still reads (Telegram may find a slow press too old), the file goes anyway.
- **The glyphs** pass the QO-1 emoji scan: `ⓘ` and `▴` aren't pictographs, and `🧾` `🙋` `🦆` `🏁` are single Emoji_Presentation code points.

## Flood control (TG-8)

Telegram answers too many calls with `429 Too Many Requests: retry after N`, and calling again before N seconds are up makes it ban longer. On 2026-12-17 a 110 s wait at 13:55 became 53398 s (~15 h) by 17:04, with 150–200 failed calls an hour logged until 21:00; on 2026-12-15 a 24840 s ban ran from 00:59 to 07:00. Every lead shares one bot and one chat, so the wait is the whole flock's.

- **The gate.** `flood.json` in the Telegram state dir: `{until, method, at, since, poll?}` (epoch ms; `method` and `at`: the latest 429's; `since`: when this gate period began; `poll`: until when getUpdates waits too). Any 429 with `retry_after` sets `until` to the later of the old one and now + `retry_after`, each capped at 48 h on its own before the max, so neither the writers' order nor their clocks can shorten it; the write runs under a lock through a temp file and a rename. Before every Bot API call, every client reads it and, while `now < until`, fails at once with `flood-wait until HH:MM`: no network call. A 429 of at most 5 s is waited out inside the call and tried once more, never more (that ends the gate it set); a longer one fails the call. The card, its pin and the topic's name take no retry at all: their coalescer runs again at the gate's end and sends what is current then. After `until` the first call goes; a 429 again starts a new gate, never a retry loop.
- **getUpdates** is left out: in `telegram.log` Telegram answered it through both bans (not one getUpdates 429), so phone input still arrives. Only a 429 on getUpdates itself sets `poll` (kept apart from `method`, so a later send-side 429 can't lift it); then every poller waits until it.
- **Bounds.** A missing or corrupt file, or one whose `at` is in the future, is no gate. No gate lasts past 48 h from the latest 429, whatever the file says. The lock behind it is broken when its holder died or held it past 5 s, and a lock file that doesn't read as one (corrupt, or `at` in the future) once it is older than 5 s; it is renamed aside first and put back if it turns out to be a successor's.
- **What waits.** The pinned card and the topic's name: nothing goes during the gate; at its end, the card as it is then and the name wanted then go once (last write wins). Owed settlement edits, open questions to you, budget warnings and the drop summary are held in the queue, not dropped, and go at the gate's end by themselves: the publisher restarts then, with no panel tick needed (a solo lead has none).
- **What is dropped.** Every other message during a gate longer than 5 s is dropped at once, not queued: a queue let out after a 15 h ban would burst into the next ban. A shorter gate, met at any point, is waited out. Every message not sent is counted: queued ones and the one whose send met the 429 (event lines, the lead's replies, launch and review asks, command answers). The count is kept per session in `outbox/<session>.dropped.json` (`{ count, rings, chat }`), so a reload keeps it. At the gate's end, and before the next message, one silent `⏸ N message(s) not sent here (Telegram's rate limits, or flock stopped before they went)` goes; the count is taken off only once Telegram took that line (one try per message, so a refused one never blocks the queue). TG-10: only when one of them would have rung (`rings`; rv-73: by its kind's effective mode when it was dropped, quiet hours included: a question, an approval, a review decision or an asked reply set or turned silent doesn't count, an event line set to ring does); otherwise the count is logged (`telegram.log`) and cleared, not said. The TUI and the Mini App have all of it.
- **Said once.** One `telegram.log` line per gate period (`flood control: <method> got 429, retry after N s: no Bot API call from any flock process until <ISO time>`), written by the lead that opened it; refused calls log nothing. Each lead that meets the gate (a refused call, or something it held back), whichever lead or process opened it, shows one TUI warning per gate period, `Telegram paused by flood control until HH:MM (a 429 on <method>) …`. Its `telegram` switch is red while a gate holds (read from `flood.json`, no call needed) and until a call succeeds. `/fl telegram status` adds a `flood` line, and `/fl telegram setup` step 2 says `Telegram paused by flood control until HH:MM` and doesn't call getMe.
- **Rate.** Telegram allows about 20 messages a minute per group chat, edits included, and every lead publishes into the one chat. Per topic now: the card at most once a minute (it was once per 3 s), the name at most once a minute (was 30 s), queued messages at least 3 s apart (was 1 s). Seven leads were publishing on 2026-12-17; with each card changing every minute (a working child's clock) that is ≤ 7 card edits a minute, plus the event lines (2 a minute on average across all leads in the outbox records, 5 at the 95th percentile, 9 at most).

## Chat pacing (TG-9)

TG-8 spaces each topic, but every topic is in one chat, and Telegram limits the chat (about 20 messages a minute). On 2026-12-17 seven leads published at once and the burst got a 429 that held every lead until 08:54 the next day. So every flock process shares one send budget for the chat.

- **The reservation.** `pace.json` in the Telegram state dir: `{ next, last }`, the chat's next free slot and its last dispatch (epoch ms). Before each call that posts to the chat, the client (`client.ts`, the one choke point every lead, the poller's replies and the publisher go through) takes the lock `pace.json.lock`, reads the file, reserves `slot = max(now, next)`, writes `next = slot + 3 s` through a temp file and a rename, and lets go of the lock; then it waits until its slot. Slots are unique and ordered across processes and topics. The gap is a constant (`PACE_GAP_MS`, 3000 ms: 20 a minute).
- **Dispatch (rv-72).** Right before its request a send claims the dispatch under the lock: it goes only once a gap has passed since `last`, else it waits the rest (within its bound). Slots that wake late together (a process that was stuck) still go a gap apart, not at once, and a process's sends claim in slot order (FIFO), whatever order their timers fire in.
- **The lock (rv-72)** is taken without blocking the event loop: every file operation on the send path is async (a slow disk never stalls the lead), callers in one process queue for it in order, a lock another process holds is looked at every 5 ms through timers, and the holder keeps it for one read and one write. One older than 1 s (a frozen or dead holder, live PID or not) is broken (`breakStaleLock`). A send that can't have it within 1.5 s goes unpaced, logged once: fail-open, like a corrupt file, because a lock still busy past its stale break is broken beyond what pacing can fix, and holding every lead's messages on it would lose them. A cancelled send (its publisher or poller stopped) reserves nothing.
- **Paced:** `sendMessage`, `editMessageText`, `editForumTopic`, `pinChatMessage`, `sendDocument` (and `sendPhoto`), `createForumTopic`, `closeForumTopic`, `reopenForumTopic`, `deleteMessage`, `setMessageReaction`, `setChatMenuButton`: every method but the ones below. **Not paced:** `getUpdates` (the poll), every other read (`getMe`, `getChat`, …, setup's checks included), `answerCallbackQuery` (it answers one user's button press; the button spins until it comes) and `setMySettings` (the bot's own settings, not the chat).
- **Two classes.** Messages (event lines, replies, questions, asks, edits that settle them, files) take the next slot and wait for it, at most 60 s (rv-72: a question or ask settled in the TUI while it waits never goes; only one whose request started is edited); past that the send fails at once without a slot and is counted like a flood drop (`outbox/<session>.dropped.json`, said in the topic later). The card, its pin, the topic name and receipts (reactions) are latest-wins: one takes a slot only when it is at most one gap away; behind more, it yields without taking one, and its coalescer sends the card or name as it is then a gap later (a receipt is skipped). So they never push a child's report or a question back.
- **The flood gate still wins.** A call checks the gate before it reserves (no slot is taken during a gate, so none pile up past `until`) and again after its wait: a slot that a new gate covers is let go without a call.
- **Bounds.** A missing or corrupt `pace.json` is no backlog: that send goes at once and the file is written again (logged once each). One that can't be read or written paces nothing: the send goes, logged once. A `next` more than 5 min ahead (clock skew, a bug) is clamped to now + one gap.
- **Stop, off and reload (rv-72).** A publisher stopping (quit, reload, a changed pairing) aborts the send waiting for its slot at once; a request already on its way is not aborted. What it drops, queued or waiting, is counted in `dropped.json` (`topic stopped: N queued message(s) not sent, counted` in `telegram.log`), and so is what off drops, except what comes again by itself: a child's question still open (the next reconcile offers it again), a budget warning (its sender keeps it unsent), the drop summary (its count stays) and owed edits (in the outbox). The poller's replies wait in order behind the poll, at most 20; a stop aborts their waits (getMe for the bot's name too) and joins them, so none goes after it. Each reply is checked before its reservation and right before its request: still this poller, at the same lock generation, and the pairing it was made under (user, chat, time), to its chat.
- **Quit (rv-72).** One deadline, 7.5 s from the start of the close (inside the 8 s quit window), bounds every slot wait and request together. The close beats the cosmetics: rv-73: the queue may take only slots up to two gaps and 1.5 s before the deadline, so two slots stay free, one for `closeForumTopic` and the one after it for the final card (with the summary, TG-10): at the real 3 s gap, a quit right after a send closes at about +3 s and edits the card at about +6 s. The close may still take a slot up to 0.5 s before the deadline (another lead's sends): then the card is what doesn't go (logged), never the close. The plain title goes last, in what is left.

## Slices

| Slice | Scope |
| --- | --- |
| TG-1 | Bot API client, token sources, pairing, revoke, status, `isAllowed`, `flock.telegram.baseUrl`. |
| TG-2 | Shared poller: lock with heartbeat, takeover, routing by `message_thread_id` to session inboxes, dropped-update log, pairing on the poller. |
| TG-3 | Lifecycle and pinned card: `/fl telegram on\|off`, topic per session, resume, summary and close at the end (built). |
| TG-4 | Events out: questions, approvals, review gate, end-of-turn replies, silent one-liners, files over 4096 characters (built). |
| TG-5 | Messages in: steer or follow-up, replies to children, buttons, `/status` `/stop` `/children` `/goal`, first answer wins (built). |
| TG-6 | Extras: reactions (in TG-5), state in topic names, details button, diffs as files (built). |
| TG-7 | The Mini App ([miniapp.md](miniapp.md)): M1 a read-only dashboard through a relay, M2 actions through TG-5's RemoteActions and a new UI, M3 diff, timeline and report views. |
| TG-9 | Chat-wide pacing: one shared slot reservation for every lead's sends to the chat. |
| TG-10 | Quiet by default: only what needs you rings; the lead's reply only to what you asked remotely (`asked`); event lines off; no `↩ resumed` or quit summary message; `⏸` only for ringing drops; `flock-notify` v2 (built). |
