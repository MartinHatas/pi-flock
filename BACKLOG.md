# Orchestrator extension backlog

Live tracker for `pi-interactive-subagents` improvements. The orchestrator session updates this file when it delegates, merges, or re-scopes a task.

Status: `todo` · `in-progress (<child>)` · `review` · `done (<commit>)` · `dropped`

Process: each task runs in a `repo` child on its own worktree branch from `main`. The orchestrator reviews the child report, merges the branch into `main`, runs `npm test`, and updates this file.

## P0: correctness

| ID | Task | Status | Notes |
|---|---|---|---|
| B1 | Clean exit of a persistent child posts a display-only "closed" note, no `triggerTurn`, no repeated summary | todo | 85 redundant orchestrator turns found in sessions |
| B2 | Pane killed in tmux reported as "pane closed by user", not provider error | todo | `web-ui` 151m false failure |
| B3 | Human answer to a pending `ask_question` in the child pane keeps the work-order report pending | todo | `subagent-done.ts` input handler |
| B4 | `ask_question` uses a queue dir, not a single `.ask` file (parallel questions overwrite) | todo | mirror `reports.ts` |
| B6 | Repo child goal badge follows each `[orchestrator]` work order with a `Goal:` line; resume passes `PI_SUBAGENT_GOAL` | todo | |
| B7 | Failed launch after pane creation closes the orphan pane | todo | |
| B8 | Hermetic tests: temp `PI_CODING_AGENT_DIR` and cwd for profile discovery | todo | user `worker.md` breaks 1 test |
| B9 | Remove stray `// test` in `index.ts` | todo | `package.json` metadata moves to item 22 |

## P1: fewer manual interventions

| ID | Task | Status | Notes |
|---|---|---|---|
| 7 | Nested spawns: inherit parent auto-approve (env) or auto-approve read-only profiles; parent shows "waiting · approval" | todo | B5 |
| 8 | One approval dialog for a parallel spawn batch | todo | |
| 9 | Persist auto-approve per session branch (opt-in) | todo | safety trade-off; confirm with user |
| 10 | Child lifecycle state (working/question/review/interrupted/failed) in activity file, shown in parent widget counts | todo | |
| 11 | tmux notification + bell when a child asks or reports while user is in another pane | todo | |
| 12 | Contract relay: parse `Contract changes:` from provider report, draft consumer follow-ups via approval | todo | |

## P2: UI

| ID | Task | Status | Notes |
|---|---|---|---|
| 13 | `subagent_report` renderer with status chip and collapsed sections | todo | |
| 14 | `/orchestrate close <name>` | todo | |
| 15 | `Alt+1..9` focus child by badge | todo | |
| 16 | `/progress` per-child table: last report status, branch/commit, open questions | todo | |
| 17 | Context window from model registry, not hardcoded | todo | |

## P3: workflow

| ID | Task | Status | Notes |
|---|---|---|---|
| 18 | Worktree `branch` param (e.g. `feature/ABC-1234`) | todo | work `type/JIRA-ID` |
| 19 | `/orchestrate worktrees` list + prune merged | todo | |
| 20 | Jira key on goal, propagated into work orders, branch, report | todo | |
| 21 | Optional repo name → path map (repos.md) | todo | |
| 22 | Migrate to `@earendil-works/*`, fix `package.json` metadata | todo | |

## Log

- Backlog created from code review and session mining (370 reports, 180 results).
