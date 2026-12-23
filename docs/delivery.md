# Delivery

How the lead launches children and talks to them: launch approval, work orders and reports, message kinds, worktrees, cloning and context files. [PROTOCOL.md](../PROTOCOL.md) has the full protocol rules.

- [Launch approval](#launch-approval)
- [Work orders and reports](#work-orders-and-reports)
- [Contract relay](#contract-relay)
- [Message delivery](#message-delivery)
- [Worktrees](#worktrees)
- [Cloning a repository](#cloning-a-repository)
- [Handing over context](#handing-over-context)
- [Protocol at a glance](#protocol-at-a-glance)

## Launch approval

Before Pi opens or reopens a pane, it shows a scrollable preview in an amber frame (`╭ ◆ APPROVE · Launch api ╮`) with:

- the directory and any worktree details, including `Branch: <name>`;
- the model the child will run: `Model: github-copilot/claude-opus-5.6 · thinking high`, or `Model: <provider>/<model> (your default)` for a profile without one, plus any [fallback note](reference.md#model-fallback);
- the work order.

Keys: ↑/↓ or Page Up/Page Down scroll, `E` edits the work order, Enter approves, Esc cancels. Aborting the launch (Esc in the lead) also closes an open editor.

**Batch.** Several launches in one turn (parallel `subagent` calls, or one codemode `Promise.allSettled` batch) share one dialog: `╭ ◆ APPROVE · 3 launches ╮`, each launch numbered, and `Enter approve all · R one by one · Esc cancel all`. `R` walks through them in the single preview, where `E` edits one order and Esc skips that launch. A `repo` launch that clones checks the remote first and may arrive too late for the shared dialog; it then gets its own.

**Autospawn.** `/fl autospawn` (`/fl as`, dashboard `u`, `Ctrl+Alt+S`) skips the preview for new launches, worktree creation and reopens. Follow-ups to an open child never ask.

- `/reload` and a resume of the same session keep it.
- A new session, `/new` or a fork (`/fork`, `pi --fork`, also after its own `/reload`) starts with it off, unless `flock.defaults.autospawn` is `true` in [config.json](reference.md#config-file).
- Turning flock mode off turns autospawn off.

**Children launching children.** A child that may spawn (a `worker` starting a `scout`) follows the lead's current autospawn switch. The lead publishes it as `@pi-lead-autospawn` on its pane; children find that pane through `PI_SUBAGENT_LEAD_PANE`, passed down every level. With autospawn off, the preview opens in the child's own pane:

- the child's card shows `◆ NEEDS APPROVAL` and `↪ approve or cancel the launch below`, its border reads `needs approval`, and the bell rings once with `<name> needs approval: Launch <child>`;
- the lead's panel row says `↳ asks YOU to approve a launch in its pane · /fl → f to approve there`, and the bottom line `<name> waits for your approval · /fl then f`;
- the lead's own border stays unmarked: `● NEEDS YOU` is for the lead's own dialogs.

## Work orders and reports

A work order has seven sections: **Goal, Context, Contract, Failure semantics, Scope, Out of scope, Acceptance**. With a goal ticket set, Context holds `Ticket: <KEY>`; files to read first go under `Read these first:`.

- **Failure semantics** says, for the change: what is authoritative, what happens on failure, timeout and partial success, and what may run concurrently. It's optional for pure docs and UI work; an order without it parses as before. About a third of round-1 review findings were gaps here ([why](review-gate.md#why-the-checklist)).

### Before you report

The `repo` and `ops` profiles check each order against seven invariants before reporting:

1. Confirm each prerequisite before acting, and act only on confirmed state.
2. Re-read shared state after every await or IO before using it; authorize only from a fresh, successful read.
3. Cleanup and release run on every path (`finally`), and success is claimed only from a confirmation or receipt.
4. Serialize concurrent operations on the same resource.
5. Identify things by an immutable key, never by position, count or latest.
6. Nothing secret, no absolute path, no raw error text leaves through any output.
7. Ordering is preserved (FIFO) across async boundaries and reloads.

They end each order with:

```
Status: done | blocked | partial
Changes: …
Contract changes: …
Verification: …
Invariants: …
Branch/commit: …
Open questions: …
```

- `Invariants:` has one line per invariant that applies, its number and the test that proves it (`3: test/x.test.ts › releases the lock on error`), then `n/a: <the other numbers>`. The gate's reviewer gets it as written, an all-`n/a` value included, and checks the claims. It runs to the next label or `#` heading, blank lines between bullets included. It counts only at the report's own level (the first label's indent and bullet), so a `- Invariants:` bullet inside an older report's `Contract changes:` stays part of the contract. The lead's fields, the Mini App's report sections and the dashboard timeline read reports the same way.
- A manual review after a lead reload gets the claims of the child's last report, saved with its commit in the name registry; a last report without claims gives `(none in its report)`.

- `Branch/commit:` is `<branch>@<sha>` (`feature/x@abc1234`), or `none` when nothing was committed. The lead reads that form first; older free-form values (`commit abc1234 on main`) fall back to a guess by position.
- `Contract changes:` is `none`, `internal: <what changed>` when no other repo needs to act, or the cross-repo change.
- A report without a readable `Status:` line shows `· no status line` on its row.
- A child whose turn ended in model errors reports `model error: <first line> (7 attempts)` (the count only after retries).

## Contract relay

When a report's `Contract changes:` is anything but `none`, `n/a`, empty or internal, the lead's report card shows it under `⇄ Contract changes · relay verbatim to web, app`, and the lead's model gets:

```
Contract changes reported: pass them verbatim into each consumer's work order.
Candidate consumers (other repos, this session): web (live, /src/web), app (closed, /src/app).
A closed one reopens when you message it with subagent_message.
```

- Candidates are this session's persistent children that can write (`repo`, `ops` and the like), live or closed, whose folder still exists, outside the provider's git repo (its worktrees and subfolders count as the repo). Auto-exit and read-only children and the gate's reviewers never qualify.
- The note names at most 5 and ends with `+N more`. With none, it reads `Candidate consumers: none in this session yet; spawn one per consumer repo.` and drops the third line.
- Internal means `internal: …`, or from older children a value starting with the word `internal`, `none outside` or `no change crosses`. It shows on the card as `Contract changes · internal, nothing to relay`, gets no note, and dashboard `m` doesn't offer it. An identifier such as `InternalOddsV2` or `internal_api` counts as cross-repo.
- To relay by hand, select the consumer in the dashboard and press `m` → `Relay contract from web (order 2)`. The order editor opens with `Goal: adopt the contract change reported by web.` and `Contract (verbatim from web's report on order 2):` filled in.

## Message delivery

The lead picks a message's kind with `subagent_message`'s `kind`:

| Kind | Id | The child sees | Report |
| --- | --- | --- | --- |
| `order` (default) | `wo-N` (the spawn task is `wo-1`; a reopen takes the next id) | `[orchestrator order wo-7]` and a new turn; its pane shows `Order from the lead · order 7` | Exactly one: `Sub-agent "api" reports on wo-7` |
| `answer` (with `re: "q-3"`) | `m-N` | `[orchestrator answer re q-3]`, continuing the current order; pane: `Answer from the lead · question 3` | None |
| `info` | `m-N` | `[orchestrator info m-3]` on its next turn, without starting one; pane: `Info from the lead` | None |
| `cancel` (with `re: "wo-7"`) | `m-N` | Nothing: the order stops, or leaves the queue | One, status `cancelled` (or `unknown-order`) |

- A persistent child runs one order at a time and starts the next after it reports. Answers, infos and cancels go through at once.
- The child acknowledges each order it starts. Acks update the panel and dashboard without waking the lead.
- Auto-exit children take orders at any time; their final result answers all of them.
- Only `order` and `answer` reopen a closed child. `info` and `cancel` to a closed child fail.
- Each message is its own file in the child's inbox, so multiline text arrives intact and a successful send is on disk. A child that restarts mid-handoff tells you and the lead which messages may have reached it instead of running them again.
- Every report, question to the lead and result starts a turn in the lead; acks and display notes don't. A clean close of a persistent child posts one quiet note.
- On screen, orders and questions read `order 7` and `question 2`. The models keep the ids (`wo-7`, `q-2`); message ids (`m-3`) never show.

## Worktrees

pi-flock keeps one persistent child per directory (symlinks resolved).

- A second spawn into an open child's directory goes to that child when it omits `name` or uses that child's name. A different name gets an error naming the child. So does reopening a closed child whose directory another child now holds.
- To run independent work in the same repository, give each spawn its own `intent` and name. The second gets a branch `pi-intent/<name>-<id>` and a worktree at `<main checkout>/.worktrees/<name>-<id>`, made from committed `HEAD`. Uncommitted changes stay in the original checkout.
- `worktree: true` isolates the first child too. To reuse an existing worktree, pass its path as `cwd`.
- Pi adds `/.worktrees/` to the repository's `.git/info/exclude` when nothing ignores it yet. It doesn't edit `.gitignore` or move older worktrees.
- A repository with no commits gets no worktree, even with `worktree: true`: the first child works in the checkout, and a second spawn gets the "occupied" error until something is committed.
- A duplicate spawn while the first child is still launching fails. Wait, then send the follow-up by name.

**Named branches.** `branch: "feat/ABC-1234"` names a new worktree's branch instead of `pi-intent/<name>-<id>`; the directory stays `.worktrees/<name>-<id>`. The launch is refused, before anything is created, when:

- the launch creates no worktree (`branch` is decided first, so a launch that would go to the child already in the checkout is refused, never sent to it);
- the name fails `git check-ref-format --branch`, is checked out in any worktree, or exists as a local branch;
- the name doesn't match `worktrees.branchPattern` in [config.json](reference.md#config-file);
- `worktrees.branchPattern` is invalid. pi-flock still loads: the lead gets a startup warning and the dashboard top shows `⚠ fix worktrees.branchPattern in config.json: <error>`;
- for a `repo` not cloned yet, it names the remote's default branch (checked with `git ls-remote --symref` before cloning; the other checks run after the clone).

The worktree starts from the source checkout's committed `HEAD`, so put that checkout on an up-to-date default branch first. Nothing is pushed.

**Which worktrees are flock's.** A worktree under `<main checkout>/.worktrees/` on a `pi-intent/*` branch, or on the branch named in pi-flock's mark: a `pi-flock-worktree` file in the worktree's git dir. `/fl worktrees`, prune, the close note's `Left behind:` lines and the merge checks use this rule. Pruning is in [workflow.md](workflow.md#close).

## Cloning a repository

Pass the repository's Git URL (https or ssh) as `repo`. After you approve, Pi clones it into `$PI_FLOCK_WORKSPACE/<name>` (default `~/workspace/<name>`) and starts the child there. The preview shows `Clone: <url> → ~/workspace/<name>`.

- A clone already at that path with the same `origin` is fetched and reused. A different origin, or a folder that isn't a clone, is an error. Pi checks this in the preview and again right before the fetch.
- `cwd` must be the clone or a folder inside it.
- A failed clone returns the Git error and opens no pane.
- An empty repository gets no worktree. The preview says `Empty repository: no worktree; the first child works in the checkout`, and the work order tells the child to push a branch, open a Draft MR/PR, and ask you before pushing a first commit to a `main` that doesn't exist yet.

## Handing over context

- `context_files` lists files the child reads first, such as a handoff note or a sibling repo's README. Pass absolute or `~/` paths. Pi checks each one is readable, then lists the paths (not their contents) in the preview and under `Read these first:` in the work order. A reopen lists them again.
- `/fl goal notes <path>` adds a lead notes file to every new work order while the goal is active (see [workflow.md](workflow.md#goal)).

## Protocol at a glance

| Direction | Channel | Carries |
| --- | --- | --- |
| lead → child | Launch prompt file | First work order |
| lead → child | `<session>.inbox.d/` (one JSON file per message) | `subagent_message` envelopes `{v, id, kind, re, text}` |
| lead → child | Resume in a new pane | A message to a closed child |
| child → lead | `<session>.reports/` | Order acks, one report per order with `re`, display-only notes |
| lead | `<session>.orders.json` | Order states (`queued`, `accepted`, `reported`, `cancelled`); survives reload |
| child → lead | `<session>.ask.d/` | `ask_question` for the lead (and for you, from a child without a UI) |
| child → lead | Session file on exit | Auto-exit result |
| child → lead | `@pi-child-phase`, `@pi-child-unmerged` tmux options, activity file | Display only: phase, current tool, latest text |

See [PROTOCOL.md](../PROTOCOL.md) for the rules and known problems.
