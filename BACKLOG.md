# pi-flock backlog

Live tracker for `pi-flock` improvements. The orchestrator session updates this file when it delegates, merges, or re-scopes a task.

Status: `todo` · `in-progress (<child>)` · `review` · `done (<commit>)` · `dropped`

Process: each task runs in a `repo` child on its own worktree branch from `main`. The orchestrator reviews the child report, merges the branch into `main`, runs `npm test`, and updates this file.

## P0: correctness

| ID | Task | Status | Notes |
|---|---|---|---|
| B1 | Clean exit of a persistent child posts a display-only "closed" note, no `triggerTurn`, no repeated summary | done (8a75983) | 85 redundant orchestrator turns found in sessions |
| B2 | Pane killed in tmux reported as "pane closed by user", not provider error | done (8a75983) | `web-ui` 151m false failure |
| B3 | Human answer to a pending `ask_question` in the child pane keeps the work-order report pending | done (467f5b1) | `subagent-done.ts` input handler |
| B4 | `ask_question` uses a queue dir, not a single `.ask` file (parallel questions overwrite) | done (31bf15b) | mirror `reports.ts` |
| B6 | Repo child goal badge follows each `[orchestrator]` work order with a `Goal:` line; resume passes `PI_SUBAGENT_GOAL` | done (467f5b1) | |
| B7 | Failed launch after pane creation closes the orphan pane | done (8a75983) | |
| B8 | Hermetic tests: temp `PI_CODING_AGENT_DIR` and cwd for profile discovery | done (dcb6003) | user `worker.md` breaks 1 test |
| B9 | Remove stray `// test` in `index.ts` | done (dcb6003) | `package.json` metadata moves to item 22 |
| B10 | Suspected: batched or crossing inbox work orders get partly handled in a later turn (ui-layout skipped one fix once; ui-widget cases were messages crossing its report). Consider numbering batched orders `[orchestrator 1/2]` and one report section per order | dropped | weak evidence; re-check before building |

## P0b: protocol v2 (see PROTOCOL.md)

| ID | Task | Status | Notes |
|---|---|---|---|
| P-1 | Envelope `{v,id,kind,re,text}` on inbox; kinds order/answer/info/cancel; child renders `[orchestrator order wo-7]` etc. | done (57719dd) | F1, F2, F7 |
| P-2 | Order lifecycle queued → accepted (ack) → report with `re`; parent tracks open orders per child, widget shows them | done (57719dd) | F1, F3 |
| P-3 | `info` delivered without a turn or report (`deliverAs: "nextTurn"`) | done (57719dd) | F2 |
| P-4 | No silent loss: undrained inbox / unreported orders on close reported to orchestrator; drain-then-delete only after successful send | done (460fb6c) | F4, F5 |
| P-5 | No silent redirect: spawn/message landing in another child returns an error naming it | done (3dbd310) | F6 |
| P-6 | `ask_question` ids `q-N` linked to order, `audience: orchestrator\|user` | done (protocol v2; q-N + audience shipped) | F7, F8 |
| P-7 | Structured report fields `{re,status,contractChanges,branch,openQuestions}` extracted child-side | done (b2bbdc1) | F9; feeds 12, 16, 30 |
| P-8 | One order per turn; answers/info may batch | done (57719dd) | F10, replaces B10 |
| P-9 | Reminders: unanswered question >10 min, accepted order unreported while idle | done (29c6bf7) | F11 |
| P-10 | Human takeover during an open order → display-only info upstream | done (29c6bf7) | F12 |
| R-1 | Rename extension (package, repo, README, env/option prefixes kept compatible) | done | name: **pi-flock** (npm free). In-repo rebrand first; settings.json now points at local `~/workspace/pi-flock`; GitHub repo rename still pending |
| D-1 | First-class README: personal-workflow disclaimer, 60-second model, quick start, daily workflow, UI tour, reference tables, protocol at a glance, troubleshooting; every fact once | done (0099a59) | user request; align v2 subsection after proto-v2 merges |
| C-1 | Single `/flock` command: state-aware menu, `/flock <action> [arg]` with Tab completion, shortcut; old `/orchestrate` `/goal` `/progress` `/subagent` removed | done (a4e8711) | user request; absorbs item 14 (close child) |
| U-1 | Colour system: one palette (`palette.ts`) for widget, child card, lead messages; legend in `/flock` menu; footer duck animation; `PI_FLOCK_REDUCED_MOTION` | done (6cc51a5) | user request |
| U-2 | tmux borders: replace tmux 3.8 default `[f][z][x]` buttons with labelled ones, lead pane label, border coloured by phase, spinner while working | done (11d4698) | user: f/z/x unclear |
| U-1b | One glyph set across child card, widget, legend; widget prefers the child's published `working`/`ready` phase over activity data so colours agree | done (aa0d5e4) | follow-up of U-1 |
| U-3 | Flock panel (one lead widget: goal, counts, switches, child rows; replaces card + Subagents box + footer) and `/flock` dashboard overlay (child list + details + key actions incl. direct order/info/answer/cancel with display-only note to lead) | done (ab163ac) | user-approved design |
| U-3b | Goal checks can be marked accepted (`n/total` in panel and dashboard) | done (36b6def) | follow-up of U-3 |
| U-3c | Dashboard lists closed children too (reopen with `m`) | done (f34420d) | follow-up of U-3 |
| U-4 | Guided next steps: panel second line + urgent hint, dashboard auto-select and question banner, recommended key highlighted, `m` offers Answer first, notify on user question, child card says how to answer | done (8b46252) | live test: user could not find how to answer, sent an order instead |
| U-5 | Immediate question dialog in the lead for user-audience questions (options/multiSelect on ask_question, queued dialogs, no model detour, `PI_FLOCK_ASK_DIALOG`) | replaced by U-8 (a36d4db) | user request |
| U-6 | Show `~/` paths in human-facing views (panel, dashboard, borders, approval, progress); model-facing text stays absolute | done (98c3b06) | user request |
| U-7 | One framed card style (shared frame module) for lead panel and child card with goal + recap; dashboard shows each child's goal and recap | done (82ec856) | user request |
| U-8 | Children ask the user in their own pane (flock port of ask-user-question dialog), blinking + bell; lead gets display-only notes; lead-side U-5 dialog removed; orchestrator questions still routed | done (a36d4db) | user request |
| L-1 | Restore classic layout: lead column on the left, children in columns on the right, max 2 per column, equal sizes; drop activity weighting | done (04493fc) | user prefers previous layout |
| A-1 | Audits: bugs (bughunt), code simplification (simplify), human-journey UX map (ux-map); findings become backlog items | done (pass 2 → A2-*) | read-only |
| B11 | Late report for an order already closed by a close note (e.g. aborted report queued when the pane was killed, delivered after reopen) wakes the lead; should be dropped or display-only | done (eb20d62) | display-only note, no turn; seen live: bughunt wo-1 (aborted) after reopen |

## UX audit (ux-map, 2026-12-06): top 10

