# Workflow

How a working day with pi-flock runs, in detail: the goal, the lead's role, questions, recaps, closing children, and reload. The [README](../README.md#daily-workflow) has the short version.

- [Goal](#goal)
- [Lead role](#lead-role)
- [Work orders and follow-ups](#work-orders-and-follow-ups)
- [Questions](#questions)
- [Recap](#recap)
- [Review in the child pane](#review-in-the-child-pane)
- [Close](#close)
- [Reload, resume and reopen](#reload-resume-and-reopen)

## Goal

Pin one goal per lead session. The lead sees the active goal and the checks you accepted in its system prompt and scopes each child's work order from it.

| Command | [Goal tab](ui.md#goal-tab) (`g`) | Does |
| --- | --- | --- |
| `/fl goal set <objective>` | `s` | Pin the goal (1–2000 characters). A new `set` starts its checks over and keeps the ticket and `lead-may`. |
| `/fl goal check <check>` | `a` | Add an acceptance check (1–500 characters, at most 12). |
| `/fl goal check <n>` / `uncheck <n>` | `Space` on the check | Accept check `n`, or undo it. The panel and dashboard show `2/5 checks`. |
| `/fl goal ticket <KEY>\|none` | `t` | Put a ticket key on the goal (see below), or remove it. |
| `/fl goal lead-may <list>\|none` | | Extra allowances for the lead, comma-separated: up to 12 items of 1–100 characters, such as `push, deploy-repo`. |
| `/fl goal notes <path>` | | Attach a lead notes file (house rules, commit format, who to ask before a login). |
| `/fl goal` / `/fl goal show` | | Open the Goal tab: objective, status, ticket, `lead-may`, the checks. |
| `/fl goal pause` / `resume` | `p` | Leave the goal out of the lead's prompt, or put it back. |
| `/fl goal complete` / `clear` | `C` / `X` | Mark it done, or remove it (`clear` also drops `lead-may`). Both ask first. |

- Only you accept checks and complete the goal. The lead has no tool for either, and children never get permission to close the overall goal.
- With flock mode off, the goal stays saved but leaves the lead's prompt until flock mode is back on.
- **Ticket.** A key is uppercase letters and digits, a dash and a number (`ABC-1234`). It shows in the goal badge (`◎ goal active · ABC-1234`), the dashboard's goal line and Goal tab, and the lead's prompt. The lead then puts `Ticket: ABC-1234` in every work order's Context and launches each worktree child with `branch: "<type>/ABC-1234"`. It takes the type (`feat`, `fix`, `refactor`, `test`, `docs`, `ci` or `chore`) from the order and asks you when it is unclear. When a second worktree child needs a branch for the same ticket, it picks another valid name or asks you.
- **Notes.** While the goal is active, the notes file's path goes under `Read these first:` in every new work order: `subagent`, `subagent_message` orders and orders you send with dashboard `m`.
- `lead-may` items show in the lead's prompt, the Goal tab and the dashboard top.

## Lead role

While flock mode is on, the lead's system prompt holds its role: recon (read-only), plan, delegate, review, merge, release, deploy. The lead:

- doesn't create or edit source, config or docs in any repository, except one-line fixes you ask for and release bookkeeping (CHANGELOG, tag);
- hands everything else to a child, new repos and deploy repos included;
- never prints secrets in its own transcript;
- proposes the children (name, profile, cwd, scope) in the same reply as a plan that writes files;
- gives every report that isn't `done` a next step in the same turn.

**Edit counter.** pi-flock counts the lead's own changes per git repository and warns, but never blocks:

| Counted | Not counted |
| --- | --- |
| `edit`, `write` | Targets outside a git work tree |
| `bash` with `>` or `>>` into a file, `tee`, `sed -i`, `cp`, `mv`, `rm` | `CHANGELOG.md`, `BACKLOG.md` |
| `git apply`, `am`, `restore`, `cherry-pick`, `revert`, `rm`, `mv`, `checkout -- <file>` | `git merge`, `commit`, `push`, `tag`, `worktree`, `branch` |
| `npm` or `pnpm` `version`/`publish` | Removing a child worktree's `node_modules` link |
| `python`/`node` scripts that write a named file | `lead-may` items that name the action, the repo folder or the file |

Each tool call counts once per repository. On the 3rd counted change in a repo, and every 3rd after, you get a warning and the lead gets a note before its next model call: `You've made 3 changes in <repo>. Per the lead role, delegate this to a repo child (subagent) instead of continuing.` The dashboard top shows `lead edits: <repo> 3` until the session restarts.

## Work orders and follow-ups

- Each work order has seven sections: **Goal, Context, Contract, Failure semantics, Scope, Out of scope, Acceptance**. Failure semantics says what is authoritative, what happens on failure, timeout and partial success, and what may run concurrently; pure docs or UI orders may leave it out. The `repo` and `ops` profiles treat the Contract as fixed, check the [invariant checklist](delivery.md#before-you-report) and end with the report format in [delivery.md](delivery.md#work-orders-and-reports).
- For a shared API or schema, start the provider first, then pass the contract it reports to each consumer verbatim. pi-flock helps: see [contract relay](delivery.md#contract-relay).
- The lead sends more work to an open child with `subagent_message` and its name. Messaging a closed child reopens it. You can message a child yourself with dashboard `m`.
- A child's shell command without its own timeout stops after 2 hours (`flock.defaults.childBashTimeoutSec`, [reference](reference.md#config-file)), so an endless loop can't hold it in `working` forever; the Feed shows `⌛ <child> shell command timed out after 2h`. The lead's shell calls have no default timeout.
- A reused child whose context is over 250k tokens compacts after its report on an order, before the next one (`flock.defaults.childCompactAtTokens`, [Child context](reference.md#child-context)): turns stay cheaper and faster, and the Feed shows `📦 api compacted 812k → ~120k`.
- A name belongs to one child for the whole session, live or closed, and names ignore case. A spawn with a taken name (`api` while `API` exists) is refused with the existing child's name and how to reach it. Without a `name`, a child gets its profile's name, then `-2`, `-3`, …

## Questions

### A child asks

A child calls `ask_question` when it needs a decision. Each question gets an id (`q-3`, shown as `question 3`) and names its order.

**For you** (`audience: "user"`): a dialog opens in the child's own pane, under its card.

- Pick an option (checkboxes when several may apply), `Other…` to type your own answer, or Esc to cancel. A question without options is a text box.
- A dialog taller than the pane (its rows minus 8) pages: the selected option or your typed answer stays in view, Page Up/Page Down scroll the question, and the top edge shows `18–23 of 26`.
- While it waits: the card shows `? ASKING` and `↪ answer the question below`, the border gets a reversed ` ● `, the bell rings once, and the lead's panel row says `↳ asks YOU in its pane: "<question>" · /fl → f to answer there`.
- Your answer goes straight to the child. The lead's model isn't woken. It gets dim notes (`asks YOU in its pane q-3 (re wo-7): …`, then `answered q-3` or `cancelled q-3`) with the question, never your answer. Don't type secrets into it: the child's transcript keeps them.
- A question still open after `PI_FLOCK_QUESTION_REMIND_MS` (10 min) gets one toast and one bell in the lead.

**For the lead** (default): the child stops and shows `? ASKING`.

- The lead sees `Sub-agent "api" asks q-3 (re wo-7)` and replies with `subagent_message({ kind: "answer", re: "q-3", … })`.
- You can answer yourself with dashboard `a`, or by typing in the child's pane.
- With several questions open, the child waits until each is answered by id. An answer without `re`, or your own reply in the pane, clears them all.
- A busy lead (a long tool call, a launch approval) gets the question only when its run ends. You get a toast and a bell at once: `api asks the lead question 3: … — the lead is busy and gets it when its run ends; to answer now: /flock then a`.
- A question answered before it reached the lead's model arrives as a dim record (`asked question 3 · settled, no reply needed`).
- The reminder (`PI_FLOCK_QUESTION_REMIND_MS`) counts from when the lead got the question: `Reminder: "api" still waits for your answer to q-3 (re wo-7), delivered to you 10m ago.`

A child without a UI sends a question for you to the lead, and the lead's model asks you and relays the answer. The work order's report still goes to the lead.

### The lead asks you

The lead's model has `ask_user_question` in every top-level session, flock mode on or off. It opens the same dialog in the lead pane, titled `? QUESTION FOR YOU`:

- optional `details` dim under the question; options with an optional `value`; checkboxes for `multiSelect`; `Other…`; Esc cancels; Page Up/Page Down in a short pane;
- the model reads `User selected: 2. Postgres` (plus `(value: pg)` when it differs), a `User selected:` list, `User answered: …` or `User cancelled the question.`;
- while it waits, the lead's border reads `● NEEDS YOU` and the bell rings once;
- without a terminal UI (print, JSON or RPC mode) the call fails instead of waiting.

Remove any standalone `ask_user_question` extension, so only one registers the tool.

## Recap

A recap is one sentence (at most 400 characters) on where a session stands: goal, confirmed progress, next step or blocker.

| | |
| --- | --- |
| When | After 60 s idle following a finished turn, or after you open or resume the session. Idle means no run, no queued messages, no open dialog and an empty editor. Typing, a `!` command, a model or thinking change, `/tree`, compaction or a dialog restart the wait. An unchanged conversation, or an aborted or failed turn, gets none. |
| Which sessions | The lead and `repo` children. Others recap only on `/fl recap`. `PI_RECAP_AUTO=on\|off` overrides. |
| Input | Your messages and the model's replies (no tool calls or output, thinking or images), compaction and branch summaries, child reports and questions, the goal. At most 12000 characters; a long session loses its middle. |
| Request | One call with no tools, cut off after 30 s. It never starts a turn or enters the model's context. The model must not invent passing checks and must credit child-reported results to the child. |
| Shown | Lead panel `↳ recap · 3m: <text>` under the goal line; child card under its goal; the dashboard top (`/fl`, `/fl progress`), also with flock mode off. |
| Saved | As an `ac-recap` entry in the session, so the latest survives reload and resume. |

Commands work in the lead and in child panes: `/fl recap` writes one now (agent idle, editor empty), `/fl recap on|off` switches automatic recaps for this session, `/fl recap delay <seconds>` sets the idle delay (1–86400), `/fl recap status` shows both and the model.

Config: `~/.pi/agent/recap.local.json`, read at session start (`/reload` after a change):

```json
{ "model": "provider/model-id", "idleDelaySeconds": 60 }
```

Omit `model` (or set `null`) to use the session's model and thinking level. An unknown model is an error, never a silent fallback. `PI_RECAP_DELAY_SECONDS` overrides `idleDelaySeconds`. An invalid file turns recaps off with a warning until you fix it and `/reload`. Remove any standalone recap extension, or you get two recaps.

## Review in the child pane

Focus the child (`/fl focus <name>`, dashboard `f`, or click the pane) and review there: read the diff, ask for changes, run `/diff-review` or MR-comment tools if you have them. Pi starts the child in its checkout or worktree, so those tools see its changes. A `reviewer` agent's review is a separate thing: see [review-gate.md](review-gate.md).

## Close

A child is ready to close when its card shows `✓ READY TO CLOSE` or its panel row shows `ready to close · merged`. A worktree child whose branch isn't merged reads `done · not merged`: merge first, or close it anyway. A question, approval, report or failure always shows before either.

- Close from the child's pane (`/quit`), or from the lead with `/fl close <name>` or dashboard `c` (asks first, then kills the pane). The lead gets a quiet `closed by the user` note and starts no turn.
- **Autoclose** (`/fl ac`, dashboard `d`) closes a persistent child once its last report says `Status: done`; the branch needn't be merged. It waits until the lead's run that took the report has ended. A child stays open while it works, asks, waits for an approval, has an open order or unread inbox, has a review pending or running, or has a BLOCK or P0/P1 on its current commit. An order, answer or info sent after the report keeps it open until its next done report. The note reads `Auto-closed "api": reported done.` and the card `auto-closed: reported done`. Auto-exit children close themselves and are not affected.
- **Left-behind worktrees.** A child that pi-flock gave a worktree leaves it. The close confirmation and close note say so:

  ```text
  Left behind: worktree <main checkout>/.worktrees/api-1a2b3c4d on branch pi-intent/api-1a2b3c4d (merged into main · clean).
  Clean up: /flock worktrees (dashboard w) prunes it once the branch is merged and the worktree is clean.
  ```

  Only the child the worktree was made for names it. A reviewer or a spawn given the worktree's path as `cwd` doesn't, nor does a child launched before the review gate (no recorded `base`).
- **`/fl worktrees`** (dashboard `w`, the [Worktrees tab](ui.md#worktrees-tab)) lists the flock worktrees of every repository this session's children used. Each line reads `✓ prune` or `• keep` with its branch, `merged into <branch>` or not, `clean` or why not (`uncommitted changes`, `ignored files`, `node_modules is not a symlink`), and `child running` or `no child running` (any flock child pane on the tmux server counts). `p` and one confirmation (`Prune 2 merged, clean worktrees?`) remove each merged, clean, idle one, or `Enter` the selected one (on a `• keep` line it says why it stays): its `node_modules` link, then `git worktree remove` and `git branch -d`. It never uses `--force` or `-D` and re-checks each worktree right before removing it. Clean means `git status --porcelain --ignored` lists only a `node_modules` symlink, because `git worktree remove` deletes ignored files. A flock worktree switched to another branch reads `• keep … · not flock's (branch changed)` and is never pruned. What counts as a flock worktree: [delivery.md](delivery.md#worktrees).

### Auto-prune (WT-1)

With `"flock": { "worktrees": { "autoPrune": true } }` in [config.json](reference.md#config-file) (off by default), the prune above runs by itself, through the same checks:

- **When a child closes**, on the worktree it was created for (not one it only borrowed).
- **Once at lead start**, over the flock worktrees of the lead's repository, in the background: the session starts without waiting, and a shutdown stops the sweep at once (before anything else it waits for), and no prune starts after that.

The auto-prune is stricter than the tab in two ways. It only touches a worktree whose flock mark (the `pi-flock-worktree` file in its git dir) names exactly its branch: a `pi-intent/*` branch without the mark, or with another branch in it, stays, though the tab still prunes it after its confirmation. And no prune, manual or auto, removes a worktree a lead runs in: this lead's dir, the process's, or the dir of any lead pane (`@pi-lead`) on the tmux server.

A branch counts as merged, here and in `/fl worktrees`, on one of three signals; the tab names a non-ancestry one (`merged into main (mr-merged) · clean`):

| Signal | Holds when |
| --- | --- |
| `ancestor` | The branch's tip is in the main checkout's `HEAD` (as before). |
| `upstream-gone+tree` | One `git fetch --prune --all` per repository per sweep found the branch's upstream gone, that upstream was at exactly the local tip before the fetch, and merging the branch into `HEAD` changes nothing: `git merge-tree --write-tree HEAD <tip>` succeeds without a conflict and its tree is `HEAD^{tree}`. Whitespace counts: `wire id` merged as `wireid` is no merge. |
| `mr-merged` | A merged MR/PR into the main checkout's branch, in the repository of that branch's upstream remote, has the local tip as its head: for a GitLab remote `glab mr list -R <group/project> --source-branch <b> --merged -F json` (with `GITLAB_HOST` set to the remote's host; fields `sha`, `target_branch`), for a GitHub one `gh pr list -R <owner/repo> --head <b> --state merged --json headRefOid,baseRefName` (with `GH_HOST`). A branch that tracks another remote (a fork) is not asked about. |

Anything less keeps the worktree: an upstream deleted without a merge (a closed MR), commits made after the push or after the merge, an upstream already gone before the sweep's fetch, an MR merged into another branch or listed without its head or target, a fetch or CLI that fails, times out (10 s, its whole process group killed) or isn't installed, a host neither CLI serves, a main checkout without an upstream. Clean is the tab's rule, with no exception for build output: only flock's `node_modules` symlink may be left; any other untracked or ignored file keeps the worktree. No remote branch is ever deleted.

The steps, each with its receipt line: the `node_modules` link, then `git worktree remove` (`checkout removed`, once the dir is confirmed gone); then the ref: `git branch -d` for an `ancestor` branch (`ref deleted (git branch -d)`); when `-d` refuses (its upstream lags behind) or for a squash or MR merge, `git update-ref -d refs/heads/<b> <tip>`, which deletes it only while it still points at the tip the merge was confirmed for (`ref deleted at <tip>`), else `ref kept: git refused to delete it at <tip>`; then its `branch.<b>` config (`config cleaned`, `no branch config`, `config cleanup failed`, or `config kept with the ref`). A worktree whose checkout went is reported removed even when its ref or config stayed, with what stayed. The tip is in the receipt: `git branch <b> <tip>` restores it until Git's garbage collection.

A sweep that pruned something writes one Feed line, `🧹 auto-pruned 2 worktrees: …/a (mr-merged), …/b (ancestor)`, whose detail lists each removed worktree with its signal, tip and steps, and each kept one with why; a sweep that pruned nothing writes none. Two prunes never both remove one worktree: each takes the worktree's lock (`<git common dir>/pi-flock-locks/`, shared by every lead process; a lead holding it makes the other keep it as `busy: another prune holds it`, a dead holder's lock is broken) and re-checks and removes it in one synchronous step, so the second finds it gone (`already pruned`).

## Reload, resume and reopen

- **Reload or resume the lead** in the same tmux window and it reconnects to every live child pane it started. Reload never kills panes. Reports queued meanwhile arrive on reconnect. A child that closed while the lead was away gets its queued reports and questions delivered at start, then one close note for its open orders and unread inbox.
- **Reload a child** with `/reload` in its pane: it keeps its open order, pending questions and last report.
- **Reopen a closed child** by sending it an order or answer by name, or with dashboard `m`. Pi resumes its saved session with the same tools and model in a new pane, after a launch preview (none with autospawn on). A persistent child resumes as persistent. A child whose checkout was removed can't reopen: spawn a fresh one.
- **Killed panes** disappear from the panel. Unfinished work stays unfinished.
- **Upgrading:** see [migrating.md](migrating.md#upgrading).
