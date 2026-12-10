# pi-flock 🦆

One lead Pi session and a flock of persistent per-repo agents, each in its own tmux pane.

## Is this for you?

I built this for my own work. I lead changes that span several repositories from one Pi session in tmux. Each repository gets its own long-lived agent, I send it work orders, and I review its diff in its pane before I close it. The defaults match that loop, and I share them as they are.

It fits you if you:

- already live in tmux and want every agent visible at once;
- drive cross-repo changes from one lead session and review the work yourself;
- want agents that stay open after they report, so you can steer them by hand.

Look elsewhere if you don't use tmux, want headless or CI fan-out, or want a general multi-agent framework. pi-flock has no other backend, no unattended mode, and no plugin API beyond agent profiles.

## How it works in 60 seconds

You talk to the **lead session** (the parent, or orchestrator). It starts **children**: separate Pi processes in tmux panes next to it. Each child runs a **profile**, a Markdown file that sets its model, tools, prompt and lifecycle. The bundled `repo` and `ops` profiles stay open after each task. The auto-exit profiles (`worker`, `helper`, `scout`, `researcher`, `evidence-auditor`, `reviewer`, `oracle`) exit when they finish.

The lead sends each child a **work order**. The child works in its own directory, then sends back a **report** that wakes the lead. If a child needs a decision, it calls `ask_question`: the lead answers, or, for a decision only you can make, a dialog opens in the child's own pane. If two children need the same repository, pi-flock gives the second one a Git **worktree** so they don't share a checkout.

You can type into any child pane yourself. Those turns stay local; only work from the lead gets reported back. One exception: after a child reported anything other than `Status: done`, a turn you type that ends in a report with a `Status:` line goes to the lead as a follow-up report on the same order (for example, you unblock it and it reports `Status: done`).

```
┌─────────────────────────┬──────────────────┬──────────────────┐
│ lead Pi session         │ ◆2 api           │ ◆4 web           │
│                         │  working         │  working         │
│                         │                  │                  │
│ 🦆 Flock panel          ├──────────────────┼──────────────────┤
│  (goal, one row/child)  │ ✓ READY TO CLOSE │  ● ◆5 schema     │
│ > editor                │   ◆3 events      │  asking          │
│                         │                  │                  │
└─────────────────────────┴──────────────────┴──────────────────┘
```

## Quick start

