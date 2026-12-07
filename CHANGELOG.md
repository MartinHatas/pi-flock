# Changelog

## [0.1.0] - 2026-12-06

First release as pi-flock (renamed from pi-interactive-subagents).

- Lead session with persistent per-repo `repo` children in tmux panes; classic layout (lead left, max 2 panes per column).
- Protocol v2: message ids and kinds (order, answer, info, cancel), one report per order, acks, no silent loss or redirect, reminders, takeover notes.
- Questions from children with ids, options and audience; questions for the user open a dialog in the child's own pane (blinking border, bell), questions for the lead go to the lead model.
- Flock panel and `/flock` dashboard with per-child state, goal, recap, orders and key actions.
- Shared colour palette and glyphs, framed child card, state-coloured pane borders with labelled controls.
- Git worktree isolation for parallel work in one repository.
- Bundled profiles: repo, worker, delegate, scout, researcher, evidence-auditor, reviewer, oracle (ported from nicobailon/pi-subagents, MIT), with default models from github-copilot and openai-codex. Override per profile in `~/.pi/agent/agents/<name>.md` or with the spawn `model` param.
