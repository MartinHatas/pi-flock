# Migrating and upgrading

## From pi-interactive-subagents

The package used to be called `pi-interactive-subagents`. Swap the source:

```sh
pi remove git:github.com/MartinHatas/pi-interactive-subagents
pi install npm:pi-flock
```

If you installed Amos Blomqvist's package, remove it too, so Pi loads one copy.

Only the name changed. Running sessions and saved state keep working, because these stay the same: `PI_SUBAGENT_*` variables, tmux `@pi-child-*` options, session entry types, `globalThis.__pi_interactive_subagents`, `Symbol.for("pi-subagents/…")` keys and tool names.

The old commands moved under `/flock`:

| Old | New |
| --- | --- |
| `/orchestrate on\|off` | `/flock on\|off` |
| `/orchestrate auto on\|off` | `/flock autospawn on\|off` |
| `/orchestrate focus\|peek` | `/flock focus\|peek` |
| `/subagent <agent> [task]` | `/flock spawn <agent> [task]` |
| `/goal set\|criterion\|status\|pause\|resume\|complete\|clear` | `/flock goal set\|check\|show\|pause\|resume\|complete\|clear` |
| `/progress` | `/flock progress` |

Also replaced: a standalone `ask_user_question` extension and a standalone recap extension. Remove both; pi-flock provides the tool and the recaps (see [workflow.md](workflow.md#questions)).

## Upgrading

After updating pi-flock, `/reload` the lead, then restart or reopen its children. Lead and children must run the same version.

The inbox format changed from one appended `<session>.inbox` file to one file per message in `<session>.inbox.d/`. A child still on the old version gets nothing from an updated lead until you restart it. Messages queued in the old format never run: at start the child moves them to `<session>.inbox.d/legacy-<timestamp>/` and tells you and the lead which it found, so you can resend what still matters.

Release notes: [CHANGELOG.md](../CHANGELOG.md).
