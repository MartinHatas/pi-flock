# pi-flock 🦆

One lead Pi session, a flock of persistent per-repo agents in tmux panes.

Run Pi agents in separate tmux panes. Use a persistent `repo` agent for each repository in a cross-service change, or delegate a short task to an agent that exits when it finishes.

## Quick start

You need [Pi](https://pi.dev/) and tmux. Install this fork, then start Pi inside tmux:

```sh
pi install git:github.com/MartinHatas/pi-flock
tmux new -A -s pi 'pi'
```

If you already installed the Amos Blomqvist package, remove that source before installing this fork so Pi loads only one copy of the extension.

### Renamed from pi-interactive-subagents

This package was called `pi-interactive-subagents`. To migrate, remove the old source and install the new one:

```sh
pi remove git:github.com/MartinHatas/pi-interactive-subagents
pi install git:github.com/MartinHatas/pi-flock
```

Only the brand changed. These identifiers are unchanged, so running sessions and saved state keep working: the `PI_SUBAGENT_*` environment variables, tmux `@pi-child-*` options, session entry types, `globalThis.__pi_interactive_subagents`, `Symbol.for("pi-subagents/…")` keys, tool names (`subagent`, `subagent_message`, `subagents_list`, `ask_question`), and commands (`/orchestrate`, `/subagent`, `/goal`, `/progress`).

In the parent Pi session, try:

> Start a `repo` agent named `api` in `/absolute/path/to/api`. Ask it to read `AGENTS.md` and identify the test command without editing files.

The footer groups both switches: `🦆 Flock ● · Auto ○` (`●` on, `○` off). Orchestrator mode starts on in top-level sessions. Use `/orchestrate off` to hide the delegation tools, `/orchestrate on` to restore them, or `/orchestrate` to toggle. Pi remembers the setting for that session.

## Pin a goal

Run `/goal set <objective>` in the parent, then add each acceptance check with `/goal criterion <check>`. Use `/goal status` to review it, `/goal pause` or `/goal resume` to control when Pi includes it in prompts, and `/goal complete` to confirm completion yourself. Goal commands do not start an agent turn. Don't load a second extension that also registers `/goal`.

The parent uses the goal to scope child work orders. Each child gets its own task and acceptance criteria, not permission to close the overall goal. If you use the companion Recap extension, the parent recap includes the pinned goal and child reports; child recaps stay local. A recap is a status snapshot, not an instruction to continue working.

## Work across repositories

1. Give the orchestrator the repository paths and the dependency order. For a shared API or schema, start with the provider, then pass the exact contract it reports to the consumers.
2. Give each child a work order with **Goal, Context, Contract, Scope, Out of scope, and Acceptance**. The bundled [`repo` profile](agents/repo.md) asks children to report what changed, contract changes, verification, branch or commit, and open questions.
3. Open the child pane to inspect the diff or steer it yourself. Use `/diff-review` or MR-comment tooling if you have installed them. Manual turns in the child stay local; orchestrator work orders report back to the parent.
4. Exit each child when you finish reviewing it. A `repo` agent stays open after reporting and does not auto-exit.

Pi leaves the parent on the left and adds child columns on the right, stacking two panes per column (up to four in tall windows). Every child stays visible: working children share the space, while waiting children shrink to a short strip. A child that asks a question or wants a review gets full size and a reversed ` ● ` border label. A finished child shrinks and its border shows a green `✓ READY TO CLOSE`. The parent progress card shows the goal, child status counts, and a short recap. The separate Subagents panel lists each open child with its badge, checkout path, elapsed time, and live status. Run `/progress` for the full saved recap, acceptance criteria, and each child's badge, checkout path, and activity. Use the arrow keys or Page Up/Page Down to scroll, End to jump to the bottom, and Esc to close. Match the `◆<pane number>` badge to the child footer and tmux border. The extension leaves existing visible border styling alone.

Use `/orchestrate focus` to choose a child, or `/orchestrate focus <name>` to jump directly to it. `/orchestrate peek [name]` shows a child's screen in a large tmux popup without changing the layout; any key closes it (tmux before 3.2 gets a pi overlay instead). In a child, `Ctrl+Alt+O` expands its tools widget. In the parent, `Ctrl+O` expands completion messages.

## Delegate and follow up

| Command or tool | Use |
| --- | --- |
| `subagent({ agent, task, name?, cwd?, model?, intent?, worktree? })` | Launch a named profile asynchronously. Use `cwd` for the target directory and `model` to override the profile's model. |
| `subagent_message({ name, message, kind?, re? })` | Send an `order` (default), `answer`, `info`, or `cancel` (with `re`: the order id) to an open child; an order or answer to a closed child reopens it under the same name. |
| `subagents_list()` | Discover agent profiles available to this session. |
| `ask_question({ question })` | In a child, ask the parent for a decision and keep the pane open. The parent answers with `subagent_message`. |
| `/subagent <agent> <task>` | Ask the parent to delegate to a named profile from the editor. For a specific directory, give the parent the path and have it use `cwd`. |

A second persistent spawn targeting an already open directory sends the task to the existing child only if it omits `name` or uses that child's name; a different name is rejected, and so is reopening a closed child whose directory another running child now holds. Directory matching resolves symlinks. To run independent tasks against the same repository, supply distinct `intent` labels and child names. If the requested checkout is occupied, Pi creates a branch and worktree under the main checkout’s `.worktrees/<name>` from committed `HEAD`. Pi uses Git’s local `info/exclude` to ignore `/.worktrees/` if it is not already ignored; it does not edit `.gitignore` or move older worktrees. Uncommitted changes stay in the original checkout. Worktrees and branches remain for review; Pi does not remove them. Set `worktree: true` to isolate the first child too, or pass an existing worktree as `cwd`. Pi and the pane start in that checkout, so `/diff-review` sees its changes. A Git checkout with a committed `HEAD` is required to create a worktree. If the first child is still launching, the duplicate spawn is rejected; wait for launch and send the follow-up by name.

Before opening or reopening a pane, Pi shows a scrollable launch preview with the directory, worktree details where applicable, and the work order. Use ↑/↓ or Page Up/Page Down to scroll, `E` to edit the work order and return to the preview, Enter to approve, or Esc to cancel. Follow-ups to a pane that's already open don't need approval. Use `/orchestrate auto on` to skip approval for new child launches (including worktree creation), and `/orchestrate auto off` to restore it. `Auto` in the parent footer shows `○` off or `●` on. Reloading, switching sessions, or turning the orchestrator off resets auto-approval. Reopening closed children still requires approval.

Pi children read multiline messages from a session inbox instead of receiving keystrokes. Claude Code CLI profiles still receive keystrokes, so an open selector or partially typed prompt can interfere.

### Message protocol (v2)

Every message has a kind and an id; see [PROTOCOL.md](PROTOCOL.md).

- `order` gets id `wo-N` (the spawn task is `wo-1`, a reopen message the next one). A persistent child runs one order per turn, the next only after the previous one's report, and sends exactly one report per order: `Sub-agent "api" reports on wo-7`.
- `answer` replies to `ask_question` and continues the child's current order; `info` reaches the child on its next turn without starting one and gets no report. Both get id `m-N`.
- `cancel` with `re: "wo-7"` aborts that order if it runs, drops it if it is still queued, and is answered by a report with status `cancelled` (or `unknown-order`).
- The child acknowledges each order it starts; acks update the widget (`wo-7 +2 queued`) and `/progress` without waking the parent. Id counters live in the parent's name registry, order states in `<child session>.orders.json`, so both survive reload and reopen.
- When a child closes, the parent posts one message. If inbox messages were never delivered or a persistent child accepted an order it never reported, that message lists them and wakes the parent; otherwise it is the usual result or quiet "closed by the user" note. An auto-exit child's final result answers all its orders.

### Reload, close, and resume

- To reconnect to live children, reload or resume the **same parent session in the same tmux window**. Reload detaches watchers without killing panes, including auto-exit agents still working. Only children launched with pane tagging can reconnect. The parent drains queued reports when it reconnects.
- Exit a child from its own Pi pane when done. Closing a persistent child posts a "closed by the user" note without waking the parent. Killing a pane in tmux also removes it from the parent's widget; it does not complete any unfinished work.
- Message a closed Pi child by name to reopen its session using its saved tool and model settings. The parent needs the original session file and its loadout snapshot. A persistent child resumes as persistent.
- Treat the inbox as a live work queue. If a child closes before handling an order, verify the outcome before assuming the work ran.

## Agent profiles and configuration

| Profile | Role | Lifecycle |
| --- | --- | --- |
| `repo` | Implement and review changes in one repository with normal Pi configuration | Persistent |
| `scout` | Inspect a codebase with read-only tools | Auto-exit |
| `researcher` | Search the web and write a sourced brief | Auto-exit |
| `worker` | Implement changes; may delegate to `scout` and `researcher` | Auto-exit |

The three auto-exit profiles ship with `openrouter/z-ai/glm-5.3`; configure that provider or supply a model override. `repo` uses the child Pi configuration's default model. Auto-exit Pi agents stay open if a question is unanswered or their own children are still running.

Place profiles in `.pi/agents/` for one project or `~/.pi/agent/agents/` for all projects. Pi resolves duplicate profile names in this order: project, global, bundled. See [`agents/`](agents/) for complete examples.

| Frontmatter | Meaning |
| --- | --- |
| `name`, `description` | Profile identifier and description in `subagents_list`. |
| `model`, `thinking`, `skills` | Model ID, thinking level, and comma-separated skills to load. |
| `cwd` | Default working directory; an explicit spawn `cwd` overrides it. |
| `tools` | Comma-separated tool allowlist for a restricted Pi child. Omit it, as `repo` does, to use normal extension and tool discovery when no nested spawning grant is configured. |
| `subagent_agents` | Comma-separated profiles that a restricted child may spawn. |
| `session-mode` | `standalone` starts fresh; `lineage-only` links to the parent without copying turns; `fork` copies the parent's conversation context. |
| `system-prompt` | `append` or `replace` uses the profile body as a system prompt. Otherwise, the body goes into the task. |
| `auto-exit`, `interactive` | Control whether the child exits when done and whether stall/recovery notifications wake the parent. |
| `disable-model-invocation`, `cli` | Hide a profile from discovery output, or set `cli: claude` to run it through Claude Code. |

Restricted Pi profiles use `--no-extensions` and `--tools`; the launcher loads registered extensions for allowed tools. These flags limit Pi tool exposure; they are not an OS sandbox. Extensions can register tool paths with `globalThis.__pi_interactive_subagents.registerToolExtension(name, path)`.

Copy [`config.json.example`](config.json.example) to `config.json` at the package root to configure status tracking. If new panes open but shell startup eats the launch command, increase the launch delay before starting Pi:

```sh
export PI_SUBAGENT_SHELL_READY_DELAY_MS=2500  # default: 500
```

Waiting children shrink to `PI_SUBAGENT_MIN_PANE_ROWS` rows (default: 6).

## Testing

From a checkout, install the development dependencies and run the unit suite:

```sh
npm ci
npm test
```

Run the tmux-only checks from a disposable tmux window. They create and focus real panes but make no model calls:

```sh
node --test test/integration/tmux-surface.test.ts
```

`npm run test:integration` also runs model-backed lifecycle tests. Use `PI_TEST_MODEL` to select a model you can access. Some unit tests discover profiles and extensions from your Pi configuration, so local overrides can affect their results.

## Credits and license

This fork builds on [Amos Blomqvist's tmux fork](https://github.com/amosblomqvist/pi-interactive-subagents) of [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents). The upstream status supervision drew inspiration from [RepoPrompt](https://repoprompt.com/).

[MIT](LICENSE)