You need [Pi](https://pi.dev/) and tmux. Install the package and start Pi inside tmux:

```sh
pi install npm:pi-flock
tmux new -A -s pi 'pi'
```

Turn on tmux mouse mode so the [pane border buttons](#pane-borders) take clicks: add `set -g mouse on` to `~/.tmux.conf`, or run `tmux set -g mouse on` in the running server.

Then ask the lead session for a first child, on a model you already use in Pi (`/model` lists them):

> Start a `repo` agent named `api` in `/absolute/path/to/api` with model `<provider>/<model>`. Ask it to read `AGENTS.md` and find the test command without editing files.

Without `with model …`, the `repo` profile runs its own model, `github-copilot/claude-opus-5.5`. If your Pi doesn't know that model or has no auth for it, the child runs your default model instead (the lead's current one), and the launch preview says so on its own line: `model github-copilot/claude-opus-5.5 unavailable → using your default <provider>/<model>`. A model you name with `model` is never swapped; if it's unavailable, the launch fails. To change a profile's model for good, see [Profiles](#profiles).

You will see:

1. A launch preview with the directory and the work order. Press Enter to approve.
2. A new pane on the right with a badge like `◆2 api` on its border. The child starts working.
3. The child's report in the lead session when it finishes. The child pane stays open.
4. A green `✓ READY TO CLOSE` on the pane border once the child is done. Exit the child from its pane (for example with `/quit`).

If Pi says `Subagents require tmux`, you started Pi outside tmux.

## Daily workflow

### Pin a goal

Run `/flock goal set <objective>` in the lead (or press `g` in the [Flock dashboard](#flock-dashboard)), then add acceptance checks with `/flock goal check <check>` (up to 12). When a check is met, accept it with `/flock goal check <n>` (undo with `/flock goal uncheck <n>`), or press `g` → **Accept or uncheck a check…** in the dashboard; the panel and dashboard show `2/5 checks`. Only you accept checks; the lead has no tool for it. The lead sees the active goal, with the checks you accepted, in its system prompt and scopes each child's work order from it. Children never get permission to close the overall goal. Only you close it, with `/flock goal complete`. With flock mode off the goal stays saved but out of the lead's prompt, and returns when flock is back on. The full subcommand list is in [Commands](#commands).

### Lead role

While flock mode is on, the lead's system prompt holds its role: recon (read-only), plan, delegate, review, merge, release, deploy. It does not create or edit source, config or docs in any repository itself, except one-line fixes you ask for and release bookkeeping (CHANGELOG, tag). Everything else goes to a child, including new repos and deploy repos. It never prints secrets in its own transcript. When a plan has a step that writes files in a repository, the lead proposes the children (name, profile, cwd, scope) in the same reply.

`/flock goal ticket <KEY>` puts a ticket key such as `ABC-1234` (uppercase letters and digits, a dash, a number) on the goal; `/flock goal ticket none` removes it, and a new `/flock goal set` keeps it. The goal badge (`◉ IN PROGRESS · ABC-1234`), the dashboard's goal line, `/flock goal show` and the lead's prompt show it. With a ticket set, the lead puts `Ticket: ABC-1234` in every work order's Context and launches each worktree child with `branch: "<type>/ABC-1234"`, the type (`feat`, `fix`, `refactor`, `test`, `docs`, `ci` or `chore`) taken from the order; it asks you when the type is unclear, and picks another valid name or asks you when a second worktree child needs a branch for the same ticket. Reports carry the branch in `Branch/commit: <branch>@<sha>` as before.

`/flock goal lead-may <comma list>` (or `g` → **Lead may also…** in the dashboard) stores extra allowances on the goal, for example `push, deploy-repo`; `none` clears them; a new `/flock goal set` keeps them, `/flock goal clear` drops them. The lead sees them in its prompt; `/flock goal show` and the dashboard top show them too.

The lead's own changes are counted per git repository: `edit`, `write`, and `bash` with `git commit|push|tag`, `sed -i`, `cp`/`mv`/`rm`, `>`/`>>` into a file, `tee`, `npm|pnpm version|publish`. Targets outside a git work tree, `git tag`, CHANGELOG.md changes and `lead-may` items that name the action, the repo folder or the file don't count. On the 3rd change in one repo (and every 3 after) you get a warning and the lead gets a note before its next model call: delegate to a `repo` child. Nothing is ever blocked. The dashboard top shows `lead edits: <repo> 3` until the session restarts.

### Delegate in dependency order

Give the lead the repository paths and the order. For a shared API or schema, start the provider first, then pass the contract it reports to the consumers verbatim.

Each work order has six sections: **Goal, Context, Contract, Scope, Out of scope, Acceptance**. The [`repo` profile](agents/repo.md) tells the child to treat the Contract as fixed and to end with this report:

```
Status: done | blocked | partial
Changes: …
Contract changes: …
Verification: …
Branch/commit: …
Open questions: …
```

`Branch/commit:` is `<branch>@<sha>` (`feature/x@abc1234`), or `none` when nothing was committed. The lead reads the branch and commit from that form first; older free-form values (`commit abc1234 on main`) fall back to a positional guess.

Before it opens a pane, the lead shows a launch preview (see [Launch approval](#launch-approval)).

When a report's `Contract changes:` is anything but `none`, `n/a`, empty or internal (see below), the lead's report card shows it verbatim under `⇄ Contract changes · relay verbatim to web, app`, and the lead's model gets this note under the report:

```
Contract changes reported: pass them verbatim into each consumer's work order.
Candidate consumers (other repos, this session): web (live, /src/web), app (closed, /src/app).
A closed one reopens when you message it with subagent_message.
```

The candidates are this session's live and closed persistent children that can write (`repo`, `ops` and the like) whose folder still exists, outside the provider's git repo (its worktrees and subfolders count as the repo). Auto-exit and read-only children and the review gate's reviewers are never candidates. The note names at most 5 and ends the list with `+N more`. With none, the second line reads `Candidate consumers: none in this session yet; spawn one per consumer repo.` and the third is left out. The `repo` and `ops` profiles write `Contract changes: internal: <what changed>` when no other repo needs to act; that (and, from older children, a value starting with the word `internal`, `none outside` or `no change crosses`, such as `Internal only: …`) gets no note; an identifier such as `InternalOddsV2 …` or `internal_api …` is a cross-repo change. An internal one shows on the card under `Contract changes · internal, nothing to relay`, and dashboard `m` doesn't offer to relay it. You can relay it yourself with `m` in the [Flock dashboard](#flock-dashboard).

### Follow up

The lead sends more work to an open child with `subagent_message` and the same name ([delivery rules](#message-delivery)). Messaging a closed child reopens its session under that name (see [Reload, resume and reopen](#reload-resume-and-reopen)). You can also message an open child yourself from the [Flock dashboard](#flock-dashboard).

A name belongs to one child for the whole session, live or closed, and names ignore case. A new child can't take a name a live or closed child has (`api` when `API` exists): the spawn is refused with the existing child's name and how to reach it (`subagent_message` or dashboard `m`). Without a `name`, a child gets its profile's name, then `-2`, `-3`, …

### Answer questions

A child calls `ask_question` when it needs a decision. Each question gets an id (`q-3`) and names the order it belongs to.

- **For you** (`audience: "user"`): a dialog opens in the child's own pane, under its card. Pick one of the child's options (checkboxes when several may apply), `Other…` to type your own answer, or Esc to cancel. A question without options is a text box. A dialog taller than the pane (its rows minus 8, left for the card) pages its body: the selected option and its description, or the answer you type, stay in view, Page Up/Page Down scroll the question, the top edge shows where you are (`18–23 of 26`) and the hint adds `PgUp/Dn scroll`. While the dialog is open, the card shows `? ASKING` and `↪ answer the question below`, the pane border gets a reversed ` ● `, and the bell rings once. Your answer goes straight back to the child, which carries on. The lead's model is not woken: it gets dim notes (`Sub-agent "api": asks YOU in its pane q-3 (re wo-7): …`, then `answered q-3 (re wo-7): …` or `cancelled q-3 (re wo-7): …` with the question, never your answer; on screen they read `question 3` and `order 7`), and the panel row says `↳ asks YOU in its pane: "<question>" · /fl → f to answer there`. A question still open after `PI_FLOCK_QUESTION_REMIND_MS` gets a toast and one bell in the lead.
- **For the lead** (default): the child stops and shows `? ASKING`. The lead sees `Sub-agent "api" asks q-3 (re wo-7)` (on screen: `asks question 3 on order 7`) and replies with an `answer` message with `re: "q-3"`. You can answer it yourself with `a` in the dashboard, or by typing in the child pane. With several questions pending, the child waits until each is answered by id; an answer without `re`, or your own reply in the child pane, clears them all. A busy lead (in a long tool call or a launch approval) gets the question only when its run ends, so you get a toast and a bell at once instead: `api asks the lead question 3: … — the lead is busy and gets it when its run ends; to answer now: /flock then a`. A question answered before it reached the lead's model goes to it as a dim record (`asked question 3 · settled, no reply needed`), never as a question to answer. Its reminder (`PI_FLOCK_QUESTION_REMIND_MS`) counts from when the lead got it and says so: `Reminder: "api" still waits for your answer to q-3 (re wo-7), delivered to you 10m ago.`
- A child without a UI sends a question for you to the lead instead, and the lead's model asks you and relays the answer.

The work order's report still goes back to the lead.

### The lead asks you

The lead's model has `ask_user_question` in every top-level session, flock mode on or off. It opens the same dialog as a child's question, in the lead pane, titled `? QUESTION FOR YOU`: optional `details` show dim under the question, options (with a `value` the model gets back when it differs from the label), checkboxes for `multiSelect`, `Other…` to type your own answer, Esc to cancel, Page Up/Page Down in a short pane. The model reads `User selected: 2. Postgres` (`(value: pg)` when it differs), a `User selected:` list for several picks, `User answered: …` for a typed answer, or `User cancelled the question.` While it waits, the lead's border reads `● NEEDS YOU` and the bell rings once. Without a terminal UI (print, JSON or RPC mode) the call fails with an error instead of waiting.

It replaces a standalone `ask_user_question` extension: remove that one, so only one extension registers the tool name.

### Recap

A recap is one sentence (at most 400 characters) that tells you where a session stands when you come back to it: the goal, confirmed progress, and the next step or blocker. It covers the lead and every child.

- **When:** once the session has been idle for 60 s after a finished turn (or after you open or resume it), pi-flock asks the model for a recap. Idle means no agent run, no queued messages, no open dialog and an empty editor. Any key you type, a `!` command, a model or thinking change, `/tree`, compaction or a dialog cancels a pending recap and restarts the wait. A conversation that hasn't changed since the last attempt is not recapped again. An aborted or failed turn arms none.
- **What it reads:** your messages and the model's replies (no tool calls, tool output, thinking or images), compaction and branch summaries, child reports and questions, and the pinned goal; at most 12000 characters, the middle cut out of a long session. It is one request with no tools, cut off after 30 s; it never starts a turn and never enters the model's context. The model is told not to invent passing checks and to attribute child-reported results to the child.
- **Where it shows:** the lead's [panel](#flock-panel) shows `↳ recap · 3m: <text>` on one line under the goal line; a child's [card](#child-card) shows it under its goal. The [dashboard](#flock-dashboard) and `/flock progress` show it too. With flock mode off, the lead's panel is the one dim `🦆 ○ flock` line, so recaps are still written but show only in `/flock progress`.
- **Which sessions:** automatic recaps run in the lead and in `repo` children; other children write one only on `/flock recap`. `PI_RECAP_AUTO=on|off` overrides that.
- **Commands:** `/flock recap` writes one now (the agent must be idle and the editor empty). `/flock recap on|off` turns automatic recaps on or off for this session, `/flock recap delay <seconds>` sets the idle delay (1–86400), and `/flock recap status` shows both and the model. Each works in the lead and in a child's pane.
- **Config:** `~/.pi/agent/recap.local.json`, read at session start (`/reload` after a change):

  ```json
  { "model": "provider/model-id", "idleDelaySeconds": 60 }
  ```

  `model` picks the recap model (omit it or use `null` for the session's own model, with its thinking level); an unknown model is an error, never a silent fallback. `idleDelaySeconds` is the idle delay; `PI_RECAP_DELAY_SECONDS` overrides it. An invalid file turns recaps off with a warning until you fix it and `/reload`.
- Each recap is saved in the session as an `ac-recap` entry, so the latest one is there after a reload or resume.

It replaces a standalone recap extension: remove that one, or you get two recaps and a second recap line above the editor.

### Review in the child pane

Focus the child (`/flock focus <name>`, or click the pane) and review its work there. Inspect the diff, ask for changes, run `/diff-review` or MR-comment tooling if you have them installed. Pi starts the child in its checkout or worktree, so those tools see the child's changes.

### Review gate

A review is always a `reviewer` agent checking a child's work; your own reading of a child's report is not a review (that state is `reported`). The review gate decides whether a reviewer checks a child's finished work, and who decides. The `review` switch has four modes:

| Mode | A done report with new commits | Who decides |
| --- | --- | --- |
| `off` | goes to the lead as it is: no hold, no dialog, no hint. `/flock review <child>` and dashboard `r` still review by hand | nobody |
| `ask` (default while flock mode is on) | is held; the lead pane asks you | you |
| `auto` | goes to the lead at once with a hint line; the lead's model decides with `subagent_review` | the lead |
| `always` | is held until the reviewer launched, then goes on with its line; no dialog | nobody, always reviewed |

Pi remembers your choice per session with the other [settings](#flock-settings) (sessions saved before that kept it as `{ mode, v: 2 }` and still load; one saved by RG-1 with `auto`, which then meant "review without asking", loads as `always`). With flock mode off the gate is off. Set it with `/flock review off|ask|auto|always`, or cycle off → ask → auto → always with `/flock review` (`/flock rv`), dashboard `v` or `Ctrl+Alt+R` in the lead; the [settings panel](#flock-settings) moves either way with ←/→. The header switch shows the mode in its colour: `off` dim, `ask` amber, `auto` blue, `always` teal, followed by the round cap (`review ask ×1`, `×∞` for unlimited).

**Round cap.** `/flock review rounds <n|unlimited>` (Tab completes it) sets how many reviews a child's fix loop gets; default 1. A report's round is 1 plus the finished blocking reviews (BLOCK or any P0/P1) in the child's current fix loop: round 1 is the first review of the work, a report that answers review findings is round 2, and so on. A review still starting or running has no findings yet, so work reported meanwhile is round 1. It ends with a clean verdict (OK, or OK with notes and no P0/P1), a skip (yours or the lead's, or the lead's run ending without a decision), or a report passed over by the cap. A done report that would go past the cap goes to the lead at once in every mode, with no dialog, no lead decision and no reviewer (in auto, `subagent_review` re-checks the round when the lead calls it and refuses with the same line once a blocking review finished meanwhile), ending in `Review cap reached (1/1 rounds): merge on green tests; /flock review api to review anyway.` and chip `– review cap`; the gate doesn't hold autoclose for it, and the child's next report starts a new loop. The lead runs the tests and merges if they are green. `/flock review <child>` and dashboard `r` ignore the cap. `/flock rr <n|unlimited>` is short for `/flock review rounds`, and the [settings panel](#flock-settings) steps it with ←/→ (1…9, then unlimited). Pi saves the cap with the other settings (an older entry without `rounds` loads the default). A new session takes `flock.defaults.rounds` from `config.json` (an integer ≥ 1 or `"unlimited"`; see [config.json.example](config.json.example)), else `review.maxRounds`, else 1.

A report starts the gate only when all of these hold:

- its `Status:` is done, and it isn't late, cancelled or for an unknown order;
- the child is persistent (`repo`, `ops`) and can write (its tools include `edit` or `write`, or aren't restricted). Read-only profiles (`scout`, `researcher`, `oracle`, `reviewer`, `evidence-auditor`) never start it, so a review is never reviewed. One-shot `worker` results and uncommitted changes are not reviewed;
- its `Branch/commit:` names a commit in the child's checkout with commits past the child's base: the commit its worktree was created at, else the merge base with `origin/HEAD`, `main` or `master`;
- that commit wasn't reviewed or skipped for this child before. A later done report on a commit already under review, reviewed or skipped (another order, or a second report) gets that review's line instead: one reviewer per commit.

A held report keeps its place: the child's later reports and its close note wait behind it, so the lead gets them in order. Acks and notes go on.

**ask.** The report is held, its file kept in the child's `.reports/`, and the lead pane shows a dialog:

```
╭ ◆ REVIEW? · api · wo-7 · round 2 (last: BLOCK 1·P0 2·P1) ───────────────────╮
│ pi-intent/api-1a2b@abc1234 · 3 commits · 5 files +120 −14                    │
│ Goal: ship the odds endpoint                                                 │
│                                                                              │
│   abc1234 fix the cache invalidation                                         │
│   9f8e7d6 add the contract test                                              │
╰ Enter review · e note · d diff · l lead decides · s skip · a always ─ mode ask ╯
```

`Enter` reviews, `e` adds a focus note for the reviewer (then decide again), `d` shows the diff (`git diff --stat`, then the patch; read-only, ↑↓ PgUp/PgDn scroll, `Esc` back to the decision), `l` hands this report to the lead (it goes on with the auto hint, and `subagent_review` is offered to the lead until it decides, whatever the mode; the reviewer then gets the report's contract changes as from the gate), `s` or `Esc` skips, `a` reviews and switches the gate to always. The commits list shows up to five. A dialog that fails lets the report go on with `Review not decided: the review dialog failed (…)`; it is not asked again. Done reports a moment apart share one dialog (`◆ REVIEW? · 2 finished children`): `Enter` reviews all, `R` one by one, `l` hands all to the lead, `s` skips all, `a` reviews all and switches to always. While it waits, the child's row carries an amber `◆ review?` and the panel's bottom line says `api waits for your review decision · /fl then f`; in the dashboard, `f` on that child closes the dashboard onto the dialog. After your decision the report goes to the lead with one more line: `Review rv-1 started (review-api); wait for its verdict before merging.` or `Review skipped by user.` Without a UI nothing can ask: `Review skipped: no UI to ask. /flock review api starts one.`

**auto.** The report goes to the lead at once, ending in `Review gate auto: 3 commits · 5 files +120 −14 @abc1234; call subagent_review({name:"api"}) to review, or subagent_review({name:"api", skip:true, reason:"…"}).` The lead's model then calls `subagent_review({ name, note? })`, which starts the same reviewer as the gate (one active review per commit, `rv-N` ids, tagged verdict, rounds), or `subagent_review({ name, skip: true, reason })`, which records the skip and its reason (`– lead skipped: docs only`). `subagent_review` decides only a report the lead has already received; one still queued behind a busy lead is never its target. When several reports of the child on different commits wait, it asks for `sha` (`subagent_review({name:"api", sha:"abc1234"})`). If the lead's run ends without a decision on a report it received, that report is recorded as `lead: no review`. `subagent_review` and its prompt rules exist only in auto, or while a report you handed over with `l` waits. Switching from auto to `off`, `ask` or `always` records the reports still waiting for the lead as `lead: no review` (autoclose goes on), and one still queued for a busy lead then says so: `Review not started: the review gate switched from auto to off before the lead decided (lead: no review).` A lead that restarts outside auto does the same with auto's pending reports it reads back. Reports handed over with `l` stay the lead's to decide in any mode, across a restart too. A report the lead has in its session counts as received the moment `subagent_review` runs. `subagent_review` decides only such a report, waiting for the lead's decision; for anything else (no report waiting, one still on its way to the lead, one held for your own decision, a commit already decided) it refuses, launches nothing and tells the lead `To review it anyway, ask the user to run /flock review <child>.` Only you start other reviews, with `/flock review <child>` or dashboard `r`. The lead's rules: review when the change touches code logic, contracts, auth or secrets, data or infra, or is not small; skip docs, typos and formatting; never spawn a raw `subagent` reviewer while `subagent_review` is there. Meanwhile the row reads `◇ lead deciding`, and autoclose waits for the decision.

**always.** Same check, no dialog: the report goes on with the `Review rv-1 started …` line once the reviewer launched.

**The reviewer.** pi-flock launches it itself, not the lead's model, without the launch preview (your decision, or auto, approved it): profile `reviewer` with its own model (an overridden `reviewer` profile must stay auto-exit and read-only: a `tools` list without `edit`, `write` or `bash`, and no `subagent_agents`; otherwise the launch is refused and the report says so), named `review-<child>` (`-2`, … when taken), in the child's checkout. Its task holds the round (`round 1 of max 1`), `Major issues only (see your profile)`, the order's `Goal:` line and Acceptance section, the diff range `<base>..<commit>`, the child's `Verification:` line (so the reviewer runs targeted test files instead of the full suite again), the child's contract changes, your focus note, and from round 2 the previous review's verdict and P0/P1 findings, with the instruction to check only those fixes and regressions they cause. The `reviewer` profile reports only what matters in normal use: P0 data loss, security, crash or a broken core flow; P1 a real bug or contract break a user or caller will hit; at most 3 one-line P2 notes (unlikely race, reload or interleaving sequences are at most P2); no style, naming, docs or test-structure nits. BLOCK only with a P0 or P1. Review ids are `rv-N` per lead session. Its pane opens where any new child's would, badged `rv-1 ▸ api` in the child's badge colour. Its result reaches the lead tagged `Review rv-1 of api wo-7 @abc1234: BLOCK · 1 P0 · 2 P1`, read from its `Merge verdict:` line and its P0/P1 findings (a verdict it can't read shows as `unknown verdict "…"` or `no verdict`). A reviewer that fails shows `FAILED`, whatever verdict it printed, and its commit counts as not reviewed. A reviewer's own report never starts a review. The lead is told to send BLOCK or P0/P1 findings back to the same child as a new order and not to merge; its next done report (a new commit) goes through the gate again, up to the round cap. It merges only after OK, or on green tests when the fix report says `Review cap reached`. In the lead's transcript the verdict is a box headed `Review rv-1 of api wo-7 @abc1234 · ✗ BLOCK 1·P0 2·P1` in the verdict's colour, with the P0/P1 findings under it; expand it for the whole review. A report's review line shows as a chip under its prose (`◉ rv-1 started`, `– review skipped`, `◇ lead deciding`); the text the lead's model reads is unchanged.

**Where reviews show.** Every surface uses the same review states (`palette.ts`):

| Chip | Meaning |
| --- | --- |
| `◆ review?` (amber) | Waits for your decision; counts as attention, after a question or an approval |
| `◇ lead deciding` (blue) | Auto: the lead decides |
| `◉ reviewing rv-2` (teal) | A reviewer runs |
| `✓ OK`, `✓ OK +2 notes` (green) | The latest review passed |
| `✗ BLOCK 1·P0 2·P1` (red) | BLOCK, or any P0/P1; attention until a fix order is sent |
| `! review failed` (orange) | The reviewer failed, was lost, or gave no verdict |
| `– review skipped`, `– lead skipped: <reason>`, `– lead: no review` (dim) | No review |

- **Panel:** the child's row ends in its chip (`ready to close · /flock → c to close ◉ reviewing rv-1`). The running reviewer is not a row of its own but a line under its child: `↳ ⠋ rv-1 reviewing 41s`. `review?` and BLOCK feed the bottom line: `api waits for your review decision · /fl then f`, `api review BLOCK 1·P0 2·P1 · send the findings: /flock then m`.
- **Dashboard:** each review is an entry in the child's [timeline](#flock-dashboard): round, verdict chip, P0/P1 counts, reviewer, duration and the reviewer's full output, and the fix report after it shows the commits since the reviewed sha. The selected child lists its reviews under it in the left column (`rv-2 r2 @abc1234 ✗ BLOCK 1·P0 2·P1 · 3m`); ↓ moves onto them. `Enter` on a running review focuses its reviewer's pane; on a finished one the details scroll to its entry. Attention order: a question for you, an approval, `review?`, BLOCK, a report, a failure, a close.
- **Child pane:** while its done work is under review the card reads `◉ UNDER REVIEW rv-1` (`↪ Under review rv-1 · a reviewer checks this work; wait for its verdict`), after BLOCK `✗ BLOCK` with `BLOCK — fix order expected`, and `◆ REVIEW?` or `◇ LEAD DECIDING` while one is decided. Its border reads `◉ REVIEWING`, `✗ BLOCK`, `◆ REVIEW?`, `◇ LEAD DECIDING` or `! REVIEW FAILED`; `✓ READY TO CLOSE` only after OK, a skip, or when no review applies. The lead writes the state on the child's pane as `@pi-child-review` once a second; the child reads it at most every 2 s.

**Review now.** `/flock review <child>` or dashboard `r` starts a reviewer on the commit of the child's last report in any mode, even with the gate off: it needs only a commit with commits past the base. After a lead reload it takes the last report's commit the lead kept in its registry; a child with no report gets its checkout's `HEAD`. A commit with nothing past the child's base (HEAD at the default branch's tip), or a repo with no `origin/HEAD`, `main` or `master`, is reviewed as its own change: the reviewer gets the exact `git diff <first parent> <sha>` that sized the review (against the empty tree for a root commit), so a clean merge, whose `git show` is empty, is still reviewed in full. There is one review per commit at a time: a manual review of a commit under review joins it (`Review rv-1 of api @abc1234 is already running`), and a done report on a commit whose review is still launching waits until the launch succeeds or fails, then says which. The lead gets a quiet note `You started review rv-2 of "api" wo-7 @abc1234 (review-api)`.

Decisions and verdicts are saved in the lead session's `reviews.json`, before the held report goes on: a lead that stops meanwhile finds the report file again at start and delivers it with the same line, without asking again. Shutting the lead down (quit, reload) closes an open review dialog, or one still waiting to open, without deciding, and stops a reviewer launch still in its shell-ready delay (its pane is closed, no command sent): the report stays in the child's `.reports/` and the next session asks again. Known gaps: a reviewer that ends while the lead is away has no result to deliver (as for any one-shot child); its review then reads lost (`Review rv-1 was lost … /flock review api starts another.` on a report still held). A close note that could not be saved to disk is sent from memory and can still go ahead of a held report.

### Close

A child is ready to close when its card shows `✓ READY TO CLOSE` (see [Child card](#child-card)) or its panel row shows `ready to close · merged`: its worktree branch is merged into the source checkout and the child isn't working. A worktree child that reported done before its branch is merged reads `done · not merged` in the lead (green `✓`, but no `· /flock → c to close` and no highlighted `c`): merge the branch first, or close it anyway. A question, approval, report or failure always shows before either, so a merged child that asks again reads `asking`, not `ready to close`. Exit the child from its own pane, or close it from the lead with `/flock close <name>` (asks first, then kills the pane). The lead gets a quiet "closed by the user" note and doesn't start a turn.

**Autoclose.** `/flock autoclose on` (dashboard `d`) closes a persistent child by itself once its last report says `Status: done`; its worktree branch doesn't need to be merged. It waits until the lead's model has that report and the lead's run that took it has ended, so you can still read the child's pane meanwhile. If the lead (or you) sends the child an order, answer or info after the report, it stays open until its next done report. A child that is working, asks a question, waits for an approval, has an open order or unread inbox messages stays open. A child with any review pending (your decision or the lead's) or running stays open too, and so does one whose latest finished review of its current commit is BLOCK or lists a P0 or P1: the lead has a fix to send (see [Review gate](#review-gate)). It closes the same way as `c`, without the confirmation; the lead's quiet note reads `Auto-closed "api": reported done.`, followed by any left-behind lines (which say when the branch is not merged), and its card says `auto-closed: reported done` where a user close says `closed by the user`. Autoclose is saved in the session (a `/reload` or resume keeps it), starts from `flock.defaults.autoclose` (off) in a new session, and is checked on the panel's 1 s refresh. Auto-exit children close themselves and are not affected.

A child that pi-flock gave a worktree leaves it behind. The close confirmation and the lead's close note say what is left and how to remove it. A child that only borrowed the worktree as its `cwd` (a review gate's reviewer, or a spawn given the worktree's path) never names it; only the child the worktree was made for does (a child launched before the review gate, with no recorded worktree `base`, doesn't name it either; `/flock worktrees` still lists it):

```text
Left behind: worktree <main checkout>/.worktrees/api-1a2b3c4d on branch pi-intent/api-1a2b3c4d (merged into main · clean).
Clean up: /flock worktrees (dashboard w) prunes it once the branch is merged and the worktree is clean.
```

`/flock worktrees` (or `w` in the dashboard) lists the pi-flock worktrees (`<main checkout>/.worktrees/*` on a `pi-intent/*` branch, or on the branch named in pi-flock's mark, a `pi-flock-worktree` file in the worktree's git dir) of every repository this session's children used, each as `✓ prune` or `• keep`, with its branch, `merged into <branch>` or `not merged into <branch>`, `clean` or why not (`uncommitted changes`, `ignored files`, `node_modules is not a symlink`), and `child running` or `no child running` (a running child of this session, or a pi-flock child pane of any lead anywhere on the tmux server). When some are merged, clean and have no running child, one confirmation (`Prune 2 merged, clean worktrees?`) removes each one's `node_modules` link, then runs `git worktree remove` and `git branch -d`. It never uses `--force` or `-D`, checks each worktree again right before removing it, and keeps unmerged, dirty and running ones. A pi-flock worktree someone switched to another branch is listed as `• keep … · not flock's (branch changed)` and never pruned; the prune also checks, right before removing, that the worktree is still on the branch pi-flock made. Clean means `git status --porcelain --ignored` lists nothing but a `node_modules` symlink, because `git worktree remove` deletes ignored files even without `--force`.

### Reload, resume and reopen

- **Reload or resume the lead.** Reload or resume the same lead session in the same tmux window, and the lead reconnects to every live child pane it started. Reload never kills panes, including auto-exit children still working. Reports queued while the lead was away arrive when it reconnects. A child that closed while the lead was away has no pane to reconnect to: the lead delivers its queued reports and questions at start, then one close note for its open orders and unread inbox.
- **Reload a child.** `/reload` in a child's pane keeps its open order, pending questions and last report: it still takes queued orders, and a turn you type afterwards stays yours.
- **Reopen a closed child.** Send it an order or answer by name, or select it in the [Flock dashboard](#flock-dashboard) and press `m`. Pi resumes its saved session with the same tools and model, in a new pane, after a launch preview (none with autospawn on). A persistent child resumes as persistent.
- **Killed panes.** Killing a pane in tmux removes the child from the panel. Unfinished work stays unfinished.

### Upgrading

After updating pi-flock, `/reload` the lead, then restart or reopen its children. The inbox format changed from one appended `<session>.inbox` file to one file per message in `<session>.inbox.d/`. A child that still runs the old version gets nothing from an updated lead until you restart it. Messages queued in the old format are never run: at start the child moves them to `<session>.inbox.d/legacy-<timestamp>/` and tells you and the lead which ones it found, so you can resend what still matters.

## Delegation details

### Launch approval

Before Pi opens or reopens a pane, it shows a scrollable preview in the same amber flock frame as a question (`╭ ◆ APPROVE · Launch api ╮`) with the directory, the model the child will run (`Model: github-copilot/claude-opus-5.5 · thinking high`, or `Model: <provider>/<model> (your default)` for a profile without one), any worktree details and the work order. Use ↑/↓ or Page Up/Page Down to scroll (a long preview shows `↑↓ PgUp/Dn scroll` on its last line), `E` to edit the work order, Enter to approve, Esc to cancel. If the launch is aborted while its editor is open (Esc in the lead), the editor closes too.

`/flock autospawn on` skips the preview for new launches, including worktree creation, and for reopening a closed child (by `subagent_message` or the dashboard's `m`). `/flock autospawn` (or `/flock as`) without an argument toggles it. A `/reload` or a resume of the same session keeps it; a new session, `/new` or a fork (`/fork`, `pi --fork`, before or after its own `/reload`) starts with it off unless `flock.defaults.autospawn` is `true` in `config.json`, because with it on launches skip this preview and you never see what starts. Turning orchestrator mode off turns autospawn off. Follow-ups to an open child never ask.

**Several launches at once.** When the lead starts several children together (parallel `subagent` calls in one turn, or one codemode `Promise.allSettled` batch), you get one dialog for all of them: `╭ ◆ APPROVE · 3 launches ╮`, each launch numbered with its details and work order, and `Enter approve all · R one by one · Esc cancel all` (in a narrow pane `Enter approve all · R each · Esc cancel all`, then `Enter all · R each · Esc cancel all`). `R` walks through the launches in the usual single preview, where `E` edits one work order and Esc skips just that launch. A launch that clones a repository (`repo`) checks the remote first and can arrive too late for the shared dialog; it then gets its own.

**Children launching children.** A child that may spawn (for example `worker` starting a `scout`) follows the lead's current autospawn switch, read when it launches. The lead publishes `/flock autospawn` as the `@pi-lead-autospawn` option on its tmux pane; children find that pane through `PI_SUBAGENT_LEAD_PANE`, passed down every level. With autospawn on the child launches without asking. With it off the preview opens in the child's own pane: its card shows `◆ NEEDS APPROVAL` and `↪ approve or cancel the launch below`, its border phase reads `needs approval`, and the bell rings once with `<name> needs approval: Launch <child>`. The lead's panel row says `needs approval` with `↳ asks YOU to approve a launch in its pane · /fl → f to approve there`, and the panel hint `<name> waits for your approval · /fl then f`. The lead's own border is not marked; that `● NEEDS YOU` is for the lead's own dialogs.

### Same directory, worktrees

pi-flock keeps one persistent child per directory (symlinks resolved):

- A second spawn into an open child's directory goes to that child if it omits `name` or uses the child's name. A different name gets an error naming the child. So does reopening a closed child whose directory another child now holds.
- To run independent work in the same repository, give each spawn a distinct `intent` and name. The second spawn gets a new branch `pi-intent/<name>-<id>` and a worktree at `<main checkout>/.worktrees/<name>-<id>`, made from committed `HEAD`. Uncommitted changes stay in the original checkout.
- `worktree: true` isolates the first child too. To reuse an existing worktree, pass its path as `cwd`.
- `branch: "feat/ABC-1234"` names the new worktree's branch instead of `pi-intent/<name>-<id>`; the directory stays `.worktrees/<name>-<id>`. It applies only to a launch that creates a worktree; on any other launch it is refused. Before the preview, the name must pass `git check-ref-format --branch`, must not be checked out in any worktree, must not exist as a local branch, and must match `worktrees.branchPattern` from [`config.json`](#config-file) when set; otherwise the launch is refused with the reason and nothing is created. A `branch` is decided before anything else: a launch that would go to the child already running in the checkout (no `worktree: true`, or the same intent) is refused, never sent to that child. For a `repo` not cloned yet, the remote's default branch is refused before cloning (`git ls-remote --symref`); the other branch lookups run after the clone, before the worktree. An invalid `worktrees.branchPattern` doesn't stop pi-flock: the lead gets a warning at startup, the dashboard top shows `⚠ fix worktrees.branchPattern in config.json: <error>`, and named-branch launches are refused until it is fixed. The preview shows the branch (`Branch: feat/ABC-1234`, or `Branch: pi-intent/<name>-<id>`). The worktree starts from the source checkout's committed `HEAD`, so put that checkout on an up-to-date default branch first. Nothing is pushed.
- Pi adds `/.worktrees/` to the repository's local `.git/info/exclude` if nothing ignores it yet. It doesn't edit `.gitignore` or move older worktrees.
- Creating a worktree needs a Git checkout with at least one commit. In a repository with no commits yet, Pi skips the worktree, even with `worktree: true`, and the first child works in the checkout itself. A second spawn there gets the usual "occupied" error until something is committed.
- If the first child is still launching, a duplicate spawn fails. Wait for the launch, then send the follow-up by name.

### Message delivery

Every message from the lead has a kind and an id. The lead picks the kind with `subagent_message`'s `kind` field:

| Kind | Id | The child sees | Report |
| --- | --- | --- | --- |
| `order` (default) | `wo-N`; the spawn task is `wo-1`, a reopen message takes the next id | `[orchestrator order wo-7]` and a new turn; its pane shows it as `Order from the lead · order 7` | Exactly one, `Sub-agent "api" reports on wo-7` |
| `answer` (with `re: "q-3"`) | `m-N` | `[orchestrator answer re q-3]`; continues the current order; its pane shows it as `Answer from the lead · question 3` | None |
| `info` | `m-N` | `[orchestrator info m-3]` on its next turn, without starting one; its pane shows it as `Info from the lead` | None |
| `cancel` (needs `re: "wo-7"`) | `m-N` | Nothing; the order stops, or leaves the queue if it hasn't started | One, status `cancelled` (or `unknown-order`) |

- A persistent child runs one order at a time and starts the next only after it reports the previous one. Answers, info and cancels go through at once.
- The child acknowledges each order it starts. Acks update the panel and the dashboard without waking the lead.
- Auto-exit children take orders at any time. Their final result answers all of them.
- Only `order` and `answer` reopen a closed child; `info` and `cancel` to a closed child fail.
- The lead writes each message to the child's inbox as its own file, so multiline text arrives intact and a send that succeeded is on disk even while the child reads. A child that restarts mid-handoff tells you and the lead which messages may have reached it instead of running them again.

## What you see

### Flock panel

The lead shows one panel above its editor:

```
╭ ◉ IN PROGRESS · 1 working · 1 asking · 1 ready to close ───────── ○ autospawn | ○ autoclose | review ask ╮
│ ◎ Ship odds-api v2 contract · checks 3                                                        │
│ 1› ⠸ 12:34  ◆5 api order 7 +1 queued (v2) ↳ running npm test                          working │
│ 2› ? 12:34  ◆6 web ⏰ order 3 (/r/web)                              asking · question 2 → YOU │
│   ↳ asks YOU in its pane: "Ship v1 or v2 of the odds-ap…" · /fl → f to answer there          │
│ 3› ✓ 12:34  ◆7 docs (/r/docs)                   ready to close · merged · /flock → c to close │
╰ ? web needs your answer · /fl then f ────────── ⎇ main · gpt-5 • medium · $3.21 · 12.4%/400k ╯
```

- **Header:** `🦆 ● flock`, the goal state (`◉ IN PROGRESS`, `Ⅱ PAUSED`, `✓ DONE`), the child count per state and three switches (`● autospawn | ○ autoclose | review ask`). The dot between the duck and `flock` is flock mode, called delegate in the [settings](#flock-settings) (`/flock on|off`, dashboard `o`): on, the lead has the spawning tools and its delegating [role](#lead-role); off, it is a plain Pi session. It starts on in top-level sessions (`flock.defaults.delegate`) and Pi remembers your choice per session. `autospawn` skips the launch approval preview. `autoclose` closes finished children (see [Close](#close)). `review off|ask|auto|always` is the [review gate](#review-gate), in its mode's colour. A green `●` is on, a dim `○` off. While any child works, the duck waddles (`🦆` `🦆·` `🦆··`). When the header doesn't fit, it drops `🦆 ● flock` or shortens the counts to glyphs like `2⠋ 1?`, then drops the goal state.
- **Goal line:** the objective and how many acceptance checks you accepted, e.g. `◎ Ship odds-api v2 · 2/5 checks` (`no checks` without any). No goal, no line.
- **Recap line:** the lead's latest [recap](#recap) and its age, cut to one line: `↳ recap · 3m: <text>`, under the goal line (under the header without a goal). No recap, no line.
- **One row per child:** a dim number (`1›` … `9›`: `Alt+1` … `Alt+9` in the lead focuses that child's pane; see [Focus a child: Alt+1…9](#focus-a-child-alt19)), state glyph, elapsed time, badge and name, open orders (`order 7 +2 queued`), the intent for persistent children (or the profile name if it isn't `repo`), the profile name for others (no path, so each child stays on one line; the checkout is on the child's own card and in the dashboard, with paths under your home shown as `~/…`; the lead model always gets absolute paths), and a status label on the right. A question row lists its questions (`question 2`) and `→ YOU` when the child asked for your decision. With up to 6 children, the child's latest assistant text (`↳`, up to 120 characters) follows the name when it fits, or gets its own line. Ready-to-close rows sort to the bottom.
- **Height:** the panel takes at most 10 lines, frame included, or a third of the terminal's rows when that is less (never under 4). The recap line goes first when lines run short, before any child row loses a line. When the rows don't fit, each child gets one line, the most urgent one keeps its `↳` line, the most urgent children stay (a question for you or an approval, then a report, a failure, a close), attention rows come first, and the rest collapse into one line such as `+5 more · 3 working · 2 asking · /flock`.
- **Next step:** a child that needs you says what to do. A question gets an amber `↳ asks YOU in its pane: "<question>" · /fl → f to answer there` line (`↳ asks the lead: "<question>"` when the lead answers it; `↳ asks YOU: … · /flock → a to answer` for a child without a UI), a child [waiting for its next step](#who-acts-on-a-report) gets `↳ ✋ reported partial on order 3, the lead didn't reply: "<Open questions, else first line>" · /fl → m order · c close · f pane · n ask lead`, a failed child gets a red `↳ ✗ reported failed on order 3: "model error: Request timed out. (7 attempts)" · /fl → p peek` when that failed report is its latest open order's (else `↳ ✗ failed · /fl → p peek`, never an older order's error), and a ready-to-close row ends in `· /flock → c to close`. The bottom line names the single most urgent step, bold in its state colour: a question for you, then an approval, then a review decision (`review?`), then a BLOCK verdict, then a child waiting for its next step (`✋ api reported partial on order 3 — the lead didn't reply · /fl: m order · c close · f pane · n ask lead`), then a failed or stalled child (`api failed · /flock then p`, `api is stalled · /flock then p`), then a child to close, else `/flock to open the dashboard`. A question from a child without a UI also shows a notification once: `web asks you: <question> — /flock then a, or answer in its pane`.
- **Bottom right:** what Pi's footer showed: the git branch, the model and thinking level, the session cost and the context use, e.g. `⎇ main · gpt-5 • medium · $3.21 · 12.4%/400k` (see [Pi's footer](#pis-footer)).
- With no children and no goal the panel is one line: `🦆 ● flock · no children · ○ autospawn | ○ autoclose | review ask ×1 · /fl`, plus a dim, unframed `↳ recap · 3m: <text>` line under it once there is a recap. With flock mode off it is one dim line: `🦆 ○ flock · /fl`, with no recap line. Both end in the same footer bits, right-aligned.

Children don't show the panel; they keep their own [card](#child-card). A `worker` child that runs helpers of its own shows the panel while they run, without the numbers.

#### Focus a child: Alt+1…9

In the lead, `Alt+N` focuses the pane of the child numbered `N›` on its panel row and in the dashboard list: the panel's order (ready-to-close rows last), live children only, the first nine. A reviewer nested under its child has no number. When the panel overflows it reorders and hides rows, but each row keeps its number. It works while the dashboard is open too (from the list or the details). `Alt+N` past the last child does nothing. Child panes have no Alt keys. Some terminals send Option/Alt as a character, not Meta (Warp by default); there `Alt+N` does nothing until you turn on "Option as Meta" (see [Troubleshooting](#troubleshooting)). The dashboard works everywhere: `/fl`, select the child, `f`.

| Glyph | State | Meaning |
| --- | --- | --- |
| braille spinner `⠋` (blue) | working | Working; the label shows the running tool and its duration when known. A tool with no output for 5 min reads `working · bash 6m silent · /flock → p`: it may be hung or just slow, so `p` shows its screen; it is never marked failed or stalled for time alone |
| `?` (pulsing amber) | asking | Waiting for an answer; label shows how long |
| `◆` (pulsing amber) | needs approval | A launch of its own waits for your approval in its pane |
| `●` (pulsing magenta) | waiting for next step | Reported, and the lead's run that read the report ended without sending it anything; see [Who acts on a report](#who-acts-on-a-report) |
| `◇` (blue) | lead reading | Reported; the lead's run has the report (or it is on its way to the lead). Nothing for you yet |
| `◈` (blue) | next order queued | Reported; a message from the lead is on its way to it |
| `◌` (grey) | parked | Reported; the lead answered with an info and no order, so it waits on purpose. Its line shows the info: `↳ parked by lead: "<first line>" · /flock → m order · c close` |
| `●` (magenta) | reported | Reported, then you typed a turn in its pane; it is yours |
| `○` (grey) | idle | No order running |
| `◌` (grey) | starting | Launching |
| `Ⅱ` (orange) | interrupted | Turn aborted |
| `✗` (red) | stalled / failed | Stalled: no readable activity file for 60 s (the child never got past start, or its file went missing or unreadable); an old but valid file is not a stall. Failed: the turn failed |
| `✓` (green) | ready to close | Done; `· merged` when its worktree branch is merged |
| `✓` (green) | done · not merged | A worktree child finished its order; its branch isn't merged yet |

A report without a readable `Status:` line adds `· no status line` to any of them.

#### Who acts on a report

A child that reported publishes `reported` on its pane; the lead works out who acts next. While the lead's run that took the report goes on, the row reads `◇ lead reading`, calm. When the lead sends it an info (no turn) and nothing that starts a turn, it reads `◌ parked`, calm and dim, whether or not the child has read the info: the lead paused it on purpose; the panel line, the dashboard details and the child's card (`Parked by the lead · <first line>`) show the info's first line, and `m` or `c` still apply. When that run ends and the lead sent the child nothing at all, info included, nobody acts: the row reads `● waiting for next step` and pulses, the panel, its bottom line and the dashboard show what it reported and the keys that move it: `m` sends an order, `c` closes it, `f` opens its pane, `n` asks the lead. `n` sends the lead `"api" waits for your next step on wo-3 (partial: <first line>). Reply with an order, answer, or close it.` as a steer that starts a turn; the child then reads `lead reading` until that run ends, so a second press sends nothing. A message on its way to it reads `◈ next order queued` (a done child shows `reported` only then). A turn you type in its pane makes it yours (parked included): plain `reported`, calm, until the lead sends it something or it reports again; so does an order, answer or cancel the child took without reporting again. A new report starts over, except for what reached the child after the child had written it: each report carries a number, and each send records the number of the latest report the child had written then (a fast reply the lead sent before the report was confirmed stays; no clocks involved). Any doubt reads calm: `waiting for next step` only shows when the lead's run settled and nothing at all reached the child since its report. If `n`'s message never starts a lead run, the child waits again after 30 s idle and `n` works again. After a lead reload, the child's last report and what the lead sent after it come back from the lead's own record, by report number, with the same rules (an order beats an info, sent before or after it). When that record shows nothing for the child's latest report (a turn you typed, an `n` the lead never answered, or nothing at all), the child reads plain `reported`, calm, until a lead run settles; then `waiting for next step` if still nothing reached it. `n` works on that calm state too. The lead's prompt asks it to give every non-done report a next step in the same turn. There is no pop-up.

Each state has one word, from `palette.ts`, on every surface: panel, dashboard, Legend, child card (upper-cased) and pane border. Orders and questions show as `order 7` and `question 2`; the protocol ids (`wo-7`, `q-2`) stay in what the models read, and message ids (`m-3`) never show on screen.

### Flock dashboard

`/flock` (or `Ctrl+Alt+F`) in the lead opens the dashboard over the session. It updates live while open.

- **Top:** the goal with `2/5 checks`, its numbered acceptance checks (`✓` accepted, `•` open; a long check wraps under its text, up to 3 rows, and keeps its own line breaks), what the [lead may also](#lead-role) do, `lead edits: <repo> N` once the lead changed a repo itself, and the lead's latest [recap](#recap) with its age (or `No recap yet · /flock recap to write one`).
- **Focus:** the dashboard has two sides, the child list and the details, and keys go to one of them. It opens on the list: ↑/↓ select a child. `Enter` (or →) moves into the details, where ↑/↓ (or `k`/`j`) scroll a line, Page Up/Page Down a page and Home/End to the top or bottom; ← or `Esc` goes back to the list. The focused side has its title (`Children`, `Details`) and edges in the accent colour, the other is dimmed. `f` focuses the selected child's pane from either side; every other letter key works the same from both.
- **Left:** the children; move with ↑/↓ (or `k`/`j`). Children closed in this lead session follow the live ones, dimmed (`○ api`), as long as their session can still be reopened. Under 70 columns the list collapses so the details keep the width; ↑/↓ still select, and the bottom edge says which child (`↑↓ 2/5 · Enter details · f focus pane`); `Enter` goes straight into the details and ← back to the selector.
- **Opens on** the child that most needs you, in the panel's order: a question for you, a child waiting for its next step, a failed or stalled child, a child to close; else the first child.
- **Right:** an open question comes first in an amber box (`QUESTION 2 FOR YOU` or `QUESTION 2 FOR THE LEAD`), the full question and the key: `Press f to answer in its pane` for a dialog in the child's pane, `Press a to answer` otherwise. A child waiting for its next step gets a magenta box instead: `✋ api reported partial on order 3 — the lead didn't reply`, the report's Open questions (else its first line) and `m send order · c close · f open pane · n ask lead`. Then the selected child's header: badge and name, profile, state and review chip, its checkout, `branch <name>@<sha>` of its latest report, its worktree (`merged`, `unmerged`, or from a closed child's close note `unmerged into main`), its model, when it was opened (and closed) and how long it ran. Then its open orders one per line (`orders   7 · working · <first line>`, then `8 · queued · <first line>`; an earlier order the child accepted but never reported is listed first as `6 · accepted · <first line>`, and `x` can't cancel it; the first line is stored with each order in `orders.json`, so orders sent before that show the number and state only), its `goal` (the `Goal:` line of its latest started order) and `recap` (its latest [recap](#recap) with its age, read from its session file every 10 s), latest text, open questions with their first line (`question 2 on order 7  <first line>`), and `⏰` when a reminder went out. Its **timeline** follows (see below). With no children it shows the goal and `Spawn agent (s)`. A closed child shows `○ api repo  closed` with its last report chip, the same header, `intent`, `m reopens it in a new pane: same session, name and cwd.` and the same timeline as a live child. When its checkout is gone (a pruned worktree), it says `checkout removed; spawn a fresh child` instead and `m` is dim; a `subagent_message` to it fails with `Cannot reopen "api": its checkout <path> was removed. Spawn a fresh child instead.`
- **Timeline:** everything that happened with the child, oldest order first, all expanded. Each order (`━━ order 2 · <first line of its Goal>`) says who sent it and when, then its full Goal and Acceptance. Under it, in time order: each report with its status chip, time and `<branch>@<sha>` and the full text the lead got (wrapped, never cut; `Contract changes` in magenta, `Open questions` in amber, `follow-up typed in its pane` marked); each review (`◆ rv-2 round 2 ✗ BLOCK 1·P1 · P0 0 · P1 1 · review-api · 4m`) with the reviewer's full output; after a review, the next report on another commit shows `↻ fixes rv-1 · abc1234..def5678` with `git log --oneline` and `git diff --stat` of that range (read in the background once per range; `(checkout removed)` when its checkout is gone); the review gate's decisions (`◇ gate · held for you · you skipped the review`, `the lead skipped the review: docs only`, `– review cap (1/1): passed on unreviewed, merge on green tests` for a report past the [round cap](#review-gate), `you started rv-2 by hand`); questions with who answered them and the answer; the lead's infos (`◌ parked by lead: …`) and yours; cancels; and close notes. It is built from records only: the lead session (orders, reports, verdicts, questions, answers, infos, close notes, review-mode switches), the child's `orders.json`, `reviews.json` and the name registry. What was never recorded reads `(not recorded)`: the Goal of an order whose text the lead session doesn't have, the text of a closed child's report that only the registry kept, and the verdict of a review from before reviews kept the reviewer's output. The dashboard builds the timeline when you select a child or the lead session gains an entry, not on every frame.
- **Scrolling:** when the details or the `?` help are taller than the dashboard, Page Up/Page Down scroll them a page, Shift+↑/↓ a line and Home/End to the top or bottom, from the list too, without changing the selected child; in the details ↑/↓ and `j`/`k` scroll a line as well. The bottom edge names the focused side's keys: `↑↓ select · Enter details · f focus pane · PgUp/Dn ⇧↑↓ Home/End scroll 12–40 of 130 · Esc close` in the list, `↑↓ scroll · PgUp/Dn page · Home/End · ← back · f focus pane · 12–40 of 130` in the details. Each child keeps its scroll position while the dashboard is open, so switching away and back finds it where you left it; `?` starts at the top.
- **Key bar:** the key that is the selected child's next step is highlighted in its state colour (`a`, `f`, `p` for a failed or stalled child, or `c`); keys that don't apply to the selection are dim and do nothing.

| Key | Action |
| --- | --- |
| `Enter` / `→` | Move into the details. On a review line: the details scroll to that review in the timeline; `Enter` on a running review line focuses its reviewer's pane instead (`Enter reviewer pane`). In the details, `Enter` on the selected review line does the same again |
| `↑` / `↓`, `k` / `j` | In the list: select a child or review line. In the details: scroll a line |
| `←` | From the details back to the list (each child keeps its scroll position) |
| `f` | Focus the child's pane (closes the dashboard), from the list or the details. On a child whose work waits for your review decision (`f decide`): close the dashboard onto the dialog |
| `p` | Peek at the child's screen |
| `m` | Message the child: pick answer (offered first while a question to the lead is open), new order or info, then write it in the editor. On a closed child the key reads `m reopen`: write its next order in the editor (`Order for api (reopens its session in a new pane)`) and it reopens like a lead `subagent_message`, after the same launch preview (skipped with autospawn on). When another live child in a different repo reported contract changes that cross repos (not `internal: …`), `m` also offers `Relay contract from web (order 2) — new order with its contract changes verbatim`: the order editor opens pre-filled with `Goal: adopt the contract change reported by web.` and `Contract (verbatim from web's report on order 2):` followed by the text; edit it and send it like any order (a closed child reopens through the same preview) |
| `a` | Answer the child's question to the lead; with several, pick the question. The editor title shows the question. A dialog open in the child's pane is answered there (`f`) |
| `x` | Cancel an order of the child (asks first: `Cancel order 7 for api? — <first line>`). With several open orders, pick one first (`Cancel which order of api?`); the running one is listed first, so Enter takes it |
| `c` | Close the child (asks first) |
| `n` | Ask the lead for the next step of a child waiting for one (see [Who acts on a report](#who-acts-on-a-report)); once per lead run |
| `r` | Review now: a reviewer checks the commit of the child's last report (else its checkout's `HEAD`), in any review mode (see [Review gate](#review-gate)) |
| `w` | List pi-flock worktrees and prune the merged, clean ones (asks first; see [Close](#close)) |
| `g` | Goal: set, add a check, lead may also…, show, pause, resume, complete, clear |
| `s` | Spawn an agent profile: pick it, name the child (lowercase suggested; empty takes the free default such as `repo-2`; a taken name is refused and asked again), then write the task |
| `l` | Legend |
| `d` | Autoclose on or off (see [Close](#close)). `Ctrl+Alt+C` in the lead does the same without the dashboard |
| `v` | Review gate off → ask → auto → always (see [Review gate](#review-gate)). `Ctrl+Alt+R` in the lead does the same without the dashboard. The `?` help lists the modes and the REVIEW? dialog keys |
| `o` / `u` | Delegate on or off: the dot in `🦆 ● flock` is flock mode (on, the lead hands work to children; off, a plain Pi session) / autospawn on or off. Turning flock off while children are open or autospawn is on asks first, and says that open children keep working in their panes and can still report. `Ctrl+Alt+D` / `Ctrl+Alt+S` in the lead do the same without the dashboard, with the same confirmation and notes |
| `,` | The [settings panel](#flock-settings); `Esc` there comes back to the dashboard. The switches line reads `● autospawn \| ○ autoclose \| review ask ×1 · , settings`; flock mode's dot is in the title (`🦆 ● flock`) |
| `?` | What to do in each state, and the key help |
| `PgUp` / `PgDn`, `Shift+↑` / `Shift+↓`, `Home` / `End` | Scroll the details or the `?` help from either side: a page, a line, to the top or bottom |
| `Esc` | In the details: back to the list. In the list: close the dashboard |

What to do when a child…

| Child | Next step |
| --- | --- |
| `?` asking you | `f`, answer the dialog in its pane |
| `?` asking the lead | Nothing: the lead answers. `a` answers it yourself |
| `◆` needs approval | `f`, approve or cancel its launch in its pane |
| `●` waiting for next step | The lead didn't reply: `m` sends an order, `c` closes it, `f` reads its pane, `n` asks the lead |
| `◇` lead reading / `◈` next order queued | Nothing: the lead has its report / its next message is on its way |
| `◌` parked | Nothing: the lead answered with an info and waits on purpose; `m` sends an order, `c` closes it |
| `✓` ready to close | `c` closes it |
| `✓` done · not merged | Merge its worktree branch, then `c` closes it |
| `✗` failed or stalled | `p` peeks at what broke; `f` focuses its pane |
| `◉` working | Nothing; `p` peeks, `x` cancels the order. `bash 6m silent`: `p` shows whether the tool hangs |

`o`, `u`, `d` and `v` flip their switch in place and the header redraws; only delegate off that asks first closes the dashboard for its question and reopens it after. After each dialog the dashboard comes back on the same child. Messages, answers and cancels go through the same path as the lead's `subagent_message` (same ids, orders and question tracking). The lead gets a note such as `You sent order wo-9 to "api": <first line>` (`You reopened "api" with order wo-9: <first line>` for a closed child), without a turn, so it knows on its next turn. On screen the note is dim and in plain words: `You sent order 9 to api: <first line>`, `You answered question 2 from api: …`, `You sent info to api: …`, `You reopened api with order 9: …`.

### Flock settings

`/flock settings` (`/fl settings`, or `,` in the dashboard) opens the lead's six settings in one panel:

```
╭ ⚙ flock settings ────────────────────────────────────────────╮
│ › delegate     ● on                                          │
│   autospawn    ○ off                                         │
│   autoclose    ● on                                          │
│   review       off  [ask]  auto  always                      │
│   rounds       ‹ 1 ›                                         │
│   recap        ● on · 120 s                                  │
╰ ↑↓ choose · Space/←→ change · Esc back ──── Ctrl+Alt+D/S/C/R ╯
```

↑/↓ choose a row; Space toggles delegate, autospawn, autoclose and recap; ←/→ move the review mode either way and the rounds through 1…9, then unlimited (Space steps forward). Each change applies at once through the same path as its command and shows its usual note; turning delegate off asks first, as `o` does. Autospawn, review and rounds are dim while delegate is off. Recap's idle delay is shown, not edited here: use `/flock recap delay <seconds>`. The bottom edge names the lead's one-key toggles `Ctrl+Alt+D/S/C/R`; terminals that swallow Ctrl+Alt+letter (Warp, by default) can use this panel instead.

Pi saves all six in the session as one `flock-settings` entry on every change, so `/reload` and a resume restore them. A new session starts from `flock.defaults` in [`config.json`](#config-file); without it: delegate on, autospawn off, autoclose off, review `ask`, rounds 1 and recap on. Autospawn never carries into a new session unless `flock.defaults.autospawn` is `true`: with it on, launches skip the approval preview. Its entry records the session that saved it, and only that session restores it; a fork (`/fork`, `pi --fork`) copies the other settings but starts autospawn from the default, also after its own `/reload`. Children have none of these settings. Sessions saved before keep their delegate and review entries; they still load.

### Colours

Every surface uses one colour per state, from `palette.ts`: blue working, amber asking and needs approval, magenta reported, green ready to close, orange interrupted, red failed, grey idle. The panel row (glyph, label, `order 7` tag), the header counts, the dashboard, the child card and the report chip in the lead always agree. Asking, needs-approval and waiting-for-next-step rows pulse to bold-inverse; `lead reading`, `next order queued` and a reported child you typed in stay calm; failed rows stay steady red. Glyphs come from the same place, so the card, panel, Legend and border agree. The panel follows the phase a child publishes; activity data only adds the tool label and flags a stall (red) for a working child or one without a phase. The `◆` badge colour says *which* child, not its state. Press `l` in the dashboard (or run `/flock legend`) for the full key; its Reported block lists who acts on a report, its Reviews block the review chips, the nested reviewer line and the gate modes. Set `PI_FLOCK_REDUCED_MOTION=1` to stop spinners, pulses and the duck.

### Child card

Each child shows its own card above its editor, in the same frame as the lead's panel:

```
╭ ◆5 api · ⠋ WORKING · order 7 ───────────────────────────────────────── ~/workspace/api ╮
│ ◎ Ship odds-api v2 contract                                                            │
│ ↳ 4m ago · Routes done, wiring the v2 serializer                                       │
╰ /flock → Tools list ─────────────────────── claude-opus-5.5 • high · $0.84 · 8.1%/1.0M ╯
```

The header holds the badge and name, the phase badge in its state colour, the current order and the checkout. Below it: the scoped goal (from the work order's `Goal:` line; no goal, no line), its latest [recap](#recap) with its age (or `No recap yet · /flock recap`), and the next step when the child needs you. The bottom edge names that next step, with `/flock → Tools list` on the right; with no next step, `/flock → Tools list` alone. Its right end shows the model and thinking level, the session cost and the context use (see [Pi's footer](#pis-footer)); `/flock → Tools list` beside a next step goes first when they don't fit.

| Badge | Phase |
| --- | --- |
| `○ IDLE` | No order running, no report pending |
| `◉ WORKING` | Running a turn (spinner) |
| `◆ NEEDS APPROVAL` | A launch of its own waits for your approval in this pane. Next step: `approve or cancel the launch below` |
| `? ASKING` | Asked a question. With a dialog open in the pane, the card adds `answer the question below`; while it waits for the lead, `Waiting for an answer · type it here, or /flock → a in the lead` (compact card: `answer here, or /flock → a in lead`) |
| `● REPORTED` | Reported anything other than `Status: done`. Next step, as the lead marks it on the pane (`@pi-child-step`): `The lead is reading this report` while the lead's run has it (the card stops pulsing), `Waiting for the lead's next step · type here to continue yourself, or /flock → Back to lead` once that run ended without a reply (compact card: `waiting for the lead · type to continue`), `Next order queued · it starts here shortly` while a message is on its way, `Parked by the lead · <first line of its info>` (calm) after a lead info; otherwise (an older lead, or after a turn you typed) `Reported · type here to continue, or /flock → Back to lead` (compact card: `type to continue · /flock → lead`). A turn you type here that ends in a `Status:` line is sent to the lead as a follow-up report on the same order and replaces this outcome |
| `✓ READY TO CLOSE` | Reported `Status: done` with nothing queued. Next step: `Ready to close · /quit closes this pane, or /flock → Back to lead` (compact card: `/quit to close · /flock → lead`) |
| `✓ DONE · NOT MERGED` | Same, in a flock worktree whose branch isn't merged into the main checkout's current branch yet, or that has uncommitted changes (the lead's row reads `done · not merged`; checked at most every 10 s). Next step: `Not merged · merge this worktree's branch, then /quit closes this pane` (compact card: `merge the branch, then /quit`) |
| `Ⅱ INTERRUPTED` | Turn aborted. Next step: `Interrupted · type here to continue, or /flock → Back to lead` (compact card: `type to continue · /flock → lead`) |
| `✗ FAILED` | Turn failed. Next step: `Failed · model error: <first line of the error> (N attempts) · retry here, or /flock → Back to lead` after a model error (the count only after retries), else `Failed · read the error above, retry here, or /flock → Back to lead` (compact card: `see the error · /flock → lead`) |

The last report's outcome (`REPORTED` or `READY TO CLOSE`) stays on the card through turns you type in the pane; the next work order replaces it, and so does a follow-up report you get from a `REPORTED` child.

In panes under 70 columns or 20 rows the card shrinks to its two edges: `╭ ⠋ ◆5 api · order 7 ─╮` over `╰ <next step, else goal, else /flock → Tools list> ─ <footer bits> ╯`. Auto-exit children get the same card. The tools list stays hidden; run `/flock` in the child and pick **Tools list** to expand it.

### Pi's footer

pi-flock replaces Pi's two-line footer with an empty one in the lead and in every child, so each pane gets those 2 lines back. The useful parts move to the frames pi-flock already draws:

- **Lead:** the right end of the panel's bottom edge, or of its one-line form (no children, `🦆 ○ flock`): `⎇ main · gpt-5 • medium · $3.21 · 12.4%/400k`.
- **Child:** the right end of its card's bottom edge, compact card included, without the branch (the card shows the checkout): `claude-opus-5.5 • high · $0.84 · 8.1%/1.0M`.

The numbers are Pi's own: the cost sums every entry, sub-agent usage included, and the context use comes from Pi's context usage (amber over 70%, red over 90%; `?%` right after a compaction). When the edge is too narrow the branch drops first, then the model, then the cost; the context use goes last. Pi's token counts (`↑ ↓ R W CH`), the cwd line, the `(auto)` compaction mark and other extensions' `setStatus` texts are no longer shown. In a session without a UI Pi keeps its own footer.

### Pane borders

If your window has pane border status off, pi-flock turns on top borders and labels each child pane with a coloured badge `◆<pane id> <name>`. The same badge appears in the panel, the dashboard and the card. The badge colour tells children apart; the phase after it says what the child is doing, in the state colour:

```
── 🦆 lead · pi-flock ──────────────────────────── [⤢ zoom] [⧉ float]
── [⤢] ◆2 api · ⠹ working ─────────────────────── [⧉ float] [✕ close]
── [⤢] ● ◆4 web · asking ───────────────────────── [⧉ float] [✕ close]
── [⤢] ◆3 events · ✓ READY TO CLOSE ────────────── [⧉ float] [✕ close]
```

| Phase | Colour |
| --- | --- |
| `working` (with a spinner) | blue |
| `asking` | orange |
| `needs approval` | orange |
| `reported` | purple |
| `✓ READY TO CLOSE` | green |
| `✓ DONE · NOT MERGED` | green |
| `◉ REVIEWING`, `◆ REVIEW?`, `◇ LEAD DECIDING`, `✗ BLOCK`, `! REVIEW FAILED` | teal, amber, blue, red, orange: a done child whose work is in review, in place of `✓ READY TO CLOSE` |
| `interrupted` | dark orange |
| `failed` | red |
| `idle` | grey |

- The border line of a child pane takes the same colour while the pane is not focused.
- A done child in a flock worktree whose branch isn't merged reads `✓ DONE · NOT MERGED`, like its card, until its merge check (at most every 10 s) finds the branch merged. It publishes this as `@pi-child-unmerged`; `@pi-child-phase` stays `done`.
- A child asking a question or with a report to read also gets a reversed ` ● ` before its label. A pane from an older pi-flock that still publishes `review` for `reported` reads `reported` too.
- A reviewer pane's label is `rv-1 ▸ api` in `api`'s badge colour.
- The lead pane reads `🦆 lead · <session name or directory>`. Other panes in the window keep their usual tmux label.
- Set `PI_FLOCK_REDUCED_MOTION=1` to stop the spinner.

With tmux mouse support on, the right side of each border has buttons (tmux 3.8 shows them as `[f] [z] [x]`; pi-flock labels them):

- `[⤢ zoom]` / `[⤡ unzoom]` zooms the pane to the whole window and back. On child panes it is the short `[⤢]` / `[⤡]` at the left edge, so a long label can never push it off.
- `[⧉ float]` / `[⧉ dock]` turns the pane into a floating pane and back (tmux 3.8+).
- `[✕ close]` asks to kill the child pane. The lead gets the usual "closed" note. The lead pane has no close button.

If you already use your own border format, pi-flock leaves it alone. Formats written by earlier pi-flock versions are upgraded in place.

### Layout

The lead stays in the left column. Children fill columns to its right, at most two panes per column; when every column is full, a new one opens at the right edge. Columns share the width equally and panes in a column share its height, rebalanced when a child opens or closes.

### Peek and focus

- `/flock peek [name]` shows a child's screen in a large tmux popup without changing the layout. Any key closes it. tmux older than 3.2 gets a Pi overlay instead.
- `/flock focus [name]` moves tmux focus to the child. Without a name, both commands let you pick from a list.
- In the lead, `Ctrl+O` expands collapsed result messages.

### Delegating to a repo that isn't cloned yet

Pass the repository's Git URL (https or ssh) as `repo`. After you approve the launch, Pi clones it into `$PI_FLOCK_WORKSPACE/<name>` (default `~/workspace/<name>`) and starts the child there. The preview shows `Clone: <url> → ~/workspace/<name>`.

- A clone already at that path with the same `origin` is fetched and reused. A different origin, or a folder that isn't a clone, is an error. This is checked in the preview and again right before the fetch, so a checkout that appeared or changed while you approved is never reused.
- `cwd` still works with `repo`: it must be the clone or a folder inside it.
- If the clone fails, the tool returns the Git error and no pane opens.
- An empty repository (no commits) gets no worktree. The preview says `Empty repository: no worktree; the first child works in the checkout`, and the work order tells the child to push a branch and open a Draft MR/PR, and to ask you (`ask_question`, `audience: "user"`) before pushing the first commit to `main` if `main` doesn't exist yet.

### Handing over context

`context_files` lists files the child reads first, such as a handoff note or a sibling repo's README. Pass absolute or `~/` paths. Pi checks that each one exists and is readable, then lists the paths (not their contents) in the preview and under `Read these first:` in the work order. They are stored with the child, so a reopen lists them again.

`/flock goal notes <path>` attaches a lead notes file (house rules, commit format, who to ask before a login) to the active goal. Its path is added to `Read these first:` in every new work order, every `subagent_message` order and every order you send with dashboard `m` while the goal is active.

## Reference

### Tools

The spawning tools are active only in orchestrator mode.

| Tool | Where | Use |
| --- | --- | --- |
| `subagent({ agent, task, name?, cwd?, model?, intent?, worktree?, branch?, repo?, context_files? })` | lead | Launch a profile asynchronously. `cwd` sets the directory, `model` overrides the profile's model, `intent` labels a workstream, `worktree` forces a fresh worktree (skipped in an empty repo), `branch` names a new worktree's branch (see [Same directory, worktrees](#same-directory-worktrees)). `repo` is a Git URL to clone or reuse under the workspace root (see [Delegating to a repo that isn't cloned yet](#delegating-to-a-repo-that-isnt-cloned-yet)). `context_files` lists files for the child to read first (see [Handing over context](#handing-over-context)). |
| `subagent_message({ name, message, kind?, re? })` | lead | Send an `order`, `answer`, `info` or `cancel` to a child, or reopen a closed one. See [Message delivery](#message-delivery). |
| `subagents_list()` | lead | List the profiles this session can spawn. |
| `ask_question({ question, audience?, options?, multiSelect? })` | child | Ask for a decision. `audience: "orchestrator"` (default) asks the lead, returns the question id `q-N` and waits for an `answer re q-N`. `"user"`, when only you can decide, opens a dialog in the child's pane and returns your answer (`User answered: …` or `User cancelled the question.`). The answer stays in the child's transcript and never reaches the lead, but it is still recorded there: don't type secrets into it; put them in a file or env var yourself. A child without a UI routes it to the lead. Optional `options` (max 6, `{ label, description? }`) offer choices; `multiSelect` answers join them with `, `. |
| `ask_user_question({ question, details?, options?, multiSelect? })` | lead | Ask you one question in a dialog in the lead pane. `options` are `{ label, description?, value? }`; see [The lead asks you](#the-lead-asks-you). |
| `safe_bash` | child with `safe_bash` in `tools` | `bash` that blocks destructive commands (`sudo`, `rm -rf /`, `curl … \| sh` and similar). The bundled `scout`, `reviewer` and `oracle` use it. |

### Commands

| Command | Use |
| --- | --- |
| `/flock` | Open the [Flock dashboard](#flock-dashboard). `Ctrl+Alt+F` opens it too. `/fl` is the same command, in the lead and in child panes. |
| `/flock settings` | The [settings panel](#flock-settings) (dashboard `,`). |
| `/flock progress` | Scrollable text view of the goal (`2/5 checks`, numbered checks), each child's status and open orders (the same as the dashboard's) and the recap. |
| `/flock recap` | Write a [recap](#recap) of this session now. |
| `/flock recap on\|off\|status` | Turn automatic recaps on or off for this session, or show whether they are on, the idle delay and the model. |
| `/flock recap delay <seconds>` | Idle seconds before an automatic recap (1–86400) for this session. |
| `/flock legend` | What each state colour, glyph and mark means. |
| `/flock focus\|peek [name]` | Focus a child pane, or show its screen in a popup. |
| `/flock close [name]` | Kill a child pane after a confirmation. The lead gets the usual close note. |
| `/flock worktrees` | List pi-flock worktrees; prune the merged, clean ones of closed children after a confirmation (see [Close](#close)). |
| `/flock goal set <objective>` | Pin a goal (up to 2000 characters). |
| `/flock goal check <check>` | Add an acceptance check (up to 500 characters, 12 checks). |
| `/flock goal check <n>` / `uncheck <n>` | Accept check number `n`, or undo it. `/flock goal show` lists the numbers. |
| `/flock goal lead-may <list>` | What the lead may also do itself, comma-separated, or `none` (see [Lead role](#lead-role)). |
| `/flock goal notes <path>` | Attach a lead notes file; its path goes under `Read these first:` in every new work order. |
| `/flock goal ticket <KEY>\|none` | Put a ticket key (`ABC-1234`) on the goal for work orders and worktree branches, or remove it. |
| `/flock goal show\|pause\|resume` | Show the goal (long checks wrap under their text and keep their line breaks), leave it out of prompts, or put it back. |
| `/flock goal complete\|clear` | Mark the goal done, or remove it. Both ask for confirmation. |
| `/flock spawn <agent> [task]` | Ask the lead to spawn a profile. Without a task, an editor opens. Needs flock mode on. |
| `/flock on\|off` | Turn orchestrator (flock) mode on or off. `off` asks first while children are open or autospawn is on, like dashboard `o`; when flock is already off it changes nothing. `Ctrl+Alt+D` toggles it. |
| `/flock autospawn [on\|off]` | Skip or restore launch approval; no argument toggles. Short: `/flock as`. `Ctrl+Alt+S` toggles it, like dashboard `u`. |
| `/flock autoclose [on\|off]` | Close finished children by themselves (see [Close](#close)); no argument toggles. Short: `/flock ac`. `Ctrl+Alt+C` toggles it, like dashboard `d`. |
| `/flock review [off\|ask\|auto\|always]` | The [review gate](#review-gate); no argument cycles off → ask → auto → always. Short: `/flock rv [mode]`. `ask` by default. `Ctrl+Alt+R` cycles it, like dashboard `v`. |
| `/flock review rounds <n\|unlimited>` | Reviews per fix loop. Short: `/flock rr <n\|unlimited>`. |
| `/flock review <child>` | Review the commit of the child's last report now, in any mode (dashboard `r`). |

Tab completes actions, child names, goal subcommands, recap settings, profiles and `on`/`off`; each setting and alias shows its current value and its shortcut (`as` reads `autospawn — currently ○ off · Ctrl+Alt+S`). Delegate, autospawn, autoclose, review, rounds and recap are saved in the session (see [Flock settings](#flock-settings)). A missing child name, goal text or profile opens a picker or editor; an unknown action opens the dashboard. Goal actions don't start an agent turn. In a child pane, `/flock` (or `Ctrl+Alt+F`) offers only **Back to lead** (first, so `Enter` takes it; also `/flock lead`: focuses the lead's pane), **Progress** (persistent children) and **Tools list** (same as `Ctrl+Alt+O`); `/flock recap` works there too. `Ctrl+Alt+D`, `Ctrl+Alt+S`, `Ctrl+Alt+C` and `Ctrl+Alt+R` work only in the lead.

### Profiles

| Profile | Role | Lifecycle | Model |
| --- | --- | --- | --- |
| `repo` | Implement and review changes in one repository with your normal Pi setup | Persistent | `github-copilot/claude-opus-5.5` |
| `ops` | Infrastructure, deploy-repo and secrets work: never prints secrets, asks you before MFA/SSO prompts, changes only through Draft MRs, deploys only when the work order says so | Persistent | `github-copilot/claude-opus-5.5` |
| `worker` | Implement a task or approved plan with narrow, verified edits; may spawn `scout` and `researcher` | Auto-exit | `openai-codex/gpt-6.2-sol` |
| `helper` | Lightweight helper for a self-contained task (read, edit, bash) | Auto-exit | Your default |
| `scout` | Read-only codebase recon; returns files, line ranges and key code | Auto-exit | `github-copilot/claude-haiku-4.5` |
| `researcher` | Web research and a sourced brief | Auto-exit | `github-copilot/claude-sonnet-5.5` |
| `evidence-auditor` | Read-only check that a brief's key claims match their sources | Auto-exit | `openai-codex/gpt-6.2-sol` |
| `reviewer` | Read-only review of a diff, plan or codebase; P0/P1/P2 findings and a merge verdict | Auto-exit | `openai-codex/gpt-6.2-sol` |
| `oracle` | Read-only decision advisor; checks a plan against the decisions you pass in the task | Auto-exit | `openai-codex/gpt-6.2-sol` |

Any persistent profile (`auto-exit: false`, including your own) works like `repo`: intents, worktrees, the work order's goal and the full child card.

Models are defaults. Override one with your own `~/.pi/agent/agents/<name>.md` or the spawn's `model` param. At spawn and at reopen, pi-flock looks the profile's model up in the lead's Pi model registry. If it is unknown or has no auth, the child runs your default model, with the profile's thinking level when that model supports it (otherwise the preview adds `thinking high not supported by <provider>/<model> → dropped`). The preview, the tool result and the lead's `started` line show the swap. A model only a project's own `.pi/agent/models.json` defines looks unknown to the lead, so that child gets your default too. If the registry lookup fails, the pin is kept and the preview notes `model … not checked (model registry error: …) → keeping it`.

The helper profiles are adapted from [pi-subagents](https://github.com/nicobailon/pi-subagents/tree/main/agents). Its external-CLI profiles (`claude-code`, `codex-exec`, `cursor-agent` and their `-writer` variants) are left out because pi-flock runs only Pi children and has no CLI runners.

An auto-exit child stays open while it has an unanswered question or running children of its own.

Add your own profiles in `.pi/agents/` (one project) or `~/.pi/agent/agents/` (all projects). For duplicate names, project beats global beats bundled. See [`agents/`](agents/) for examples.

| Frontmatter | Meaning |
| --- | --- |
| `name`, `description` | Identifier and the description `subagents_list` shows. |
| `model`, `thinking`, `skills` | Model ID, thinking level, comma-separated skills. |
| `cwd` | Default directory; a spawn's `cwd` overrides it. |
| `tools` | Comma-separated tool allowlist. Omit it, as `repo` does, for normal extension and tool discovery. |
| `subagent_agents` | Profiles this child may spawn. |
| `system-prompt` | `append` or `replace` uses the body as a system prompt; otherwise the body goes into the task. |
| `auto-exit` | `true` exits when done; `false` keeps the pane open and reports each work order. |
| `interactive` | Whether the child is user-driven. Non-interactive children wake the lead when they stall or recover. Defaults to the opposite of `auto-exit`. |
| `disable-model-invocation` | `true` hides the profile from `subagents_list`. |

A profile with `tools` runs Pi with `--no-extensions` and `--tools`, plus the extensions that provide its allowed tools. That limits what Pi exposes to the model. It is not an OS sandbox. Other extensions can register their tool's path with `globalThis.__pi_interactive_subagents.registerToolExtension(name, path)`.

### Environment variables

Set these before you start the lead.

| Variable | Default | Effect |
| --- | --- | --- |
| `PI_FLOCK_WORKSPACE` | `~/workspace` | Where `subagent({ repo })` clones repositories (`<root>/<repo name>`). |
| `PI_SUBAGENT_SHELL_READY_DELAY_MS` | `500` | Wait after opening a pane before typing the launch command. |
| `PI_FLOCK_QUESTION_REMIND_MS` | `600000` (10 min) | Remind once when a child's question waits longer than this: the lead's model for a question to the lead (counted from when the lead got it), a toast and a bell for a dialog open in a child's pane. Needs status tracking. |
| `PI_FLOCK_ORDER_REMIND_MS` | `900000` (15 min) | Remind the lead once when a child sits idle with an accepted, unreported order longer than this. Needs status tracking. |
| `PI_RECAP_AUTO` | unset | `on` or `off` forces automatic [recaps](#recap) on or off; unset, they run in the lead and in `repo` children. |
| `PI_RECAP_DELAY_SECONDS` | unset | Idle seconds before an automatic recap (1–86400); overrides `idleDelaySeconds` in `recap.local.json`. |
| `PI_FLOCK_REDUCED_MOTION` | unset | `1` stops spinners, pulses and the panel duck; glyphs stay static. |
| `PI_TEST_MODEL` | `anthropic/claude-haiku-4-5` | Model for the integration tests. |

pi-flock sets other `PI_SUBAGENT_*` variables on children itself, for example `PI_SUBAGENT_ORDER` (the order id of a spawn or reopen task). Don't set them by hand.

### Config file

Copy [`config.json.example`](config.json.example) to `config.json` in the installed package's root. Without `config.json`, pi-flock reads the example.

| Key | Default | Effect |
| --- | --- | --- |
| `status.enabled` | `true` | Live status labels in the panel, and stall/recover notes for non-interactive children. With `false`, rows show `starting…` until a phase applies. |
| `flock.defaults.delegate` | `true` | Flock mode in a new session. |
| `flock.defaults.autospawn` | `false` | Autospawn in a new session. Keep it off unless you want every new session to launch children without the approval preview. |
| `flock.defaults.autoclose` | `false` | Autoclose in a new session. |
| `flock.defaults.review` | `"ask"` | Review gate mode in a new session: `off`, `ask`, `auto` or `always` (in effect while delegate is on). |
| `flock.defaults.rounds` | `1` | [Review round cap](#review-gate) in a new session: an integer ≥ 1 or `"unlimited"`. |
| `review.maxRounds` | `1` | Older name for the round cap default; `flock.defaults.rounds` wins when both are set. |
| `worktrees.branchPattern` | none | A regex a `branch` passed to a worktree launch must match, for example `"^(feat\|fix\|refactor\|test\|docs\|ci\|chore)/[A-Z][A-Z0-9]+-[0-9]+$"` for `<type>/<JIRA-KEY>` (the example file has it under `"//"`). Generated `pi-intent/*` branches are not checked. |

A saved session restores its own settings instead (see [Flock settings](#flock-settings)).

## Protocol at a glance

| Direction | Channel | Carries |
| --- | --- | --- |
| lead → child | Launch prompt file | First work order |
| lead → child | `<session>.inbox.d/` (one JSON file per message) | `subagent_message` envelopes `{v, id, kind, re, text}` |
| lead → child | Resume in a new pane | Message to a closed child |
| child → lead | `<session>.reports/` | Order acks, one report per order with `re`, and display-only notes (takeover, a question asked in the child's pane and whether it was answered or cancelled) |
| lead | `<session>.orders.json` | Order states (`queued`, `accepted`, `reported`, `cancelled`); survives reload |
| child → lead | `<session>.ask.d/` | `ask_question` for the lead (and for you, from a child without a UI) |
| child → lead | Session file on exit | Auto-exit result |
| child → lead | `@pi-child-phase` and `@pi-child-unmerged` tmux options, activity file | Display only: phase, current tool, latest text |

Every report, question to the lead and result starts a turn in the lead; acks and display-only notes don't. When a child closes, the lead gets exactly one message. A clean close of a persistent child posts a quiet note that doesn't start a turn. [`PROTOCOL.md`](PROTOCOL.md) has the full rules and known problems; [`BACKLOG.md`](BACKLOG.md) tracks the protocol work not built yet.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| New panes open, but the shell eats or garbles the launch command | Your shell init (direnv, devenv) is slow. Raise `PI_SUBAGENT_SHELL_READY_DELAY_MS`, for example `export PI_SUBAGENT_SHELL_READY_DELAY_MS=2500`, then restart the lead. |
| After a reload, a child is missing from the panel | Reload or resume the same lead session from the same tmux window. Panes started by older versions carry no tag and can't reconnect; finish them by hand. |
| A close message lists `undelivered message(s)`, `may have been delivered already` or `Orders accepted but never reported` | The child closed with open work. pi-flock lists it and keeps unread inbox lines in `<session>.inbox.undelivered-<timestamp>`. Messages the child took just before it stopped may or may not have run; after a restart the child reports them the same way and doesn't run them again. Check what ran, then resend with `subagent_message`, which reopens the child. |
| A launch says `model … unavailable → using your default …` | Pi doesn't know the profile's model or has no auth for its provider (`github-copilot` or `openai-codex`). Configure it in Pi to get the profile's model back (a reopen checks again), or copy the profile to `~/.pi/agent/agents/` with a model you have. |
| A launch fails with `Model … is unavailable (…). It was requested explicitly …` | The spawn's `model` param names a model you can't use, so nothing launched. Configure it in Pi or spawn without `model`. |
| `Subagents require tmux` | Start Pi inside tmux: `tmux new -A -s pi 'pi'`. |
| `Ctrl+Alt+F`, `Ctrl+Alt+O`, the lead toggles `Ctrl+Alt+D/S/C/R` or `Alt+1…9` do nothing (common in Warp) | Some terminals swallow Ctrl+Alt+letter: the terminal sends Option as a character, not Meta, so Pi never sees the shortcut. pi-flock doesn't try to detect this. Use `/flock` (`/fl`) instead, and for the toggles the [settings panel](#flock-settings) (`/fl settings`, or `,` in the dashboard); in a child pane, `/flock` → **Tools list** replaces `Ctrl+Alt+O`. To get the shortcuts, make Option send Meta: Warp: Settings → Features → Keys → **Left Option key is Meta**; iTerm2: Settings → Profiles → Keys → Left Option key: **Esc+**; Terminal.app: Settings → Profiles → Keyboard → **Use Option as Meta key**. |
| Pane border buttons (`[⤢ zoom]`, `[⧉ float]`, `[✕ close]`) don't react to clicks | tmux mouse mode is off. Add `set -g mouse on` to `~/.tmux.conf`, or run `tmux set -g mouse on`. |

## Development

```sh
npm ci
npm test                                         # unit tests
node --test test/integration/tmux-surface.test.ts  # real tmux panes, no model calls
npm run test:integration                         # also runs model-backed lifecycle tests
```

Run the tmux checks from a disposable tmux window; they create and focus real panes. The integration suite needs a model you can reach; set it with `PI_TEST_MODEL`. The unit tests isolate your Pi config and environment (`test/hermetic-env.ts`).

[`BACKLOG.md`](BACKLOG.md) tracks bugs, planned work and the roadmap.

## Migrating from pi-interactive-subagents

The package used to be called `pi-interactive-subagents`. Swap the source:

```sh
pi remove git:github.com/MartinHatas/pi-interactive-subagents
pi install npm:pi-flock
```

If you installed Amos Blomqvist's package, remove it too, so Pi loads one copy.

Only the name changed. Running sessions and saved state keep working because these identifiers stay the same: `PI_SUBAGENT_*` variables, tmux `@pi-child-*` options, session entry types, `globalThis.__pi_interactive_subagents`, `Symbol.for("pi-subagents/…")` keys and tool names.

The commands moved under one `/flock` command: `/orchestrate [on|off|auto on|off|focus|peek]` → `/flock on|off|auto|focus|peek` (`auto` is now `autospawn`), `/subagent <agent> [task]` → `/flock spawn <agent> [task]`, `/goal set|criterion|status|pause|resume|complete|clear` → `/flock goal set|check|show|pause|resume|complete|clear`, `/progress` → `/flock progress`.

## Credits and license

This fork builds on [Amos Blomqvist's tmux fork](https://github.com/amosblomqvist/pi-interactive-subagents) of [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents). The upstream status supervision drew inspiration from [RepoPrompt](https://repoprompt.com/). The bundled helper profiles are adapted from [nicobailon/pi-subagents](https://github.com/nicobailon/pi-subagents) (MIT).

[MIT](LICENSE)