| ID | Task | Status | Notes |
|---|---|---|---|
| UX-1 | Lead needs you, wherever you are: lead border `● NEEDS YOU` + tmux message/bell for approvals, user questions, direct-ask dialog (absorbs 11) | done (0d59b0d) | after U-5 |
| UX-2 | Child card next-step lines for review/done/failed; `Back to lead` in child `/flock` | done (03aa32e) | S |
| UX-3 | Failed/stalled get a next step, auto-select, highlighted key; stop shrinking them | done (03aa32e) | S |
| UX-4 | Keep READY TO CLOSE after a local turn (persist last report phase until next order) | done (03aa32e) | S, bug-like |
| UX-5 | Warp: README troubleshooting (Option as Meta), no Ctrl+Alt hints on screen; mouse mode in quick start | done (1f8f469) | S |
| UX-6 | Fewer approvals: batch dialog (8) + opt-in persisted auto (9) | done (8 merged 66e54aa; 9 won't do) | M |
| UX-7 | Cancel picks the right order and shows its first line (store first line in orders.json) | done (b6bfc57) | M |
| UX-8 | One word per state everywhere; card `READY` → `idle`; human ids ("order #7"), hide `m-N`; label `mode` as flock/lead | done (a4f2235) | S–M |
| UX-9 | Close confirm/note shows worktree + branch left behind with cleanup command (then 19) | done (fdb9089) | S |
| UX-10 | Closed children in dashboard with reopen (= U-3c) | done (f34420d) | M |
| UX-11 | Smaller: dashboard `s` spawn asks dir + unique lowercase name (2.3); multi-line goal checks (2.4); question box amber + `/flock → a` (3.4); lead keeps min ~35–40% width (7.1); panel cap ~8 lines (7.2); `o` confirm before flock off (8.2); preview shows model/lifecycle/branch (6.2) | done | S each |

## Simplification audit (simplify, 2026-12-06)

~1,000 prod + ~650 test lines removable; index.ts 3.8k → ~900 after split. Waves avoid conflicts.

| ID | Task | Status | Notes |
|---|---|---|---|
| S-A | Wave 1A: dead session.ts helpers (#1), stale `system-prompt-mode.test.ts` (#2), stale integration tests (#18) | done (3989e46) | safe |
| S-B | Wave 1B: tmux/status/subagent-done dead bits: mux wrappers tmux side (#10), `shouldMarkUserTookOver`/`PI_DENY_TOOLS`/double `.exit` read (#11b,c,g), dead `formatStatusLine` branches (#12) | done (0169387) | safe |
| S-C | Wave 1C (index.ts): slug/stamp helpers (#6), stopTimer helper (#9), mux wrappers index side (#10), dead bits (#11a,d,e,f), comments + duplicated tool texts (#19) | done (040fd99) | after direct-ask, home-paths merge |
| S-D | Wave 2: remove Claude CLI (#3) → fork/lineage modes (#4) → shared `buildChildCommand` for spawn+resume (#5, fixes missing `PI_SUBAGENT_SURFACE` on resume) → one `reportWhenDone` (#7, #8) | done (9b3243f) | needs approvals |
| S-E | Wave 2: drop v1/legacy compat (#13) | done (eb89844) | needs confirmation no pre-v2 panes open |
| S-F | Wave 3: shared row builder (#14), split index.ts into agents/panel/renderers/state/orders/launch/watch (#15) | split done (22d12ce); shared row builder (#14) still open | L |
| S-G | Wave 3–4: unify test harnesses (#16), split test.ts by module (#17) | done (f34d287) | M |
| S-H | Integration suite blocks on launch approval: tests never approve or enable auto; make harness enable auto-approve (or drop the suite) | done (6f1b569) | found by simplify-a |

## Lead delegation (incident 2026-12-07, docs/incidents/2026-12-07-lead-did-the-work.md)

| ID | Task | Status | Notes |
|---|---|---|---|
| LD-1 | Lead role in the system prompt (goal section and flock mode without a goal): recon, plan, delegate, review, merge, release, deploy; no repo edits except user-asked one-liners and release bookkeeping; `/flock goal lead-may <list>` | done (fbf458e) | root causes 1, 2 |
| LD-2 | Replace "would benefit" guideline with a trigger: any plan step that writes files is delegated; propose children in the same reply | done (fbf458e) | root cause 1 |
| LD-3 | Mutation nudge: count lead's mutating calls per repo root; at 3 outside the allow-list inject a reminder; lead activity counter in dashboard | done (fbf458e) | root cause 7 |
| LD-4 | Spawn into repos not cloned yet or empty: `repo:`/`clone` param clones to a workspace root; empty repo skips worktree and says so in the preview | done (183e3a0) | root cause 4 |
| LD-5 | Cheap context hand-off: `context_files` param ("read these first"); per-goal lead notes appended to every work order | done (183e3a0) | root cause 5 |
| LD-6 | `ops` profile: never print secrets, ask before MFA push, Draft MR even for a first commit | done (2ecb212) | root cause 6 |
| LD-7 | Regression test: lead with active goal must call `subagent` before its first write/edit in another repo | done (fbf458e) | |

## P1: fewer manual interventions

| ID | Task | Status | Notes |
|---|---|---|---|
| 7 | Nested spawns: inherit parent auto-approve (env) or auto-approve read-only profiles; parent shows "waiting · approval" | done (0eed6ac) | B5 |
| 8 | One approval dialog for a parallel spawn batch | done (0eed6ac) | |
| 9 | Persist auto-approve per session branch (opt-in) | won't do | safety trade-off; confirm with user |
| 10 | Child lifecycle state (working/question/review/interrupted/failed) in activity file, shown in parent widget counts | done (via `@pi-child-phase`) | |
| 11 | tmux notification + bell when a child asks or reports while user is in another pane | done (absorbed by UX-1 + U-8 bells) | |
| 12 | Contract relay: parse `Contract changes:` from provider report, draft consumer follow-ups via approval | done (8013cc0) | |
| RG-1 | Review gate: `review off\|ask\|auto` switch (default ask with flock on, persisted); a writing persistent child's done report with new commits is held for an ask dialog (batch, e note, a always) or reviewed at once (auto, ask again after 3 rounds); extension launches `reviewer` (`review-<child>`, no preview) with Goal/Acceptance/range/contract/previous findings; report trailer `Review rv-N started …`/`skipped`; result tagged `Review rv-N of <child> <wo-N> @<sha>: <VERDICT> · n P0 · n P1`; row `reviewing`/`reviewed: …`; autoclose holds while pending/running and on BLOCK; `/flock review <child>`, dashboard `r`/`v`, Ctrl+Alt+R | ready for merge (review-gate, 3 review rounds) | user request; decisions in `<artifacts>/reviews.json` |
| RG-1b | P2: a saved quiet close note can appear before released held reports while the lead is busy (quiet messages bypass the busy check). Ordering only, no loss. Keep the saved close note behind earlier terminal handoffs from that child (orders.ts:350–380, :600) | todo | from RG-1 review round 3 |

## P2: UI

| ID | Task | Status | Notes |
|---|---|---|---|
| 13 | `subagent_report` renderer with status chip and collapsed sections | done (b2bbdc1) | |
| 14 | `/orchestrate close <name>` | done (a4e8711) | |
| 15 | `Alt+1..9` focus child by badge | todo | |
| 16 | `/progress` per-child table: last report status, branch/commit, open questions | done (b6bfc57) | |
| 17 | Context window from model registry, not hardcoded | todo | |

## P2b: immersive UI and pane space (user request)

| ID | Task | Status | Notes |
|---|---|---|---|
| 23 | Animated widget: braille spinner per active child, pulsing highlight for children needing attention (question/review), fast tick only while something animates | done (441ca1b) | parent widget + progress card + child card |
| 24 | Live activity line per child in parent widget: current tool / last assistant snippet, so panes need not be watched | done (13fa1e4) | data from activity file | tool + duration shipped; assistant snippet needs recorder change (24b)
| 24b | Assistant snippet in parent widget row + glyph-only header on narrow widths; `merged` only when phase is not `working` | done (13fa1e4) | follow-up of 23/24/30 |
| 25 | Activity-weighted layout: every child pane stays visible; active children share the space, idle/waiting panes shrink to a minimum strip | reverted by L-1 (04493fc) | user wants all active panes visible, no hiding |
| 26 | Attention: child that asks or reports grows back from a strip and its border highlights until focused | border marker kept; resize reverted by L-1 | |
| 27 | Peek: `/orchestrate peek <name>` / shortcut opens a tmux popup or overlay with the child's screen, without re-layout | done (913eb58) | `display-popup` + `capture-pane` |
| 28 | Compact child chrome in narrow panes: one-line card, hide tools widget below a width threshold | done (8fa6331) | |
| 29 | Auto-exit helpers (scout/researcher) default to the background window | dropped | depends on 25 | user prefers all panes visible
| 30 | Close-ready signal: child publishes `@pi-child-phase` pane option; idle after a `Status: done` report (and, for worktree children, branch merged) shows ✓ READY TO CLOSE on pane border, child card and parent widget | done (23fdf3b) | user request; shares phase contract with item 10/26 |

## P3: workflow

| ID | Task | Status | Notes |
|---|---|---|---|
| 18 | Worktree `branch` param (e.g. `feature/ABC-1234`) | todo | work `type/JIRA-ID` |
| 19 | `/orchestrate worktrees` list + prune merged | done (fdb9089) | |
| 20 | Jira key on goal, propagated into work orders, branch, report | todo | |
| 21 | Optional repo name → path map (repos.md) | todo | |
| 22 | Migrate to `@earendil-works/*`, fix `package.json` metadata | done (7a12ac5) | |

## Audit pass 2 (2026-12-07, v0.2.0): bugs, simplify, UX

| ID | Sev | Finding (source ids from the audit reports) | Status | Size |
|---|---|---|---|---|
| A2-1 | P0 | Prune and close-note cleanup delete ignored/untracked user files (`git status` skips ignored; `rm -f node_modules` hits regular files). Check ignored files, exempt only a verified symlink; close note points to `/flock worktrees` instead of a raw command (A1-01, UX2-01) | done (574548e) | S |
| A2-2 | P0 | In-pane user answers copied into the lead transcript (≤200 chars in note + sidecar): send only id + answered/cancelled upstream (A1-02) | done (eb5d599) | S |
| A2-3 | P0 | Inbox append can succeed into an unlinked file while the child drains → lost order/answer: one atomically renamed file per message (A1-03) | done (a7b9787; follow-up A2-3b) | M |
| A2-3b | P1 | Inbox follow-ups from review 4: (1) cancel lost if child dies between claiming cancel and its target, or backward clock + read error reorders them → claim target before cancel, defer unmatched cancels on incomplete scans; (2) interrupted cutover loses the pre-upgrade note / note points at an unmoved file → retry notes for unannounced archives, report real paths; (3) transient EIO at close marks archive `.listed` with nothing read → only mark after a successful read | done (2af5477) | S |
| A2-4 | P1 | Delivery: report marked terminal and envelope deleted before the lead persists it; abort drops it. Keep envelope until confirmed in the lead session (A1-05) | done (7f623ed) | M |
| A2-5 | P1 | Child reports/exits on `agent_end` although Pi may retry; publish at `agent_settled` (A1-06) | done (7f623ed) | M |
| A2-6 | P1 | Lead resume ignores queued reports/inbox of children whose pane is gone: reconcile registry on session_start (A1-07) | done (7f623ed) | M |
| A2-7 | P1 | Child `/reload` while idle: inbox gate closed, next local turn reported against old order (A1-08) | done (7f623ed) | M |
| A2-8 | P1 | Order id reused when the registry write fails: fail the send instead (A1-10) | done (7f623ed) | S |
| A2-9 | P1 | Exit detected from `__SUBAGENT_DONE_n__` anywhere in pane text: use a per-launch exit sidecar (A1-11) | done (7f623ed) | M |
| A2-10 | P1 | Names: `API`/`api` share launch artifacts (A1-04); explicit names overwrite a closed child's registry entry, dashboard `s` reuses names (UX2-04); clone race reuses a checkout with another origin (A1-09) | done (76ae734) | S |
| A2-11 | P1 | Dashboard: `m` orders skip goal notes (S2-01); crash at width 12–14 (S2-02); progress vs dashboard status drift, hidden accepted orders (S2-03) | done (02fe60f) | M |
| A2-12 | P1 | States: merged/done beats live asking/approval, `Status: done` alone shows green close on unmerged worktree (UX2-02); pruned child still offers `m reopen` (UX2-03) | done (02fe60f) | M |
| A2-13 | P1 | Flock off still injects goal delegation text and `/flock spawn` still starts a turn (UX2-05) | done (7f817b8) | S |
| A2-14 | P1 | Lead reload loses open in-pane question state (UX2-06); hung tool never becomes `stalled` (UX2-07) | done (858ae5e) | M |
| A2-15 | P2 | Approval: abort during edit stalls the batch (A1-12); batch footer hides `Esc cancel all` at ~50 cols (UX2-09) | done (6250be2) | S |
| A2-16 | P2 | Short panes: question dialog has no height budget, dashboard detail/help can't scroll (UX2-08); panel caps children not lines (UX2-12) | done (0237fda) | M |
| A2-17 | P2 | Ids leak: `[orchestrator info m-N]` in child, `wo-N` in relay editor heading (UX2-11); README quick start assumes the Copilot model (UX2-10) | done (72b0315) | S |
| A2-18 | P2 | Simplify (~160–230 lines): test-only exports/`export *` (S2-04), write-only activity fields (S2-05), pane-typing transport (S2-06), one order record (S2-07), card modes (S2-08), `oneLine` copies + frameBox tuples (S2-09), duplicate phase tests (S2-10) | done | M |
| A2-19 | P2 | Flaky under load (~15–18): UX-1 test sees SET without UNSET — `setLeadAttention` execFileSync 2 s timeout expires on the fake tmux (test ran 2.6 s), error swallowed. Same in prod under load: border can stay `NEEDS YOU`. Fix root cause (no silent drop: async with retry or longer timeout for unset), not the test | done (7f817b8) | S |
| A2-20 | P2 | Contract relay candidate list is unbounded and includes stale closed children whose cwd no longer exists (seen live: 23 old `pi-interactive-subagents` worktrees listed for an internal-only contract change). Filter to existing cwds, cap ~5, and skip when the provider says the contract is internal to its repo | done (0ca2a94) | S |
| A2-21 | P2 | Child card still says `✓ READY TO CLOSE` for an unmerged worktree child (lead now says `done · not merged`); child would need the merge state (subagent-done.ts) | done (72b0315) | S |
| A2-22 | P2 | Bundled `repo`/`ops` profiles pin `github-copilot/claude-opus-5.5`; public users without Copilot fail at first spawn (README now says pass `model:`). Fallback to the default model needs launch.ts + preview wording + project-local model lists; decide for public release. Also: border `@pi-child-phase` still `done` for unmerged (card says NOT MERGED); `[orchestrator order wo-N]` header still visible in child | done | M |
| A2-23 | P1 | Report header branch wrong: `parseRef` (child-report.ts) takes the first non-filler word as branch, so `HEAD 844c5f8, no new commits` → `branch no@844c5f8`, `uncommitted (nothing changed)` → `branch nothing`. Accept a branch only by position (after `on`/`branch`, before `@`, or first token), else none; tests with both lines | done | S |
| A2-24 | P2 | REPORTED (blocked/partial) child pane gives no in-pane way to continue: card says `/flock → Back to lead to reply` but not that typing here starts a turn (INTERRUPTED says `type here to continue`). User wants it obvious from the pane, no dashboard; ideas from manual test: hint `type here to continue`, or a dialog (Continue / Send to lead / Close) on blocked | done | S |
| A2-25 | P1 | REPORTED is sticky: after a blocked/partial report, a turn the user types in the child pane is local (no report, by design, README l.23) but `childPhase` still uses `lastReportStatus`, so the pane stays REPORTED and the lead row keeps pulsing `review` with no way to clear it from the pane. Even a local turn ending `Status: done` changes nothing. Only a new lead order or closing clears it. Decide: local turn clears the stale phase, and/or its report is delivered; the lead pulse needs a visible "what clears this". Pairs with A2-24 | done | S |
| A2-26 | P1 | Late child questions: a child's ask_question to the lead that arrives while the lead is inside a long tool call (seen: 14-min codemode spawn) is only surfaced after the call; delegate-badge waited 10 min, then the same q-1 was delivered again after it was answered. Surface questions during long calls (notify/bell) and don't re-deliver answered ones | done | M |
| A2-27 | P2 | Hang: importing panel.ts from a scratch script never exits (mode-names report), and one full `npm test` hung after the A2-22 merge (not reproduced). Likely a module-level timer/handle; find it, unref or move to init | done | S |
| A2-28 | P3 | `parseRef` is still a heuristic after A2-23: `based on review` reads as branch `review`. Consider asking children for a strict `Branch/commit: <branch>@<sha>` form instead | done | S |
| A2-29 | P3 | "maybe delivered" note in the child pane still lists raw `[orchestrator order …]` lines inside its `Info from the lead` box (A2-22 leftover); render them with `leadHeadings` | done | S |
| A2-30 | P3 | Naming clash: bundled profile `delegate` vs header switch `delegate` (flock mode). Decide: rename the profile, or leave | done | S |
| A2-31 | P2 | UX-1 approval-border test (test/approval.test.ts) flaked again in one full run during ux11-rest (A2-19 fixed it once); passes alone. Find the remaining timing dependency | done | S |
| A2-32 | P2 | Autoclose too eager: fires ~1 s after `Status: done`, so the user can't look at the pane and every lead follow-up reopens the session (seen 3× today). User decision: close only after the lead's model has received the report and ended its turn without sending that child a new order | done | S |
| A2-33 | P3 | question.test.ts U-8 suite failed once in 9 full runs during footer (fixed sleep in the file, per the child); passes alone. Replace the sleep with an awaited condition (like A2-31's tmuxIdle) | todo | S |
| A2-34 | P3 | test/exit.test.ts (A2-27) failed once at load avg ~24 (import-all child must exit within 10 s); full suite takes ~46 s at that load vs ~18 s idle. Make the exit check load-tolerant (longer limit, or measure open handles instead of wall time) | todo | S |
| A2-35 | P3 | "idle with order open and no report" reminder fires while the child's report is already queued in `.reports/` waiting for a busy lead (seen: flaky-u8). Like A2-26 for questions: skip/reword the reminder when a report is queued or in flight | todo | S |

## Log

- Recap merged (e318bbb, user request): user's standalone recap extension ported into flock (recap.ts, recap-context.ts): same `ac-recap` entries and recap.local.json; `/flock recap [on|off|status|delay]`; lead panel row `↳ recap · 3m:` under the goal (dropped first), dim second line under the one-line panel, none with flock off; no `latest-recap` widget. Standalone extension must be removed. 501/501 (1 run failed A2-27 exit test at load 24 → A2-34).
- Footer merged (d271b21, user request): flock installs an empty Pi footer in every UI session (lead + child) and shows context %, cost, model • thinking and branch (lead only) on the right of the panel bottom edge / one-line panel / flock-off line and the child card bottom edge; drop order branch → model → cost → context. Dropped: ↑↓, cache, CH%, cwd, other extensions' setStatus texts, `(auto)` and `(sub)` marks (not exposed to extensions). Not seen live yet. 442/442 ×3.
- A2-32 merged (dfa1170): autoclose holds a done child while the lead's run that received the report is going (`autoCloseWait: lead-run`, cleared on settle) and after any order/answer/info/cancel sent to it until its next report (`message`). Consequence: an info after done (no report follows) keeps the child open until closed by hand. Not persisted across reload (autoclose is off at start). 436/436 ×2.
- A2-31 merged (9cabb6f): flake was in the test helper: `tmuxIdle` returned on process exit, but `execFile` calls back on `close` (after stdio drains), and the queued attention unset is sent from that callback. Helper now waits for close via the child_process diagnostics channel; same flaw fixed in child.test.ts. Under heavy load 0/25 after. Accepted: a process starved >2 s can still hit the product's 2 s tmux timeouts (abnormal machine state, no item). 435/435 ×3.
- A2-27 merged (1a9ce7e): no module hangs on import (all 34 checked); panel refresh, status-check and child inbox timers now unref'd (they kept a script alive once started), new test/exit.test.ts guards it; `npm test` has `--test-timeout=60000` so a hang fails. The mode-names scratch hang and the one post-merge `npm test` hang stay unexplained (didn't reproduce). 434/434 ×2.
- UX-11 closed (d496dd7): scout found 2.3, 3.4, 7.2, 8.2 already done; 7.1 lead-width floor won't do (user); 6.2 preview always shows `Model:` (pin/explicit/fallback/default); 2.4 goal checks wrap in dashboard (≤3 rows each) and `goal show`. Merge needed a test fix: new test used the `delegate` profile renamed to `helper` by A2-30. 432/432 ×3.
- A2-26 merged (b3bd33d): root cause (reproduced in test, not proven from live logs): questions are turn-starting handoffs that wait for an idle lead, but the reminder clock started at queue time and steered the busy lead first, and an answer while queued left the handoff to go out later. Now: handoffs re-check `settled()` before send (settled → display-only, no turn), reminders count from delivery, busy lead gets a toast + bell at once. Not covered: no `● NEEDS YOU` border for these; no toast when only queued behind another handoff. 430/430.
- A2-28/29/30 merged (bbb464d): repo/ops reports ask for strict `Branch/commit: <branch>@<sha>` or `none`, parser tries strict first then A2-23 rules; child pane shows lead headings for order/answer/info in the maybe-delivered note too; bundled profile `delegate` → `helper` (user decision, no alias). Autoclose closed small-batch after wo-1 before wo-2 was sent; wo-2 reopened it, nothing lost. 429/429.
- A2-22 closed (d96ec07): fallback shipped earlier (fea23f6); border reads `✓ DONE · NOT MERGED` via new pane option `@pi-child-unmerged` (phase stays `done`); child pane shows `Order from the lead · order 7` / `Answer from the lead · question 2` (display-only transformer, model text unchanged). Not live-tested in tmux. Leftover: "maybe delivered" note still lists raw `[orchestrator order …]` lines. 428/428.
- toggle-keys merged (dfea289, user request): lead-only Ctrl+Alt+D/S/C toggle delegate/autospawn/autoclose through shared `toggleFlock` (same guards as dashboard o/u/d); shown in `?` help by user choice despite the older no-Ctrl+Alt-hints rule (Warp). No clashes in Pi or installed packages. Lead ask_user_question confirmed live after reload. 427/427.
- delegate-badge merged (3e4dfbe, user request): header/dashboard switch `flock ●` reads `delegate ●`, key bar `o delegate`; `/flock on|off`, `flockOn`, "Flock mode" notes unchanged. 426/426.
- Lead ask_user_question merged (f6e2bf5, user request): every top-level session (flock on or off) registers `ask_user_question` (question, details, options{label,description,value}, multiSelect) backed by flock's QuestionDialog via `askInPaneChoice`; children keep `ask_question`. Replaces the user's standalone extension (same tool name; duplicate behaviour unverified, so remove it). No-UI modes error. A2-25 follow-up confirmed live (t-followup: follow-up reached lead, autoclose fired). 426/426.
- A2-24/A2-25 merged (37ce595): after a non-done report, a typed turn ending in a `Status:` line goes to the lead as `followUp` on the reported order (lead no longer drops it as late; message `(follow-up typed in its pane)`); no-status typed turns stay local. REPORTED card: `type here to continue`. Accepted as-is: follow-up after `cancelled` moves the order to reported; after a tmux resume the follow-up has no `re`. Lead side unit-tested only. 418/418.
- A2-23 merged (1986c44): `parseRef` takes the branch by position (first ref-like word, word before `@`, word after `on`/`branch`), commit after `head` else first sha; `HEAD 844c5f8, no new commits` → no branch, `uncommitted (nothing changed)` → nothing. Still a heuristic: `based on review` reads as branch `review`. Autoclose verified live (report-ref auto-closed on done). 416/416.
- A2-18 merged (628e44b): S2-04…S2-10 done, none skipped, behaviour unchanged; src 10,603 → 10,412 lines (−191), −224 net with tests. Restart killed the first run mid-S2-09; relaunched child finished it. Full-suite hang after A2-22 merge didn't reproduce (417/417 per-file and full). 416/416.
- A2-16 merged (0237fda): question dialog height = rows−8 (min 4), pages with PgUp/Dn and keeps the selection in view; dashboard detail/help scrolls with PgUp/Dn; panel budget max(4, min(10, rows/3)) lines, most urgent kept, summary `+8 more · … · /flock`. Leftovers: multi-select hint cut at ~60 cols; dashboard overlay under 15 rows. 414/414.
- A2-17/A2-21 merged (72b0315): child shows `Info from the lead` (model keeps the envelope); relay heading `on order 2`; README quick start passes `with model <provider>/<model>` and notes the Copilot default; child card `✓ DONE · NOT MERGED` via shared worktree.ts merge check (≤ every 10 s, only while done). Leftovers → A2-22. 410/410.
- A2-15 merged (6250be2): work-order editor runs in ctx.ui.custom (Pi's ExtensionEditorComponent) and closes on abort; batch footer keeps the three decision keys (`R each`/`Enter all` when narrow), scroll keys on their own row. Note: Ctrl+G uses $VISUAL/$EDITOR, not Pi's external-editor setting. 408/408.
- A2-11/A2-12 merged (02fe60f): dashboard `m` orders carry goal notes (shared `liveMessage`); dashboard borders via frameEdge, no crash at tiny widths; `childRows` carries the status label and all open orders (progress = dashboard); live asking/approval/reported/failed beat done/merged; unmerged done worktree child shows `done · not merged` (no close hint); closed child with removed checkout: `checkout removed; spawn a fresh child`, reopen refused. Auto-close unchanged. Follow-up A2-21 (child card). 406/406.
- A2-14 merged (858ae5e): lead reload restores open in-pane questions from `subagent_user_question` notes (asked without answered/cancelled, cleared by a later result/close); tool silent ≥5 min shows `working · bash 6m silent · /flock → p` (still working); Legend/README say what `stalled` detects. Skipped: `p` highlight for silent tools, reminder clock restarts at reload. 400/400.
- A2-20 merged (0ca2a94): relay candidates need an existing cwd and a different git common dir (worktrees/subfolders of the provider's repo excluded), max 5 + `+N more`; `internal…`/`no change crosses…` skips the note. Gaps: card still says relay for internal changes; sync git rev-parse per candidate. 398/398.
- A2-4…A2-9 merged (7f623ed) after 3 review rounds (8 → 6 → fixed): reports/close notes saved before send and kept until confirmed in the lead session (one in-flight turn-starting send, lost only after a later settle without it or 30 s idle); busy lead gets reports at settle; child reports at `agent_settled` (aborted → interrupted); lead start reconciles ended children per recorded tmux socket with saved, idempotent cleanup plans; child /reload keeps order/question state; registry strict (ENOENT only) and spawn fails before any pane; exit from per-launch `.exit-code`/`.error.json` with `@pi-child-exit` fallback, pane-text only for old children. Limits: >30 s foreign settle handler can double a send; unsaved messages don't survive a lead restart. UX-1 flake cause still unconfirmed. Lead must /reload, then restart children (new exit detection).
- Delivery batch review 2 (f0ebfbb): 8 first-pass findings closed; 6 new P1 (retry duplicates a deferred send during async settle; delayed report rewrites orders.json from a stale ledger; saved-close replay → 2 notes after partial cleanup; auto-exit result closed before saved; reopen socket not persisted strictly; EIO registry read → overwrite). Sent to delivery-2 wo-4. UX-1 flake seen again; suspected tmuxIdle doesn't wait for attention callbacks.
- Auto-close merged (418df3f, user request): `/flock autoclose on|off`, dashboard `d`, header `close ●/○`, off by default and reset per session; closes a persistent child via the dashboard close path once its report says done (merge not required) and it has no open question/order/inbox and isn't working. Note `Auto-closed "api": reported done.` + left-behind lines. Limit: after a lead reload only children that report again. 366/366.
- Delivery batch review 1 (2c32600): don't merge, 8 P1 (Esc duplicate + idle send never retried in A2-4; close note lost on Esc + cross-server false 'ended' in A2-6; Esc-in-backoff → failure in A2-5; missing registry entry reuses wo-1 in A2-8; stale `.exit` + failed exit-code write hangs watcher in A2-9). Fake pi too idealised for timing. Sent back to delivery-2 (wo-2). User changed autoclose: trigger on done report, merged not required.
- A2-9 hit live: `delivery` (working on A2-9) printed code containing the exit marker; the lead's pane-text exit detection killed it twice within seconds of resume. The close note said "closed by the user" — kills by exit detection are mislabelled; check the label when A2-9 lands. Workaround in its order: mask the literal in tool output.
- A2-13 + A2-19 merged (7f817b8): flock off drops the goal prompt section and `/flock spawn` only notifies; dashboard `o` confirms when children are open or auto is on. `setLeadAttention` async, serialized, one retry, known-state reconcile on `updateWidget`. Gaps: typed `/flock off` doesn't confirm; completion still offers spawn when off; reconcile needs a panel event. 364/364.
- A2-10 merged (76ae734): launch id in every prompt/identity/script filename; names unique case-insensitively across live, launching and closed (registry) children, error says how to reach the existing one; `s` asks for a name (default `repo-2`); clone origin rechecked in ensureClone. Behaviour change: reusing a closed child's name now errors. 361/361.
- A2-3b merged (2af5477): unmatched cancels held on incomplete scans and claimed last; `.announced` marker after the pre-upgrade note (retried on start, real paths for unmoved files); archive read errors propagate, unreadable archive stays listable. 358/358.
- A2-3 merged (a7b9787) after 4 reviews (user: merge, fix rest as A2-3b): inbox is `<session>.inbox.d/*.json`, one file per message via `writeAtomic`; claim (`.taken`) only what a tick acts on, surface taken-not-unlinked on restart (never replay), `.rejected` only for invalid content, no new claims while a rename-back is pending, no order start on a partial scan. Upgrade cutover: reload the lead first, then restart children; old-format messages are archived (`legacy-<ts>/`) and listed, never run. Documented gap: in-memory handoff after `.taken` delete (A2-4). 353/353.
- Lead slip: pushed ec86063 after a run with 1 failure (merge script didn't gate on `# fail 0`). Failure is the pre-existing UX-1 flake under load 18 (A2-19), not A2-2; 3 + 5 re-runs green. Merge script now gates on fail 0.
- A2-2 merged (eb5d599): user-question notes/sidecar carry id, re, question, status (answered|cancelled) only; lead ignores answer/report text from older children; ask_question warns against secrets. Residual: a child can still quote the answer in its own report. 342/342.
- A2-1 merged (574548e): clean = `git status --porcelain --ignored` empty except an lstat-verified node_modules symlink; dirty carries a reason; close note says `/flock worktrees (dashboard w)` instead of an rm command. Residual: file created between re-check and `worktree remove`. 341/341.
- A-1 pass 2 on v0.2.0: audit-bugs (12), audit-simplify (10), audit-ux (12) → 18 rows A2-1…18 (3 P0). UX-11 disposition from audit-ux: keep `s` dir + unique name (A2-10), panel line cap (A2-16), `o` confirm when switching off with live children; defer lead-width floor; multi-line checks low.
- LIVE BUG fixed (7d54cab): one-shot children (reviewer etc.) showed a lone top frame edge as their card (compact "always"). Now every child gets the full card; small panes (<70 cols or <20 rows) get a closed 2-line frame (bottom: next ?? goal ?? hint ?? /flock). Sweep test: no size renders a lone top edge. 340/340.
- U-3b follow-up (6f10a00): lead goal prompt JSON `criteria: [{text, accepted}]`; `/flock progress` shows `Goal: … · n/total checks` + numbered ✓/• checks. 340/340.
- U-3b merged (36b6def): `/flock goal check <n>` / `uncheck <n>` (user only; no model tool), `accepted: boolean[]` in the goal entry; panel `◎ … · 2/5 checks`, dashboard ✓/• numbered list, `g` menu toggle. Gap: accepted states not yet in the lead's `orchestrator_goal` prompt or `/flock progress`. 340/340.
- UX-7 + 16 merged (b6bfc57): orders.json entries `{state, goal?, text?}` (first line ≤120 chars; old formats read); `x` picks among open orders (running first), confirm `Cancel order 7 for api? — <first line>`; details list each open order `7 · working · <first line>` under `orders` (fixes `order order 7`). 339/339.
- UX-8 merged (a4f2235): palette `word` per state is the single source (working, asking, needs approval, reported, ready to close, interrupted, failed, stalled, idle; card badges upper-case, READY→IDLE); UI shows `order N` / `question N`, never `m-N` (test); model-facing text keeps wo/q/m ids; switch `flock ●/○` (user's choice in-pane). Nits left: dashboard detail `order    order 7`; reply hint keeps literal `re: "q-3"`. 338/338. Close-note cleanup command used for contract-relay worktree: works.
- Item 12 merged (8013cc0): report with real `Contract changes:` → amber `⇄ Contract changes · relay verbatim to …` block on the card; ≤3-line model note listing candidate consumers (other repos, live + closed); dashboard `m` offers a pre-filled relay order (normal approval). Limits: persistent children only, path-based repo identity, relay from live providers only. 336/336.
- Reopen follows auto mode (b6c6c91, user decision): `resumeSubagent` gets `launchAutoApprove()` (lead: auto && flock on; child: lead pane's `@pi-lead-auto`); manual still asks. 334/334.
- U-3c/UX-10 merged (f34420d): dashboard lists this session's closed children (`○ name closed`, last report chip persisted in the registry), `m` → order editor → reopen via the same `messageChild()` path as `subagent_message`. Includes finished auto-exit children. Reopen still always asks for approval (open question to user). 333/333.
- UX-9 + 19 merged (fdb9089): close notes/confirm show `Left behind: worktree … on branch … (merged · clean)` + exact cleanup command; `/flock worktrees` / dashboard `w` lists and prunes merged+clean+not-live after one confirm (node_modules link, worktree remove, branch -d; never force). Liveness = this session's children + child panes server-wide (`list-panes -a`); re-checked at prune; tmux error → keep. Not seen: other tmux sockets. 330/330.
- Item 22 merged (7a12ac5): all imports `@earendil-works/pi-*` + `typebox` (Pi 1.8 docs; legacy names only work via Pi's virtualModules/jiti aliases). devDeps `@earendil-works/* ^1.8.0`, `typebox 1.3.27` pinned (caret pulled a 2nd copy). `npm pack --dry-run` 48 files / 152 kB. npm audit: 4 issues from Pi's own deps (zod). Not tried: real `pi install` from the tarball. 327/327.
- P1-9 dropped (user): auto-approve keeps resetting to manual at session start; no persistence.
- P1-7/8 merged (0eed6ac): lead publishes `@pi-lead-auto`; children get `PI_SUBAGENT_LEAD_PANE` and read it per launch (live; doubt → manual). New `approval` phase: child card `◆ WAITING FOR APPROVAL`, bell, lead row `waiting · approval`. Launches within 100 ms share one `◆ APPROVE · N launches` dialog (Enter all · R one by one · Esc all). Known: `repo:` clone launches can miss the window (shortcut); border word `approval` not amber; one unexplained integration tmux-surface failure (1 of 2 runs). 327/327.
- Card polish merged (06b7b7a): INTERRUPTED next step (`↪ Interrupted · type here to continue, or /flock → Back to lead`; short `type to continue · /flock → lead`); footer with no next step is `/flock → Tools list` only (no duplicate). 316/316. Running: approvals (P1-7 inherit lead auto mode, P1-8 one dialog per batch).
- S-G merged (f34d287): test.ts (6.9k) → 12 `test/*.test.ts` (max 1053 lines) + `test/helpers.ts` (one fake pi, one fakeTmux, loadChildExtension). Flakes fixed: harness fires session_shutdown for loaded children (pulse leak); fake tmux pre-run so macOS first-exec check can't hit the 2s execFileSync timeout; fixed sleeps → tmuxIdle(). All 313 old test names kept + 2 regression checks; 316 tests; 20/20 serial and 30 parallel-load runs green.
- UX-5 merged (1f8f469): README quick start has `set -g mouse on`; troubleshooting rows for Option-as-Meta (Warp/iTerm2/Terminal.app, paths unverified) and border buttons; on-screen Ctrl+Alt+O hints → `/flock → Tools list` (shortcuts kept). Child footer with no next step now reads `/flock ─── /flock → Tools list` (repeat). Tests flaked under machine load ~16 (UX-1 waits, pending promises): S-G is on it. 314/314.
- S-H merged (6f1b569): integration harness sends `/flock auto on` before the task; test agents rewritten to TEST_MODEL. `PI_TEST_MODEL=github-copilot/claude-haiku-4.5 npm run test:integration` → 11/11, ~3 min, needs tmux + pi + model creds. Kept (only real-tmux + end-to-end coverage). Flaky tests to fix under S-G: pulse-timer leak, UX-1 approval-border test (saw [SET] without UNSET once in 10).
- UX-2/3/4 merged (03aa32e): next-step lines for review/done/failed (`nextStep()`), child `/flock` → Back to lead (first item, `/flock lead`, `focusLeadPane`), dashboard Attention gains failed (urgency question>review>failed>done, key `p` highlighted), panel counts stalled/failed; last report outcome kept across local turns until next order. INTERRUPTED has no next step yet. Back to lead not tried in real tmux. 314/314.
- Nudge scope merged (ca6a30a): git merge/commit/push/tag/worktree/branch no longer counted; git apply/am/restore/cherry-pick/revert/rm/mv/checkout -- counted; python/node scripts that write count quoted file literals (shortcut: reads count too); allow list CHANGELOG.md, BACKLOG.md, rm of .worktrees/*/node_modules. Not covered: perl -pi, bash -c, git reset/stash. 310/310.
- UX-1 merged (0d59b0d): `setLeadAttention` → `@pi-lead-attention`, lead border `● NEEDS YOU` (amber reverse), bell + display-message once per prompt; launch/reopen approval (cleared in finally) and the lead's `ask_user_question` (tool events). Label needs flock border installed (first child); before that bell+message only. Not yet checked live. 309/309. Follow-up candidate: nudge ignores merge/push/bookkeeping (false positive seen this batch).
- subagent-done split merged (80d2d70): 1035 → 543 lines (default export 495); new child-inbox (121), child-report (168), child-phase (89, badges + next-step texts), child-question (106), child-activity (45); re-exported via `export *`, no importer changes; same handlers/tools via Pi's loader. 307/307. Unblocks UX-2/3/4.
- B11 merged (eb20d62): late report on an order already reported/cancelled (incl. close-note) → dim `subagent_report` note, `details.late`, no turn, order state and lastReport untouched. 307/307. Panel fix 121e9bb confirmed live by user after /reload. Batch running: split-done, needs-you.
- LIVE BUG fixed (bb1a0e0): after the S-F split the lead panel never rendered. Pi 1.8's static jiti loader proxies modules and freezes properties on first read, so `export let latestCtx` stayed null in importers. Shared state is now `live = {ctx, pi, childPhases}`; guard test bans `export let`; loader test runs index.ts through Pi's own `discoverAndLoadExtensions`. Known: a pulse-timer leak between tests remains.
- LD-6 merged (2ecb212): persistent `ops` profile (opus-5.5) with secret/MFA/Draft-MR/no-unordered-deploy rules; all `=== "repo"` checks generalised to persistent profiles. Lead-delegation batch LD-1…7 complete. 304/304.
- LD-4/5 merged (183e3a0): `repo:` clones into `PI_FLOCK_WORKSPACE` (reuse on same origin, 5-min git timeout), empty repos launch without worktree + Draft-MR/ask-before-main rule, `context_files` → "Read these first", `/flock goal notes <path>` added to every order. Not yet run end to end with a real clone + pane. 301/301.
- LD-1/2/3/7 merged (fbf458e): `flock_lead_role` prompt section, file-writing steps must be delegated, mutation nudge (3rd change per repo, steer before next model call, toast, dashboard counter), `lead-may`, deterministic spinner test. 289/289.
- LD batch started: lead-role (LD-1/2/3/7), lead-spawn (LD-4/5). LD-6 next.
- Incident 2026-12-07 (a work lead session implemented a whole deploy repo itself, pushed to main, leaked a password into its transcript) analysed; saved under docs/incidents; LD-1…LD-7 added.
- Launch approval preview redrawn in the shared flock frame (amber, `◆ APPROVE · …`, position on the right, highlighted Enter), replacing the yellow/teal banner.
- Child borders: zoom button moved to the left edge (`[⤢]`), float/close stay right; label has no path (since 3323389), so zoom can't be pushed off. Earlier right-zoom format still upgrades in place.
- S-F merged: index.ts 3388 → ~910 lines across agents/state/renderers/orders/watch/panel/launch; reviewed by reviewer (gpt-6.2-sol): OK with notes. Fixed its P2 (22d12ce): reload guard now runs first (in state.ts) so a failed load still clears old timers. 280/280.
- Codex rejects `gpt-6.2-astra` on a ChatGPT account; reviewer, evidence-auditor and oracle now default to `openai-codex/gpt-6.2-sol` (verified with a live `pi -p` call, as were gpt-6.1-sol and the Copilot sols).
- Live U-8 test (scout ask-test, haiku-4.5): multi-select question opened in the child's pane, lead got dim asked/answered notes without a turn, child summarised the 4 picks and auto-exited with its result. In-pane questions work end to end.
- U-8 merged (a36d4db): `ask_question` audience user opens a flock dialog (port of ask-user-question) in the child's pane, blinks + bell; lead gets dim `asked-user`/`user-answered` notes; U-5 lead dialog deleted; orchestrator questions still routed. +674/−415. 280/280.
- Fixed per user: checkout stays on the child card, removed from tmux border labels and lead panel rows (one line per child). U-8 started (local-ask).
- AG-1 merged: 8 bundled profiles (repo opus-5.5; worker gpt-6.2-sol; delegate default; scout haiku-4.5; researcher sonnet-5.5; evidence-auditor/reviewer/oracle gpt-6.2-astra), ported from pi-subagents (MIT); external-CLI profiles skipped. User's global scout/researcher/worker overrides moved to backup so bundled ones apply.
- npm prep for pi.dev gallery (catalog lists npm packages with keyword `pi-package`): version 0.1.0, `files` whitelist (29 files, 124 kB, no tests/backlog), peerDependencies on `@earendil-works/*` + `typebox` per Pi docs, CHANGELOG.md, README installs `npm:pi-flock`. Publishing needs the owner's `npm login`.
- Published: GitHub repo renamed to `MartinHatas/pi-flock` (public), history rewritten (work references scrubbed, author email → GitHub noreply), `main` force-pushed (d438303). Pre-publish bundle in `~/backups/`. Local repo reset to the rewritten history; repo-local git email set to noreply. Classic layout (L-1) is on main: panes resize only on spawn/close.
- U-7 merged (82ec856): `frame.ts` shared by lead panel and child card (no grey background; goal, recap, next step), dashboard shows each child's goal (stored in orders.json) and recap (tail-read every 10s). 278/278.
- U-7 started (child-frame). S-F split deferred until U-7 merges to avoid conflicts.
- S-D merged (9b3243f): Claude CLI −334/+65, fork/lineage −259/+24, shared `buildChildCommand` (resume gets `PI_SUBAGENT_SURFACE`), one `reportWhenDone` for spawn/reopen/reconnect; no-phase fallback and `!id` question branches gone (question payloads need `id`). Wave 2 complete. 272/272.
- S-E merged: v1 payloads rejected, legacy `.ask` gone, border prefix [1] dropped ([0] kept: live in work:0, streaming:0). Orchestrator fix (eb89844): a malformed report file used to throw every tick and stall later reports; now moved to `.rejected`. 273/273.
- simplify-c wo-2 merged: `isMuxAvailable`/`muxSetupHint` gone (0 hits). Wave 2 started: simplify-d (Claude CLI, fork modes, shared launch, one completion), simplify-e (v1 compat).
- S-C merged (040fd99): slug/stamp/stopTimer helpers, dead bits, tool texts ("tmux pane", one-line snippets); −159/+103. Mux re-exports removal queued as simplify-c wo-2. 273/273.
- S-B merged (0169387): +29/−122; mux wrappers left as one-line re-exports until index.ts/harness switch. 272/272.
- S-A merged (3989e46): −214 prod, −408 test lines; `readEntries` kept (used by stats). 275/275.
- Simplification wave 1 started: simplify-a (session.ts + stale tests), simplify-b (tmux/status/child dead bits), simplify-c (index.ts helpers, dead bits, tool texts).
- L-1 merged (04493fc): classic layout back (lead left, ≤2 panes per column, equal sizes, rebalance on spawn/close only); `layout.ts`, weighting and `@pi-child-attention` removed (+97/−287). 285/285.
- U-5 merged (f7e47c5): user-audience questions open a dialog in the lead immediately (options/multiSelect, queue, Answer later, reminder reopens once, `PI_FLOCK_ASK_DIALOG=0`), lead model gets display-only record. Orchestrator removed the redundant arrival toast while the dialog shows. Known: pane answers reach the lead only when the child's phase settles; multi-select is repeated selects. 287/287.
- U-6 merged (98c3b06). User approved all simplification decisions (#3 Claude CLI, #4 fork/lineage, #5+#7, #13 v1 compat, #19 tool texts). User wants the old layout back (L-1).
- Simplification audit merged into backlog as S-A…S-G. Approvals pending: remove Claude CLI (#3), fork/lineage modes (#4), resume env + unified completion (#5, #7), v1 compat (#13), tool-text wording (#19).
- UX audit merged into backlog as UX-1…UX-11 (main finding: every next-step hint lives in the lead pane; nothing signals the lead needs you while you're in a child). Fixed stale statuses P-6, 10; deprioritised 12, 15, 16, 17.
- Live: bughunt closed mid-order → close note listed wo-1; resend reopened it as wo-2; then a stale `reports on wo-1 (aborted)` arrived and triggered a lead turn → B11.
- Started audits (bughunt, simplify, ux-map; read-only) and U-5 direct-ask (only code-changing child).
- Live smoke (U-4): user answered q-1 via dashboard `a`; dim `You sent answer m-1 re q-1` note, child got `re q-1`, report `on wo-1` arrived — guided flow works end to end. Found chip noise (`branch read-only`, `open questions` for 'none. …'); fixed parser so leading none/n/a means empty.
- U-4 merged in `~/workspace/pi-flock` (8b46252): next-step lines per attention state, urgent bottom hint, dashboard auto-selects the child needing you with a QUESTION FOR YOU box and highlighted key, `m` offers Answer first, notify once per user question, child card says where to answer. 272/272.
- INCIDENT 19:02: Pi's package updater ran `git reset --hard @{upstream}` on the installed git checkout (unpushed `main`, 104 commits ahead) and reinstalled prod-only deps. Restored from reflog (7dc9b64), `npm ci`. Root cause: developing inside a Pi-managed git package. Fix: dev moved to `~/workspace/pi-flock`; `~/.pi/agent/settings.json` now loads it as a local package (backup `settings.json.bak-pre-flock`). Old checkout kept until ux-guide (worktree there) merges.
- Live: closing smoke children gave a quiet note for the clean one and one `closed by the user with open work` listing wo-1 for the one closed mid-question (close path OK).
- Live smoke test: reports `on wo-1` with chip OK; cancel of queued wo-2 OK (`cancelled before it started`); user-audience question reached lead model which asked the user. UX failure: blinking `→ YOU` row gave no next step, user sent an order via `m` instead of answering. Started U-4.
- U-3 merged (ab163ac): `flock-panel` widget replaces card + Subagents box + footer in the lead; `/flock` opens a 90%×80% dashboard (child list, details, goal/recap, key bar Enter/p/m/a/x/c/g/s/l/o/u/?), direct sends share the tool path and leave a dim `flock_user_message` note. tsc strict: no new errors. Not run live. 267/267.
- U-1b merged (aa0d5e4): `PALETTE[phase].glyph` single glyph set; published phase wins over activity data. U-3 (panel + dashboard) started in flock-panel. 258/258.
- U-1 merged (6cc51a5): palette colours in widget rows/header, child card, report chip by status, `YOU` tag for user questions; question/review pulse 700ms; footer duck waddle; `/flock legend`. Reduced motion keeps only the 1s data tick (accepted). Follow-up U-1b: one glyph set for card+widget+legend; widget prefers published `working` phase.
- U-2 merged (11d4698): buttons `[⤢ zoom] [⧉ float] [✕ close]` (dim; lead has no close; tmux asks before kill), lead border `🦆 lead · <session>`, phase word coloured from PALETTE, per-pane border line colour (inactive style), 250ms border spinner while working. Orchestrator added lead-mark removal on quit. Known: shared border lines take one colour. 250/250.
- Live: B1 quiet close note confirmed. Ctrl+Alt+F not received (Warp Option-as-Meta suspected, unconfirmed). `[f][z][x]` = tmux 3.8 default pane-border mouse buttons (float/zoom/close) inherited by the lead pane's border. Added `palette.ts` as shared state-colour contract; started U-1, U-2.
- C-1 + 14 merged (a4e8711): `/flock` menu (state-aware), `/flock <action> [arg]` with Tab completion, `ctrl+alt+f` in parent and children, Close child with confirm; old commands removed. Accepted: paused/complete goal menus show only valid actions; Spawn only in flock mode. 248/248.
- C-1 started: user chose `/flock` only, old commands removed (no aliases). This session runs the v2 tools now (`kind`/`re` visible), so a reload happened.
- Question reminders now keyed by `q-N` (7204de4); parent tracks unanswered ids per child. 240/240.
- Wave 3 complete (b2bbdc1): questions `q-N` with `re` order and `audience` (user → orchestrator must ask the user); answers clear by id; reports carry `fields` (status, contract changes, branch/commit, open questions) and a header chip; `subagent_report` renderer. Protocol v2 P-1…P-10 all merged. Known gap: pending-question set not persisted across child restart. 238/238.
- P-9, P-10 merged (29c6bf7): `reminders.ts` (question 10m / idle open order 15m via `PI_FLOCK_*_REMIND_MS`, once per condition, `⏰` in widget, checked every 10s); `subagent_takeover` display-only note once per order. Order reminder skips `question` phase and children without a phase. 231/231.
- D-1 merged (0099a59): README rewrite (3.6k words, 12 sections, personal-workflow framing, every claim checked against code). Orchestrator fixed the 5 code/doc mismatches it found (name is a handle, worker example, /subagent [task], cancel without message, answer/info headers).
- Wave 3 started: proto-qr (P-6, P-7, item 13 report renderer), proto-nudges (P-9, P-10). readme told to align with merged v2.
- Wave 2 merged (57719dd): v2 envelope with ids `wo-N`/`m-N` persisted in the name registry, kinds order/answer/info/cancel, acks silent, reports `on wo-N`, one order per turn (queued orders stay in the inbox file), info via nextTurn, single close message, `PI_SUBAGENT_ORDER` env. Accepted deviations: cancel while parked closes immediately; info/cancel to a closed child refused; answer to a closed child reopens as new order; answer with no open order gets no report. B10 superseded by P-8. 224/224.
- D-1 README rewrite started (readme child); v2 behaviour isolated in one subsection to absorb proto-v2.
- Wave 2 started: proto-v2 (P-1, P-2, P-3, P-8) incl. folding close messages into one terminal message.
- P-4 merged (460fb6c): child deletes taken inbox only after send, re-queues on throw and on restart; parent turns leftover inbox at close into one `subagent_undelivered` steer (files kept as `.undelivered-<ts>`). Orchestrator hardened fs-error path. Limits: async send failures inside pi not caught; non-user exits send result + undelivered (to fold into one terminal message in wave 2). Wave 1 complete. 214/214.
- P-5 merged (3dbd310): spawn into occupied cwd reuses only same/omitted name (`Reused running child …`), different name and reopen-into-occupied return `occupied` errors with no delivery. 210/210.
- R-1 in-repo rebrand merged (0e9593d): package `pi-flock`, README, footer `🦆 Flock`, card `🦆 FLOCK`; compat identifiers unchanged. LICENSE keeps original MIT notice (required). Pending with user: GitHub repo rename + settings.json source switch.
- User approved protocol v2 P-1…P-10 and name pi-flock. Plan: wave 1 = P-4, P-5, R-1 (parallel, low overlap); wave 2 = P-1+P-2+P-3+P-8 (one child, envelope both ends); wave 3 = P-6, P-7, P-9, P-10.
- Protocol review written to PROTOCOL.md (12 findings, v2 proposal); P-1…P-10 and R-1 (rename) added. Not started: v2 needs user approval.
- 24b merged (13fa1e4): child writes `lastText` snippet (≤120 chars, 1/s) to activity file, shown as `↳` line; header falls back to glyph counts; merged worktree is ready-to-close only when phase ≠ working. P2b complete. 205/205.
- Item 30 complete (23fdf3b): children publish `@pi-child-phase`; border shows green `✓ READY TO CLOSE`, `● ` only for question/review; done panes shrink; widget rows `✓ ready to close` (+ `· merged` for merged worktree branches); phase survives pane restart. All-idle columns use min height. 201/201. Found B10 (batched follow-ups dropped).
- 25, 26, 27 merged (913eb58): `layout.ts` planner (busy panes share space, idle min 6 rows via `PI_SUBAGENT_MIN_PANE_ROWS`, busy columns 2x width, up to 4 panes/column in tall windows), 1s debounced rebalance, `● ` attention border cleared on focus, `/orchestrate peek` popup (overlay fallback <3.2). Item 30 provider merged earlier; consumer side pending in ui-layout and ui-widget.
- 23, 24 merged (441ca1b): parent widget spinner (120ms only while animating, else 1s), blinking stalled/asking, per-state header counts, tool+duration line, height cap >6/>12 children. Follow-ups: assistant snippet (24b), short header on narrow widths. Item 30 consumer side still running in ui-widget.
- 28 + child-side 23 merged (8fa6331): all children use the progress card; one line when pane <70 cols or <20 rows (always for auto-exit profiles); 120ms spinner only while working; tools box hidden (Ctrl+Alt+O). Question/review use inverse colour, no pulse yet. Item 30 provider side still running in ui-child-chrome.
- Added 30 (close-ready signal) on user request; split across the three UI children with a shared `@pi-child-phase` contract.
- P0 worktrees and `pi-intent/p0-*` branches removed after their panes closed. The 4 closes still woke this session with repeated summaries because it runs pre-B1 code; `/reload` picks up the fix.
- P2b kickoff: user keeps all child panes visible, so 25/26 became activity-weighted layout + attention grow; 29 dropped. Children: ui-widget (23, 24), ui-layout (25, 26, 27), ui-child-chrome (28 + child-side animation).
- B1, B2, B7 merged (8a75983): persistent close posts a quiet 'closed by the user' note (no turn); killed panes read 'pane closed', not provider error; panes closed when launch/resume throws. 178/178 green. P0 complete; live tmux close not yet verified.
- Added P2b (items 23–29): animation and pane-space optimisation on user request.
- B3, B6 merged (467f5b1): pane answers to a pending question keep the report; `[orchestrator]` work orders with `Goal:` update the badge; resume passes `PI_SUBAGENT_GOAL`. 173/173 green, also with leaked `PI_SUBAGENT_*` env.
- B4 merged (31bf15b): questions queue in `${sessionFile}.ask.d/`, legacy `.ask` still read; one reply clears all pending questions.
- B8, B9 merged (dcb6003): `test/hermetic-env.ts` clears `PI_*` env and isolates cwd/config dir; 168/168 green. Worktree `p0-tests-a46548fb` kept until its pane is closed.
- Kickoff: P0 delegated to 4 repo children on worktree branches `pi-intent/p0-*` (exit, child-report, ask-queue, tests).
- Backlog created from code review and session mining (370 reports, 180 results).
