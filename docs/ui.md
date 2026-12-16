# What you see

The lead's panel and dashboard with its tabs, each child's card, the footer and the tmux pane borders. Every surface takes its words, glyphs and colours from one place (`palette.ts`), so they always agree.

- [Flock panel](#flock-panel)
- [Child states](#child-states)
- [Who acts on a report](#who-acts-on-a-report)
- [Flock dashboard](#flock-dashboard)
- [Settings tab](#settings-tab)
- [Child card](#child-card)
- [Pi's footer](#pis-footer)
- [Pane borders](#pane-borders)
- [Colours](#colours)
- [Layout, peek and focus](#layout-peek-and-focus)

## Flock panel

The lead shows one panel above its editor. Children don't; they have their own [card](#child-card). A `worker` that runs helpers of its own shows the panel while they run, without the numbers.

```
╭ 🦆 ● flock · ◎ goal active · 1⠸ 1? 1✓ · •2 ─────────── ○ autospawn | ○ autoclose | review ask ×1 ╮
│ ◎ Ship odds-api v2 contract · 2/5 checks                                                         │
│ 1› ⠸ 12:34  ◆5 api order 7 +1 queued (v2)  ↳ running npm test                            working │
│ 2› ? 03:10  ◆6 web order 3                                             asking · question 2 → YOU │
│    ↳ asks YOU in its pane: "Ship v1 or v2 of the odds API?" · /fl → f to answer there            │
│ 3› ✓ 25:02  ◆7 docs                                ready to close · merged · /flock → c to close │
╰ ? web needs your answer · /fl then f ────────────── ⎇ main · gpt-5 • medium · $3.21 · 12.4%/400k ╯
```

| Part | Shows |
| --- | --- |
| Header, left | `🦆 ● flock` (the dot is flock mode), the goal badge (`◎ goal active`, `Ⅱ goal paused` or `✓ goal done`, plus `· ABC-1234` with a ticket; it is the goal's status, not the flock's activity, and never the objective, which the goal line, Home, the Goal tab and `/fl goal show` show), the child count per state (`1 working · 1 asking`) and `• 2 unread` (see [Unread](#unread)). Between the duck and the dot is a 1-column slot: the rows' braille spinner while a child works (`🦆⠋● flock`), a space otherwise and under reduced motion (`🦆 ● flock`), so `● flock` never moves; the same with emoji on and off, in the dashboard title too. When space runs short, the header drops `🦆 ● flock`, then shortens the counts and unread to glyphs (`1⠸ 1? · •2`), then drops the goal badge, then `•2`. |
| Header, right | The switches: `● autospawn \| ○ autoclose \| review ask ×1`. Green `●` on, dim `○` off; the review mode in its colour, then the round cap. With [Telegram](telegram.md) set up, `● telegram` after autoclose: green while this session publishes to its topic, dim `○` when paired but not publishing, red `●` while publishing and the last Telegram call failed (it clears on the next success). Without a pairing or a token it isn't there. |
| Goal line | `◎ <objective> · 2/5 checks` (`no checks` without any). No goal, no line. |
| Recap line | `↳ recap · 3m: <text>`, the lead's latest [recap](workflow.md#recap). No recap, no line. |
| Child rows | A dim number (`1›` … `9›`, see [Focus a child](#focus-a-child-alt19)), state glyph, elapsed time, badge and name, `⏰` after a reminder, open orders (`order 7 +2 queued`), the intent (or the profile when it isn't `repo`), and a state label on the right. No path: the checkout is on the card and in the dashboard. A question row lists its questions and `→ YOU` when one is for you. With up to 6 children, the latest assistant text (`↳`, up to 120 characters) follows inline or on its own line. Ready-to-close rows sort last. A running reviewer is a `↳ ⠋ rv-1 reviewing 41s · gpt-6.2-sol` line under its child, with the model it runs. A running reviewer whose child is closed (or unknown) is one row of its own, `⠋ rv-1 of api reviewing 41s · gpt-6.2-sol`, without a number. |
| Guide lines | What a child needs from you, in its state colour (see [Child states](#child-states)). |
| Bottom line | The single most urgent next step, bold in its state colour: a question for you, an approval, `review?`, BLOCK, a child waiting for its next step, a failed or stalled child, a child to close. Else `/fl to open the dashboard`. |
| Bottom right | [Pi's footer](#pis-footer): branch, model and thinking level, cost, context use. |

- **Height:** at most 10 lines, frame included, or a third of the terminal's rows when that is less (never under 4). The recap line goes first. Then each child gets one line, the most urgent keeps its `↳` line, and the least urgent collapse into `+5 more · 3 working · 2 asking · /flock`.
- **No children, no goal:** one line, `🦆 ● flock · no children · ○ autospawn | ○ autoclose | review ask ×1 · /fl`, with a dim recap line under it once there is one.
- **Flock mode off:** one dim line, `🦆 ○ flock · /fl`, no recap.
- A question from a child without a UI also pops a notification once: `web asks you: <question> — /flock then a, or answer in its pane`.

### Focus a child: Alt+1…9

In the lead, `Alt+N` focuses the pane of the child numbered `N›` on its panel row and in the dashboard list.

- Numbers follow the panel's order (ready-to-close rows last), live children only, the first nine. A reviewer has no number, nested under its child or on a row of its own. An overflowing panel reorders and hides rows, but each row keeps its number.
- It works with the dashboard open too, from the list or the details. `Alt+N` past the last child does nothing.
- Child panes have no Alt keys.
- Terminals that send Option as a character (Warp by default) need "Option as Meta" first: see [Troubleshooting](reference.md#troubleshooting). The dashboard works everywhere: `/fl`, select the child, `f`.

## Child states

| Glyph | State | Meaning | Guide line / next step |
| --- | --- | --- | --- |
| spinner `⠋` (blue) | working | Running a turn; the label shows the running tool and its time | `p` peeks, `x` cancels. A tool silent for 5 min reads `working · bash 6m silent · /flock → p`; it may hang or be slow, and never turns failed for time alone |
| `?` (amber, pulsing) | asking | Waits for an answer | For you: `↳ asks YOU in its pane: "…" · /fl → f to answer there`. For the lead: `↳ asks the lead: "…"` (`a` answers it yourself). Without a UI: `↳ asks YOU: … · /flock → a to answer` |
| `◆` (amber, pulsing) | needs approval | A launch of its own waits in its pane | `↳ asks YOU to approve a launch in its pane · /fl → f to approve there` |
| `●` (magenta, pulsing) | waiting for next step | Reported; the lead's run ended without sending it anything | `↳ ✋ reported partial on order 3, the lead didn't reply: "…" · /fl → m order · c close · f pane · n ask lead` |
| `◇` (blue) | lead reading | Reported; the lead's run has the report, or it's on its way | Nothing for you yet |
| `◈` (blue) | next order queued | Reported; a message from the lead is on its way to it | Nothing |
| `◌` (grey) | parked | Reported; the lead answered with an info and no order | `↳ parked by lead: "<first line>" · /flock → m order · c close` |
| `●` (magenta) | reported | Reported, then you typed in its pane: it's yours | |
| `○` (grey) | idle | No order running | |
| `◌` (grey) | starting | Launching | |
| `Ⅱ` (orange) | interrupted | Turn aborted | |
| `✗` (red) | failed / stalled | Failed: the turn failed. Stalled: no readable activity file for 60 s (an old but valid file isn't a stall) | `↳ ✗ reported failed on order 3: "model error: …" · /fl → p peek` when that failure is the latest open order's, else `↳ ✗ failed · /fl → p peek` |
| `✓` (green) | ready to close | Done; `· merged` when its worktree branch is merged | `· /flock → c to close` |
| `✓` (green) | done · not merged | A worktree child finished; its branch isn't merged | Merge, then `c` |

A report without a readable `Status:` line adds `· no status line`. Review chips (`◆ review?`, `◉ reviewing`, `✗ BLOCK`, `↻ fixing`, …) are in [review-gate.md](review-gate.md#where-reviews-show).

## Who acts on a report

A child that reported publishes `reported` on its pane; the lead works out who acts next.

- While the lead's run that took the report goes on: `◇ lead reading`, calm.
- The lead sent an info and nothing that starts a turn: `◌ parked`, calm, read or not. The panel line, dashboard and card (`Parked by the lead · <first line>`) show the info's first line. `m` and `c` still apply.
- The run ended and the lead sent nothing at all: `● waiting for next step`, pulsing. You act: `m` sends an order, `c` closes it, `f` opens its pane, `n` asks the lead. `n` sends the lead `"api" waits for your next step on wo-3 (partial: <first line>). Reply with an order, answer, or close it.` as a steer that starts a turn; the child reads `lead reading` until that run ends, so a second press sends nothing. If `n` never starts a lead run, the child waits again after 30 s idle.
- A message on its way: `◈ next order queued`.
- A turn you type in its pane, or an order, answer or cancel it took without reporting again: plain `reported`, calm, until the lead sends something or it reports again.
- A new report starts over, except for what reached the child after it wrote that report. Each report carries a number, and each send records the latest number the child had written then, so a fast reply sent before the report was confirmed still counts. No clocks.
- After a lead reload, the child's last report and what the lead sent after it come back from the lead's own record by report number, with the same rules (an order beats an info). With nothing on record, the child reads plain `reported` until a lead run settles, then `waiting for next step` if still nothing reached it. `n` works there too.
- Any doubt reads calm. There is no pop-up.

## Flock dashboard

`/fl` (or `Ctrl+Alt+F`) in the lead opens the dashboard over the session. It updates live.

**Tabs.** The title lists them after the name, the current one in brackets: `╭ 🦆 ● flock · [Children] Feed Worktrees Goal Settings Legend · 2 working ─ ○ autospawn | ● autoclose | review ask ×1 · , settings ╮`. When they don't fit beside the switches, only the current one shows (`🦆 ● flock · [Goal] · …`).

| Tab | Key | `/fl` | Shows |
| --- | --- | --- | --- |
| Children | | `/fl`, `/fl progress` (on [Home](#home)) | The list and the selected child's details, below |
| Feed | `e` | `/fl feed` | Every flock event ([Feed](#feed)) |
| Worktrees | `w` | `/fl worktrees` | The flock worktrees; prune them ([Worktrees](#worktrees-tab)) |
| Goal | `g` | `/fl goal`, `/fl goal show` | The goal and its checks ([Goal](#goal-tab)) |
| Settings | `,` | `/fl settings` | The seven settings ([Settings tab](#settings-tab)) |
| Legend | `l` | `/fl legend` | What each colour and glyph means, scrollable |

`Tab` and `Shift+Tab` cycle the tabs. `e`, `w`, `g`, `,` and `l` jump from any tab; on their own tab they go back to Children. `Esc` on any other tab goes back to Children; on Children it closes the dashboard (from the details it goes back to the list first). In each tab the letter keys are that tab's own; `?` shows them, then the keys every tab has (`Tab`, `Shift+Tab`, the jumps, `M`, `Alt+1…9`, `Esc`). `/fl goal <subcommand> …` still runs directly.

**Back where you were.** A key that needs a dialog (`m`, `a`, `x`, `c`, `r`, `n`, `p`, `s`, a review decision, the Goal tab's editors, a prune confirmation, delegate off) closes the dashboard for it. Afterwards the dashboard reopens on the same tab, the same child (or Home), the same side (list or details) and the same scroll position of each child and each tab; the Feed keeps its filters and selection. When the selected child is gone, the row now in its place is selected. `Esc` forgets all that: the next `/fl` opens fresh.

**A dialog arriving while it is open.** A question, review decision, launch approval or any other dialog that comes up while the dashboard is open (flock's own, another extension's or Pi's) takes the keyboard, and the dashboard steps aside: it draws nothing, so you see the dialog and `Esc` acts on it. Once the dialog is done, the dashboard is back where it was. How: Pi mounts each dialog and focuses it with `tui.setFocus`; pi-tui then clears the dashboard overlay's `focused` flag, and its overlay focus restore sets it again when the dialog closes.

- Until the first frame without the dashboard is drawn, the screen still shows the dashboard, so keys pressed in that moment (an `Esc` meant for the dashboard) are dropped instead of reaching the dialog. From the next frame on, every key goes to the dialog.
- When an overlay closes above the dashboard while an inline dialog that came up before it is still open, pi-tui hands the keyboard to the dashboard; the dashboard passes it on to that dialog and stays aside.
- When the dialogs are all done but the keyboard went back to the editor rather than to the dashboard (an inline dialog over an overlay that closed first), the dashboard takes it back at the next frame. It only does so while it is open: a dashboard closed meanwhile stays closed.

The one gap is a dialog that never takes the keyboard (Pi's dialogs all do): the dashboard stays drawn over it and keeps the keyboard. Close the dashboard to see it: `Esc` (twice from the details).

### Children

**Layout.**

- **Top:** the goal with `2/5 checks` and its numbered checks (`✓` accepted, `•` open; a long check wraps up to 3 rows), what the [lead may also](workflow.md#goal) do, `lead edits: <repo> N` once the lead changed a repo itself, a `⚠ fix worktrees.branchPattern …` line when the config is bad, and the lead's latest recap (or `No recap yet · /flock recap to write one`).
- **Switches line:** `● autospawn | ○ autoclose | review ask ×1 · , settings`, with `● telegram` after autoclose as in the panel header. Flock mode's dot is in the title (`🦆 ● flock`).
- **Left, `Children`:** `⌂ Home` on top, then live children, numbered `1›` … `9›` like the panel, then children closed in this session (dimmed, `○ api`) while their session can still reopen. A gate reviewer is never a row: a running one is listed under its child's row (a closed child's too, whose status then reads `closed` with `◉ reviewing rv-1` in its details), a closed one is gone, its review is in its child's reviews and timeline. A reviewer whose child is in neither list is a row labelled `rv-1 of api`. The gate stamps its reviewers' loadout with their review (every other launch with none), so a `reviewer` the lead spawned itself stays a normal row, also after it exits, whatever its name. Reviewers from older sessions are recognised by their `reviews.json` record, or by the `reviewer` profile and the name `review-<child>` / `review-<child>-N` of a listed child. A finished reviewer reopened with `subagent_message` is a child of its own (numbered, focusable) while it runs. Under 70 columns the list collapses to a selector (`↑↓ 2/5 · Enter details · f focus pane`).
- **Right, `Details`:** an open question first, in an amber box (`QUESTION 2 FOR YOU` or `QUESTION 2 FOR THE LEAD`, then `Press f to answer in its pane` or `Press a to answer`). A child waiting for its next step gets a magenta box instead: `✋ api reported partial on order 3 — the lead didn't reply`, its Open questions (else its first line), and `m send order · c close · f open pane · n ask lead`. Then the header: badge and name, profile, state and review chip, checkout, `branch <name>@<sha>`, worktree (`merged`, `unmerged`), model, when it opened (and closed) and how long it ran. Then its open orders (`7 · working · <first line>`, `8 · queued · …`, an accepted but unreported earlier one as `6 · accepted · …`, which `x` can't cancel), its `goal` and `recap` (read from its session every 10 s), latest text, open questions, `⏰` after a reminder, and its timeline.
- **Opens on** the child that most needs you (a question for you, an approval, `review?`, BLOCK, waiting for its next step, failed or stalled), in the panel's order, else on [Home](#home).

**A child gone.** When the child on screen closes or disappears before the next frame, its keys (`f`, `p`, `m`, `a`, `x`, `c`, `n`, `r`, `Alt+N`) do nothing and the bottom edge says `web is gone`; the next frame selects the row now in its place. `Alt+N` focuses the child that had the number on screen.

**Focus.** Keys drive one side. The dashboard opens on the list: ↑/↓ select, `⌂ Home` included. `Enter` or → moves into the details, where ↑/↓ (`k`/`j`) scroll a line, Page Up/Page Down a page, Home/End to the ends; ← or `Esc` goes back. The focused side has its title and edges in the accent colour. `f` and every other letter key work from both sides. Page Up/Page Down, Shift+↑/↓ and Home/End scroll the details or `?` help from the list too. Each child keeps its scroll position while the dashboard is open; `?` starts at the top. The bottom edge names the focused side's keys, for example `↑↓ select · Enter details · f focus pane · PgUp/Dn ⇧↑↓ Home/End scroll 12–40 of 130 · Tab tabs · Esc close`.

**Timeline.** Everything that happened with the child, oldest order first, all expanded:

- each order (`━━ order 2 · <first line of its Goal>`) with who sent it, when, its full Goal and Acceptance;
- each report with its status chip, time, `<branch>@<sha>` and full text (`Contract changes` in magenta, `Open questions` in amber, `follow-up typed in its pane` marked);
- each review with round, verdict, P0/P1 counts, reviewer, its model in full (`github-copilot/gpt-6.2-sol:high`, or `model not recorded`), duration and full output (or `verdict (not recorded)`); a report of an order saved as fixing a review (RB-2; orders from before it: the next report on another commit) shows `↻ fixes rv-1 · abc1234..def5678` with `git log --oneline` and `git diff --stat` of that range (`(checkout removed)` without the checkout);
- the gate's decisions (`◇ gate · held for you · you skipped the review`, `the lead skipped the review: docs only`, `– review cap (1/1): passed on unreviewed, merge on green tests`, `you started rv-2 by hand`);
- questions with who answered and the answer; infos (`◌ parked by lead: …`); cancels; close notes.

It's built only from records: the lead session, the child's `orders.json`, `reviews.json` and the name registry. What was never recorded reads `(not recorded)`. A closed child shows the same header and timeline, `m reopens it in a new pane: same session, name and cwd.`, or `checkout removed; spawn a fresh child` when its checkout is gone (`m` is then dim).

**Keys.** The key that is the selected child's next step lights up in its state colour; keys that don't apply are dim and do nothing. All keys: [reference.md](reference.md#dashboard-keys).

**What to do when a child…**

| Child | Next step |
| --- | --- |
| `?` asking you | `f`, answer the dialog in its pane |
| `?` asking the lead | Nothing: the lead answers. `a` answers it yourself |
| `◆` needs approval | `f`, approve or cancel its launch in its pane |
| `◆` review? | `f`, decide whether a reviewer checks it |
| `✗` BLOCK | `m` sends the findings back (the lead usually does) |
| `↻` fixing | Nothing: its findings went back; its next report decides |
| `●` waiting for next step | `m` sends an order, `c` closes it, `f` reads its pane, `n` asks the lead |
| `◇` lead reading / `◈` next order queued | Nothing: the lead has its report / its next message is on its way |
| `◌` parked | Nothing: the lead waits on purpose; `m` sends an order, `c` closes it |
| `✓` ready to close | `c` closes it |
| `✓` done · not merged | Merge its worktree branch, then `c` |
| `✗` failed or stalled | `p` peeks at what broke; `f` focuses its pane |
| working | Nothing; `p` peeks, `x` cancels the order |

### Home

The details of the `⌂ Home` row: what the flock is at, when nothing needs you.

```
├─ Children ─────────────────────┬─ Details ─────────────────────────────────────────────────────────────────┤
│ ›    ⌂ Home                    │ ⌂ Home                                                                    │
│   1› ⠋ ◆5 api                  │                                                                           │
│   2› ⠙ ◆6 web                  │ goal     ◎ Ship odds-api v2 with the new price format · active · 1/3      │
│   3› ○ ◆7 db                   │ checks                                                                    │
│                                │ ticket   ODDS-1                                                           │
│                                │                                                                           │
│                                │ Needs you                                                                 │
│                                │  Nothing needs you                                                        │
│                                │                                                                           │
│                                │ children 2 working · 1 idle                                               │
│                                │ unread   • 1 unread · M mark all seen                                     │
│                                │                                                                           │
│                                │ Latest events · e opens the Feed                                          │
│                                │   08:01 api ← lead: spawned with order 1 · Goal: ship the odds endpoint   │
│                                │   08:05 web ? asks YOU question 1: Which port?                            │
│                                │   08:09 api ✓ reported done on order 1 · feat/ODDS-1@abc1234              │
│                                │   08:16 api ◆ review rv-1 on order 1 @abc1234: OK                         │
│                                │   08:20 db ← you: info · schema frozen                                    │
│                                │                                                                           │
│                                │ switches ○ autospawn | ● autoclose | review ask ×1 · , settings           │
```

- The goal with its checks (`1/3`) and ticket; **Needs you**: each child that needs you, most urgent first, with its next key (`● web  asking … → a answer`), else `Nothing needs you`; the state counts and how many children are closed; the last 5 flock events; the switches.
- `Enter` (or →) moves into Home's details: ↑/↓ pick one of the events (the newest first) and `Enter` opens it as the Feed's `Enter` does: a child's event opens its timeline entry, any other one opens the Feed on it with its full text.
- `/fl` opens on Home when nothing needs you; `/fl progress` always does. With something to do it opens on that child, and Home is the list's top row.

### Feed

`e` (or `/fl feed`) shows the Feed tab: every flock event of every child, oldest first, the newest selected at the bottom on open. Each line is `HH:MM` and the event's chip, which starts with the child: `08:09 api ✓ reported done on order 1 · feat/odds@abc1234`, `08:05 web ? asks YOU question 1: Which port?`, `08:17 api ← lead: order 2 · Fix the P0`, `08:20 db ✗ exited with code 1`. Warnings are amber, errors red, and events you haven't seen yet bold.

```
├─ Feed · all children · all kinds ───────────────────────────────────────┤
│ (events before 2026-12-10 08:00 are in each child's timeline)           │
│   08:01 api ← lead: spawned with order 1 · Goal: ship the odds endpoint │
│   08:05 web ? asks YOU question 1: Which port?                          │
│   08:06 web ← you: answer to question 1 · 8080                          │
│   08:09 api ✓ reported done on order 1 · feat/odds@abc1234              │
│   08:10 api ◇ you chose review rv-1 @abc1234                            │
│   08:16 api ◆ review rv-1 on order 1 @abc1234: BLOCK · 1 P0 · 0 P1      │
│ › 08:20 db ✗ exited with code 1                                         │
├─────────────────────────────────────────────────────────────────────────┤
│ c child: all  k kind: all  Enter open  Tab next tab  ? keys  Esc back   │
╰ ↑↓ select · Enter open · c child: all · k kind: all · PgUp/Dn Home/End ─╯
```

- `c` filters by child: all, then each child with events in the list's order, then all again. `k` filters by kind: all, reports, questions (and their answers), reviews (and gate decisions), errors.
- `Enter` on an event of a child with an id (an order, question, review or report) switches to Children on that child's details, scrolled to its timeline entry, and counts the child as seen. On any other event it shows the event's full text under it; `Enter` again folds it. ↑/↓, Page Up/Page Down and End scroll through a long text first, then move to the next event.
- Only the last 500 events are drawn. Moving above the first one loads 500 more (`↑ 700 older events: move up to load`).
- `e` or `Esc` goes back to Children. The Feed keeps its filters and selection while the dashboard is open, also across the dialogs of other keys.

The feed starts with this version: a session with flock messages from before it shows `(events before <date> are in each child's timeline)` at the top. Every message a child sends the lead, every order, answer, info or cancel you or the lead send, and the review gate's decisions are events; [reference.md](reference.md#flock-event-log) lists them.

### Worktrees tab

`w` (or `/fl worktrees`) lists the flock worktrees of every repository this session's children used, one per line as [workflow.md](workflow.md#close) describes:

```
├─ Worktrees · 3 · 1 to prune ───────────────────────────────────────────────────────────────────────────────┤
│   ✓ prune  /Users/me/r/api/.worktrees/api-1a2b · feat/ODDS-1 · merged into main · clean · no child running │
│   • keep   /Users/me/r/web/.worktrees/web-3c4d · pi-intent/web-3c4d · not merged into main · clean · child…│
│ › • keep   /Users/me/r/web/.worktrees/docs-9f00 · feat/MINE-7 · not flock's (branch changed) · no child ru…│
│                                                                                                            │
│ feat/MINE-7 stays: not flock's (branch changed)                                                            │
├────────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│ Enter why kept  p prune all merged  Tab next tab  ? keys  Esc back                                         │
╰ ↑↓ select · Enter prune or why it stays · p prune all merged · Esc back ───────────────────────────────────╯
```

- `Enter` on a `✓ prune` line prunes it after the usual confirmation (`Prune 1 merged, clean worktree?`). On a `• keep` line it says why it stays: `not clean: uncommitted changes`, `a child is running in it`, `not merged into main`, `not flock's (branch changed)`. A worktree that isn't flock's is never pruned.
- `p` prunes every `✓ prune` one after one confirmation; with none, the tab says so.
- The list is read when the tab opens and again after a prune. The reason a worktree stays keeps the tab's last row, so it shows however long the list is.

### Goal tab

`g` (or `/fl goal`, `/fl goal show`) shows the goal:

```
├─ Goal · 1/3 checks ────────────────────────────────────────────────────────────────────────────────────────┤
│ ◎ Ship odds-api v2 with the new price format                                                               │
│                                                                                                            │
│ status   active                                                                                            │
│ ticket   ODDS-1                                                                                            │
│ lead may push, deploy-repo                                                                                 │
│                                                                                                            │
│ Checks · 1/3 checks                                                                                        │
│   ✓ 1. provider and consumer contract tests pass                                                           │
│ › • 2. docs updated                                                                                        │
│   • 3. deployed to nonprod                                                                                 │
├────────────────────────────────────────────────────────────────────────────────────────────────────────────┤
│ a add check  Space accept/uncheck  s new objective  t ticket  p pause  C complete  X clear  Tab next tab   │
│ ? keys  Esc back                                                                                           │
╰ ↑↓ select a check · Space accept/uncheck · Esc back ───────────────────────────────────────────────────────╯
```

| Key | Does | When |
| --- | --- | --- |
| `↑` / `↓`, `k` / `j` | Select a check, scrolled into view | |
| `PgUp` / `PgDn`, `Home` / `End` | Scroll the tab (a long objective) without moving the selection | |
| `a` | Add an acceptance check (an input opens) | active |
| `Space` | Accept the selected check, or uncheck an accepted one | active, with checks |
| `s` | Set a new objective (an editor opens); its checks start over, so with checks it asks first (`Replace the objective? Its 2 checks start over.`); the ticket and `lead-may` stay | always |
| `t` | Set the ticket key, or `none` | with a goal |
| `p` | Pause, or resume a paused goal | active or paused |
| `C` | Complete (asks first) | active |
| `X` | Clear (asks first) | with a goal |

Each runs the same `/fl goal` command. `lead-may` and `notes` are set with `/fl goal lead-may …` and `/fl goal notes …`.

### Filter and copy

`/` on the Children, Feed or Worktrees tab opens a filter line in place of the key bar; on Goal, Settings and Legend it does nothing.

```
├────────────────────────────────┴───────────────────────────────────────────────────────────────────────────┤
│ /port                                                                                                      │
╰ type to filter · Enter keep · Esc clear ───────────────────────────────────────────────────────────────────╯
```

- Typing filters the tab as you go, case-insensitive. Children: a child's name, intent, profile, branch, the current order's goal or its last report. Feed: the event's line and its full text, together with the `c` and `k` filters. Worktrees: the path and the branch.
- `Enter` keeps the filter and gives the keys back to the tab; `Esc` in the line clears it. All other keys go to the line while it is open. `/` again edits the kept text.
- A kept filter shows after its tab's name in the title, `[Children /port]`, and stays with that tab while the dashboard is open, also across the dialogs of other keys. `Esc` on a tab with a kept filter clears it before anything else.
- Children: `⌂ Home` always stays, and the `N›` numbers keep the panel's meaning, so `Alt+N` focuses the same child whether or not the filter shows it. When the selected child is filtered out, the first match is selected; a child key pressed before that shows says `api no longer matches the filter` instead of acting on the match. The Feed's `Enter` on a child the filter hides clears the filter. Worktrees: `p` still prunes every prunable worktree, shown or not.
- The line is part of the dashboard, not a dialog: the dashboard keeps the keyboard and shows the terminal cursor in the line.

```
╭ 🦆 ● flock · [Children /port] · 3 working ──────────── ○ autospawn | ○ autoclose | review off · , settings ╮
│ No goal · g to set one                                                                                     │
│ ↳ No recap yet · /flock recap to write one                                                                 │
├─ Children ─────────────────────┬─ Details ─────────────────────────────────────────────────────────────────┤
│      ⌂ Home                    │ ● web frontend  working                                                   │
│ › 2› ● web                     │                                                                           │
```

`y` copies the selected thing's full text: on Children, in the list the child's last report, in the details the timeline entry at the top of the view (when the header is at the top, the first entry with text in view), in Home's details the selected event; on the Feed the selected event's full text, else its line; on Worktrees the selected path; on Goal the objective and the checks as a markdown list (`- [x] tests pass`). It sends the text to the terminal with OSC 52 (inside tmux wrapped in its passthrough, which needs `set -g allow-passthrough on`) and also pipes it into `pbcopy`, `wl-copy` (under Wayland) or `xclip` when one is on `PATH`. The bottom edge says `copied 1.2 kB`; at most 100 kB are copied (`copied first 100 kB`); `nothing to copy` when there is nothing.

### Unread

A child has unread events when something happened with it after you last looked at it: you look at it when its details have the focus for a second, or when `Enter` in the feed opens it. Your own sends from the dashboard count as seen. A child that closes, whatever closed it (you, autoclose, its own exit or crash, an auto-exit child finishing, a reviewer's verdict, a close found at lead start), is seen up to its close: the lead has handled what it sent. Anything after the close (a late report, a reopen and what follows) is unread again.

- The list puts `•` before its name: `● • ◆3 api`.
- Its timeline has an amber `── new ──` rule before the first entry you haven't seen, kept where it was until you close the dashboard with `Esc`. There is none when you have never looked at the child or nothing is new.
- The feed shows its unseen events bold.
- The panel header and the dashboard title end in `• 2 unread`: how many children, closed ones included, have unread events. A narrow panel shortens it to `•2` with the counts, and drops it after the name and goal badge, before the switches.
- `M` on any dashboard tab marks every child seen now (`marked 2 children seen` on the bottom edge): the count, the list's `•`, the `── new ──` rules and the Feed's bold go. Home shows `unread   • 2 unread · M mark all seen` under the counts while any child has unread events.

When you last looked at each child is saved in the session (`flock_seen`), so it survives `/reload`.

Messages, answers and cancels from the dashboard take the same path as the lead's `subagent_message` (same ids and tracking). The lead gets a note without a turn, such as `You sent order wo-9 to "api": <first line>`; on screen it reads `You sent order 9 to api: <first line>`.

### Lead transcript

With `transcript` compact (the default, `/fl transcript`), the lead's pane shows each flock message as one line: the feed's chip for it and `· /fl`, e.g. `api ✓ reported done on order 3 · feat/X-1@abc1234 · /fl`. A line never wraps: it is cut with `…` and the tail stays. A question waiting for an answer ends in its key: `web ? asks YOU question 2: Ship v1 or v2? · /fl → a` (`→ f` for one asked in the child's pane). A report adds the review gate's state and `⇄ contract changes` when it has some. The `subagent`, `subagent_message` and `subagent_review` rows are one line too (`⊕ launched api (repo) on feat/X-1 · worktree …/api-1a2b`, `→ api order 4 queued · "Fix rv-1 findings"`, `◉ rv-3 started for api`); errors and refusals stay whole. The expand key shows the full box in place, and `full` shows boxes throughout. Display only: the model reads the same messages either way.

Where the full content is (`Ctrl+Alt+F` opens the dashboard):

| In the pane | Full content |
| --- | --- |
| report, result or close note, undelivered list, review verdict, `flock_review`, question, in-pane question, your dashboard sends | the child's timeline (`Alt+N`), or the feed (`e`) and `Enter` |
| reminder, takeover, inbox note, `n` (ask the lead) | the feed (`e`), `Enter` for the full text |
| `subagent` / `subagent_message` rows | the child's timeline: the order with its full text (`Alt+N`) |
| `subagent_review` row | the child's reviews (`Alt+N`), and the feed's gate event (`e`) |
| lead-role nudge, an automatic recap starting, a question still open in a child's pane (reminder) | the feed (`e`); these are no longer toasts |

## Settings tab

`/fl settings` (or `,` in the dashboard) shows the lead's eight settings in the dashboard's Settings tab:

```
├─ 🔧 Settings ──────────────────────────────────────────────────┤
│  › delegate     ● on                                           │
│    autospawn    ○ off                                          │
│    autoclose    ● on                                           │
│    review       off  [ask]  auto  always                       │
│    rounds       ‹ 1 ›                                          │
│    recap        ● on · 120 s                                   │
│    transcript   [compact]  full                                │
│    emoji        ● on 🦆 quack ops                              │
├────────────────────────────────────────────────────────────────┤
│ ↑↓ choose  Space/←→ change  Tab next tab  ? keys  Esc back     │
╰ ↑↓ choose · Space/←→ change · Esc back ────── Ctrl+Alt+D/S/C/R ╯
```

- With Telegram set up, a `telegram` row follows autoclose: `● on`, `○ off` or `● on · last call failed`. Toggling it runs `/fl telegram on|off`; unpaired, `on` says to run `/fl telegram pair` instead. Its state lives in the session's topic, not in `flock-settings`.
- ↑/↓ (`k`/`j`) choose a row. Space, ← or → toggle delegate, autospawn, autoclose, recap, transcript and emoji. ←/→ move the review mode either way and the rounds through 1…9, then unlimited; Space steps forward.
- Each change applies at once through the same path as its command. Turning delegate off asks first, like dashboard `o`; the dashboard then comes back on this tab and row. Autospawn, review and rounds are dim while delegate is off.
- Once this session has finished round-1 reviews, the rounds row also shows, dim and read-only, `round-1: 10 reviews · BLOCK 70% · P0+P1 1.7/review` over the last 10 of them ([why](review-gate.md#why-the-checklist)).
- The recap delay is shown, not edited: use `/fl recap delay <seconds>`. `Esc` goes back to Children.
- Pi saves all eight as one `flock-settings` entry on every change, so `/reload` and a resume restore them. A new session starts from `flock.defaults` in [config.json](reference.md#config-file): delegate on, autospawn off, autoclose off, review `ask`, rounds 1, transcript `compact`, emoji `on`; recap follows `PI_RECAP_AUTO` (on in the lead). Autospawn is restored only in the session that saved it, so a fork starts it from the default. Older `subagents-orchestrate` and `flock-review` entries still load. Children have none of these settings.

## Child card

Each child shows a card above its editor:

```
╭ ◆5 api · ⠋ WORKING · order 7 ───────────────────────────────────────── ~/workspace/api ╮
│ ◎ Ship odds-api v2 contract                                                            │
│ ↳ 4m ago · Routes done, wiring the v2 serializer                                       │
╰ /flock → Tools list ─────────────────────── claude-opus-5.5 • high · $0.84 · 8.1%/1.0M ╯
```

The header holds the badge and name, the phase in its state colour, the current order and the checkout. Below: the scoped goal (the work order's `Goal:` line), the latest recap with its age (or `No recap yet · /flock recap`), and the next step when the child needs you. The bottom edge names that next step and `/flock → Tools list`, then the model, cost and context use.

| Phase | Next step on the card |
| --- | --- |
| `○ IDLE` | No order running, no report pending |
| `◉ WORKING` | Running a turn |
| `◆ NEEDS APPROVAL` | `approve or cancel the launch below` |
| `? ASKING` | With a dialog open: `answer the question below`. Waiting for the lead: `Waiting for an answer · type it here, or /flock → a in the lead` |
| `● REPORTED` | Reported anything but `done`. As the lead marks it (`@pi-child-step`): `The lead is reading this report` (no pulse), `Waiting for the lead's next step · type here to continue yourself, or /flock → Back to lead`, `Next order queued · it starts here shortly`, `Parked by the lead · <first line>`. Otherwise `Reported · type here to continue, or /flock → Back to lead`. A turn you type that ends in a `Status:` line goes to the lead as a follow-up report on the same order |
| `✓ READY TO CLOSE` | `Ready to close · /quit closes this pane, or /flock → Back to lead` |
| `✓ DONE · NOT MERGED` | In a flock worktree whose branch isn't merged into the main checkout's current branch, or with uncommitted changes (checked at most every 10 s): `Not merged · merge this worktree's branch, then /quit closes this pane` |
| `Ⅱ INTERRUPTED` | `Interrupted · type here to continue, or /flock → Back to lead` |
| `✗ FAILED` | `Failed · model error: <first line> (N attempts) · retry here, or /flock → Back to lead`, else `Failed · read the error above, retry here, …` |

- Review phases (`◉ UNDER REVIEW`, `✗ BLOCK`, `↻ FIXING rv-1`, `◆ REVIEW?`, `◇ LEAD DECIDING`) replace `READY TO CLOSE`: see [review-gate.md](review-gate.md#where-reviews-show).
- The last report's outcome stays through turns you type; the next work order replaces it.
- Under 70 columns or 20 rows the card shrinks to its two edges: `╭ ⠋ ◆5 api · order 7 ─╮` over `╰ <next step, else goal, else /flock → Tools list> ─ <footer> ╯`, with shorter next-step texts.
- Auto-exit children get the same card. The tools list stays hidden: `/flock` → **Tools list** (or `Ctrl+Alt+O`) shows it.
- `/flock` in a child offers **Back to lead** (also `/flock lead`), **Progress** (persistent children) and **Tools list**. `/flock recap` works there too.

## Pi's footer

pi-flock replaces Pi's two-line footer with an empty one in the lead and every child, so each pane gets 2 lines back. The useful parts move into flock's frames:

- **Lead:** right end of the panel's bottom edge, or of its one-line form: `⎇ main · gpt-5 • medium · $3.21 · 12.4%/400k`.
- **Child:** right end of the card's bottom edge, without the branch: `claude-opus-5.5 • high · $0.84 · 8.1%/1.0M`.

The numbers are Pi's own: cost sums every entry, sub-agent usage included; context use is amber over 70%, red over 90%, `?%` right after a compaction. A narrow edge drops the branch, then the model, then the cost. Pi's token counts, the cwd line, the `(auto)` compaction mark and other extensions' `setStatus` texts no longer show. A session without a UI keeps Pi's footer.

A finished child's result in the lead's transcript has its own context gauge (`18.0%/200k`). Its context window comes from Pi's model registry for the provider and model the child ran. Without a registry entry, on a registry error, or for a result saved by an older pi-flock (no provider recorded), pi-flock guesses by model family (claude 200k, gemini 1M, gpt-4o/4.1 128k); an unknown model shows a window-less `Nk ctx`.

## Pane borders

If your window has pane border status off, pi-flock turns on top borders and labels each child pane `◆<pane id> <name>` in a badge colour that tells children apart. The phase follows in its state colour:

```
── 🦆 lead · pi-flock ──────────────────────────── [⤢ zoom] [⧉ float]
── [⤢] ◆2 api · ⠹ working ─────────────────────── [⧉ float] [✕ close]
── [⤢] ● ◆4 web · asking ───────────────────────── [⧉ float] [✕ close]
── [⤢] ◆3 events · ✓ READY TO CLOSE ────────────── [⧉ float] [✕ close]
```

- Phase words: `working` (with a spinner), `asking`, `needs approval`, `reported`, `✓ READY TO CLOSE`, `✓ DONE · NOT MERGED`, `interrupted`, `failed`, `idle`, and the review states `◉ REVIEWING`, `◆ REVIEW?`, `◇ LEAD DECIDING`, `✗ BLOCK`, `↻ FIXING`, `! REVIEW FAILED` in place of `✓ READY TO CLOSE`. With emoji on they lead with the state's emoji (`🏁 READY TO CLOSE`, `❓ asking`): [Quack Ops glyphs](#quack-ops-glyphs).
- An unfocused child pane's border line takes the phase colour.
- A child asking a question or with a report to read gets a reversed ` ● ` before its label.
- An unmerged done child publishes `@pi-child-unmerged`; `@pi-child-phase` stays `done`. A pane from an older pi-flock that publishes `review` reads `reported`.
- A reviewer pane reads `rv-1 ▸ api` in `api`'s badge colour. The lead pane reads `🦆 lead · <session name or directory>`, and shows `● NEEDS YOU` while its own dialog waits. Other panes keep their tmux label.
- With tmux mouse mode on, the right side has buttons (tmux 3.8 draws them as `[f] [z] [x]`; pi-flock labels them): `[⤢ zoom]`/`[⤡ unzoom]` (on child panes the short `[⤢]` at the left edge), `[⧉ float]`/`[⧉ dock]` (tmux 3.8+), and `[✕ close]`, which asks before killing the child. The lead pane has no close button.
- pi-flock leaves your own border format alone and upgrades formats written by earlier versions.

## Colours

One colour per state: blue working, amber asking and needs approval, magenta reported and waiting, green ready to close, orange interrupted, red failed, grey idle and parked. Asking, needs approval and waiting for next step pulse to bold-inverse; lead reading, next order queued, parked and a reported child you typed in stay calm; failed stays steady red. The `◆` badge colour says which child, not its state. The panel follows the phase a child publishes; activity data only adds the tool label and flags a stall.

`l` in the dashboard (or `/fl legend`) opens the Legend tab with the full key, with Reported and Reviews blocks. `PI_FLOCK_REDUCED_MOTION=1` stops spinners (the duck's too), pulses and blinking. Emoji and puns: [Quack Ops](#quack-ops).

## Quack Ops

The `emoji` setting (on by default; `/fl emoji [on|off]`, Settings, `flock.defaults.emoji`) puts emoji and a light duck pun in the panel, the dashboard, the Feed, the transcript's chips and tool rows, the child card and some notices, and emoji state glyphs in the panel, the dashboard, the Legend and the pane borders ([glyphs](#quack-ops-glyphs)). Off draws the plain text and glyphs. Either way:

- It is display only. What the lead's model reads (message content and details, prompts, guidelines) and the stored flock events don't change; the Feed's filters match the event's own text.
- The `🦆` in the panel and dashboard title stays. So do the `1›` Alt+N numbers and the braille spinner.
- One joke per line at most, and never in place of an error: an error still says what failed and what to do, with an emoji before it at most. Each pun keeps the plain words around it.
- Flair is the first thing to drop: a line whose flair doesn't fit is drawn plain before anything else is cut (a key, an error, a stat), and a joke-only line (the help's, the Legend's Quack Ops lines) is left out. Lines already on screen, tool rows included, follow `/fl emoji` at once.
- Every emoji is one code point with `Emoji_Presentation=Yes`, no VS16 or ZWJ sequence, no skin tone or flag; 2 columns in pi-tui and tmux 3.8 (checked with `#{cursor_x}` in a pane and a border drawn by a real tmux client).
- A child's card follows the lead's switch (`@pi-lead-emoji` on the lead's pane) at its next refresh; a child without a lead pane takes `flock.defaults.emoji`.

| Where | Off (plain) | On |
| --- | --- | --- |
| Tool row, launching | `⊕ launching api` | `🥚 incubating api…` |
| Tool row, launched | `⊕ launched api (repo) on feat/X-1 · worktree …/api-1a2b` | `🐣 api hatched (repo) on feat/X-1 · 🪺 nest …/api-1a2b` |
| Tool row, reopened | `⊕ reopened api · order 2 queued` | `🐣 reopened api · order 2 queued` |
| Tool row, review started | `◉ rv-3 started for api` | `◉ rv-3 started for api · 🦉 reading your diff…` |
| Tool row, refusal or error | `<reason>` | `418 I'm a duck: <reason>` (the reason intact) |
| Chip / Feed, review started | `api ◆ you started review rv-2 …` | `… · 🦉 reading your diff…` |
| Chip / Feed, review OK | `api ◆ review rv-3 … OK · by gpt-6.2-sol` | `… · LGTM: looks good to mallard 🦆` |
| Chip / Feed, review BLOCK or P0/P1 | `api ◆ review rv-2 … BLOCK · 1 P0 · by gpt-6.2-sol` | `… · 🦆 rubber duck says no` |
| Chip / Feed, the fix order after it | `api ← lead: order 4 · Fix rv-2 findings` | `… · 🩹 patching` (also the `→ api order 4 queued` row) |
| Chip / Feed, report past the review cap | `api ✓ reported done on order 5` | `… · 🧢 cap reached: no more ducks were harmed` |
| Chip / Feed, failed report or error | `api ✗ reported failed on order 1` | `… · 🍳 scrambled`; DNS (`ENOTFOUND`): `· 📡 DNS said no`; a timeout: `· ⌛ the model went for coffee` |
| Feed, a child's shell timeout (CH-1) | `api shell command timed out after 2h` | `⌛ api shell command timed out after 2h` |
| Feed, a child's compaction between orders (CX-1) | `api compacted 812k → ~120k` | `📦 api compacted 812k → ~120k` (also `📦 api compaction failed: …`) |
| Chip / Feed, review failed | `api ◆ review rv-2 failed` | `… · 🍳 scrambled` |
| Chip / Feed, auto-exit child done | `worker ✓ finished: …` | `… · exit 0 🫡` |
| Chip / Feed, closed | `api ○ closed by you` | `… · 🪶 left the flock` |
| Feed, the session's 42nd report | `api ✓ reported done on order 9` | `… · 🐟 so long, and thanks for all the reports` |
| Panel and dashboard, no children | `no children` | `💤 no children, the pond is quiet` |
| Panel bottom line, ready to close | `✓ db is ready to close · /flock then c` | `🏁 db is ready to fly south · /flock then c to close` |
| Panel row, parked | `↳ parked by lead: "…"` | `↳ 🛌 parked by lead: "…"` |
| Panel header, dashboard Home | `• 6 unread` | `📬 6 unread` (narrow: `•6` either way) |
| Dashboard `M` | `marked 2 children seen` | `📭 inbox zero. Achievement unlocked. marked 2 children seen` |
| Dashboard tabs | `Children Feed Worktrees Goal Settings Legend` | `🐥 Children 🍞 Feed 🪺 Worktrees 🥅 Goal 🔧 Settings 📜 Legend`; narrower, the whole title plain: the tabs, then the current one alone |
| Tab headings | `Feed · …`, `Worktrees · …`, `Goal · …`, `⚙ Settings`, `Legend · …` | `🍞 Feed · …`, `🪺 Worktrees · …`, `🥅 Goal · …`, `🔧 Settings`, `📜 Legend · …` |
| Home heading | `⌂ Home` | `🏡 Home` (the list's `⌂ Home` row keeps its column) |
| Home, nothing needs you | `Nothing needs you` | `Nothing needs you. Go touch grass 🌱` |
| Home and Feed, no events | `No events yet.` | `🍞 No events yet: no crumbs` |
| Worktrees, none | `No flock worktrees in the repos …` | `🪺 No nests: no flock worktrees in the repos …` |
| Worktrees `p`, nothing | `No flock worktrees to prune.` | `🧹 No flock worktrees to prune.` |
| Prune notice | `Pruned 3 worktrees and their branches.` | `🧹 Swept 3 empty nests: pruned 3 worktrees and their branches.` |
| Goal tab, every check accepted | `Goal · 3/3 checks` | `🥅 Goal · 3/3 checks · 🏆 all checks green, ship it (responsibly)`; Home's goal line ends in `🏆` |
| Settings row | `emoji ○ off` | `emoji ● on 🦆 quack ops` |
| Legend | | a Quack Ops block: what each emoji stands for |
| `?` help | | `🦆 Quack Ops: , → emoji or /fl emoji off for plain text. git blame says it was the duck.` |
| Child card, ready to close | `Ready to close · /quit closes this pane, …` | `🏁 Ready to close and fly south · /quit closes this pane, …` |
| Child card, parked | `Parked by the lead · <info>` | `Parked by the lead, 🛌 napping by the pond · <info>` |
| Child card, failed | `Failed · <error> · retry here, …` | `🍳 Failed · <error> · retry here, …` |
| Child card, under review, BLOCK, fixing | `Under review rv-2 · …`, `BLOCK — fix order expected (…)`, `Fixing rv-2 · …` | `🦉 Under review …`, `🦆 BLOCK — …`, `🩹 Fixing …` |
| Notices | `Flock mode on`/`off`, `Pane %5 is no longer available`, `No open child named x`, a refused dashboard send | `🦆 Flock mode on`, `💤 Flock mode off`, `👻 Pane %5 is no longer available`, `🔍 No open child named x`, `418 I'm a duck: <reason>` |
| `/fl emoji` notice | | on: `🦆 Quack Ops on: …`; off: `Emoji off: plain text … The duck in the title stays; it has tenure.` |

### Quack Ops glyphs

With emoji on, the state glyphs are emoji too. Every glyph slot is then 2 columns: a 1-column glyph (the spinner, `◉` under reduced motion) gets a space after it, so the columns stay put.

| State | Off | On |
| --- | --- | --- |
| working | `⠋` (spinner; `◉` under reduced motion) | `⠋ ` (the spinner, padded) |
| asking | `?` | `❓` |
| needs approval | `◆` | `🛂` |
| reported | `●` | `📨` |
| lead reading | `◇` | `📖` |
| next order queued | `◈` | `📮` |
| parked | `◌` | `🛌` |
| waiting for next step | `●` | `⏳` |
| ready to close, done · not merged | `✓` | `🏁` |
| idle | `○` | `💤` |
| interrupted | `Ⅱ` | `🛑` |
| stalled | `✗` | `🧊` |
| failed | `✗` | `🍳` |
| starting | `◌` | `🥚` |
| review? | `◆` | `🙋` |
| lead deciding | `◇` | `👔` |
| reviewing | `◉` | `🦉` |
| OK | `✓` | `🆗` |
| BLOCK | `✗` | `🚫` |
| fixing | `↻` | `🩹` |
| review failed | `!` | `🙈` |
| review skipped | `–` | `🦘` |
| review cap | `–` | `🧢` |
| goal badge | `◎ goal active`, `Ⅱ goal paused`, `✓ goal done` | `🥅 goal active`, `💤 goal paused`, `🏆 goal done` |

- Where: panel rows and nested reviewer lines, the dashboard list, Home's Needs you, a child's details head, review chips (panel, list, reviews), the bottom line's attention glyph, the Legend, the `?` help's table and the goal badge. The switches keep `●`/`○` in both modes (panel header, one-line panel `🦆 ● flock`, dashboard, Settings). Narrow header counts read `1🦆 1❓ 1⏳ 1🏁` (a working child counts as the duck). The timeline, the transcript's chips and boxes, the child card and report badges (`✓ ◐ ! ✗ ⊘ ◆`) keep the plain glyphs.
- Emoji ignore the foreground colour: the state colour stays on the state word, the label and the border text, so nothing depends on the glyph's colour.
- Emoji never change a layout. The panel, the dashboard's Children tab and the Settings rows are drawn twice on every render, with the emoji glyphs and with the plain ones; the emoji version is shown only when it reads the same as the plain one but for the glyphs: the same lines, rows, order, inline snippets and cuts. Otherwise the plain glyphs are shown for the whole surface, never mixed in a column; the flair (QO-1) still follows its own rules. Within a line, the header tries each of its steps with the emoji, then the same step plain, before dropping anything; the bottom line and the dashboard title are plain when they don't fit whole. The Legend and the `?` help are scrolled bodies: they keep the emoji at any width of 30 columns or more (a line may wrap differently; nothing is cut) and are plain below that.
- A reviewer line's glyph sits in the child rows' glyph column (`│ 1› 🏁` / `│  ↳ ⠸  rv-1`).
- Legend: every key is a column wider, glyph-less ones too, so the meanings stay aligned; Quack Ops adds `🧊 stalled  🥚 launching  🧢 review cap` and the goal badges.
- Pane borders lead the phase with its emoji: `🏁 READY TO CLOSE`, `🏁 DONE · NOT MERGED`, `🙋 REVIEW?`, `👔 LEAD DECIDING`, `🦉 REVIEWING`, `🚫 BLOCK`, `🩹 FIXING`, `🙈 REVIEW FAILED`, `❓ asking`, `🛂 needs approval`, `📨 reported`, `🛑 interrupted`, `🍳 failed`, `💤 idle`; working keeps its spinner. A child follows the lead's `@pi-lead-emoji` and marks its own pane `@pi-child-emoji`, which the border format reads. Borders written by earlier versions are still recognised and upgraded.

A 104-column panel with six children (its header steps down plain: the emoji counts don't fit beside the goal badge):

```
╭ 🦆 ● flock · ◎ goal active · ABC-1 · 1? 1◆ 1Ⅱ 1✗ 1✗ 1✓ ────── ○ autospawn | ○ autoclose | review off ╮
│ ◎ Ship odds v2 · 1/1 checks                                                                          │
│ 1› 🧊 01:01  ◆91 api (worker)                                                                stalled │
│ 2› ❓ 01:01  ◆92 web (worker)                                              asking · question 2 → YOU │
│   ↳ asks YOU: "Ship v1 or v2?" · /flock → a to answer                                                │
│ 3› 🛂 01:01  ◆94 ops (worker)                                                         needs approval │
│ 5› 🍳 01:01  ◆96 cli (worker)                                                                 failed │
│ 4› 🛑 01:01  ◆95 docs (worker)                                                           interrupted │
│ 6› 🏁 01:01  ◆93 db (worker)                                    ready to close · /flock → c to close │
╰ ❓ web needs your answer · /fl then a ───────────────────────────────────────────────── main · $0.12 ╯
```

Headers at 200 and 80 columns: `╭ 🦆 ● flock · 🥅 goal active · ABC-1 · 1 working · 1 asking · 1 waiting for next step · 1 idle · 1 ready to close ─…`, `╭ 🦆 ● flock · 1🦆 1❓ 1⏳ 1💤 1🏁  ○ autospawn | ○ autoclose | review off ╮` (while a child works the slot after the duck spins, `🦆⠋● flock`; the title keeps its width).

## Layout, peek and focus

- The lead keeps the left column. Children fill columns to its right, at most two panes per column; when every column is full a new one opens at the right edge. Columns share the width equally and panes in a column share its height, rebalanced when a child opens or closes.
- `/fl peek [name]` (dashboard `p`) shows a child's screen in a large tmux popup without changing the layout; any key closes it. tmux older than 3.2 gets a Pi overlay instead.
- `/fl focus [name]` (dashboard `f`) moves tmux focus to the child. Without a name, both commands let you pick.
- In the lead, `Ctrl+O` expands collapsed result messages.
