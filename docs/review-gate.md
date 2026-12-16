# Review gate

A review is always a `reviewer` agent checking a child's work. Your own reading of a report is not a review; that state is `reported`. The review gate decides whether a reviewer checks a child's finished work, and who decides.

- [Modes](#modes)
- [Which reports start the gate](#which-reports-start-the-gate)
- [ask: the REVIEW? dialog](#ask-the-review-dialog)
- [auto: the lead decides](#auto-the-lead-decides)
- [Round cap](#round-cap)
- [The reviewer](#the-reviewer)
- [Review now](#review-now)
- [Where reviews show](#where-reviews-show)
- [Persistence and known gaps](#persistence-and-known-gaps)
- [Why the checklist](#why-the-checklist)

## Modes

| Mode | A done report with new commits | Who decides |
| --- | --- | --- |
| `off` | Goes to the lead as it is: no hold, dialog or hint | Nobody |
| `ask` (default) | Is held; a dialog in the lead pane asks you | You |
| `auto` | Goes to the lead at once with a hint; the lead's model calls `subagent_review` | The lead |
| `always` | Is held until the reviewer has launched, then goes on with its line | Nobody: always reviewed |

- Set it with `/fl review off|ask|auto|always`. Cycle off → ask → auto → always with `/fl review` (`/fl rv`), dashboard `v` or `Ctrl+Alt+R`. The [Settings tab](ui.md#settings-tab) moves either way with ←/→.
- With flock mode off, the gate is off.
- The header shows the mode in its colour (`off` dim, `ask` amber, `auto` blue, `always` teal) and the round cap: `review ask ×1`, `×∞` for unlimited.
- Pi saves the mode per session with the other settings. Older entries still load: `{ mode, v: 2 }`, and an RG-1 entry with `auto` (which then meant "review without asking") loads as `always`.
- `/fl review <child>` and dashboard `r` review by hand in every mode, `off` included.

## Which reports start the gate

All of these must hold:

1. `Status:` is done, and the report isn't late, cancelled or for an unknown order.
2. The child is persistent (`repo`, `ops`) and can write: its `tools` include `edit` or `write`, or aren't restricted. Read-only profiles (`scout`, `researcher`, `oracle`, `reviewer`, `evidence-auditor`) never start it, so a review is never reviewed. One-shot `worker` results and uncommitted changes aren't reviewed.
3. `Branch/commit:` names a commit in the child's checkout with commits past the child's base: the commit its worktree started at, else the merge base with `origin/HEAD`, `main` or `master`.
4. That commit wasn't reviewed or skipped for this child before. A later done report on a commit already under review, reviewed or skipped gets that review's line instead: one reviewer per commit.

A held report keeps its place: the child's later reports and its close note wait behind it, so the lead gets them in order. Acks and notes go on.

## ask: the REVIEW? dialog

The report is held (its file stays in the child's `.reports/`) and the lead pane shows:

```
╭ ◆ REVIEW? · api · wo-7 · round 2 (last: BLOCK 1·P0 2·P1) ───────────────────╮
│ pi-intent/api-1a2b@abc1234 · 3 commits · 5 files +120 −14                    │
│ Goal: ship the odds endpoint                                                 │
│                                                                              │
│   abc1234 fix the cache invalidation                                         │
│   9f8e7d6 add the contract test                                              │
╰ Enter review · e note · d diff · l lead decides · s skip · a always ─ mode ask ╯
```

| Key | Does |
| --- | --- |
| `Enter` | Review |
| `e` | Add a focus note for the reviewer, then decide again |
| `d` | Show the diff: `git diff --stat`, then the patch. Read-only; ↑↓ PgUp/PgDn scroll, `Esc` back |
| `l` | Hand this report to the lead: it goes on with the auto hint, and `subagent_review` is offered until the lead decides, whatever the mode |
| `s` or `Esc` | Skip |
| `a` | Review and switch the gate to `always` |

- The dialog lists up to five commits.
- Done reports a moment apart share one dialog (`◆ REVIEW? · 2 finished children`): `Enter` reviews all, `R` one by one, `l` hands all to the lead, `s` skips all, `a` reviews all and switches to always.
- While it waits, the child's row carries an amber `◆ review?` and the panel's bottom line says `api waits for your review decision · /fl then f`. Dashboard `f` on that child opens the dialog.
- After your decision the report reaches the lead with one more line: `Review rv-1 started (review-api); wait for its verdict before merging.` or `Review skipped by user.`
- A dialog that fails lets the report go on with `Review not decided: the review dialog failed (…)`; it isn't asked again. Without a UI: `Review skipped: no UI to ask. /flock review api starts one.`

## auto: the lead decides

The report reaches the lead at once, ending in:

```
Review gate auto: 3 commits · 5 files +120 −14 @abc1234; call subagent_review({name:"api"}) to review, or subagent_review({name:"api", skip:true, reason:"…"}).
```

- `subagent_review({ name, note? })` starts the same reviewer as the gate (one active review per commit, `rv-N` ids, rounds). `subagent_review({ name, skip: true, reason })` records the skip (`– lead skipped: docs only`). With several waiting reports of one child on different commits, it needs `sha`.
- It decides only a report the lead has received. For anything else (no report waiting, one still on its way, one held for your decision, a commit already decided, a child not running) it refuses, launches nothing and says `To review it anyway, ask the user to run /flock review <child>.`
- The lead's rules: review changes to code logic, contracts, auth or secrets, data or infra, and anything not small; skip docs, typos and formatting; never spawn a raw `subagent` reviewer while `subagent_review` is there. If the gate's reviewer can't run, the lead runs its own and records it with `subagent_review({ name, record })` (see [Round cap](#round-cap)).
- `subagent_review` and its rules are there whenever the gate is on, or while a report you handed over with `l` waits. Deciding (review or skip) works only in `auto`, or for a report handed over with `l`; outside those it refuses as before. Reports handed over with `l` stay the lead's to decide in any mode and across a restart.
- If the lead's run ends without a decision on a report it received, it's recorded as `lead: no review`. Leaving `auto` records the reports still waiting the same way, and a report still queued for a busy lead then says `Review not started: the review gate switched from auto to off before the lead decided (lead: no review).` A lead that restarts outside `auto` does the same.
- Meanwhile the row reads `◇ lead deciding` and autoclose waits.

## Round cap

`/fl review rounds <n|unlimited>` (`/fl rr`, Settings tab ←/→: 1…9, then unlimited) sets how many reviews a fix chain gets. Default 1.

Rounds count per fix chain: a review and the orders that fix it, not per child.

- An order fixes `rv-N` when, at the moment it is sent, its Goal section names `rv-N`, and `rv-N` is a finished blocking review (BLOCK or any P0/P1) of the same child. If it names several, the highest number wins. The Goal ends at the next section or at any `#` heading, so a review named only under `## Context` or `## Findings` doesn't link. An order with no Goal heading or `Goal:` line is read whole. The link is saved with the order as `fixes` in `<session>.orders.json`. The lead writes `Fix rv-N's findings` in the Goal.
- A report's round is 1 when its order fixes nothing. When its order fixes `rv-N`, the round is 1 plus the length of the blocking chain `rv-N` ← the review `rv-N`'s own order fixes ← … A review still starting or running has no findings yet, so an order sent meanwhile fixes nothing.
- A clean verdict (OK, or OK with notes and no P0/P1) ends a chain, because no order can fix it. Other orders of the child, and skips, `lead: no review` or cap pass-overs on their reports, don't touch it.
- Orders from before this rule have no `fixes` saved and keep the old per-child loop: 1 plus the finished blocking reviews since the last clean verdict, skip, `lead: no review` or cap pass-over.

Example with cap 1: rv-1 BLOCKs wo-8. The lead then sends wo-9 (test stability, Goal without `rv-1`) and wo-11 (`Goal: fix rv-1's findings`). wo-9's report is round 1 and gets reviewed. wo-11's report is round 2 and is passed over with `Review cap reached (1/1 rounds)`. With cap 2, wo-11 is reviewed as round 2 (rv-2), and a `fix rv-2` order after a BLOCK is round 3 and capped.

A review the lead ran itself counts too. If the gate's reviewer can't run (its model is out of quota, say), the lead runs its own and records the verdict with `subagent_review({ name, record: { sha, verdict, p0?, p1?, p2?, reviewer?, text? } })`. That stores a done review `rv-N` with `source: "lead"`. Its order is the one whose report named that commit (from the gate's decision, else the gate's own review of that commit, a failed one included, else the child's last report), and P0/P1/P2 counts not given are read from `text`. A report of that commit waiting for the lead's decision is decided by it. The review shows in the dashboard like any other, and a fix order naming `rv-N` is its next round. `record` works in every mode except `off`, where it is refused even while a report handed over with `l` keeps the tool.

- A done report past the cap goes to the lead at once in `ask`, `auto` and `always`: no dialog, no lead decision, no reviewer. It ends in `Review cap reached (1/1 rounds): merge on green tests; /flock review api to review anyway.` with chip `– review cap`. Autoclose isn't held for it. Only that chain ends: the child's other orders keep their own rounds. In `auto`, `subagent_review` re-checks the round when called and refuses an over-cap report with the same line.
- The lead runs the tests and merges if they're green.
- `/fl review <child>` and dashboard `r` ignore the cap.
- A new session takes `flock.defaults.rounds` from [config.json](reference.md#config-file) (an integer ≥ 1 or `"unlimited"`), else `review.maxRounds`, else 1.

## The reviewer

pi-flock launches it itself, without the launch preview (your decision, or the mode, approved it):

- Profile `reviewer` with its own model, named `review-<child>` (`-2`, … when taken), in the child's checkout. Its pane opens where any new child's would, badged `rv-1 ▸ api` in the child's badge colour.
- An overridden `reviewer` profile must stay auto-exit and read-only: a `tools` list without `edit`, `write` or `bash`, and no `subagent_agents`. Otherwise the launch is refused and the report says so.
- Its task holds: the round (`round 1 of max 1`), `Major issues only (see your profile)`, the order's `Goal:` line, Acceptance and (when it has one) Failure semantics sections, the diff range `<base>..<commit>`, the child's `Verification:` line (so it runs targeted tests, not the full suite again), the child's `Invariants:` claims with the seven invariants by number (it checks each claim against the code and tests, and flags an invariant the diff needs but marks `n/a` or leaves out, at the same P0/P1 bar), the child's contract changes and your focus note. From round 2 it gets the previous verdict and P0/P1 findings and checks only those fixes and the regressions they cause.
- The `reviewer` profile reports only what matters in normal use: P0 data loss, security, crash or a broken core flow; P1 a real bug or contract break a user or caller will hit; at most 3 one-line P2 notes (unlikely races, reload or interleaving sequences are at most P2). No style, naming, docs or test-structure nits. BLOCK only with a P0 or P1.
- Every review records the model its reviewer ran (`model` in `reviews.json`): the launch's `provider/model[:thinking]`, a fallback to your default included, checked against the reviewer's session when it finishes and corrected if Pi ran another. A session that ran with thinking `off` drops the launch's suffix. The session is read only at its first 64 kB and last 256 kB, however long it is. A review from before this has none; its model is read from the reviewer's session file while it exists, in the background after the first frame (in memory, `reviews.json` isn't rewritten), else it reads `model not recorded`.
- Review ids are `rv-N` per lead session. The result reaches the lead tagged `Review rv-1 of api wo-7 @abc1234: BLOCK · 1 P0 · 2 P1 · by github-copilot/gpt-6.2-sol`, read from its `Merge verdict:` line and P0/P1 findings. An unreadable verdict shows as `unknown verdict "…"` or `no verdict`.
- A reviewer that fails shows `FAILED` whatever it printed, and its commit counts as not reviewed. A reviewer's own report never starts a review.
- The lead sends BLOCK or P0/P1 findings back to the same child as a new order naming the review in its Goal (`Fix rv-1's findings`), and doesn't merge. The child's next done report (a new commit) goes through the gate again, up to the round cap. The lead merges after OK, or on green tests after `Review cap reached`.
- In the lead's transcript the verdict is a box headed `Review rv-1 of api wo-7 @abc1234 · ✗ BLOCK 1·P0 2·P1 · gpt-6.2-sol` in the verdict's colour, P0/P1 findings below; expand it for the whole review. A report's review line shows as a chip (`◉ rv-1 started`, `– review skipped`, `◇ lead deciding`); the model's text is unchanged.

## Review now

`/fl review <child>` or dashboard `r` reviews the commit of the child's last report, in any mode and past the cap.

- After a lead reload it takes the commit the lead kept in its registry; a child with no report gets its checkout's `HEAD`.
- A commit with nothing past the child's base (HEAD at the default branch's tip), or a repo with no `origin/HEAD`, `main` or `master`, is reviewed as its own change: the reviewer gets `git diff <first parent> <sha>` (against the empty tree for a root commit), so a clean merge still gets a full review.
- One review per commit at a time: a manual review of a commit under review joins it (`Review rv-1 of api @abc1234 is already running`). A done report on a commit whose review is still launching waits for the launch, then says how it went.
- The lead gets a quiet note: `You started review rv-2 of "api" wo-7 @abc1234 (review-api)`.

## Where reviews show

Every surface uses the same review states:

| Chip | Meaning |
| --- | --- |
| `◆ review?` (amber) | Waits for your decision; attention, after a question or an approval |
| `◇ lead deciding` (blue) | `auto`: the lead decides |
| `◉ reviewing rv-2` (teal) | A reviewer runs |
| `✓ OK`, `✓ OK +2 notes` (green) | The latest review passed |
| `✗ BLOCK 1·P0 2·P1` (red) | BLOCK, or any P0/P1, and nothing sent to the child since; attention until a fix order goes out |
| `↻ fixing rv-2 · 1 P0 2 P1` (blue) | The BLOCK's findings went back: an open order is saved as fixing `rv-2` (see [Round cap](#round-cap)). With no open order carrying a saved link (an answer, or orders from before RB-2), any order or answer that reached the child after the verdict finished counts. An open order saved as fixing nothing keeps `✗ BLOCK`. Expected progress, not attention, until the child's next report; then the next review, the cap line or OK. An info alone keeps `✗ BLOCK` |
| `! review failed` (orange) | The reviewer failed, was lost, or gave no verdict |
| `– review skipped`, `– lead skipped: <reason>`, `– lead: no review`, `– review cap` (dim) | No review |

- **Panel:** the child's row ends in its chip (`ready to close · /flock → c to close ◉ reviewing rv-1`). A running reviewer is a line under its child, not a row: `↳ ⠋ rv-1 reviewing 41s · gpt-6.2-sol` (the model's short form: the part after the last `/`, thinking kept). When its child is closed or unknown, it is one unnumbered row: `⠋ rv-1 of api reviewing 41s · gpt-6.2-sol`. `review?` and BLOCK feed the bottom line: `api waits for your review decision · /fl then f`, `api review BLOCK 1·P0 2·P1 · send the findings: /flock then m`. Once the fix order is out the row reads `working ↻ fixing rv-1 · 1 P0 2 P1` and the bottom line no longer asks for it.
- **Dashboard:** the selected child, live or closed, lists its reviews under it (`rv-2 r2 @abc1234 ✗ BLOCK 1·P0 2·P1 · gpt-6.2-sol · 3m`); reviewers are never rows of their own (see [ui.md](ui.md)); ↓ moves onto them. `Enter` on a running review focuses its reviewer's pane; on a finished one, the details scroll to its timeline entry (round, verdict, P0/P1 counts, reviewer, full model, duration, full output). The Feed's review event ends in the short model: `api ◆ review rv-1 on order 1 @abc1234: OK · 0 P0 · 0 P1 · by gpt-6.2-sol`. The next report on another commit shows `↻ fixes rv-1 · abc1234..def5678`. The reviews list and timeline keep each verdict as it was (`✗ BLOCK`); only the row's chip says `↻ fixing`, and a fixing child is not on Home's Needs you. The `?` help lists the modes and dialog keys; the Legend has a Reviews block.
- **Child pane:** while its done work is under review the card reads `◉ UNDER REVIEW rv-1` (`↪ Under review rv-1 · a reviewer checks this work; wait for its verdict`), after BLOCK `✗ BLOCK` with `BLOCK — fix order expected`, once the fix order is sent `↻ FIXING rv-1` with `Fixing rv-1 · its findings (1 P0 2 P1) were sent back; the next report decides`, and `◆ REVIEW?` or `◇ LEAD DECIDING` while one is decided. The border reads `◉ REVIEWING`, `✗ BLOCK`, `↻ FIXING`, `◆ REVIEW?`, `◇ LEAD DECIDING` or `! REVIEW FAILED`. `✓ READY TO CLOSE` shows only after OK, a skip, or when no review applies. The lead writes the state on the child's pane as `@pi-child-review` once a second; the child reads it at most every 2 s.

Attention order everywhere: a question for you, an approval, `review?`, BLOCK, a report, a failure, a close.

## Persistence and known gaps

- Decisions and verdicts go to the lead session's `reviews.json` before the held report moves on. A lead that stops meanwhile finds the report file at start and delivers it with the same line, without asking again.
- Shutting the lead down (quit, reload) closes an open review dialog, or one about to open, without deciding, and stops a reviewer launch still in its shell-ready delay (its pane closes, no command sent). The report stays in the child's `.reports/` and the next session asks again.
- A reviewer that ends while the lead is away has no result to deliver, like any one-shot child. Its review then reads lost (`Review rv-1 was lost … /flock review api starts another.` on a report still held).
- A close note that couldn't be saved to disk goes from memory and can still overtake a held report.

## Why the checklist

In one session 48 of 55 round-1 reviews came back BLOCK, and each BLOCK cost a fix round. A scout classified their 151 P0/P1 findings; 97% fall into these categories:

| Category | Findings | P0 | Example |
|---|---|---|---|
| Confirm prerequisite before proceeding | 44 | 3 | autoclose records the lead before the handoffs are confirmed |
| Recheck state after async | 29 | 1 | a stale header after merge; a prune authorized from a cached list |
| Confirm success before cleanup | 21 | 3 | a fast info reply erased by a delayed confirmation; the throwaway PUT left behind when its ack was lost |
| Serialize concurrent operations | 13 | 2 | a second getUpdates while the first is still confirming the offset |
| Identify by immutable key, not state | 9 | 0 | Enter on an earlier report opens the latest; a key not bound to the branch |
| Redact secrets/paths/raw errors from outputs | 9 | 2 | the bot token in the request path to a proxy; `/tmp` in a Feed line |
| Guard against out-of-order async | 7 | 0 | an answer overtaking an earlier order |
| UI rendering/layout | 6 | 0 | a long Goal silently cut off |

About a third came from gaps in the order itself: what is authoritative, what happens on failure, timeouts and concurrency. So both sides changed, in text only (no new gate): the lead's orders gain a [Failure semantics](delivery.md#work-orders-and-reports) section, the `repo` and `ops` profiles carry the seven-invariant [checklist](delivery.md#before-you-report) and report `Invariants:`, and the reviewer checks those claims.

The [Settings tab](ui.md#settings-tab)'s rounds row shows how it goes, from this session's `reviews.json`: `round-1: 10 reviews · BLOCK 70% · P0+P1 1.7/review` over the last 10 finished round-1 reviews (by id). Without one, or with a missing or unreadable file, it shows nothing. The target is a round-1 BLOCK rate under 50%.
