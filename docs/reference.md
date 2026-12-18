# Reference

Tools, commands, dashboard keys, configuration, environment variables, profiles and troubleshooting.

- [Tools](#tools)
- [Commands](#commands)
- [Dashboard keys](#dashboard-keys)
- [Lead shortcuts](#lead-shortcuts)
- [Config file](#config-file)
- [Environment variables](#environment-variables)
- [Profiles](#profiles)
- [Troubleshooting](#troubleshooting)

## Tools

The spawning tools are active only while flock mode is on.

| Tool | Where | Use |
| --- | --- | --- |
| `subagent({ agent, task, name?, cwd?, model?, intent?, worktree?, branch?, repo?, context_files? })` | lead | Launch a profile in a new pane. `cwd` sets the directory, `model` overrides the profile's model, `intent` labels a workstream, `worktree` forces a fresh worktree, `branch` names a new worktree's branch, `repo` clones a Git URL, `context_files` lists files to read first. See [delivery.md](delivery.md). |
| `subagent_message({ name, message, kind?, re? })` | lead | Send an `order`, `answer`, `info` or `cancel`, or reopen a closed child. See [message delivery](delivery.md#message-delivery). |
| `subagents_list()` | lead | List the profiles this session can spawn. |
| `subagent_review({ name, note?, skip?, reason?, sha?, record? })` | lead, review gate not `off` | Start the gate's reviewer on a waiting report, or skip it with a `reason` (`auto`, or a report handed over with `l`). `record: { sha, verdict, p0?, p1?, p2?, reviewer?, text? }` records a review the lead ran itself. See [review-gate.md](review-gate.md#auto-the-lead-decides) and [Round cap](review-gate.md#round-cap). |
| `ask_user_question({ question, details?, options?, multiSelect? })` | lead | Ask you in a dialog in the lead pane. `options` are `{ label, description?, value? }`. See [workflow.md](workflow.md#the-lead-asks-you). |
| `ask_question({ question, audience?, options?, multiSelect? })` | child | Ask for a decision. `audience: "orchestrator"` (default) asks the lead and waits for `answer re q-N`. `"user"` opens a dialog in the child's pane and returns `User answered: …` or `User cancelled the question.`; the answer stays in the child's transcript, so never type secrets. `options`: max 6, `{ label, description? }`; `multiSelect` joins answers with `, `. |
| `safe_bash` | child with `safe_bash` in `tools` | `bash` that blocks destructive commands (`sudo`, `rm -rf /`, `curl … \| sh` and similar). `scout`, `reviewer` and `oracle` use it. |

## Commands

`/flock` and `/fl` are the same command, in the lead and in child panes. Tab completes actions, child names, goal subcommands, recap settings, profiles and `on`/`off`; each setting shows its current value and shortcut (`as` reads `autospawn — currently ○ off · Ctrl+Alt+S`). A missing child name, goal text or profile opens a picker or editor; an unknown action opens the dashboard. Goal actions don't start an agent turn.

| Command | Use |
| --- | --- |
| `/fl` | Open the [dashboard](ui.md#flock-dashboard) (`Ctrl+Alt+F`). |
| `/fl settings` | The dashboard's [Settings tab](ui.md#settings-tab) (dashboard `,`). |
| `/fl progress` | The dashboard on [Home](ui.md#home): goal and checks, what needs you, state counts, the latest events. |
| `/fl feed` | The dashboard's [Feed](ui.md#feed) tab (dashboard `e`). |
| `/fl legend` | The dashboard's Legend tab: what each state colour, glyph and mark means (dashboard `l`). |
| `/fl focus [name]` / `peek [name]` | Focus a child's pane, or show its screen in a popup. |
| `/fl close [name]` | Kill a child's pane after a confirmation. |
| `/fl worktrees` | The dashboard's [Worktrees tab](ui.md#worktrees-tab): prune the merged, clean ones (asks first). See [workflow.md](workflow.md#close). |
| `/fl spawn <profile> [task]` | Ask the lead to spawn a profile; without a task an editor opens. Needs flock mode on. |
| `/fl goal set\|check\|uncheck\|lead-may\|notes\|ticket\|pause\|resume\|complete\|clear` | The goal. See [workflow.md](workflow.md#goal). `/fl goal` alone or `/fl goal show` opens the dashboard's [Goal tab](ui.md#goal-tab). |
| `/fl recap` | Write a recap of this session now. |
| `/fl recap on\|off\|status` | Automatic recaps on or off for this session, or show them, the idle delay and the model. |
| `/fl recap delay <seconds>` | Idle seconds before an automatic recap (1–86400). |
| `/fl on\|off` | Flock (delegate) mode. `off` asks first while children are open or autospawn is on; when already off it changes nothing. |
| `/fl autospawn [on\|off]` | Skip or restore launch approval; no argument toggles. Short: `/fl as`. |
| `/fl autoclose [on\|off]` | Close finished children by themselves; no argument toggles. Short: `/fl ac`. |
| `/fl review [off\|ask\|auto\|always]` | The [review gate](review-gate.md); no argument cycles. Short: `/fl rv [mode]`. |
| `/fl review rounds <n\|unlimited>` | Reviews per fix loop. Short: `/fl rr <n\|unlimited>`. |
| `/fl review <child>` | Review the commit of the child's last report now, in any mode (dashboard `r`). |
| `/fl transcript [compact\|full]` | Flock messages and the `subagent`, `subagent_message` and `subagent_review` rows in the lead's pane: one line each, the whole in `/fl` or the expand key (`compact`), or boxes (`full`); no argument toggles. Display only. |
| `/fl emoji [on\|off]` | [Quack Ops](ui.md#quack-ops): emoji and duck puns in the panel, dashboard, chips, cards and notices, or plain text; no argument toggles. Display only. |
| `/fl telegram [status\|pair\|revoke\|on\|off\|relay-secret]` | The [Telegram bot](telegram.md): base URL, token source, bot, pairing, poller, topic and Mini App pushes (`status`, also with no argument); a one-time code to send as `/pair <code>` (`pair`); forget the paired user (`revoke`); publish this lead session to its own topic with a pinned status card, or stop (`on`, `off`); make the [Mini App](miniapp.md) relay's secret in the Keychain and show its hash for the relay (`relay-secret`). |

In a child pane, `/flock` (or `Ctrl+Alt+F`) offers **Back to lead** (first, so Enter takes it; also `/flock lead`), **Progress** (persistent children) and **Tools list** (`Ctrl+Alt+O`). `/flock recap` works there too.

## Dashboard keys

**Every tab.**

| Key | Action |
| --- | --- |
| `Tab` / `Shift+Tab` | Next / previous tab: Children · Feed · Worktrees · Goal · Settings · Legend. |
| `e` / `w` / `g` / `,` / `l` | Feed / Worktrees / Goal / Settings / Legend tab; on its own tab, back to Children. |
| `M` | Mark all seen: every child, live or closed, counts as seen now; `• N unread`, the list's `•`, the `── new ──` rules and the Feed's bold go. Saved like any other seen mark (`flock_seen`). |
| `?` | The current tab's keys, then these; on Children also what to do in each state. |
| `Alt+1…9` | Focus the pane of the child numbered `N›`. |
| `Esc` | A kept `/` filter on the tab: clear it first. Then on another tab: back to Children. On Children: from the details back to the list, from the list close the dashboard. |

**Children tab.**

| Key | Action |
| --- | --- |
| `↑` / `↓`, `k` / `j` | In the list: select `⌂ Home`, a child or one of its review lines. In the details: scroll a line; in Home's, pick one of the latest events. |
| `Enter` / `→` | Move into the details. On a review line: scroll to that review; on a running one, `Enter` focuses its reviewer's pane. In Home's details, `Enter` opens the selected event like the Feed's `Enter`. |
| `←` | From the details back to the list. |
| `PgUp` / `PgDn`, `Shift+↑` / `Shift+↓`, `Home` / `End` | Scroll the details or `?` help, from either side. |
| `f` | Focus the child's pane (closes the dashboard). On a `review?` child (`f decide`): open the review dialog. |
| `p` | Peek at the child's screen. |
| `m` | Message the child: answer (first while a question to the lead is open), new order or info. On a closed child, `m reopen` writes its next order and reopens it after the launch preview. When another live child in a different repo reported cross-repo contract changes, `m` also offers `Relay contract from <child> (order N)`. |
| `a` | Answer the child's question to the lead; with several, pick one. A dialog in the child's pane is answered there (`f`). |
| `x` | Cancel an order (asks first: `Cancel order 7 for api? — <first line>`). With several, pick one; the running one is listed first. |
| `c` | Close the child (asks first). |
| `n` | Ask the lead for the next step of a child waiting for one; once per lead run. |
| `r` | Review now: the commit of the child's last report, else its checkout's `HEAD`. |
| `s` | Spawn a profile: pick it, name the child (empty takes the free default such as `repo-2`; a taken name is asked again), write the task. |
| `o` | Delegate (flock mode) on or off. Turning it off with children open or autospawn on asks first and says open children keep working and can still report. |
| `u` | Autospawn on or off. |
| `d` | Autoclose on or off. |
| `v` | Review gate off → ask → auto → always. |
| `/` | Filter the list by name, intent, profile, branch, the current order's goal or the last report (case-insensitive). `⌂ Home` stays; `Alt+N` numbers don't change. |
| `y` | Copy. In the list: the child's last report. In the details: the timeline entry at the top of the view (above the timeline, the first entry with text in view); in Home's details, the selected event. |

**Feed tab** ([ui.md](ui.md#feed)): `↑` / `↓` select an event (no `j`/`k`), `PgUp` / `PgDn`, `Home` / `End`; `c` cycles the child filter (all → each child with events → all); `k` cycles the kind filter (all → reports → questions → reviews → errors); `Enter` on an event of a child with an id opens that child's timeline at its entry in Children, on any other event shows its full text under it (again folds it; the keys above scroll through a long one before they move on); `/` filters by the event's text and full text, with the child and kind filters; `y` copies the selected event's full text, else its line.

**Worktrees tab** ([ui.md](ui.md#worktrees-tab)): `↑` / `↓`, `k` / `j` select; `Enter` prunes the selected worktree when it is merged, clean, idle and flock's (asks first), else says why it stays; `p` prunes all of those (asks first), filtered out or not; `/` filters by path and branch; `y` copies the selected path.

**Goal tab** ([ui.md](ui.md#goal-tab)): `↑` / `↓`, `k` / `j` select a check; `PgUp` / `PgDn`, `Home` / `End` scroll; `a` add a check; `Space` accept or uncheck the selected one; `s` set a new objective; `t` ticket; `p` pause or resume; `C` complete (asks first); `X` clear (asks first); `y` copies the objective and its checks as a markdown list (`- [x] …`).

**Settings tab** ([ui.md](ui.md#settings-tab)): `↑` / `↓`, `k` / `j` choose; `Space`, `←` / `→` change.

**Legend tab:** `↑` / `↓`, `k` / `j`, `PgUp` / `PgDn`, `Home` / `End` scroll.

**Filter and copy** ([ui.md](ui.md#filter-and-copy)): `/` opens a one-line filter in place of the key bar on Children, Feed and Worktrees (nothing on the other tabs). Typing filters live; `Enter` keeps the filter and gives the keys back to the tab, `Esc` in the line clears it. A kept filter shows in the tab bar as `[Children /api]`, stays with its tab while the dashboard is open (also across dialogs), and is the first thing `Esc` clears. `y` copies with OSC 52 (wrapped for tmux when `$TMUX` is set) and also pipes into `pbcopy`, `wl-copy` (under Wayland) or `xclip` when one is on `PATH`; the bottom edge says `copied 1.2 kB`, `copied first 100 kB` (the cap) or `nothing to copy`.

`o`, `u`, `d` and `v` flip in place; only delegate off, when it asks first, closes the dashboard for its question and reopens it. After each dialog the dashboard comes back where it was: same tab, child (or Home), side and scroll ([ui.md](ui.md#flock-dashboard)).

### Flock event log

The lead keeps one TUI-only `flock_event` entry per flock event in its session (`pi.appendEntry`, never sent to the model): `{ v: 1, ts, kind, level, child?, re?, text, detail?, envelope? }`. `kind` is one of `report`, `result`, `review`, `gate`, `question`, `answer`, `order`, `info`, `status`, `undelivered`, `takeover`, `close`, `note`, `error`; `level` is `info`, `warn` or `error`; `re` is the order, question or review id (`wo-3`, `q-2`, `rv-1`); `text` is one line of at most 120 characters (`api ✓ reported done on order 3 · feat/x@abc1234`); `detail` is the full text; `envelope`, on report events only, is the report's handoff envelope (its file name in the child's `.reports/`), so `Enter` in the feed opens that report and not the order's latest (events without it open the order's latest report). What each message to the lead records:

| Message to the lead | Event kind |
| --- | --- |
| `subagent_report` | `report` |
| `subagent_result` | `close` (closed by you, auto-closed, ended while the lead was away), `result` (an auto-exit child's result), `error` (it failed) |
| `subagent_review` | `review` (of the reviewed child, `re` = `rv-N`) |
| `flock_review` | `review` (you started it by hand) |
| `subagent_question` | `question` |
| `subagent_user_question` | `question` (asked in its pane), `answer` (answered or cancelled there) |
| `subagent_status` | `status` (reminders, stalls) |
| `subagent_undelivered` | `undelivered` |
| `subagent_takeover` | `takeover` |
| `subagent_inbox_note` | `note` |
| `flock_user_message` | `order`, `answer` or `info` (a cancel is an `order` event) |
| `flock_ask_lead` | `note` |
| `orchestrator_info` (in the child) | none in the child; the lead's or your info is an `info` event in the lead |

The lead's own sends are events too: a spawn or order (`order`), an answer, info or cancel through `subagent_message`, a failed send (`error`), and its `subagent_review` decisions (`gate`); so are the review gate's decisions on a held report (`gate`). A child's `shell-timeout` report (CH-1) is a `note` event (warn, `api shell command timed out after 2h`, the real timeout; the Feed draws `⌛ ` before it while emoji are on) with no message. So is its compaction between orders (CX-1, [Child context](#child-context)): `api compacted 812k → ~120k` (info) or `api compaction failed: <reason>` or `api compaction stuck` (warn), drawn with `📦 ` while emoji are on. Status that used to be a toast is an event instead (DX-5): the lead-role nudge (`note`, warn), an automatic recap starting (`note`) and the reminder of a question waiting in a child's pane (`status`, warn). A message records its event once, when it lands in the lead session; one already there from before a `/reload` records nothing again. The events are read back from the session branch on start, `/reload`, resume and `/tree`; the feed and the unread marks read only that in-memory index. A child records nothing.

`flock_seen` entries (`{ v: 1, child, ts }`) keep when you last looked at each child. A session with flock messages from before the log gets one `flock_events_since` entry (`{ v: 1, since }`) when it loads; there is no backfill.

## Lead shortcuts

| Key | Does | Same as |
| --- | --- | --- |
| `Ctrl+Alt+F` | Open the dashboard (in a child: the `/flock` menu) | `/fl` |
| `Ctrl+Alt+D` | Toggle delegate (flock mode) | `o` |
| `Ctrl+Alt+S` | Toggle autospawn | `u` |
| `Ctrl+Alt+C` | Toggle autoclose | `d` |
| `Ctrl+Alt+R` | Cycle the review gate | `v` |
| `Alt+1` … `Alt+9` | Focus the pane of the child numbered `1›` … `9›` on the panel and dashboard rows ([details](ui.md#focus-a-child-alt19)); past the last child, nothing | `/fl` → select → `f` |
| `Ctrl+Alt+O` | Show or hide a child's tools list (child panes) | `/flock` → Tools list |
| `Ctrl+O` | Expand collapsed result messages | |

`Ctrl+Alt+D/S/C/R` and `Alt+1…9` work only in the lead. Some terminals swallow `Alt` and `Ctrl+Alt` keys: see [Troubleshooting](#troubleshooting).

## Config file

Copy [`config.json.example`](../config.json.example) to `config.json` in the installed package's root. Without `config.json`, pi-flock reads the example. `status.enabled` is required. An unknown key inside `status`, `flock`, `flock.defaults`, `flock.worktrees`, `flock.telegram`, `flock.telegram.miniApp`, `review` or `worktrees`, or a value of the wrong type, stops pi-flock from loading with `Invalid subagent status config in <file>: …`; only a bad `worktrees.branchPattern` regex is soft.

| Key | Default | Effect |
| --- | --- | --- |
| `status.enabled` | `true` | Live status labels in the panel, and stall/recover notes for non-interactive children. With `false`, rows show `starting…` until a phase applies. |
| `flock.defaults.delegate` | `true` | Flock mode in a new session. |
| `flock.defaults.autospawn` | `false` | Autospawn in a new session. Keep it off unless every new session should launch without the approval preview. |
| `flock.defaults.autoclose` | `false` | Autoclose in a new session. |
| `flock.defaults.review` | `"ask"` | Review gate mode in a new session: `off`, `ask`, `auto` or `always`. |
| `flock.defaults.rounds` | `1` | Round cap in a new session: an integer ≥ 1 or `"unlimited"`. |
| `flock.defaults.transcript` | `"compact"` | Transcript in a new session: `compact` (one line per flock message and flock tool row in the lead's pane) or `full` (boxes). |
| `flock.defaults.emoji` | `"on"` | [Quack Ops](ui.md#quack-ops) emoji in a new session: `on` or `off`. |
| `flock.defaults.childBashTimeoutSec` | `7200` | Timeout in seconds a child's `bash` or `safe_bash` call gets when the model sets none (2 h), so a stuck command can't hold a child forever; a timeout the model sets is kept. An integer up to 2147483, or `0` for no default. Children only; a timeout is a Feed event `⌛ <child> shell command timed out after 2h` (the configured duration; no `⌛` with emoji off). Unlike the other `flock.defaults`, it isn't a session setting: each child reads config.json when it starts. |
| `flock.defaults.childCompactAtTokens` | `250000` | A reused child whose context is over this many tokens compacts after its report on an order, before the next order reaches it ([Child context](#child-context)). An integer, or `0` for off. Persistent children only (not the lead, not auto-exit profiles); read by each child when it starts. |
| `flock.telegram.baseUrl` | `"https://api.telegram.org"` | The Bot API's base URL, such as a proxy that forwards `/bot<TOKEN>/<method>`: an `https` URL (`http` only for `localhost`, `127.0.0.1`, `[::1]`), trailing slash dropped. Never put the token in config. See [telegram.md](telegram.md#setup). |
| `flock.telegram.miniApp.url` | none | The [Mini App](miniapp.md) relay, which serves the app too, such as `"https://flock.hat.monster"`: an `https` URL (`http` only for loopback), trailing slash dropped. Set, a publishing lead pushes its snapshot there, sets the chat's menu button and adds `📊 dashboard` to its card. Never put the relay secret in config. |
| `flock.telegram.miniApp.budget` | none | MA-14: `{ daily?, weekly? }` in USD per session: at 80 % and 100 % Telegram rings once per period ([Cost and usage](miniapp.md#cost-and-usage-ma-14)); the app may change a session's own. |
| `flock.telegram.miniApp.peek` | `true` | MA-11: the Mini App may [Peek](miniapp.md#live-child-activity-and-peek-ma-11) at a running child's pane (its last 60 lines, redacted). `false` refuses it in Pi and hides the button. |
| `flock.telegram.miniApp.launchProfiles` | all but `reviewer`, `oracle`, `helper`, `evidence-auditor` | MA-8: the profiles the Mini App may [ask the lead to launch](miniapp.md#launch-a-child-ma-8), such as `["repo", "worker", "scout"]`. Names that don't exist are left out. |
| `review.maxRounds` | `1` | Older name for the round cap; `flock.defaults.rounds` wins. |
| `flock.worktrees.autoPrune` | `false` | WT-1: prune merged, clean, idle flock worktrees by themselves: a closed child's own worktree, and the lead's repository once in the background at session start. Merged also counts squash and MR merges; only a worktree whose flock mark names its branch, never one a lead runs in; see [workflow.md](workflow.md#auto-prune-wt-1). |
| `worktrees.branchPattern` | none | A regex every `branch` passed to a worktree launch must match, such as `"^(feat\|fix\|refactor\|test\|docs\|ci\|chore)/[A-Z][A-Z0-9]+-[0-9]+$"` for `<type>/<JIRA-KEY>` (the example file has it under `"//"`). Generated `pi-intent/*` branches aren't checked. An invalid regex only blocks named-branch launches. |

A saved session restores its own settings instead (see [ui.md](ui.md#settings-tab)).

### Child context

A `repo` or `ops` child is reused across orders, so its context grows with each one until Pi compacts it near the window's end, in the middle of a task. Measured on one child (38 orders, 2054 turns, a 1M window), a turn got dearer and slower as the context grew:

| Context | Cost per turn | Seconds per turn |
| --- | --- | --- |
| 0–200k | $0.057 | 8.9 |
| 200–400k | $0.098 | 9.1 |
| 400–600k | $0.148 | 11.9 |
| 600–800k | $0.216 | 12.1 |
| 800k–1M | $0.258 | 13.5 |

Pi's own compaction ran 4 times, each at about 985k, and left 100–145k; the orders after it ran normally, and review findings didn't track the context size.

So when a persistent child's run settles after its final report on an order and its context is over `flock.defaults.childCompactAtTokens` (250000 by default), the child calls Pi's compaction once for that order, with fixed instructions: keep the repo's conventions, the commands that work (tests, builds, screenshots), the lead's decisions and constraints, the branch and its state, and open loose ends; drop the detail of finished orders (diffs, logs, tool output). Nothing reaches its model until Pi says the compaction ended or failed: a queued order, answer or info stays in the inbox, untouched, and goes in after it, once, in queue order (an order queued before an answer starts first; the answer steers into its run). A cancel goes on meanwhile: no order is open then, so it closes a queued order (or answers `unknown-order`) without a prompt. A compaction still running after 10 minutes is cancelled through Pi (`ctx.abort()`, which aborts the summary call), and the inbox opens when Pi confirms it; if Pi hasn't confirmed a minute later, the Feed says `stuck` once and the inbox keeps waiting, its files in place. It never compacts mid-order (a run still going, or parked on a question), after a run you stopped with Esc or a model error ended, twice for one order, when its context size is unknown, in the lead, or in an auto-exit child. `0` turns it off.

The lead's Feed gets one `note` event, with no message and no turn: `api compacted 812k → ~120k` (after: Pi's estimate), `api compaction failed: <reason>` (warn), where the reason is one of `model error`, `timed out`, `cancelled` or `failed` (Pi's own message, which may name paths, stays in the child's pane), or `api compaction stuck` (warn). Pi's "Nothing to compact" and "Already compacted" are no Feed line: the child's pane shows them. The Feed draws `📦 ` before it while emoji are on.

## Environment variables

Set these before you start the lead.

| Variable | Default | Effect |
| --- | --- | --- |
| `PI_FLOCK_CONFIG` | `<package>/config.json` | Read this file instead of the package's `config.json`. A missing file reads like no `config.json`: the built-in defaults and `config.json.example`. The tests point it at a missing file. |
| `PI_FLOCK_WORKSPACE` | `~/workspace` | Where `subagent({ repo })` clones repositories (`<root>/<repo name>`). |
| `PI_SUBAGENT_SHELL_READY_DELAY_MS` | `500` | Wait after opening a pane before typing the launch command. |
| `PI_FLOCK_QUESTION_REMIND_MS` | `600000` (10 min) | Remind once when a child's question waits longer: the lead's model for a question to the lead (counted from when the lead got it), a toast and a bell for a dialog in a child's pane. Needs status tracking. |
| `PI_FLOCK_ORDER_REMIND_MS` | `900000` (15 min) | Remind the lead once when a child sits idle with an accepted, unreported order. The clock waits while that order's report is queued, held by the gate or on its way. Needs status tracking. |
| `PI_RECAP_AUTO` | unset | `on` or `off` forces automatic recaps; unset, they run in the lead and `repo` children. |
| `PI_RECAP_DELAY_SECONDS` | unset | Idle seconds before an automatic recap (1–86400); overrides `recap.local.json`. |
| `PI_FLOCK_TELEGRAM_TOKEN` | unset | The [Telegram](telegram.md#2-the-token) bot token when the macOS Keychain has none (service `pi-flock-telegram`). |
| `PI_FLOCK_RELAY_SECRET` | unset | The [Mini App](miniapp.md#1-the-relay-secret) relay secret when the macOS Keychain has none (service `pi-flock-relay`). |
| `PI_FLOCK_REDUCED_MOTION` | unset | `1` stops spinners, pulses and the panel duck. |
| `PI_TEST_MODEL` | `anthropic/claude-haiku-4-5` | Model for the integration tests. |

pi-flock sets other `PI_SUBAGENT_*` variables on children itself, such as `PI_SUBAGENT_ORDER` (the order id of a spawn or reopen task). Don't set them by hand.

## Profiles

The bundled profiles are in [`agents/`](../agents/); the [README](../README.md#profiles) lists them. Add your own in `.pi/agents/` (one project) or `~/.pi/agent/agents/` (all projects). For duplicate names, project beats global beats bundled.

| Frontmatter | Meaning |
| --- | --- |
| `name`, `description` | Identifier, and the description `subagents_list` shows. |
| `model`, `thinking`, `skills` | Model ID, thinking level, comma-separated skills. |
| `cwd` | Default directory; a spawn's `cwd` overrides it. |
| `tools` | Comma-separated tool allowlist. Omit it, as `repo` does, for normal extension and tool discovery. |
| `subagent_agents` | Profiles this child may spawn. |
| `system-prompt` | `append` or `replace` uses the body as a system prompt; otherwise the body goes into the task. |
| `auto-exit` | `true` exits when done; `false` keeps the pane open and reports each work order. |
| `interactive` | Whether the child is user-driven. Non-interactive children wake the lead when they stall or recover. Defaults to the opposite of `auto-exit`. |
| `disable-model-invocation` | `true` hides the profile from `subagents_list`. |

- Any persistent profile (`auto-exit: false`, yours included) works like `repo`: intents, worktrees, the work order's goal, the full card.
- An auto-exit child stays open while it has an unanswered question or running children of its own.
- A profile with `tools` runs Pi with `--no-extensions` and `--tools`, plus the extensions that provide its allowed tools. That limits what the model sees; it is not an OS sandbox. Other extensions can register their tool's path with `globalThis.__pi_interactive_subagents.registerToolExtension(name, path)`.
- The helper profiles come from [pi-subagents](https://github.com/nicobailon/pi-subagents/tree/main/agents). Its external-CLI profiles (`claude-code`, `codex-exec`, `cursor-agent` and their `-writer` variants) are left out: pi-flock runs only Pi children.

### Model fallback

At spawn and reopen, pi-flock looks the profile's model up in the lead's Pi model registry.

- Unknown, or no auth for it: the child runs your default model (the lead's current one), with the profile's thinking level when that model supports it, else the preview adds `thinking high not supported by <provider>/<model> → dropped`. The preview, the tool result and the lead's `started` line show `model github-copilot/claude-opus-5.5 unavailable → using your default <provider>/<model>`.
- A model only a project's `.pi/agent/models.json` defines looks unknown to the lead, so that child gets your default too.
- The registry lookup fails: the pin is kept, and the preview notes `model … not checked (model registry error: …) → keeping it`.
- A model you pass as `model` is never swapped: unavailable, the launch fails with `Model … is unavailable (…). It was requested explicitly …`.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `Subagents require tmux` | Start Pi inside tmux: `tmux new -A -s pi 'pi'`. |
| New panes open, but the shell eats or garbles the launch command | Slow shell init (direnv, devenv). Raise `PI_SUBAGENT_SHELL_READY_DELAY_MS`, for example `export PI_SUBAGENT_SHELL_READY_DELAY_MS=2500`, then restart the lead. |
| After a reload, a child is missing from the panel | Reload or resume the same lead session from the same tmux window. Panes started by older versions carry no tag and can't reconnect; finish them by hand. |
| A close message lists `undelivered message(s)`, `may have been delivered already` or `Orders accepted but never reported` | The child closed with open work. pi-flock keeps unread inbox lines in `<session>.inbox.undelivered-<timestamp>`. Messages taken just before it stopped may or may not have run; after a restart the child lists them instead of running them again. Check what ran, then resend with `subagent_message`, which reopens the child. |
| `model … unavailable → using your default …` | Pi lacks the profile's model or auth for its provider (`github-copilot`, `openai-codex`). Configure it in Pi (a reopen checks again), or copy the profile to `~/.pi/agent/agents/` with a model you have. |
| `Model … is unavailable (…). It was requested explicitly …` | The spawn's `model` names a model you can't use. Configure it in Pi or spawn without `model`. |
| `Ctrl+Alt+F`, `Ctrl+Alt+O`, `Ctrl+Alt+D/S/C/R` or `Alt+1…9` do nothing (common in Warp) | Your terminal sends Option as a character, not Meta, and pi-flock can't detect that. Use `/fl`, `/fl settings`, dashboard `f` instead of `Alt+N` and, in a child, `/flock` → **Tools list**. Or make Option send Meta: Warp: Settings → Features → Keys → **Left Option key is Meta**; iTerm2: Settings → Profiles → Keys → Left Option key: **Esc+**; Terminal.app: Settings → Profiles → Keyboard → **Use Option as Meta key**. |
| Pane border buttons (`[⤢ zoom]`, `[⧉ float]`, `[✕ close]`) ignore clicks | tmux mouse mode is off. Add `set -g mouse on` to `~/.tmux.conf`, or run `tmux set -g mouse on`. |
