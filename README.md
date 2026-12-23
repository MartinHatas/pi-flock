# pi-flock 🦆

pi-flock turns one [Pi](https://pi.dev/) session into a lead that runs a flock of agents, each in its own tmux pane. You give the lead a goal. It sends work orders to per-repo agents, they report back, a reviewer checks their commits, and you watch it all from one panel. I built it for my own cross-repo work in tmux and share it as it is: no headless mode, no CI fan-out, no plugin API beyond agent profiles.

```
╭ 🦆 ● flock · ◎ goal active · 1⠸ 1? 1✓ · •2 ─────────── ○ autospawn | ○ autoclose | review ask ×1 ╮
│ ◎ Ship odds-api v2 contract · 2/5 checks                                                         │
│ 1› ⠸ 12:34  ◆5 api order 7 +1 queued (v2)  ↳ running npm test                            working │
│ 2› ? 03:10  ◆6 web order 3                                             asking · question 2 → YOU │
│    ↳ asks YOU in its pane: "Ship v1 or v2 of the odds API?" · /fl → f to answer there            │
│ 3› ✓ 25:02  ◆7 docs                                ready to close · merged · /flock → c to close │
╰ ? web needs your answer · /fl then f ────────────── ⎇ main · gpt-5 • medium · $3.21 · 12.4%/400k ╯
```

## How it works

```mermaid
flowchart TB
    you(["You"])
    lead["Lead Pi session<br/>panel + dashboard"]
    repo["repo / ops children<br/>stay open"]
    shot["one-shot children<br/>worker, scout, researcher…"]
    gate{"review gate"}

    you <-->|"goal, approvals, answers"| lead
    lead -->|"work orders"| repo
    lead -->|"tasks"| shot
    repo -->|"reports, questions"| lead
    shot -->|"results"| lead
    repo -->|"done + new commits"| gate
    gate -->|"reviewer verdict, or no review"| lead
    repo -.->|"questions for you, in its pane"| you
```

- The **lead** is the Pi session you talk to. With flock mode on it plans, delegates, reviews and merges. It does not edit repositories itself.
- A **child** is a separate Pi process in a tmux pane. Its **profile** sets its model, tools and lifecycle. `repo` and `ops` children stay open after each order; the others exit when done.
- A **work order** has seven sections: Goal, Context, Contract, Failure semantics (optional for pure docs or UI work), Scope, Out of scope, Acceptance. The child answers each order with one **report** (`Status:`, `Changes:`, `Contract changes:`, `Verification:`, `Invariants:`, `Branch/commit:`, `Open questions:`).
- Two children in one repository get separate Git **worktrees**.
- You can type into any child pane. Those turns stay local. One exception: after a report other than `done`, a turn you type that ends in a `Status:` line goes to the lead as a follow-up report.

## Quick start

You need [Pi](https://pi.dev/) and tmux.

```sh
pi install npm:pi-flock
echo 'set -g mouse on' >> ~/.tmux.conf   # pane border buttons take clicks
tmux new -A -s pi 'pi'
```

Ask the lead for a first child, on a model you already use in Pi (`/model` lists them):

> Start a `repo` agent named `api` in `/absolute/path/to/api` with model `<provider>/<model>`. Ask it to read `AGENTS.md` and find the test command without editing files.

Without `with model …`, the `repo` profile runs its own model, `github-copilot/claude-opus-5.6`. If your Pi lacks that model or its auth, the child runs your default model and the launch preview says so. A model you name is never swapped: if it's unavailable, the launch fails.

You will see a launch preview (Enter approves), a new pane badged `◆2 api`, the child's report in the lead, and `✓ READY TO CLOSE` on the pane border. Close the child with `/quit` in its pane or `c` in the dashboard.

## Daily workflow

1. **Pin a goal.** `/fl goal set <objective>`, then `/fl goal check <check>` for each acceptance check. Add `/fl goal ticket ABC-1234` and the lead puts `Ticket: ABC-1234` in every work order and names worktree branches `<type>/ABC-1234`. Only you accept checks (`/fl goal check <n>`) and complete the goal.
2. **Delegate.** Give the lead the repositories and the order of work. It proposes the children, then shows a launch preview per pane: Enter approves, `E` edits the work order, Esc cancels. Start a contract's provider first; the lead relays its `Contract changes:` verbatim to the consumers.
3. **Watch.** The panel above the lead's editor shows one row per child and, on its bottom line, the most urgent next step. `/fl` opens the dashboard: children on the left, details and a full timeline on the right.
4. **Answer and review.** A question for you opens a dialog in the child's pane (`f` takes you there). A question for the lead gets answered by the lead, or by you with `a`. When a child reports done with new commits, the review gate decides whether a `reviewer` checks them first.
5. **Merge.** The lead merges after a reviewer's OK, or on green tests once the round cap is reached. A worktree child reads `done · not merged` until its branch is merged.
6. **Close.** `c` in the dashboard, `/quit` in the child, or autoclose. `w` lists leftover worktrees and prunes the merged, clean ones. Finish with `/fl goal complete`.

See [docs/workflow.md](docs/workflow.md) for goals, questions, recaps, closing and reload, and [docs/delivery.md](docs/delivery.md) for launches, worktrees and message delivery.

## A child's life

```mermaid
stateDiagram-v2
    state "reported: lead reading" as reading
    state "waiting for next step" as waiting
    state "review? or lead deciding" as decide
    state "ready to close" as ready

    [*] --> working: work order
    working --> asking: ask_question
    asking --> working: answer
    working --> reading: report partial or blocked
    reading --> waiting: lead sends nothing
    reading --> parked: lead sends only an info
    reading --> working: next order
    waiting --> working: next order
    parked --> working: next order
    working --> decide: done, new commits, gate ask or auto
    working --> reviewing: done, new commits, gate always
    working --> ready: done, no review
    decide --> reviewing: review
    decide --> ready: skip
    reviewing --> ready: OK
    reviewing --> BLOCK: BLOCK or a P0/P1
    BLOCK --> working: fix order
    ready --> closed: c, /quit or autoclose
    closed --> working: m reopens it
    closed --> [*]
```

`waiting for next step` pulses: the lead's run ended without a reply, so you act (`m` order, `c` close, `f` pane, `n` ask the lead). Every state, glyph and colour is in [docs/ui.md](docs/ui.md).

## Review gate

```mermaid
flowchart TD
    done["repo / ops child reports Status: done"] --> fresh{"commits past its base,<br/>not reviewed yet?"}
    fresh -- no --> lead["report goes to the lead"]
    fresh -- yes --> mode{"review mode"}
    mode -- off --> lead
    mode -- "ask, auto, always" --> cap{"past the round cap?"}
    cap -- yes --> capped["to the lead: Review cap reached,<br/>merge on green tests"]
    cap -- no --> who{"who decides"}
    who -- ask --> dialog["REVIEW? dialog in the lead pane"]
    who -- auto --> model["lead's model calls subagent_review"]
    who -- always --> reviewer["reviewer runs"]
    dialog -- "Enter or a" --> reviewer
    dialog -- "s or Esc" --> lead
    dialog -- "l" --> model
    model -- review --> reviewer
    model -- skip --> lead
    reviewer --> verdict{"verdict"}
    verdict -- OK --> merge["lead merges"]
    verdict -- "BLOCK or P0/P1" --> fix["fix order to the same child"]
    fix --> done
```

| Mode | Who decides |
| --- | --- |
| `off` | Nobody. Reports go straight to the lead. |
| `ask` (default) | You, in a dialog in the lead pane. |
| `auto` | The lead's model, with `subagent_review`. |
| `always` | Nobody: every eligible report gets a reviewer. |

The round cap (default 1) limits reviews per fix loop. `/fl review <child>` or dashboard `r` reviews a child's last commit in any mode, cap or not. Details: [docs/review-gate.md](docs/review-gate.md).

## Commands and keys

`/fl` is short for `/flock`. Run a command in the lead, or press the key in the dashboard.

| Command | Key | Does |
| --- | --- | --- |
| `/fl` (`Ctrl+Alt+F`) | | Open the dashboard |
| | `Tab` / `⇧Tab` | Next / previous tab: Children · Feed · Worktrees · Goal · Settings · Legend; `Esc` back to Children |
| | `↑↓` `Enter` `←` `Esc` | Select a child, move into its details, back, close |
| `/fl progress` | `⌂ Home` | The list's top row: goal, what needs you, counts, the latest events ([details](docs/ui.md#home)) |
| `/fl goal [set\|check\|ticket\|complete …]` | `g` | Goal tab: checks, ticket, pause, complete ([details](docs/ui.md#goal-tab)) |
| `/fl focus [name]` | `f` | Go to the child's pane (answer its dialog there) |
| | `Alt+1…9` | Focus child N (its `N›` number on the panel and dashboard rows), lead only |
| `/fl peek [name]` | `p` | Show the child's screen in a popup |
| | `m` / `a` | Send an order or info (reopens a closed child) / answer its question to the lead |
| | `n` | Ask the lead for a waiting child's next step |
| `/fl review <child>` | `r` | Review the child's last commit now |
| `/fl close [name]` | `c` | Close the child (asks first) |
| `/fl worktrees` | `w` | Worktrees tab: prune merged, clean ones |
| `/fl settings` | `,` | Settings tab |
| `/fl feed` | `e` | Feed tab: every flock event of every child, newest at the bottom ([details](docs/ui.md#feed)) |
| `/fl legend` | `l` / `?` | Legend tab: what each colour and glyph means / the current tab's keys |
| | `/` | Filter the Children, Feed or Worktrees tab as you type; `Enter` keeps it, `Esc` clears it ([details](docs/ui.md#filter-and-copy)) |
| | `y` | Copy the selected report, timeline entry, event, worktree path or goal to the clipboard |

`x` cancels an order, `s` spawns a profile. All commands and keys: [docs/reference.md](docs/reference.md#commands).

## Settings

Change them in `/fl settings`, the dashboard's Settings tab (↑↓ choose, Space or ←→ change), with a command, a dashboard key or a lead shortcut. Pi saves them in the session; a new session starts from `flock.defaults` in [config.json](docs/reference.md#config-file).

| Setting | What it does | Toggle | Default |
| --- | --- | --- | --- |
| delegate | Flock mode: the lead gets the spawning tools and its delegating role. Off: a plain Pi session. | `/fl on\|off`, `o`, `Ctrl+Alt+D` | on |
| autospawn | Launches skip the approval preview. A new session or fork starts it off. | `/fl as [on\|off]`, `u`, `Ctrl+Alt+S` | off |
| autoclose | Closes a persistent child once it reported done and the lead's run ended. | `/fl ac [on\|off]`, `d`, `Ctrl+Alt+C` | off |
| review | Review gate mode: `off`, `ask`, `auto`, `always`. | `/fl rv [mode]`, `v`, `Ctrl+Alt+R` | ask |
| rounds | Reviews per fix loop, 1…9 or unlimited. | `/fl rr <n\|unlimited>` | 1 |
| recap | A one-sentence recap after 60 s idle. | `/fl recap on\|off` | on in the lead and `repo` children |
| transcript | Flock messages and the `subagent`, `subagent_message` and `subagent_review` rows in the lead's pane: one line each (`compact`; the whole of them in `/fl`, or the expand key), or boxes (`full`). The model reads the same either way. | `/fl transcript [compact\|full]` | compact |
| emoji | "Quack Ops": emoji and duck puns in the panel, dashboard, chips, cards and notices (`🐣 api hatched`, `🦆 rubber duck says no`), and emoji state glyphs and border labels (`❓ asking`, `🏁 READY TO CLOSE`); the switches stay `●`/`○`, or plain text. Display only. [Catalog](docs/ui.md#quack-ops). | `/fl emoji [on\|off]` | on |

## Profiles

| Profile | Use it for | Lifecycle | Model |
| --- | --- | --- | --- |
| `repo` | Changes in one repository, with your normal Pi setup | stays open | `github-copilot/claude-opus-5.6` |
| `ops` | Infra, deploy repos, secrets; Draft MRs only, asks before MFA/SSO | stays open | `github-copilot/claude-opus-5.6` |
| `worker` | A narrow, verified change; may spawn `scout` and `researcher` | exits | `openai-codex/gpt-6.2-sol` |
| `helper` | A small self-contained task (read, edit, bash) | exits | your default |
| `scout` | Read-only code recon: files, line ranges, key code | exits | `github-copilot/claude-haiku-4.5` |
| `researcher` | Web research and a sourced brief | exits | `github-copilot/claude-sonnet-5.5` |
| `evidence-auditor` | Checks a brief's key claims against its sources | exits | `openai-codex/gpt-6.2-sol` |
| `reviewer` | Read-only review: P0/P1/P2 findings and a merge verdict | exits | `openai-codex/gpt-6.2-sol` |
| `oracle` | Checks a plan against the decisions you pass in | exits | `openai-codex/gpt-6.2-sol` |

Override a profile with `~/.pi/agent/agents/<name>.md` (all projects) or `.pi/agents/<name>.md` (one project), or pass `model` at spawn. Frontmatter and model fallback: [docs/reference.md](docs/reference.md#profiles).

## Troubleshooting

The top five; the rest is in [docs/reference.md](docs/reference.md#troubleshooting).

| Symptom | Fix |
| --- | --- |
| `Subagents require tmux` | Start Pi inside tmux: `tmux new -A -s pi 'pi'`. |
| `Ctrl+Alt+F`, the other `Ctrl+Alt` keys or `Alt+1…9` do nothing (Warp, iTerm2, Terminal.app) | Use `/fl` and `/fl settings`, or make Option send Meta in your terminal ([how](docs/reference.md#troubleshooting)). |
| `model … unavailable → using your default …` | Pi lacks the profile's model or its auth. Configure it in Pi, or override the profile's `model`. |
| The new pane's shell eats or garbles the launch command | Slow shell init. `export PI_SUBAGENT_SHELL_READY_DELAY_MS=2500`, then restart the lead. |
| Pane border buttons ignore clicks | Turn on tmux mouse mode: `tmux set -g mouse on`. |

## Documentation

- [docs/workflow.md](docs/workflow.md): goal, lead role, questions, recaps, closing, reload and reopen
- [docs/delivery.md](docs/delivery.md): launch approval, work orders and reports, message kinds, worktrees and named branches, cloning
- [docs/review-gate.md](docs/review-gate.md): modes, the REVIEW? dialog, rounds, the reviewer, review chips
- [docs/ui.md](docs/ui.md): panel, states, dashboard and its tabs, child card, footer, pane borders
- [docs/reference.md](docs/reference.md): tools, commands, dashboard keys, config file, environment variables, profiles
- [docs/telegram.md](docs/telegram.md): control lead sessions from Telegram: setup, pairing, design
- [docs/miniapp.md](docs/miniapp.md): the Telegram Mini App dashboard: relay, API, snapshot, security, setup
- [docs/miniapp-roadmap.md](docs/miniapp-roadmap.md): the Mini App product backlog (MA-1…MA-18): stories, acceptance, design, order
- [docs/migrating.md](docs/migrating.md): from `pi-interactive-subagents`, and upgrading
- [PROTOCOL.md](PROTOCOL.md): the lead ↔ child protocol · [CHANGELOG.md](CHANGELOG.md) · [BACKLOG.md](BACKLOG.md)

## Development

```sh
npm ci
npm test                                           # unit tests
node --test test/integration/tmux-surface.test.ts  # real tmux panes, no model calls
npm run test:integration                           # also model-backed lifecycle tests (PI_TEST_MODEL)
```

Run the tmux tests from a disposable tmux window: they create and focus real panes. The unit tests isolate your Pi config and environment (`test/hermetic-env.ts`). Token-shaped test fixtures are built from parts in `test/fake-secrets.ts`; the push-protection guard (`test/push-protection.test.ts`) fails on any complete provider-format secret in `test/`, `pi-extension/` or `miniapp/`, so GitHub push protection never blocks a push.

## Credits and license

pi-flock builds on [Amos Blomqvist's tmux fork](https://github.com/amosblomqvist/pi-interactive-subagents) of [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents). The upstream status supervision drew on [RepoPrompt](https://repoprompt.com/). The bundled helper profiles come from [nicobailon/pi-subagents](https://github.com/nicobailon/pi-subagents) (MIT).

[MIT](LICENSE)
