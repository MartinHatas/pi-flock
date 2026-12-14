# Mini App roadmap

The product backlog for the Telegram Mini App ([docs/miniapp.md](miniapp.md)), groomed by the lead and approved by Mr. Hat on 2026-12-14. The goal: make the Mini App the best way to steer and control flock sessions remotely. M1–M3 (TG-7) are done; these items build on them. The BACKLOG rows are in [BACKLOG.md](../BACKLOG.md#mini-app-product-ma-2026-12-14-docsminiapp-roadmapmd).

Sizes: S (a day or less), M (a few days), L (a week or more).

- [Order](#order)
- [Definition of done (every item)](#definition-of-done-every-item)
- [Now](#now): MA-1 … MA-7
- [Next](#next): MA-8 … MA-13
- [Later](#later): MA-14 … MA-18

## Order

| Horizon | Items |
|---|---|
| **Now** | MA-1 lead conversation · MA-2 diff comments → order · MA-3 open from any message · MA-4 quick actions · MA-5 close a child · MA-6 audit trail and second confirmation · MA-7 health and freshness |
| **Next** | MA-8 launch a child · MA-9 switches and review gate · MA-10 goal management · MA-11 live child activity · MA-12 notification settings · MA-13 unread synced with the TUI |
| **Later** | MA-14 cost and usage · MA-15 opens instantly · MA-16 worktrees and branches · MA-17 search and filters · MA-18 setup in one place |

## Definition of done (every item)

- **One action path.** Every action goes through the shared RemoteActions path: the first answer wins, the pairing and binding checks run, `inert()` applies, and it leaves a Feed entry (MA-6).
- **Redaction and storage.** Everything Pi sends the relay goes through `redactForRelay`. The relay gets no new persistence (memory only).
- **Every screen and device.** Light and dark, 320–430 px wide, touch targets ≥ 44 px, accessible labels, and a fallback outside Telegram.
- **Tests and screenshots.** Failing-first tests; headless screenshots in the report.
- **Shipping.** Each item ends with a relay redeploy and Mr. Hat's test on his phone.

## Now

### MA-1 · Lead conversation in the app (M)

- **Story:** as the operator I see what the lead says and can reply, so I don't steer blind.
- **Acceptance:**
  - A `Lead` tab per session with the last 20 lead turns: assistant text only, redacted, rendered with the Markdown subset. My own messages show among them, each with where it came from (TUI, Telegram, app).
  - A compose box that says whether it will steer (the lead is busy) or start a new turn (idle).
  - New replies arrive over SSE, with a soft haptic.
- **Design:**
  - A `conversation` artifact, fetched on demand (M3's fetch path).
  - The snapshot also carries the last 3 turns, so the tab opens at once.
- **Security:** no tool calls and no thinking leave the laptop; everything goes through `redactForRelay`; capped at 20 turns / 64 KB.
- **Depends on:** M3 artifacts.

### MA-2 · Diff comments → order to the child (M)

- **Story:** as the operator I review a child's diff on the phone and send my comments back as one order.
- **Acceptance:**
  - Long-press a diff line to open a comment sheet; comments collect per diff.
  - The MainButton reads "Send N comments". It sends one order to the child: a Goal plus `file:line` quotes, each with its note.
  - Before sending, a confirm shows the child and the commit.
  - The child's timeline shows "order (from diff, N comments)".
- **Edge cases:**
  - The child is closed: offer to send the comments to the lead instead.
  - The diff is of an old commit: warn before sending.
- **Depends on:** the M2 `order` action.

### MA-3 · Open the Mini App from any Telegram message (S)

- **Story:** as the operator I tap a ringing message and land on the thing it is about.
- **Acceptance:**
  - Every ringing message (questions, approvals, gates, lead replies) gets an `Open in app` web_app button that opens `?session=…&focus=<ref>`.
  - The app scrolls to that card and highlights it, or opens its report or diff.
- **Depends on:** M3 deep links.

### MA-4 · Quick actions and reply templates (S)

- **Story:** as the operator I send common instructions with one tap.
- **Acceptance:**
  - Chips above the compose box, edited in Settings and stored in CloudStorage: 6 defaults, up to 12.
  - Child chips: "ask the lead to merge <child> on green", "send the review findings".
  - Session chips: "push + release", "pause after the current order".
- **Security:** a chip is plain text to the lead, nothing more. It grants no new powers, and the lead's own policy applies.

### MA-5 · Close a child from the phone (S)

- **Story:** as the operator I close finished children without going back to the laptop.
- **Acceptance:**
  - `Close` on ready and done children, behind a confirm that warns when the branch isn't merged.
  - It is the same path as `/flock → c`, as the action `close {child}`, with the pairing and binding checks.
  - The worktree is kept.

### MA-6 · Audit trail and a second confirmation (M)

- **Story:** as the operator I can see what was done remotely, and the risky actions need more than one tap.
- **Acceptance:**
  - Every remote action is a Feed event (surface, user, result). The app has a screen "Remote actions (24 h)".
  - Decline, stop, close and launch use BiometricManager when it is available, and `showConfirm` otherwise.
  - A Settings toggle: "Require biometrics for approvals".
- **Security:** biometrics are only a client-side check. The real gate stays initData plus the pairing.

### MA-7 · Health and freshness (S)

- **Story:** as the operator I know whether what I see is live, and why it isn't.
- **Acceptance:**
  - Per session: the last push (live / 12 s / stale 3 min), the lead's model and its context %.
  - Settings › Health: the relay version, Pi's pi-flock version and protocol, the last action's round-trip, and SSE vs polling.
  - Data stale for over 90 s shows a banner with the reason.
- **Design:** a new snapshot block `pi {version, proto, model, contextPct}`.

## Next

### MA-8 · Launch a child from the phone (L)

- **Story:** as the operator I start new work from the phone, under the same control as at the laptop.
- **Acceptance:**
  - A form:
    - the profile, from an allowlist;
    - the cwd, from the session's recent dirs (never free text);
    - a worktree toggle;
    - the task, in work-order sections, with templates.
  - The launch goes **through the lead** as a request: it raises the lead's approval dialog and also appears in Needs you.
  - Biometrics are required (MA-6).
- **Resolved:** the launch goes through the lead. There is no direct launch action.
- **Depends on:** MA-6.

### MA-9 · Switches and review gate in Settings (S)

- **Acceptance:**
  - Settings for autospawn, autoclose, review mode, rounds, emoji and Telegram publishing.
  - Each change is an action, with a confirm and a Feed entry.
  - The values shown are read back from the snapshot, never assumed.

### MA-10 · Goal management (S)

- **Acceptance:**
  - Accept or reject checks, pause and resume, and complete (with a confirm).
  - All of it is the action `goal {op}`, through the same path as `/fl goal`.

### MA-11 · Live child activity (M)

- **Acceptance:**
  - The child's current tool or activity line, with how long it has been running.
  - `Peek`: the last ~60 lines of the child's pane, as an artifact on request only (redacted, ANSI stripped).
- **Depends on:** M3 artifacts.

### MA-12 · Notification settings (M)

- **Acceptance:**
  - Per kind of message: ring, silent or off.
  - Quiet hours, with a time zone.
- **Design:** stored on Pi, in the session's flock state, and applied by the TG-4 publisher.

### MA-13 · Unread synced with the TUI (S)

- **Acceptance:**
  - The TUI's unread state shows in the app.
  - Opening a child marks it seen everywhere (action `seen {child}`).
  - Mark all seen.

## Later

### MA-14 · Cost and usage

Cost and usage per session and per child, today and this week, plus a budget warning that rings.

### MA-15 · Opens instantly

The last snapshot is cached in DeviceStorage and shown in under 300 ms, then refreshed.

### MA-16 · Worktrees and branches

A list per repo with each branch's merged and clean state. A prune request goes through the lead.

### MA-17 · Search and filters

Search across the Feed and reports, with saved filters.

### MA-18 · Setup in one place

- `/fl telegram setup` covers pairing, the relay secret, the URL and a test push.
- The app's Health screen (MA-7) has a "Fix this" link for each failing check.

## Open questions

- None at the time of grooming: MA-8's question (direct launch or through the lead) is settled. New questions are added to their item when it is picked up.
