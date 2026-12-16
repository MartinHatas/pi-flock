# Orchestrator ↔ child protocol

Status: **v2 implemented**: envelope and kinds (P-1), order lifecycle (P-2), `info` without a turn (P-3), no silent loss (P-4), no silent redirect (P-5), question ids and audience (P-6), structured report fields (P-7), one order per turn (P-8), reminders (P-9), takeover notes (P-10), user questions in the child's pane (U-8). Source of truth for how the parent (orchestrator) and children talk.

## 1. Current protocol (v2 for P-1/2/3/8, as built on `main`)

| Direction | Channel | Shape | Notes |
|---|---|---|---|
| P→C | Spawn: `@<artifact>.md` + env `PI_SUBAGENT_ORDER=wo-1` | order `wo-1` | |
| P→C | Reopen: `@<msg>.md` + env `PI_SUBAGENT_ORDER=wo-N` | next order id | `info`/`cancel` to a closed child are refused |
| P→C | `${session}.inbox.d/*.json`, one file per message (see Inbox transport) | `{"v":2,"id":"wo-7","kind":"order"\|"answer"\|"info"\|"cancel","re"?,"text"}` | ids: `wo-N` orders, `m-N` others, counters `lastOrder`/`lastMessage` in the parent's name registry entry; a send or reopen whose counter can't be saved, or whose child has no entry, fails before anything is delivered, and a spawn whose entry can't be saved fails before its pane opens (A2-8) |
| C→P | `${session}.reports/*.json` | ack `{"v":2,"re":"wo-7","state":"accepted"}`; terminal `{"v":2,"re":"wo-7","state":"report","status"?:"cancelled"\|"unknown-order","report","aborted","fields"?,"followUp"?:true,"seq"}` | acks are silent; terminal reports become `subagent_report` steers `Sub-agent "api" reports on wo-7 [done · contract changes · branch x@abc1234]` with `details.re`/`details.status`/`details.fields` |
| C→P | `${session}.ask.d/*.json` | `{"v":2,"id":"q-3","re"?:"wo-7","audience":"orchestrator"\|"user","name","agent","question","options"?:[{"label","description"?}],"multiSelect"?:true}` | `subagent_question` steer `Sub-agent "api" asks q-3 (re wo-7)`; reply `subagent_message({kind:"answer", re:"q-3"})`. `audience:"user"` arrives here only from a child without a UI (see Questions). Counter in `${session}.questions.json` |
| C→P | `${session}.reports/*.json` | `{"v":2,"re"?:"wo-7","state":"asked-user","id":"q-3","question","report"}`; `{"v":2,"re"?:"wo-7","state":"user-answered","id":"q-3","question","status":"answered"\|"cancelled","report"}` (never the answer) | display-only `subagent_user_question` notes (`triggerTurn: false`), built from `id`, `re`, `question` and `status` only: `Sub-agent "api": asks YOU in its pane q-3 (re wo-7): …`, `Sub-agent "api": answered q-3 (re wo-7): <question>` (or `cancelled …`) |
| C→P | `${session}.reports/*.json` | `{"v":2,"state":"shell-timeout","seconds":7200,"report"}` (CH-1) | a shell call the child's default timeout ended: one Feed `note` event `api shell command timed out after 2h` (duration from `seconds` only; the Feed draws `⌛ ` before it while emoji are on); no message, no turn |
| C→P | `${session}.reports/*.json` | `{"v":2,"state":"compacted","before":812000,"after"?:120000,"reason"?:"model error"\|"timed out"\|"cancelled"\|"failed"\|"stuck","report"}` (CX-1) | the child compacted its context after a final report, before its next order (`after`: Pi's estimate), failed to (`reason`), or is past the 10-minute deadline with Pi's cancel unconfirmed (`stuck`): one Feed `note` event `api compacted 812k → ~120k` (info), `api compaction failed: <reason>` or `api compaction stuck` (warn; a `reason` outside the set, or a legacy `error`, reads `failed`; no raw error text); the Feed draws `📦 ` before it while emoji are on; no message, no turn |
| parent | `${session}.orders.json` | `{ "wo-7": "queued"\|"accepted"\|"reported"\|"cancelled" }`, or `{ "wo-7": { "state": …, "goal": "<Goal: line>", "acceptance"?, "failureSemantics"?, "fixes"? } }` when the order had a goal (RQ-1 `failureSemantics`: its optional Failure semantics section, for the reviewer's task) | restored on reconnect; widget shows `wo-7 +2 queued`, the dashboard (`/flock`) lists open orders |

Report `fields` (P-7): `{status:"done"|"blocked"|"partial"|"cancelled"|"failed"|"unknown", contractChanges?, invariants?, branch?, commit?, openQuestions?}`, parsed child-side from the `repo` report labels (`Status:`, `Contract changes:`, `Invariants:`, `Branch/commit:`, `Open questions:`; bold, bullets and multi-line values tolerated; `none`/`n/a` dropped, except RQ-1 `invariants`, kept as written for the reviewer). The child's `done` phase follows `fields.status`. The child writes the terminal report, and an auto-exit child shuts down, when its run settles (`agent_settled`), after Pi's retries and continuations, from the latest attempt's last assistant message (A2-5); `agent_end` alone may be followed by a retry. Follow-up (A2-25): after a report whose status is not `done`, a turn the human types in the child's pane whose last assistant message has a `Status:` line is queued as a terminal report on the same `re` with `"followUp":true`; the lead takes it as that order's latest report (no late-report drop, flag `follow-up typed in its pane`). Typed turns without a `Status:` line, or after a `done` report or no report, stay local. Report number (RX-1): every terminal report carries `seq`, 1, 2, … per child, counted in `${session}.report-seq` (raised before the report is queued; survives a child reload or restart). The lead reads that file when it sends anything (after writing the inbox line) and records the number with the send (`details.seq` of the `subagent_message` result and of a dashboard note): the send answers that report and later ones up to its number; a report with a higher `seq` starts over. Reports from children without `seq` start over too.

Questions (P-6, U-8): `audience:"orchestrator"` (default) is queued to `.ask.d/` and steers the lead model; the child parks in `question` until the answer arrives. `audience:"user"` with a UI opens a dialog in the child's own pane (`question-dialog.ts`: text, single choice, checkboxes for `multiSelect`, `Other…`, Esc cancels) and blocks the tool; the tool result is `User answered: <answer>` (multi-select joined with `, `) or `User cancelled the question.`. While it is open the child publishes `question` (amber pulse, border `●`), its card's next step is `answer the question below`, and it rings the bell once (BEL plus tmux `display-message`); afterwards it publishes its previous phase. It queues an `asked-user` note when the dialog opens and a `user-answered` note when it closes, with `status` only: the answer stays in the child's tool result and transcript. The parent tracks the question as `inPane` until the second note: its panel row reads `↳ asks YOU in its pane: "<q>" · /flock → Enter to answer there`, the dashboard highlights `Enter` (focus) and `a` doesn't apply; its reminder is a toast plus a bell in the lead, never a model steer. A child without a UI routes a user question through `.ask.d/` instead, and the steer tells the orchestrator to ask the user and relay the answer. Answers tagged `re q-N` clear only that question; the child stays `question` until all pending questions are answered, or an answer without `re` (or with an unknown `re`), any other orchestrator message, or human input arrives. The parent tracks delivered `q-N` ids per child the same way, and the question reminder (P-9) fires once per unanswered id, counted from when the question is in the lead's session. A question settled before it reached the lead's session (the lead was busy) goes as a display-only record, never as a question to answer; one that arrives while the lead is busy also gets a toast and a bell for the human at once (A2-26).

Child rendering: order `[orchestrator order wo-7]\n<text>` (a turn, one report); answer `[orchestrator answer re wo-7]\n<text>` (a turn when idle, a steer when running; continues the current order); info `pi.sendMessage({customType:"orchestrator_info"}, {deliverAs:"nextTurn"})` (no turn, no report). Cancel: running order → `ctx.abort()` and a `cancelled` report; order parked on a question → `cancelled` report at once; queued order → dropped with a `cancelled` report; else `unknown-order`.

Inbox publication (lead → disk): one lead per child. The parent writes each message to `${session}.inbox.d/<ms>-<counter>-<uuid>.json.tmp` and renames it to drop the `.tmp`. On a failed write it deletes the temp file. Nothing is appended, so a send that returned success is on disk as a complete file, whatever the child is doing. Order is FIFO per writer process, not across writers.

Inbox delivery (disk → child's model): each tick the child reads the `.json` files in name order. It stops at the first file it can't read right now (EIO and similar); that file is retried on the next tick, nothing queued after it is claimed, and no order starts on that tick, because the order's cancel may be in the unread part. For the same reason a cancel of neither a read order nor the open one waits for a complete scan instead of answering `unknown-order`. Answers and info read before the error still go out. Content that was read but holds no valid message is renamed `.json.rejected` and skipped. The child claims only the messages it acts on this tick (answers, info, cancels, the queued orders they cancel, and at most one order to start, unless an answer is queued before it; answers queued after the order that starts wait for the next tick, FIFO) by renaming them to `.json.taken`, cancels last: a stop between claims never leaves a cancel taken and its order queued to run. If any claim fails, the whole batch waits for the next tick. It hands the batch to Pi, then deletes the taken files. Orders it holds back stay as `.json`, untouched, and a batch whose send threw is renamed back. While a rename-back is pending, nothing new is claimed. A failed delete after a successful handoff is retried on later ticks and never re-sent. On start, `.json.taken` files may or may not have reached the model, so they are not re-run: the child gets one `orchestrator_info` note and the lead a `{"v":2,"state":"maybe-delivered","ids":[…],"report"}` report, shown as a `subagent_inbox_note` steer. Not covered: once the taken file is deleted, the message exists only in Pi's memory until Pi persists it, so a crash in that gap, or Esc or dequeue in the child's pane dropping an answer steered into a busy run, loses it. The lead side keeps each file until it is in the session (Lead delivery, below); the child side does not yet (child-side mirror of A2-4).

Lead delivery (disk → lead's model, A2-4): each report, question or note a child queued in `.reports/` or `.ask.d/` goes to the lead as one message whose `details.envelope` is its file name. Its file stays, and it takes no effect (order state, last report), until a `custom_message` entry with that envelope is in the lead's session; then the order closes and the file is deleted. Pi keeps a steer sent to a busy lead in memory, where Esc or dequeue drops it and a steer queued after Esc's clear reaches the lead's next run, so a message that starts a turn is sent only while the lead is idle, one at a time; it waits while the lead runs and goes when the run settles (`agent_settled`) or on the next watcher tick. A display-only message goes at any time (Pi appends it at the end of the turn). A sent message is lost once a lead run settled after the send without it in the session (Esc came before Pi appended it), or when no run took it up within 30 s while the lead was idle (its run failed to start); looking idle alone proves nothing, since Pi holds a turn-starting send while `agent_settled` handlers run. A lost message is sent again, up to 3 sends in all; then the lead warns once and the file stays for the next lead session. A file left by a lead that stopped is read again on the next watch: one whose envelope is already in the session takes effect without a resend. Acks take effect at once (no message). A close note doesn't list an order whose report is on its way.

Close scan (parent): reads every file on its own. Queued and rejected files count as undelivered, taken files as "may have been delivered already", and each unreadable file is named with its error; the raw lines move to `${session}.inbox.undelivered-<ts>`. Each pre-upgrade archive (see below) is listed once as "pre-upgrade, not run", then renamed `.listed`. An archive that can't be read is named with its error instead and listed at a later close.

Upgrading from the single appended `${session}.inbox` file (cutover, no live compatibility): `/reload` the lead first, then restart or reopen its children. At start, a child never runs old-format messages. If any old artifacts exist (`${session}.inbox`, `.inbox.taken.*`, their `.requeue` copies, hard links between them), it moves the files into `${session}.inbox.d/legacy-<ts>/` without deleting them, reads their messages once per inode, dedupes them by id, and sends one `pre-upgrade` note to itself and the lead: `Found N message(s) from before the pi-flock upgrade (ids …; first lines …). They were not run; resend any that still matter. Archived in <dir>.` A file that could not be moved is named where it is (`Not moved (still at <path>).`) and archived at the next start. Once the note went out the archive gets an empty `.announced` file; an archive without one (read error, failed note) is noted again at the next start. A child still running old code reads only the old file and gets nothing from an updated lead until it is restarted.

One order per turn: queued orders stay in the inbox until the previous order's terminal report; answers, info, and cancels are taken at once. Auto-exit children take orders any time, ack them, and their final `subagent_result` answers all their orders.

Lead start (A2-6): a registered child of this lead whose session no flock child pane carries (and no pane of this lead with its name) on the tmux server its latest pane was opened on (registry `tmuxSocket`, listed with `tmux -S`) ended while the lead was away. The lead delivers its queued questions and reports, then its close note (open orders and inbox, as below; header `Sub-agent "api" ended while the lead was away.`), or nothing when nothing is open. A child with no recorded server, or whose server can't be listed (anything but "no server running" or a missing socket), is left alone. Children spawned before the registry recorded `tmuxSocket` are therefore never reconciled: their queued reports and open orders surface only when they are reopened.

Close note (A2-6): before a close moves the inbox to `.inbox.undelivered-<ts>` and closes the open orders, the lead saves the note in the child's `.reports/` as `{v:2, state:"closed", customType, triggerTurn, report, details, cleanup}`, where `cleanup` is the close's plan (`undelivered` file, the inbox `files` and their raw `lines`, `archives` to mark listed, `orders` to close); then it carries out the plan. Every step of a plan can run again: a later close (or the delivery of the saved note) first finishes the plans of saved notes not yet delivered, and does not list what they name again. The note is delivered like a report (A2-4) and deleted once it is in the lead's session, so neither Esc nor a lead restart loses it. If it can't be saved, it is kept in memory and retried the same way for this lead session, and its plan runs once the lead has it. Every other terminal message of a watched child (an auto-exit child's result card, the user-close or autoclose note, a watcher error) is saved the same way before it is first sent; only `subagent_result` and `subagent_undelivered` load back from such a file.

Close: one terminal message. Undelivered inbox lines and (persistent) accepted-but-unreported orders → one `subagent_undelivered` steer listing both; otherwise the result or quiet closed note. All open orders count as answered afterwards.

### v1 baseline (before v2)

#### Channels

| Direction | Channel | Written by | Read by | Delivery |
|---|---|---|---|---|
| P→C | Initial task: `@<artifact>.md` prompt arg | parent at launch | child pi | first turn |
| P→C | `${session}.inbox` JSONL `{text}` | `subagent_message` / spawn-into-occupied-cwd | child, 500ms poll | persistent: only when idle after first turn; auto-exit: any time as followUp. Batch prefixed `[orchestrator] ` and joined |
| P→C | Resume: new pane, `pi --session … @<msg>.md` | `subagent_message` to closed child | child pi | first turn of reopened pane |
| P→C | tmux keystrokes | Claude CLI children only | Claude TUI | immediate |
| C→P | `${session}.reports/*.json` `{report, aborted}` | persistent child, `agent_end` of a turn started by an orchestrator message | parent watcher 1s | `subagent_report` steer, triggers turn |
| C→P | `${session}.ask.d/*.json` `{name, agent, question}` | `ask_question` | parent watcher 1s | `subagent_question` steer, triggers turn |
| C→P | Final result: last assistant message in session file | auto-exit child exit | parent watcher | `subagent_result` steer, triggers turn |
| C→P | `<launch script>.error.json` (`PI_SUBAGENT_ERROR_FILE`) `{type:"error"}`; children launched before it: `${session}.exit` | child on provider error | parent watcher | failed `subagent_result` |
| C→P | `<launch script>.exit-code` with Pi's exit code, written by the launch script once Pi returns; if that write fails, pane option `@pi-child-exit` / pane gone. Children launched before it: sentinel `__SUBAGENT_DONE_<code>__` on pane | shell / tmux | parent watcher | exit detection |
| C→P | Activity file (phase, tool, lastText) | child recorder | parent widget | display only |
| C→P | tmux `@pi-child-phase` | child | parent widget, tmux border, layout | display only |

#### Child turn rules (persistent `repo`)
- `reportPending` = true for first turn and any turn started from the inbox; false when the human starts a turn on an idle child (unless a question is pending).
- Report = last assistant text at `agent_end`, skipped while `ask_question` is pending.

## 2. Findings

Evidence tags: **[S]** seen in this development session, **[L]** seen in saved session logs, **[C]** from code reading.

| # | Problem | Effect | Evidence |
|---|---|---|---|
| F1 | **No correlation between orders and reports.** Inbox messages carry no id; reports don't say which order they answer | Crossing messages: orchestrator re-sent tasks a child had already done; child re-asked a question the orchestrator had answered | [S] ui-widget rounds 2–3 |
| F2 | **Every message is a work order.** FYI / heads-up text starts a full child turn and produces a report | Noise turns and duplicate reports in both directions | [S] hermetic-env FYI → p0-ask-queue and p0-child-report each re-reported |
| F3 | **"Delivered" means appended to a file, not received.** No ack; parent can't tell queued vs consumed | Orchestrator assumes the child is working on it while it waits behind a human turn or a long run | [C] `steerSubagent` |
| F4 | **Inbox lost on close.** Child exits (or user closes pane) with undrained inbox; nothing tells the orchestrator | Silent work loss; README only warns | [C] |
| F5 | **Inbox lost on failed send.** Child drains the file, then `sendUserMessage` throws → messages gone | Rare silent loss | [C] subagent-done inbox timer |
| F6 | **Silent redirect.** Spawning into an occupied cwd, or messaging a closed child whose cwd is now occupied, steers a *different* child | Work order lands in the wrong child's context | [C] index.ts spawn `existing` + launch.ts `resumeSubagent` `resumeCwd` |
| F7 | **Answer vs new order is ambiguous.** A reply to `ask_question` arrives exactly like a new work order | Child may treat an answer as a new scope or vice versa | [C] |
| F8 | **Who answers a question is undefined.** Orchestrator model answers child questions itself, even when only the user can decide | Decisions made on the user's behalf | [C] + [L] 80 questions |
| F9 | **Report format is prose by convention.** `Status:` is free text in the last message; missing/odd format → treated as review | Ready-to-close and contract relay depend on brittle parsing | [C] `reportSaysDone` |
| F10 | **Batched orders merge into one turn and one report.** Several queued orders become one user message | Later orders get partial attention; one report for many orders | [S] weak (B10) |
| F11 | **No timeouts / reminders.** Unanswered question or unreported order waits forever with no nudge | Deadlock-looking stalls the user must notice | [C] |
| F12 | **Human turns are invisible to the orchestrator.** User steers a child into a different state; orchestrator's model of the child goes stale | Orchestrator sends orders that conflict with the user's direction | [C] |

## 3. Protocol v2 proposal

Principle: every message has a **kind** and an **id**; every order gets exactly one **terminal reply**; nothing is lost silently.

### Envelope (inbox line and report/question payloads)
```json
{ "v": 2, "id": "wo-7", "kind": "order|answer|info|cancel", "re": "q-3", "text": "…" }
```
- `order`: work order. Child must reply with one report carrying `re: "wo-7"`.
- `answer`: reply to a question `q-N`. Continues the order the question belongs to; no new report obligation.
- `info`: context only. Child sees it on its next turn (pi `sendMessage` with `deliverAs: "nextTurn"`), **no turn, no report**.
- `cancel`: abort current order `wo-N` (child aborts the run if it is on that order, replies `Status: cancelled`).

Child renders them unambiguously: `[orchestrator order wo-7]`, `[orchestrator answer to q-3]`, `[orchestrator info m-3]`.

### Lifecycle per order
`queued` (in inbox) → `accepted` (child drained it; child writes ack `{re:"wo-7", state:"accepted"}` to `.reports/`) → `report` (terminal: `done|blocked|partial|cancelled|failed`).
Parent tracks open orders per child; widget shows `queued 1` / `on wo-7`.

### Questions
`ask_question({ question, audience?: "orchestrator"|"user" })` → id `q-N`, linked to current order. `audience: "user"` tells the orchestrator to escalate via `ask_user_question` instead of answering. (Superseded by U-8: the child asks the user in its own pane.)

### Reports
Structured fields written by the child next to the prose: `{ re, status, contractChanges?, branch?, openQuestions? }`. The `repo` profile keeps the prose format; the child extracts fields (tolerant parser, today's `reportSaysDone`) and the parent no longer re-parses.

### No silent loss
- Child exit/close with undrained inbox or accepted-but-unreported orders → parent sends `subagent_result` listing them (triggers a turn).
- Publication: each message is its own atomically renamed file, so a send that returned success stays on disk until the child takes it (was: an append the child's rename/unlink could swallow).
- Delivery: the child renames each inbox file it acts on `.taken` before the handoff and deletes it after `sendUserMessage` returned; a restart reports leftover taken files instead of re-running them. A crash after the delete, before Pi persists the turn, still loses it (child side of A2-4). Lead side: a child's report or question file is deleted only once it is in the lead's session; one that starts a turn goes only to an idle lead, and a send that was lost is retried (A2-4).
- No silent redirect: spawn/message that would land in a different child returns an error naming that child; caller retries explicitly with that name.

### Batching
One order per turn: the child submits queued orders one at a time (next after the previous order's report). `info` and `answer` may batch.

### Timeouts (nudges, not failures)
- Question unanswered > 10 min → parent widget flags it; orchestrator gets one reminder message.
- Order accepted but no report > N min while child idle → reminder to orchestrator.

### Human turns
When the user starts a turn in a child that has open orders, the child sends `info` upstream: `user took over during wo-7` (display-only, no orchestrator turn).

## 4. Compatibility
v1 is no longer supported. Inbox lines, reports and questions without `"v":2` are ignored, the legacy single `${session}.ask` file is not read, and `[orchestrator] …` (v1) input is not a work order. Section 1's "v1 baseline" is history only.
