# Changelog

## [0.1.0] - 2026-12-06

First release as pi-flock (renamed from pi-interactive-subagents).

- Lead session with persistent per-repo `repo` children in tmux panes; classic layout (lead left, max 2 panes per column).
- Protocol v2: message ids and kinds (order, answer, info, cancel), one report per order, acks, no silent loss or redirect, reminders, takeover notes.
- Questions from children with ids, options and audience; questions for the user open a dialog in the lead.
- Flock panel and `/flock` dashboard with per-child state, goal, recap, orders and key actions.
- Shared colour palette and glyphs, framed child card, state-coloured pane borders with labelled controls.
- Git worktree isolation for parallel work in one repository.
