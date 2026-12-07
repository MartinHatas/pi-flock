# Changelog

## [Unreleased]

- Contract relay: a report whose `Contract changes:` is not `none`/`n/a`/empty shows the text verbatim on the lead's report card (`⇄ Contract changes · relay verbatim to …`), and the lead's model gets a note under the report to pass it verbatim into each consumer's work order, with the session's live and closed children in other repos as candidate consumers. Dashboard `m` offers `Relay contract from <child> (wo-N)`, a new order pre-filled with that text.
- One word per child state on every surface, from `palette.ts`: `working`, `asking`, `needs approval`, `reported`, `ready to close`, `interrupted`, `failed`, `idle` (panel rows and counts, dashboard, Legend, `?` help, child card badges, pane border). Card `READY` is now `IDLE`, `WAITING FOR ANSWER` `ASKING`, `WAITING FOR APPROVAL` `NEEDS APPROVAL`, `REPORTED · REVIEW` `REPORTED`; panel `active`/`waiting` read `working`/`idle`. On screen, orders and questions read `order 7` and `question 2`, and message ids (`m-N`) are gone; what the models read keeps `wo-N`/`q-N`/`m-N`. The dashboard and panel switch `mode` is now `flock`.

## [0.1.0] - 2026-12-07

First release as pi-flock (renamed from pi-interactive-subagents).

- Dashboard lists the children closed in this lead session below the live ones, dimmed, with their cwd, profile, intent and last report chip (kept in the session's name registry). `m` on one (`m reopen`) asks for its next order and reopens it through the `subagent_message` path: same session, name and cwd, same launch preview; reopens (dashboard `m` and `subagent_message`) now follow `/flock auto` like new launches instead of always asking; the lead gets `You reopened "api" with order wo-N: …`.
- Worktree cleanup: when a child that ran in a pi-flock worktree closes, the close confirmation and the lead's close note name the worktree, its branch, whether it is merged and clean, and the exact cleanup command. `/flock worktrees` (dashboard `w`) lists the pi-flock worktrees of the repos this session's children used and, after one confirmation, prunes the merged, clean ones with no running child of any lead on the tmux server (`node_modules` link, `git worktree remove`, `git branch -d`; never forced).
- Imports and devDependencies moved from `@mariozechner/pi-*` and `@sinclair/typebox` to `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui` (1.8.0) and `typebox` (1.3.27), the names Pi 1.8 provides; the old names worked only through Pi's legacy aliases.
- Batch launch approval: launches the lead starts together (parallel `subagent` calls, a codemode `Promise.allSettled` batch) share one dialog, `◆ APPROVE · 3 launches`, with `Enter approve all · R one by one · Esc cancel all`; `R` opens each in the usual preview to edit or skip it. Auto mode still skips the dialog.
- Nested launches follow the lead's current `/flock auto` mode, published as `@pi-lead-auto` on the lead pane and found via `PI_SUBAGENT_LEAD_PANE`. In manual mode the child asks in its own pane: new `approval` phase (`@pi-child-phase`), card `◆ WAITING FOR APPROVAL`, one bell; the lead's row reads `waiting · approval`.
- Child card: `INTERRUPTED` gets a next step (`Interrupted · type here to continue, or /flock → Back to lead`; one-line card `type to continue · /flock → lead`), and a card with no next step shows `/flock → Tools list` once in its footer instead of `/flock ─── /flock → Tools list`.
- On-screen hints no longer suggest `Ctrl+Alt` shortcuts, which many terminals (Warp by default) never deliver: the child card and tools list point to `/flock` → **Tools list**. README: tmux mouse mode in the quick start, and troubleshooting for Option-as-Meta (Warp, iTerm2, Terminal.app) and unresponsive border buttons.
- Child card: next-step lines for `REPORTED · REVIEW`, `READY TO CLOSE` and `FAILED`; `Back to lead` in the child's `/flock` (`/flock lead`); the last report's outcome survives turns typed in the pane until the next order. Lead dashboard and panel treat failed and stalled children as needing you: auto-selected after reviews, `p` highlighted, panel hint `<name> failed · /flock then p`.
- A late report on an order that is already closed (e.g. an aborted report queued as the pane was killed, delivered after reopen) shows as a dim display-only note and no longer wakes the lead.
- Lead role in the lead's system prompt while flock mode is on: recon, plan, delegate, review, merge, release, deploy; no repo edits of its own beyond user-asked one-liners and release bookkeeping. `/flock goal lead-may <list>` adds allowances.
- The `subagent` guideline now delegates every plan step that writes files in a repository, with the children proposed alongside the plan.
- Mutation nudge: the lead's own `edit`/`write` and mutating `bash` calls are counted per git repo; every 3rd one warns you and steers the lead to delegate before its next model call. `lead edits: <repo> N` in the dashboard.
- `subagent({ repo })` clones a Git URL into `$PI_FLOCK_WORKSPACE/<name>` (default `~/workspace`) after approval, or fetches an existing clone with the same origin, and starts the child there. The preview shows `Clone: <url> → <path>`; a failed clone opens no pane.
- Empty repositories (no commits) skip worktree isolation, including `worktree: true`: the first child works in the checkout, the preview says so, and the work order asks for a branch, a Draft MR/PR and the user's OK before a first push to `main`.
- `subagent({ context_files })` checks the files, lists them in the preview and under `Read these first:` in the work order, and lists them again when the child reopens.
- Bundled `ops` profile (persistent) for infrastructure, deploy-repo and secrets work: never prints secrets, asks you before MFA/SSO prompts, changes only through a branch and a Draft MR/PR, runs deploys and applies only when the work order says so, prefers dry-run/plan/diff first.
- Every persistent profile now works like `repo`: intents and worktrees, the work order's goal, the full child card, the pane label with the intent and the panel tag. Previously only the profile named `repo` got these.
- `/flock goal notes <path>` adds a lead notes file to `Read these first:` in every new work order and `subagent_message` order while the goal is active.
- The lead's tmux border shows an amber `● NEEDS YOU` while a launch/reopen approval or the lead's `ask_user_question` dialog waits on you, with one bell and tmux message per prompt; it clears when the dialog closes (answered, cancelled or aborted). Shows once a child has installed the flock border.
- Mutation nudge no longer counts the lead's own merge, commit, push, tag, worktree/branch cleanup, `node_modules` link removal in `.worktrees/`, or CHANGELOG.md/BACKLOG.md edits; `git apply`/`restore`/`checkout -- <file>` and python/node scripts that write a source file now count.
- Fixed: the lead's flock panel never rendered in real Pi sessions after the index.ts split. Pi's extension loader freezes imported `export let` bindings at their first read, so shared state now lives in one exported object.


- Lead session with persistent per-repo `repo` children in tmux panes; classic layout (lead left, max 2 panes per column).
- Protocol v2: message ids and kinds (order, answer, info, cancel), one report per order, acks, no silent loss or redirect, reminders, takeover notes.
- Questions from children with ids, options and audience; questions for the user open a dialog in the child's own pane (blinking border, bell), questions for the lead go to the lead model.
- Flock panel and `/flock` dashboard with per-child state, goal, recap, orders and key actions.
- Shared colour palette and glyphs, framed child card, state-coloured pane borders with labelled controls.
- Git worktree isolation for parallel work in one repository.
- Bundled profiles: repo, worker, delegate, scout, researcher, evidence-auditor, reviewer, oracle (ported from nicobailon/pi-subagents, MIT), with default models from github-copilot and openai-codex. Override per profile in `~/.pi/agent/agents/<name>.md` or with the spawn `model` param.
