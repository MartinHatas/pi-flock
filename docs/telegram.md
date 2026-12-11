# Telegram

Control pi-flock lead sessions from Telegram: one topic per lead session in your private chat with the bot. This page is the agreed design for TG-1…TG-6 and the setup. TG-1 (Bot API client, token, pairing, status) is built; the rest is the spec.

- [Setup](#setup)
- [Commands](#commands)
- [Design](#design)
- [Slices](#slices)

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
| `/fl telegram` or `/fl telegram status` | Base URL host, token source (`keychain`, `env` or `none`; never the token), the bot's username (`getMe`), and paired `yes · user <id> (@name)` or `no`. |
| `/fl telegram pair` | A one-time code (8 characters, 10 minutes, one use) to send as `/pair <code>`; a second `pair` stops the first (and waits for it) before it shows a new code. A stopped attempt writes nothing and says nothing more. |
| `/fl telegram revoke` | Forget the paired user (deletes `pairing.json`) and stop a running pair. |

Nothing Telegram runs until one of these is typed. TG-2 onward add `/fl telegram on|off` per session.

## Design

### 1. Chat layout

One topic per lead session in your private chat with the bot (`createForumTopic` in a private chat). A supergroup with topics may come later as an option; only the chat ID would change.

### 2. Polling

Only one process may call `getUpdates` per token; a second gets `409 Conflict`.

- The first running lead session takes `~/.pi/flock/telegram/poller.lock` (pid plus heartbeat) and polls.
- It routes each update by `message_thread_id` into that session's inbox file.
- When it exits, another session takes over. Telegram keeps updates for 24 h.
- Any session sends messages itself.

Until TG-2, `/fl telegram pair` runs its own short long poll (`allowed_updates: ["message"]`) for the code and confirms the offset of every update it reads.

### 3. Lifecycle

Opt-in per session with `/fl telegram on`.

- The topic is created on first use and named `<goal ticket> · <cwd basename>`.
- Its thread ID is saved in the session's flock state; resuming reuses the topic (`↩ resumed`).
- When the session ends, it posts a summary and closes the topic.
- `off` stops publishing and keeps the topic. Writing in a closed topic gets the reply `session not running`.

### 4. What gets sent

- A pinned status card per topic, edited at most every 3 s.
- Messages that make the phone ring: child questions to you, approvals and review-gate decisions, and the lead's reply at the end of each turn.
- Silent one-liners: reports, verdicts, merges and releases.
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
- The topic name shows the state (🙋/🦆/🏁).
- A details button that expands and collapses a message.
- Diffs and long reports as files.
- Deferred to v2: a Mini App, which needs a relay next to the proxy. Dismissed: voice notes.

### 9. Packaging

A module `pi-extension/telegram/` inside pi-flock, behind a narrow interface to flock (`runTelegram` behind `/fl telegram`). It stays off until paired. Tests run against a local fake Bot API (`test/telegram-fake.ts`).

| File | Holds |
| --- | --- |
| `client.ts` | `createBotClient({ baseUrl, token })`: `call(method, params)`, JSON over `fetch`, `ok: false` → `TelegramError`, 429 waits `retry_after` (an abort stops the wait), a timeout per call, https only (loopback aside), no redirects, no calls under `NODE_DEBUG=undici`/`fetch`; `redact()`. |
| `token.ts` | Keychain (`security find-generic-password -s pi-flock-telegram -w`, no shell), then the env var; cached in memory. |
| `pairing.ts` | Pair codes, `waitForPair`, `pairing.json`, `isAllowed`. |
| `command.ts` | `/fl telegram status\|pair\|revoke`. |

## Slices

| Slice | Scope |
| --- | --- |
| TG-1 | Bot API client, token sources, pairing, revoke, status, `isAllowed`, `flock.telegram.baseUrl`. |
| TG-2 | Shared poller: lock with heartbeat, takeover, routing by `message_thread_id` to session inboxes, dropped-update log. |
| TG-3 | Lifecycle and pinned card: `/fl telegram on\|off`, topic per session, resume, summary and close at the end. |
| TG-4 | Events out: questions, approvals, review gate, end-of-turn replies, silent one-liners, files over 4096 characters. |
| TG-5 | Messages in: steer or follow-up, replies to children, buttons, `/status` `/stop` `/children` `/goal`, first answer wins. |
| TG-6 | Extras: reactions, state in topic names, details button, diffs as files. |
