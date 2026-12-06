import { approvePane } from "./approval.ts";
import { formatInboxMessage, listTakenFiles, workOrderGoal } from "./subagent-done.ts";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { keyHint } from "@mariozechner/pi-coding-agent";
import { Type, type Static } from "@sinclair/typebox";
import { Box, Text, truncateToWidth, visibleWidth } from "@mariozechner/pi-tui";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, execFileSync } from "node:child_process";
import { promisify, stripVTControlCharacters } from "node:util";
import {
  readdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  copyFileSync,
  unlinkSync,
  appendFileSync,
  realpathSync,
} from "node:fs";
import { latestRecap, PROGRESS_CHANGED, PULSE_INTERVAL_MS, showProgress, showScrollView, SPINNER_FRAMES, SPINNER_INTERVAL_MS, stateFg, type ProgressState } from "./progress.ts";
import { ACCENT, paint, PALETTE, reducedMotion, type StatePhase } from "./palette.ts";
import { goalBadges, readGoal, registerGoal, runGoal, type Goal } from "./goal.ts";
import { FLOCK_SHORTCUT, flockCompletions, runFlock, type FlockHost } from "./flock-command.ts";
import { firstQuestion, mostUrgent, type Attention, type DashboardView } from "./flock-dashboard.ts";
import { createIntentWorktree } from "./worktree.ts";
import { displayPath } from "./display.ts";
import { deliverQuestions, deliverReports, formatReportChip, isOrderAck, isTakeover, MESSAGE_KINDS, parseInboxLine, type InboxMessage, type MessageKind, type OrderTakeover, type ReportStatus } from "./reports.ts";
import { dueReminderItems, hasActiveReminder, loadReminderConfig, type ReminderClocks } from "./reminders.ts";
import { askDialogEnabled, createAskDialogQueue, type AskOption, type DialogUI } from "./ask-dialog.ts";
import { homedir } from "node:os";
import {
  isMuxAvailable,
  muxSetupHint,
  createSurface,
  sendCommand,
  sendLongCommand,
  pollForExit,
  closeSurface,
  shellEscape,
  readScreen,
  focusSurface,
  markChildPane,
  markLeadPane,
  unmarkLeadPane,
  paneBadge,
  readChildPanes,
  readChildPhases,
  updateSurfaceWeight,
  flagSurfaceAttention,
  peekSurface,
  capturePane,
} from "./tmux.ts";
import { paneWeightForKind } from "./layout.ts";

import {
  countSessionEntryLines,
  findLastAssistantMessage,
  getNewEntries,
  getSessionId,
  readNameRegistry,
  readSubagentLoadout,
  allocateMessageId,
  registerName,
  resolveNameInRegistry,
  seedSubagentSessionFile,
  summarizeSessionStats,
  writeSubagentLoadout,
  type SessionStats,
  type SubagentLoadout,
} from "./session.ts";
import {
  type StatusSnapshot,
  type SubagentStatusState,
  advanceStatusState,
  capStatusLines,
  classifyStatus,
  createStatusState,
  forceStatusAfterInterrupt,
  formatStatusAggregate,
  formatElapsedDuration,
  formatTransitionLine,
  observeStatus,
  loadStatusConfig,
} from "./status.ts";
import {
  getSubagentActivityFile,
  readSubagentActivityFile,
  type ActivityReadResult,
  type SubagentActivityState,
} from "./activity.ts";

/** Absolute path to `pi-extension/subagents`. https://github.com/nodejs/node/issues/37845 */
const SUBAGENTS_DIR = dirname(fileURLToPath(import.meta.url));

// Survive /reload: clear timers and abort poll loops from the previous module load.
// /reload re-imports this file, giving fresh module-level state, but closures from
// the old module keep running. See https://github.com/HazAT/pi-interactive-subagents/issues/5
const WIDGET_INTERVAL_KEY = Symbol.for("pi-subagents/widget-interval");
const STATUS_INTERVAL_KEY = Symbol.for("pi-subagents/status-interval");
const CLOSE_ON_SHUTDOWN = Symbol("close child panes on session shutdown");
const POLL_ABORT_KEY = Symbol.for("pi-subagents/poll-abort-controller");

{
  const prevInterval = (globalThis as any)[WIDGET_INTERVAL_KEY];
  if (prevInterval) {
    clearInterval(prevInterval);
    (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
  }
  const prevStatusInterval = (globalThis as any)[STATUS_INTERVAL_KEY];
  if (prevStatusInterval) {
    clearInterval(prevStatusInterval);
    (globalThis as any)[STATUS_INTERVAL_KEY] = null;
  }
  const prevAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
  if (prevAbort) prevAbort.abort();
  (globalThis as any)[POLL_ABORT_KEY] = new AbortController();
}

function getModuleAbortSignal(): AbortSignal {
  return ((globalThis as any)[POLL_ABORT_KEY] as AbortController).signal;
}

const SubagentParams = Type.Object({
  agent: Type.String({
    description:
      "Which agent to spawn (e.g. 'worker', 'scout', 'researcher'). This loads the agent's " +
      "fixed profile — its model, tool loadout, and system prompt. Must be one of the available agents.",
  }),
  task: Type.String({ description: "Task/prompt for the sub-agent" }),
  intent: Type.Optional(Type.String({ minLength: 1, maxLength: 100, description: "Stable workstream label for repo children. Reuse the same intent for follow-ups. A distinct intent targeting an occupied checkout gets a fresh Git worktree from committed HEAD." })),
  worktree: Type.Optional(Type.Boolean({ description: "Create a new Git worktree from committed HEAD before launching a persistent repo child, even when the checkout is free. For an existing worktree, pass its path as cwd instead." })),
  name: Type.Optional(
    Type.String({
      description:
        "Child name: the handle for subagent_message, the pane/widget label and the worktree slug. Defaults to the agent name. " +
        "A different name for an occupied directory is an error; it does not pick the profile — use `agent` for that.",
    }),
  ),
  model: Type.Optional(Type.String({ description: "Model override (overrides agent default)" })),
  cwd: Type.Optional(
    Type.String({
      description:
        "Working directory for the sub-agent. The agent starts in this folder and picks up its local .pi/ config, CLAUDE.md, skills, and extensions. Use for role-specific subfolders.",
    }),
  ),
});

type SubagentSessionMode = "standalone" | "lineage-only" | "fork";

interface AgentDefaults {
  model?: string;
  tools?: string;
  skills?: string;
  thinking?: string;
  /**
   * If set (non-empty), this agent is granted the full subagent spawning
   * toolset and may only spawn the listed agents. Presence of this field —
   * not the `tools` list — is what grants spawning. Enforced in the child via
   * the PI_SUBAGENT_ALLOWED env var.
   */
  subagentAgents?: string[];
  autoExit?: boolean;
  interactive?: boolean;
  systemPromptMode?: "append" | "replace";
  sessionMode?: SubagentSessionMode;
  cwd?: string;
  cli?: string;
  body?: string;
  disableModelInvocation?: boolean;
}

type AgentSource = "package" | "global" | "project";

interface AgentDefinition extends AgentDefaults {
  name: string;
  description?: string;
  disableModelInvocation: boolean;
}

interface ListedAgentDefinition extends AgentDefinition {
  source: AgentSource;
}

/**
 * The full subagent lifecycle/spawning toolset registered by this extension.
 * An agent is granted these (and this extension is loaded into its child
 * process) only when its frontmatter declares a non-empty `subagent_agents`.
 */
const SPAWNING_TOOLS = [
  "subagent",
  "subagent_message",
  "subagents_list",
] as const;

/** Custom session entry recording flock mode on/off (`/flock on|off`). */
const ORCHESTRATE_ENTRY = "subagents-orchestrate";

/** Built-in tools pi provides natively — no extension needs to be loaded. */
const BUILTIN_TOOLS = new Set(["read", "write", "edit", "bash", "grep", "find", "ls"]);

/** Resolve the global agent config directory, respecting PI_CODING_AGENT_DIR. */
function getAgentConfigDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

// ── Runtime tool-extension registration ─────────────────────────────────────
// `getToolExtensionPath` otherwise only knows a closed set of tool names. Other
// pi extensions that bundle a tool for subagents (e.g. a project-local
// extension exposing a bespoke tool) register its name → extension-file path
// here at load/session_start time so a child process can be launched with
// `--no-extensions` + an explicit `-e <path>` for it. Mirrors the legacy
// `subagents` extension's `registerToolExtension` hook.
const EXTRA_TOOL_EXTENSIONS = new Map<string, string>();

/** Register (or re-register) a custom tool's backing extension file. */
export function registerToolExtension(name: string, extensionPath: string): void {
  if (BUILTIN_TOOLS.has(name)) {
    throw new Error(`Cannot register custom tool "${name}": shadows a built-in pi tool`);
  }
  if ((SPAWNING_TOOLS as readonly string[]).includes(name)) {
    throw new Error(`Cannot register custom tool "${name}": shadows a spawning tool`);
  }
  const existing = EXTRA_TOOL_EXTENSIONS.get(name);
  if (existing === extensionPath) return; // idempotent / reload-safe
  if (existing !== undefined) {
    throw new Error(
      `Tool extension already registered for "${name}": ${existing} (refusing to overwrite with ${extensionPath})`,
    );
  }
  EXTRA_TOOL_EXTENSIONS.set(name, extensionPath);
}

// Expose registration on a process-global so project-local extensions loaded
// via jiti (separate module instances) can reach this shared map. Set at module
// load so it's available before any `session_start` listener runs.
(globalThis as any).__pi_interactive_subagents = {
  registerToolExtension,
};

/**
 * Map a custom (non-built-in) tool name to the pi-extension file that
 * registers it. Used to build the child's `--extension` whitelist after
 * `--no-extensions` disables global discovery. Returns undefined for built-in
 * tools and for unknown names (which simply won't be granted).
 */
function getToolExtensionPath(tool: string): string | undefined {
  if (BUILTIN_TOOLS.has(tool)) return undefined;
  // The four spawning tools are registered by THIS extension.
  if ((SPAWNING_TOOLS as readonly string[]).includes(tool)) {
    return fileURLToPath(import.meta.url);
  }
  const extBase = join(getAgentConfigDir(), "extensions");
  const map: Record<string, string> = {
    web_search: join(extBase, "web-search", "index.ts"),
    web_fetch: join(extBase, "web-fetch", "index.ts"),
    video_extract: join(extBase, "video-extract", "index.ts"),
    youtube_search: join(extBase, "youtube-search", "index.ts"),
    google_image_search: join(extBase, "google-image-search", "index.ts"),
    safe_bash: join(SUBAGENTS_DIR, "tools", "safe-bash.ts"),
  };
  // Prefer the built-in path, but fall back to a runtime-registered extension
  // when that path no longer exists on disk (e.g. a built-in tool extension
  // was disabled/removed but a project-local extension re-registered it).
  const builtin = map[tool];
  if (builtin && existsSync(builtin)) return builtin;
  return EXTRA_TOOL_EXTENSIONS.get(tool);
}

/**
 * When this process was spawned as a restricted subagent, the parent pins the
 * set of agents it may itself spawn via PI_SUBAGENT_ALLOWED. `null` means no
 * restriction (top-level session, or an unrestricted child).
 */
const SUBAGENT_ALLOWLIST: Set<string> | null = (() => {
  const raw = process.env.PI_SUBAGENT_ALLOWED;
  if (!raw) return null;
  const list = raw.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? new Set(list) : null;
})();

function getBundledAgentsDir(): string {
  return join(SUBAGENTS_DIR, "../../agents");
}

function getFrontmatterValue(frontmatter: string, key: string): string | undefined {
  const match = frontmatter.match(new RegExp(`^${key}:\\s*(.+)$`, "m"));
  return match ? match[1].trim() : undefined;
}

function parseOptionalBoolean(value: string | undefined): boolean | undefined {
  return value != null ? value === "true" : undefined;
}

/** Parse a comma-separated frontmatter value into a trimmed list (or undefined). */
function parseCommaList(value: string | undefined): string[] | undefined {
  if (value == null) return undefined;
  const list = value.split(",").map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function parseSessionMode(value: string | undefined): SubagentSessionMode | undefined {
  if (value === "standalone" || value === "lineage-only" || value === "fork") {
    return value;
  }
  return undefined;
}

function parseAgentDefinition(content: string, fallbackName: string): AgentDefinition | null {
  const match = content.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return null;

  const frontmatter = match[1];
  const body = content.replace(/^---\n[\s\S]*?\n---\n*/, "").trim();
  const systemPromptMode = getFrontmatterValue(frontmatter, "system-prompt");

  return {
    name: getFrontmatterValue(frontmatter, "name") ?? fallbackName,
    description: getFrontmatterValue(frontmatter, "description"),
    model: getFrontmatterValue(frontmatter, "model"),
    tools: getFrontmatterValue(frontmatter, "tools"),
    systemPromptMode:
      systemPromptMode === "replace"
        ? "replace"
        : systemPromptMode === "append"
          ? "append"
          : undefined,
    skills: getFrontmatterValue(frontmatter, "skill") ?? getFrontmatterValue(frontmatter, "skills"),
    thinking: getFrontmatterValue(frontmatter, "thinking"),
    subagentAgents: parseCommaList(getFrontmatterValue(frontmatter, "subagent_agents")),
    autoExit: parseOptionalBoolean(getFrontmatterValue(frontmatter, "auto-exit")),
    interactive: parseOptionalBoolean(getFrontmatterValue(frontmatter, "interactive")),
    sessionMode: parseSessionMode(getFrontmatterValue(frontmatter, "session-mode")),
    cwd: getFrontmatterValue(frontmatter, "cwd"),
    cli: getFrontmatterValue(frontmatter, "cli"),
    body: body || undefined,
    disableModelInvocation:
      getFrontmatterValue(frontmatter, "disable-model-invocation")?.toLowerCase() === "true",
  };
}

function discoverAgentDefinitions(): ListedAgentDefinition[] {
  const agents = new Map<string, ListedAgentDefinition>();
  const dirs: Array<{ path: string; source: AgentSource }> = [
    { path: getBundledAgentsDir(), source: "package" },
    { path: join(getAgentConfigDir(), "agents"), source: "global" },
    { path: join(process.cwd(), ".pi", "agents"), source: "project" },
  ];

  for (const { path: dir, source } of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir).filter((entry) => entry.endsWith(".md"))) {
      const parsed = parseAgentDefinition(
        readFileSync(join(dir, file), "utf8"),
        file.replace(/\.md$/, ""),
      );
      if (!parsed) continue;
      agents.set(parsed.name, { ...parsed, source });
    }
  }

  // When this process is itself a restricted subagent, only expose the agents
  // it is permitted to spawn (PI_SUBAGENT_ALLOWED). Top-level sessions see all.
  const all = [...agents.values()];
  return SUBAGENT_ALLOWLIST ? all.filter((a) => SUBAGENT_ALLOWLIST.has(a.name)) : all;
}

function resolveSubagentPaths(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): { effectiveCwd: string | null; localAgentDir: string | null; effectiveAgentDir: string } {
  const rawCwd = params.cwd ?? agentDefs?.cwd ?? null;
  const cwdIsFromAgent = !params.cwd && agentDefs?.cwd != null;
  const cwdBase = cwdIsFromAgent ? getAgentConfigDir() : process.cwd();
  const effectiveCwd = rawCwd
    ? rawCwd.startsWith("/")
      ? rawCwd
      : join(cwdBase, rawCwd)
    : null;
  const localAgentDir = effectiveCwd ? join(effectiveCwd, ".pi", "agent") : null;
  const effectiveAgentDir =
    localAgentDir && existsSync(localAgentDir) ? localAgentDir : getAgentConfigDir();
  return { effectiveCwd, localAgentDir, effectiveAgentDir };
}

/** Absolute path with symlinks resolved (macOS /tmp → /private/tmp), so one repo has one key. */
function canonicalDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

function getDefaultSessionDirFor(cwd: string, agentDir: string): string {
  const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const sessionDir = join(agentDir, "sessions", safePath);
  if (!existsSync(sessionDir)) {
    mkdirSync(sessionDir, { recursive: true });
  }
  return sessionDir;
}

function resolveEffectiveSessionMode(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): SubagentSessionMode {
  return agentDefs?.sessionMode ?? "standalone";
}

function resolveLaunchBehavior(
  params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): {
  sessionMode: SubagentSessionMode;
  seededSessionMode: "lineage-only" | "fork" | null;
  inheritsConversationContext: boolean;
  taskDelivery: "direct" | "artifact";
} {
  const sessionMode = resolveEffectiveSessionMode(params, agentDefs);
  const inheritsConversationContext = sessionMode === "fork";
  return {
    sessionMode,
    seededSessionMode: sessionMode === "standalone" ? null : sessionMode,
    inheritsConversationContext,
    taskDelivery: inheritsConversationContext ? "direct" : "artifact",
  };
}

/**
 * Decide whether a subagent is interactive (user-driven, long-running).
 *
 * Resolution order:
 *   1. Explicit `interactive` frontmatter field on the agent.
 *   2. Default: the inverse of `auto-exit`. Agents that auto-exit are
 *      autonomous (scout, researcher) and the parent session should be
 *      woken on stall/recovery transitions. Agents that don't auto-exit are
 *      driven by the user in their own pane (e.g. repo) and stall pings are noise.
 */
function resolveEffectiveInteractive(
  _params: Static<typeof SubagentParams>,
  agentDefs: AgentDefaults | null,
): boolean {
  if (agentDefs?.interactive != null) return agentDefs.interactive;
  return !(agentDefs?.autoExit ?? false);
}

function loadAgentDefaults(agentName: string): AgentDefaults | null {
  const configDir = getAgentConfigDir();
  const paths = [
    join(process.cwd(), ".pi", "agents", `${agentName}.md`),
    join(configDir, "agents", `${agentName}.md`),
    join(getBundledAgentsDir(), `${agentName}.md`),
  ];

  for (const p of paths) {
    if (!existsSync(p)) continue;
    const parsed = parseAgentDefinition(readFileSync(p, "utf8"), agentName);
    if (parsed) return parsed;
  }

  return null;
}

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}

/** Compact token count: 850, 3.2k, 45k. */
function formatTokens(n: number): string {
  return n < 1000 ? String(n) : n < 10000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;
}

/**
 * Known context-window sizes by model id substring, used for the context-usage
 * gauge. Unknown models fall back to a window-less "Nk ctx" label.
 */
function contextWindowFor(model: string | null | undefined): number | undefined {
  if (!model) return undefined;
  const m = model.toLowerCase();
  if (m.includes("claude")) return 200_000;
  if (m.includes("gpt-4.1") || m.includes("gpt-4o")) return 128_000;
  if (m.includes("gemini")) return 1_000_000;
  return undefined;
}

/** Context-usage gauge: "18.0%/200k" when window known, else "37k ctx". */
function formatContextUsage(tokens: number, contextWindow: number | undefined): string {
  if (!contextWindow) return `${formatTokens(tokens)} ctx`;
  const pct = (tokens / contextWindow) * 100;
  const maxStr =
    contextWindow >= 1_000_000
      ? `${(contextWindow / 1_000_000).toFixed(1)}M`
      : `${Math.round(contextWindow / 1000)}k`;
  return `${pct.toFixed(1)}%/${maxStr}`;
}

/**
 * Build the dim usage line for a completed subagent, mirroring the format of
 * the in-process subagents extension: "↑in ↓out R… W… $cost · ctx".
 * `theme.fg` is applied by the caller; this returns plain segments joined.
 */
function formatUsageSegments(stats: SessionStats): string[] {
  const segs: string[] = [];
  if (stats.inputTokens) segs.push(`↑${formatTokens(stats.inputTokens)}`);
  if (stats.outputTokens) segs.push(`↓${formatTokens(stats.outputTokens)}`);
  if (stats.cacheReadTokens) segs.push(`R${formatTokens(stats.cacheReadTokens)}`);
  if (stats.cacheWriteTokens) segs.push(`W${formatTokens(stats.cacheWriteTokens)}`);
  if (stats.cost) segs.push(`$${stats.cost.toFixed(3)}`);
  return segs;
}

/** Dim grey for secondary widget text (snippets); state colours come from PALETTE. */
const ICON_DIM = PALETTE.ready.ansi;
const BOLD = "\x1b[1m";
const BOLD_INVERSE = "\x1b[1;7m";

/**
 * Widget-level state: a status kind, refined by the child's `@pi-child-phase`
 * pane option ("asking", "review", "ready" to close, "interrupted", "failed") or a merged worktree.
 */
type WidgetState = StatusSnapshot["kind"] | "working" | "idle" | "asking" | "review" | "ready" | "interrupted" | "failed";
const WIDGET_STATE_ORDER: WidgetState[] = ["active", "running", "working", "asking", "review", "waiting", "idle", "starting", "interrupted", "stalled", "failed", "ready"];
const WIDGET_STATE_NAMES: Partial<Record<WidgetState, string>> = { ready: "ready to close" };
/** Palette colour of each widget state; the child card and tmux border use the same phases. */
const WIDGET_PHASE: Record<WidgetState, StatePhase> = {
  active: "working", running: "working", working: "working", asking: "question", review: "review",
  waiting: "ready", idle: "ready", starting: "ready", interrupted: "interrupted", stalled: "failed", failed: "failed", ready: "done",
};
/** Rows that need the human: listed first when the widget overflows. */
const ATTENTION_STATES = new Set<WidgetState>(["asking", "review", "stalled", "failed"]);
/** Rows that pulse; failed rows stay steady red. */
const PULSE_STATES = new Set<WidgetState>(["asking", "review"]);
const ANIMATED_STATES = new Set<WidgetState>(["active", "running", "working", ...PULSE_STATES]);
const SLOW_WIDGET_TICK_MS = 1000;
/** Spinner frame derived from wall-clock time, so every render and test agrees. */
const spinnerFrame = (now: number) => SPINNER_FRAMES[Math.floor(now / SPINNER_INTERVAL_MS) % SPINNER_FRAMES.length];
const MAX_DETAILED_WIDGET_ROWS = 6;
const DUCK_FRAMES = ["🦆  ", "🦆· ", "🦆··"];
const DUCK_FRAME_MS = 400;
const MAX_WIDGET_ROWS = 12;

function widgetState(snapshot: StatusSnapshot, phase?: string, merged?: boolean): WidgetState {
  // A merged worktree is only closable once the child has stopped working.
  if (phase === "done" || (merged && phase !== "working")) return "ready";
  if (phase === "question") return "asking";
  if (phase === "review") return "review";
  if (phase === "interrupted" || phase === "failed") return phase;
  if (phase === "ready") return "idle";
  // A published `working` phase wins; the activity file only refines it (tool label) or flags a stall.
  if (phase === "working") return snapshot.kind === "active" || snapshot.kind === "running" || snapshot.kind === "stalled" ? snapshot.kind : "working";
  // Older children publish no phase; fall back to the activity file's last event.
  return phase === undefined && snapshot.kind === "waiting" && snapshot.latestEvent === "ask_question" ? "asking" : snapshot.kind;
}

/** Status-column text for a row; phase-driven states override the activity label. */
function widgetRowLabel(state: WidgetState, snapshot: StatusSnapshot, merged?: boolean): string {
  if (state === "ready") return ` ready to close${merged ? " · merged" : ""} `;
  if (state === "review") return " review ";
  if (state === "interrupted" || state === "failed" || state === "working" || state === "idle") return ` ${state} `;
  if (state === "asking") return ` asking${snapshot.waitingDurationText ? ` ${snapshot.waitingDurationText}` : ""} `;
  return formatWidgetRightLabel(snapshot);
}

/** Display order: ready-to-close rows sink below the rest; when overflowing, attention rows lead. */
function sortWidgetRows<T extends { state: WidgetState }>(rows: T[], overflow: boolean): T[] {
  const rank = (state: WidgetState) => state === "ready" ? 2 : overflow && ATTENTION_STATES.has(state) ? 0 : 1;
  return [...rows].sort((a, b) => rank(a.state) - rank(b.state));
}

/** Header/summary text, e.g. "2 active · 1 waiting"; `after` resumes the surrounding colour when counts are painted. */
function formatStateCounts(states: WidgetState[], short?: { now: number }, paintAfter?: string): string {
  return WIDGET_STATE_ORDER
    .map((state) => [state, states.filter((s) => s === state).length] as const)
    .filter(([, n]) => n > 0)
    .map(([state, n]) => {
      const text = short ? `${n}${widgetGlyph(state, short.now)}` : `${n} ${WIDGET_STATE_NAMES[state] ?? state}`;
      return paintAfter === undefined ? text : `${PALETTE[WIDGET_PHASE[state]].ansi}${text}${paintAfter}`;
    })
    .join(short ? " " : " · ");
}

/** Fast tick only while some row animates; slow tick otherwise (and always under reduced motion); none without children. */
function widgetTickMs(states: WidgetState[], still = reducedMotion()): number | null {
  if (states.length === 0) return null;
  return !still && states.some((state) => ANIMATED_STATES.has(state)) ? SPINNER_INTERVAL_MS : SLOW_WIDGET_TICK_MS;
}

/** Paint text in a widget state's colour; attention states alternate with bold-inverse every PULSE_INTERVAL_MS. */
function paintState(state: WidgetState, text: string, now: number, still = reducedMotion()): string {
  const pulse = PULSE_STATES.has(state) && !still && Math.floor(now / PULSE_INTERVAL_MS) % 2 === 1 ? BOLD_INVERSE : "";
  return `${pulse}${PALETTE[WIDGET_PHASE[state]].ansi}${text}${RST}`;
}

/** Map a widget state to a colored single-char icon; animated states derive their frame from `now`. */
function widgetIcon(state: WidgetState, now = Date.now(), still = reducedMotion()): string {
  return paintState(state, widgetGlyph(state, now, still), now, still);
}

/** Plain row glyph; also used for the abbreviated header counts and the legend. */
function widgetGlyph(state: WidgetState, now: number, still = reducedMotion()): string {
  const phase = WIDGET_PHASE[state];
  if (phase === "working" && !still) return spinnerFrame(now);
  // Launching is the one non-phase glyph: grey like idle, but visibly not settled yet.
  return state === "starting" ? "◌" : PALETTE[phase].glyph;
}

/** `/flock` → Legend: every state's glyph, colour and meaning, plus identity and reminder marks. */
function legendLines(): string[] {
  return [
    ...(Object.keys(PALETTE) as StatePhase[]).map((phase) => {
      const glyph = PALETTE[phase].glyph;
      return `${paint(phase, `${glyph} ${phase.padEnd(11)}`)} ${PALETTE[phase].meaning}`;
    }),
    "",
    `${paneBadge("%1")?.ansi ?? ""}${BOLD}◆1 name${RST}  badge colour = which child (identity), not its state`,
    "⏰           a reminder went out: unanswered question or idle order",
    `${paint("working", "wo-7")}         open order id, in the row's state colour`,
  ];
}

/**
 * Wait long enough for a freshly created pane to finish shell startup.
 *
 * Some environments do extra shell-init work before the prompt is ready
 * (for example direnv/devenv), so the delay is configurable for users who hit
 * dropped commands. Keep the historical default at 500ms.
 */
function getShellReadyDelayMs(): number {
  const raw = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 500;
}

function muxUnavailableResult() {
  return {
    content: [
      {
        type: "text" as const,
        text: `Subagents require tmux. ${muxSetupHint()}`,
      },
    ],
    details: { error: "tmux not available" },
  };
}

/**
 * Build the internal artifact directory path for the current session.
 * Used by the subagents extension to stash task files, system prompts, and
 * launch scripts for sub-agents. Path convention:
 *   <sessionDir>/artifacts/<session-id>/
 */
function getArtifactDir(sessionDir: string, sessionId: string): string {
  return join(sessionDir, "artifacts", sessionId);
}

const statusConfig = loadStatusConfig();

function formatWidgetRightLabel(snapshot: StatusSnapshot): string {
  if (snapshot.kind === "starting") return " starting… ";
  if (snapshot.kind === "running") return ` running ${snapshot.elapsedText} `;
  if (snapshot.kind === "active") {
    const label = snapshot.activityLabel ?? snapshot.activeScope;
    const duration = snapshot.activeDurationText ? ` ${snapshot.activeDurationText}` : "";
    return label ? ` active · ${label}${duration} ` : " active ";
  }
  if (snapshot.kind === "waiting") {
    const duration = snapshot.waitingDurationText ? ` ${snapshot.waitingDurationText}` : "";
    const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
    return ` waiting${duration}${detail} `;
  }

  const detail = snapshot.statusLabel ? ` · ${snapshot.statusLabel}` : "";
  const duration = snapshot.snapshotProblemText ? ` ${snapshot.snapshotProblemText}` : "";
  return ` stalled${detail}${duration} `;
}

const PANE_CLOSED = "tmux pane closed";

function resolveResultPresentation(
  result: Pick<
    SubagentResult,
    "exitCode" | "elapsed" | "summary" | "sessionFile" | "sessionId" | "errorMessage"
  >,
  name: string,
): string {
  // Name is the persistent handle: the same name steers a running subagent or
  // resumes a finished one, so follow-ups always reference it.
  const sessionRef = `\n\nFollow up with subagent_message({ name: "${name}", message: "…" })`;

  if (result.errorMessage === PANE_CLOSED) {
    return (
      `Sub-agent "${name}" failed after ${formatElapsed(result.elapsed)} (pane closed before it finished).\n\n` +
      `${result.summary}${sessionRef}`
    );
  }

  if (result.errorMessage) {
    // Auto-retry exhausted or other agent-loop error. The subagent did not
    // produce a usable result — surface the underlying provider/network
    // failure so the orchestrator can decide whether to retry, resume, or
    // change approach instead of silently treating the run as completed.
    return (
      `Sub-agent "${name}" failed after ${formatElapsed(result.elapsed)} ` +
      `(provider/agent error — auto-retry exhausted).\n\n` +
      `Error: ${result.errorMessage}\n\n` +
      `The subagent did not produce a result. You can retry by spawning a new ` +
      `subagent or resume the session with subagent_message.${sessionRef}`
    );
  }

  return result.exitCode !== 0
    ? `Sub-agent "${name}" failed (exit code ${result.exitCode}).\n\n${result.summary}${sessionRef}`
    : `Sub-agent "${name}" completed (${formatElapsed(result.elapsed)}).\n\n${result.summary}${sessionRef}`;
}

/**
 * Result from running a single subagent.
 */
interface SubagentResult {
  name: string;
  task: string;
  summary: string;
  sessionFile?: string;
  /** Canonical session header id, used for follow-ups via subagent_message. */
  sessionId?: string;
  claudeSessionId?: string;
  exitCode: number;
  elapsed: number;
  error?: string;
  /** Provider/agent error message when auto-retry exhausted (overload, rate limit, etc.). */
  errorMessage?: string;
  /** Aggregate usage/model/tool stats parsed from the completed session file. */
  stats?: SessionStats;
}

/**
 * State for a launched (but not yet completed) subagent.
 */
interface RunningSubagent {
  id: string;
  name: string;
  task: string;
  agent?: string;
  surface: string;
  startTime: number;
  sessionFile: string;
  launchScriptFile?: string;
  activityFile?: string;
  activity?: SubagentActivityState;
  activityRead?: {
    ok: boolean;
    reason?: "missing" | "invalid" | "wrong-id";
    error?: string;
  };
  abortController?: AbortController;
  cli?: string;
  sentinelFile?: string;
  statusState: SubagentStatusState;
  /**
   * When true, status transitions (stalled/recovered) do not wake the parent
   * session via a steer message. The widget still updates locally. Used for
   * long-running agents where the user drives the conversation in the
   * subagent's pane (e.g. planner).
   */
  interactive: boolean;
  /**
   * Non-auto-exit pi child (e.g. the `repo` agent). Reports each
   * orchestrator-initiated turn via `.reports/` and keeps its pane open — even
   * across orchestrator exit/reload. Only the human closes it.
   */
  persistent?: boolean;
  /** Resolved working directory the child runs in. */
  cwd?: string;
  sourceCwd?: string;
  intent?: string;
  /** Worktree branch is merged into the source checkout (best-effort, refreshed every 10s). */
  merged?: boolean;
  mergedCheckedAt?: number;
  /** Spawner artifact dir whose name registry holds this child's v2 id counters. */
  registryDir?: string;
  /** Protocol v2 orders by id; loaded lazily from `${sessionFile}.orders.json`. */
  orders?: Map<string, OrderState>;
  /** In-memory id counters, used only when the child has no registry entry. */
  idSeq?: { order: number; message: number };
  /** P-9 reminder clocks per (condition, id). */
  reminders?: ReminderClocks;
  /** P-6 questions delivered to the orchestrator and not answered yet, by id. */
  questions?: Map<string, { re?: string; audience?: string; question?: string; options?: AskOption[]; multiSelect?: boolean }>;
  /** Latest terminal report, for the dashboard. */
  lastReport?: { re?: string; status: ReportStatus; chip: string; text: string };
  /** Current git branch of `cwd` (best-effort, refreshed every 10s). */
  branch?: string;
  branchCheckedAt?: number;
}

type OrderState = "queued" | "accepted" | "reported" | "cancelled";
const ORDER_STATES = new Set<string>(["queued", "accepted", "reported", "cancelled"]);

/** Orders of a child, restored from `${sessionFile}.orders.json` (written by the parent) on first use. */
function childOrders(running: Pick<RunningSubagent, "sessionFile" | "orders">): Map<string, OrderState> {
  if (running.orders) return running.orders;
  running.orders = new Map();
  try {
    const saved = JSON.parse(readFileSync(`${running.sessionFile}.orders.json`, "utf8"));
    for (const [id, state] of Object.entries(saved ?? {})) {
      if (ORDER_STATES.has(state as string)) running.orders.set(id, state as OrderState);
    }
  } catch {}
  return running.orders;
}

function setOrderState(running: Pick<RunningSubagent, "sessionFile" | "orders">, id: string, state: OrderState): void {
  const orders = childOrders(running);
  // A terminal state never goes back to open (late or duplicate ack).
  const current = orders.get(id);
  if ((current === "reported" || current === "cancelled") && (state === "queued" || state === "accepted")) return;
  orders.set(id, state);
  try {
    writeFileSync(`${running.sessionFile}.orders.json`, JSON.stringify(Object.fromEntries(orders)));
  } catch {} // Tracking only: delivery never depends on it.
}

/** Open orders of a child: the accepted ones (oldest first) and the queued ones. */
function openOrders(running: Pick<RunningSubagent, "sessionFile" | "orders">): { accepted: string[]; queued: string[] } {
  const entries = [...childOrders(running)];
  return {
    accepted: entries.filter(([, state]) => state === "accepted").map(([id]) => id),
    queued: entries.filter(([, state]) => state === "queued").map(([id]) => id),
  };
}

/** Compact widget label: `wo-7`, `wo-7 +2 queued`, or `+1 queued`. */
function openOrdersLabel(running: Pick<RunningSubagent, "sessionFile" | "orders">): string {
  const { accepted, queued } = openOrders(running);
  return [accepted.at(-1), queued.length ? `+${queued.length} queued` : ""].filter(Boolean).join(" ");
}

/** Next `wo-N` / `m-N` id for a child: from its registry entry, else an in-memory counter. */
function nextMessageId(running: Pick<RunningSubagent, "name" | "registryDir" | "idSeq">, kind: MessageKind): string {
  const counter = kind === "order" ? "order" : "message";
  const persisted = running.registryDir ? allocateMessageId(running.registryDir, running.name, counter) : null;
  if (persisted) return persisted;
  running.idSeq ??= { order: 0, message: 0 };
  return `${counter === "order" ? "wo" : "m"}-${++running.idSeq[counter]}`;
}

/** All currently running subagents, keyed by id. */
const runningSubagents = new Map<string, RunningSubagent>();

// When this extension is loaded inside a subagent that itself spawns children
// (e.g. a worker delegating to scout/researcher), `subagent-done.ts` runs in the
// same process and needs to know whether this session still has children in
// flight — so it can suppress auto-exit and keep the session open until they all
// report back. Expose a live count through a process-global symbol that both
// modules share. (subagent-done.ts reads it; if absent it assumes zero.)
const RUNNING_CHILDREN_COUNT_KEY = Symbol.for("pi-subagents/running-children-count");
(globalThis as any)[RUNNING_CHILDREN_COUNT_KEY] = () => runningSubagents.size;

// ── Widget management ──

/** Latest ExtensionContext from session_start, used for widget updates. */
let latestCtx: ExtensionContext | null = null;
/** Latest ExtensionAPI, used to deliver ask_question notifications from the watcher. */
let latestPi: ExtensionAPI | null = null;

/** Timer for the next widget tick (fast while animating, slow otherwise). */
let widgetInterval: ReturnType<typeof setTimeout> | null = null;
/** TUI handle from the widget factory, for cheap animation-only re-renders. */
let widgetTui: { requestRender(): void } | null = null;
let lastWidgetUpdate = 0;

/** Interval timer for status transition checks. */
let statusInterval: ReturnType<typeof setInterval> | null = null;

function formatElapsedMMSS(startTime: number): string {
  const seconds = Math.floor((Date.now() - startTime) / 1000);
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const RST = "\x1b[0m";

/**
 * Build a bordered content line: │left          right│
 * Left content is truncated if needed, right is preserved, padded to fill width.
 */
function borderLine(left: string, right: string, width: number): string {
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}│${RST}`;

  // width = total visible chars for the whole line including │ and │
  const contentWidth = Math.max(0, width - 2); // space inside the two │ chars
  const rightVis = visibleWidth(right);

  // If the status chunk alone is too wide, prefer preserving it in compact form
  // rather than overflowing the terminal.
  if (rightVis >= contentWidth) {
    const truncRight = truncateToWidth(right, contentWidth);
    const rightPad = Math.max(0, contentWidth - visibleWidth(truncRight));
    return `${ACCENT}│${RST}${truncRight}${" ".repeat(rightPad)}${ACCENT}│${RST}`;
  }

  const maxLeft = Math.max(0, contentWidth - rightVis);
  const truncLeft = truncateToWidth(left, maxLeft);
  const leftVis = visibleWidth(truncLeft);
  const pad = Math.max(0, contentWidth - leftVis - rightVis);
  return `${ACCENT}│${RST}${truncLeft}${" ".repeat(pad)}${right}${ACCENT}│${RST}`;
}

// ── Flock panel (lead) ──

/** Widget key of the lead's single flock surface. */
const FLOCK_PANEL = "flock-panel";
const PANEL_HINT = "/flock to open the dashboard";
/** Narrowest snippet worth showing inline after a row's identity. */
const MIN_INLINE_SNIPPET = 16;
/** What the panel and dashboard need beyond the children: goal, recap (dashboard only) and the two switches. */
type PanelState = { goal?: Goal; recap?: string; flockOn: boolean; autoApprove: boolean };
const GOAL_PHASE: Record<Goal["status"], StatePhase> = { active: "working", paused: "interrupted", complete: "done" };

/** `●` green when on, `○` dim when off. */
const switchDot = (on: boolean) => (on ? paint("done", "●") : paint("ready", "○"));
const panelSwitches = (panel: PanelState) => `mode ${switchDot(panel.flockOn)} auto ${switchDot(panel.autoApprove)}`;

/** The duck waddles while a child works; still otherwise and under reduced motion. */
function panelDuck(states: WidgetState[], now: number, still = reducedMotion()): string {
  const working = !still && states.some((state) => WIDGET_PHASE[state] === "working");
  return working ? DUCK_FRAMES[Math.floor(now / DUCK_FRAME_MS) % DUCK_FRAMES.length] : "🦆";
}

/** Header title: duck + FLOCK, the goal badge and the state counts (glyph counts when `short`). */
function panelTitle(states: WidgetState[], now: number, panel: PanelState, opts: { short?: boolean; badge?: boolean; name?: boolean } = {}): string {
  const counts = states.length ? formatStateCounts(states, opts.short ? { now } : undefined, RST) : "no children";
  const badge = panel.goal && opts.badge !== false ? paint(GOAL_PHASE[panel.goal.status], goalBadges[panel.goal.status].label) : "";
  return [opts.name !== false ? `${BOLD}${panelDuck(states, now)} FLOCK${RST}` : "", badge, counts].filter(Boolean).join(" · ");
}

/** A top or bottom border with text on the left and, if it fits, on the right: ╭ left ──── right ╮ */
function panelBorder(left: string, right: string, width: number, corners: "╭╮" | "╰╯"): string {
  const [open, close] = corners;
  if (width <= 0) return "";
  if (width === 1) return `${ACCENT}${open}${RST}`;
  const inner = width - 2;
  const r = right && visibleWidth(right) + 2 <= inner ? ` ${right} ` : "";
  const room = inner - visibleWidth(r);
  const l = left && room >= 3 ? truncateToWidth(` ${left} `, room, "…") : "";
  const fill = "─".repeat(Math.max(0, room - visibleWidth(l)));
  return `${ACCENT}${open}${RST}${l}${ACCENT}${fill}${RST}${r}${ACCENT}${close}${RST}`;
}

/** Top border; when the title doesn't fit, drop the name, then abbreviate counts to glyphs, then drop the goal badge, then truncate. */
function panelHeader(states: WidgetState[], width: number, now: number, panel: PanelState): string {
  const right = panelSwitches(panel);
  const fits = (left: string) => visibleWidth(left) + visibleWidth(right) + 4 <= width - 2;
  const titles = [{}, { name: false }, { short: true }, { short: true, badge: false }, { short: true, badge: false, name: false }]
    .map((opts) => panelTitle(states, now, panel, opts));
  return panelBorder(titles.find(fits) ?? titles.at(-1)!, right, width, "╭╮");
}

/** Bold badge-coloured `◆5 api`; the same identity in every surface. */
function childIdentity(agent: Pick<RunningSubagent, "surface" | "name">): string {
  const badge = paneBadge(agent.surface);
  return `${BOLD}${badge ? `${badge.ansi}${badge.label} ` : ""}${agent.name}${RST}`;
}

/** Unanswered question ids, with `→ YOU` when any of them is for the user. */
function questionTag(agent: Pick<RunningSubagent, "questions">): string {
  const questions = [...(agent.questions ?? [])];
  if (!questions.length) return "";
  return `${questions.map(([id]) => id).join(" ")}${questions.some(([, q]) => q.audience === "user") ? " → YOU" : ""}`;
}

/** Status text of a child: the state, its running tool or wait time, and open question ids. */
function childStatusLabel(agent: RunningSubagent, state: WidgetState, snapshot: StatusSnapshot, now: number): string {
  // A running tool shows its own elapsed time rather than the whole active phase.
  const toolSince = snapshot.kind === "active" && agent.activity?.toolActive ? agent.activity.toolStartedAt : undefined;
  const label = statusConfig.enabled || state === "ready" || state === "review" || state === "asking"
    ? widgetRowLabel(state, toolSince ? { ...snapshot, activeDurationText: formatElapsedDuration(now - toolSince) } : snapshot, agent.merged)
    : agent.cli === "claude"
      ? " running… "
      : " starting… ";
  const questions = state === "asking" ? questionTag(agent) : "";
  return questions ? `${label.trimEnd()} · ${questions} ` : label;
}

/** The next step a row state asks of the user. */
const ROW_ATTENTION: Partial<Record<WidgetState, Attention>> = { asking: "question", review: "review", ready: "done" };

const rowQuestions = (agent: Pick<RunningSubagent, "questions">) => [...(agent.questions ?? [])].map(([id, q]) => ({ id, ...q }));
/** Child text on one line, with control sequences removed so it can't break the panel. */
const oneLine = (text: string) => stripVTControlCharacters(text).replace(/[\s\x00-\x1f\x7f-\x9f]+/g, " ").trim();

/** Second row line: what the child wants and where the user acts on it. */
function rowGuide(agent: RunningSubagent, state: WidgetState, width: number): string | undefined {
  if (state === "review") return paint("review", `   ↳ reported${agent.lastReport?.re ? ` on ${agent.lastReport.re}` : ""} · /flock → Enter to review its pane `);
  const q = state === "asking" ? firstQuestion(rowQuestions(agent)) : undefined;
  if (!q) return;
  const head = `   ↳ ${q.audience === "user" ? "asks YOU" : "asks the lead"}`;
  const tail = q.audience === "user" ? " · /flock → a to answer" : "";
  // Cut the question, not the instruction after it.
  const room = Math.max(8, width - 2 - visibleWidth(head) - visibleWidth(tail) - 5);
  const text = q.question ? `: "${truncateToWidth(oneLine(q.question), room, "…")}"` : "";
  return paint("question", `${head}${text}${tail} `);
}

/** Bottom hint: the single most urgent next step, bold in its state colour, else the generic hint. */
function panelHint(rows: Array<{ agent: RunningSubagent; state: WidgetState }>): string {
  const urgent = mostUrgent(rows.map((row) => ({ ...row, attention: ROW_ATTENTION[row.state], questions: rowQuestions(row.agent) })));
  if (!urgent?.attention) return `${ICON_DIM}${PANEL_HINT}${RST}`;
  const { name, lastReport } = urgent.agent;
  const text = {
    question: `${name} needs your answer · /flock then a`,
    review: `${name} reported${lastReport?.re ? ` on ${lastReport.re}` : ""} · /flock then Enter`,
    done: `${name} is ready to close · /flock then c`,
  }[urgent.attention];
  return `${BOLD}${PALETTE[urgent.attention].ansi}${PALETTE[urgent.attention].glyph} ${text}${RST}`;
}

function childRows(agents: RunningSubagent[], phases: Map<string, string>, now: number) {
  return agents.map((agent) => {
    const snapshot = classifyStatus(agent.statusState, now);
    return { agent, snapshot, state: widgetState(snapshot, phases.get(agent.surface), agent.merged) };
  });
}

/** The lead's one flock surface: header with counts and switches, goal line, one row per child, dim hint. */
function renderFlockPanelLines(agents: RunningSubagent[], width: number, phases = childPhases, panel: PanelState = { flockOn: true, autoApprove: false }): string[] {
  if (width <= 0) return [];
  if (!panel.flockOn) return [truncateToWidth(`${ICON_DIM}🦆 flock off · /flock${RST}`, width, "…")];
  const now = Date.now();
  if (!agents.length && !panel.goal) {
    return [truncateToWidth(`${BOLD}🦆 FLOCK${RST} · no children · ${panelSwitches(panel)} · ${ICON_DIM}/flock${RST}`, width, "…")];
  }
  const rows = childRows(agents, phases, now);
  const lines: string[] = [panelHeader(rows.map((row) => row.state), width, now, panel)];
  if (panel.goal) {
    // Goal criteria carry no accepted state yet, so the line counts them.
    const checks = `${ICON_DIM} · checks ${panel.goal.criteria.length}${RST} `;
    const objective = ` ◎ ${panel.goal.objective.replace(/\s+/g, " ")}`;
    lines.push(borderLine(truncateToWidth(objective, Math.max(0, width - 2 - visibleWidth(checks)), "…") + checks, "", width));
  }

  // Many children: one line each, attention rows first, the rest summarised.
  const overflow = rows.length > MAX_WIDGET_ROWS;
  const ordered = sortWidgetRows(rows, overflow);
  const shown = overflow ? ordered.slice(0, MAX_WIDGET_ROWS - 1) : ordered;
  const hidden = overflow ? ordered.slice(MAX_WIDGET_ROWS - 1) : [];
  const detailed = rows.length <= MAX_DETAILED_WIDGET_ROWS;

  for (const { agent, snapshot, state } of shown) {
    const elapsed = formatElapsedMMSS(agent.startTime);
    const location = agent.agent === "repo" ? [agent.intent, agent.cwd && displayPath(agent.cwd)].filter(Boolean).join(" · ") || agent.agent : agent.agent;
    const agentTag = location ? ` (${location})` : "";
    const orders = openOrdersLabel(agent);
    const reminded = hasActiveReminder(agent.reminders) ? " ⏰" : "";
    const left = ` ${widgetIcon(state, now)} ${elapsed}  ${childIdentity(agent)}${reminded}${orders ? ` ${paint(WIDGET_PHASE[state], orders)}` : ""}${agentTag} `;
    const label = childStatusLabel(agent, state, snapshot, now);
    const right = paintState(state, state === "ready" ? `${label.trimEnd()} · /flock → c to close ` : label, now);

    // A question always gets its guide line; a report's only while rows have room for two lines.
    const guide = state === "asking" || detailed ? rowGuide(agent, state, width) : undefined;
    if (guide) {
      lines.push(borderLine(left, right, width), borderLine(guide, "", width));
      continue;
    }

    // Latest assistant text, unless a tool is running (the tool label says more): inline when it fits, else its own line.
    const text = detailed && !agent.activity?.toolActive ? agent.activity?.lastText : undefined;
    const snippet = text ? `${ICON_DIM}${text}${RST}` : "";
    if (snippet && width - 2 - visibleWidth(left) - visibleWidth(right) >= MIN_INLINE_SNIPPET) {
      lines.push(borderLine(`${left}${ICON_DIM}↳ ${text}${RST} `, right, width));
    } else if (detailed && visibleWidth(left) + visibleWidth(right) > width - 2) {
      lines.push(borderLine(left, "", width), borderLine(`   ↳${right}${snippet ? `${snippet} ` : ""}`, "", width));
    } else {
      lines.push(borderLine(left, right, width));
      if (snippet) lines.push(borderLine(`   ↳ ${snippet} `, "", width));
    }
  }
  if (hidden.length) {
    lines.push(borderLine(` … +${hidden.length} more · ${formatStateCounts(hidden.map((row) => row.state))} `, "", width));
  }

  lines.push(panelBorder(panelHint(ordered), "", width, "╰╯"));
  return lines;
}

/** Dashboard data: the same rows, colours and labels as the panel, plus each child's details. */
function dashboardView(agents = [...runningSubagents.values()], panel = panelState, phases = childPhases): DashboardView {
  const now = Date.now();
  const rows = sortWidgetRows(childRows(agents, phases, now), false);
  return {
    title: panelTitle(rows.map((row) => row.state), now, panel),
    goal: panel.goal,
    recap: panel.recap,
    flockOn: panel.flockOn,
    autoApprove: panel.autoApprove,
    children: rows.map(({ agent, snapshot, state }) => {
      const { accepted, queued } = openOrders(agent);
      const report = agent.lastReport;
      const badge = report && (REPORT_BADGES[report.status] ?? REPORT_BADGES.unknown);
      return {
        name: agent.name,
        glyph: widgetIcon(state, now),
        identity: childIdentity(agent),
        status: paintState(state, childStatusLabel(agent, state, snapshot, now).trim(), now),
        cwd: agent.cwd,
        branch: agent.branch,
        intent: agent.intent,
        agent: agent.agent,
        order: accepted.at(-1),
        queued,
        snippet: agent.activity?.lastText,
        report: report && badge ? { re: report.re, chip: paint(badge.phase, `${badge.glyph} ${report.chip}`), text: report.text } : undefined,
        questions: rowQuestions(agent),
        reminded: hasActiveReminder(agent.reminders),
        attention: ROW_ATTENTION[state],
      };
    }),
  };
}

/** Panel state cached once per slow tick and on goal or mode changes; frames in between only re-render. */
let panelState: PanelState = { flockOn: false, autoApprove: false };
let panelStateAt = 0;
let readPanelState: () => PanelState = () => panelState;

function updateWidget() {
  if (!latestCtx?.hasUI) return;

  if (runningSubagents.size === 0 && widgetInterval) {
    clearInterval(widgetInterval);
    widgetInterval = null;
    (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
  }
  // A child keeps its own card; it shows the panel only while it runs children of its own.
  if (process.env.PI_SUBAGENT_SESSION && runningSubagents.size === 0) {
    latestCtx.ui.setWidget(FLOCK_PANEL, undefined);
    widgetTui = null;
    return;
  }

  const panel = (panelState = readPanelState());
  panelStateAt = Date.now();
  latestCtx.ui.setWidget(FLOCK_PANEL, (tui) => {
    widgetTui = tui;
    return {
      invalidate() {},
      render(width: number) {
        return renderFlockPanelLines([...runningSubagents.values()], width, childPhases, panel);
      },
    };
  }, { placement: "aboveEditor" });
}

/**
 * Build the positional prompt args for a Pi CLI subagent launch.
 *
 * In artifact-backed launches (lineage-only, standalone), Pi's buildInitialMessage()
 * concatenates @file content with messages[0] into one initial prompt. That breaks
 * /skill: expansion because the message no longer starts with "/skill:". Only
 * messages[1..] are sent as separate follow-up prompts where /skill: is recognized.
 *
 * When there are skill prompts AND artifact-backed delivery, we prepend an empty
 * first positional message so that /skill: args land in messages[1..] and arrive
 * as standalone prompts in the child session.
 */
const SUBAGENT_CONTROL_TOOLS = ["ask_question"] as const;

/**
 * Build the child --tools allowlist.
 *
 * Pi 0.70+ applies --tools to built-in, extension, and custom tools. If a
 * subagent definition restricts tools to e.g. "read,bash,write", the child
 * control tools from subagent-done.ts would otherwise be hidden, leaving a
 * manually resumed or user-touched subagent unable to call ask_question.
 */
function buildSubagentToolAllowlist(
  effectiveTools?: string,
  opts?: { grantSpawning?: boolean },
): string | null {
  const requested = (effectiveTools ?? "")
    .split(",")
    .map((tool) => tool.trim())
    .filter(Boolean);

  const grantSpawning = opts?.grantSpawning ?? false;

  // No explicit tool restriction and no spawning grant → don't pass --tools at
  // all (the child keeps its default toolset).
  if (requested.length === 0 && !grantSpawning) return null;

  const allow = new Set(requested);
  if (grantSpawning) {
    for (const tool of SPAWNING_TOOLS) allow.add(tool);
  }
  for (const tool of SUBAGENT_CONTROL_TOOLS) {
    allow.add(tool);
  }

  return [...allow].join(",");
}

/**
 * Apply a loadout snapshot's sandbox to a pi command's `parts` array: model,
 * identity (system prompt), and the default-deny tool/extension restriction
 * (`--no-extensions` + `--tools` + one `-e` per tool-backing extension).
 *
 * This is the single source of truth for reconstructing a subagent's sandbox,
 * used both by the initial `launchSubagent` and by the `subagent_message`
 * resume path so the two can never drift. Env vars (PI_SUBAGENT_AGENT /
 * PI_SUBAGENT_ALLOWED / PI_CODING_AGENT_DIR) and cwd are the caller's
 * responsibility since they differ slightly between launch and resume.
 */
function applySandboxToParts(
  parts: string[],
  loadout: SubagentLoadout,
  opts: { artifactDir: string; name: string },
): void {
  if (loadout.model) {
    const model = loadout.thinking ? `${loadout.model}:${loadout.thinking}` : loadout.model;
    parts.push("--model", shellEscape(model));
  }

  if (loadout.identity) {
    const flag = loadout.systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt";
    const spTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const spSafeName = opts.name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
    const spPath = join(opts.artifactDir, `context/${spSafeName || "subagent"}-sysprompt-${spTimestamp}.md`);
    mkdirSync(dirname(spPath), { recursive: true });
    writeFileSync(spPath, loadout.identity, "utf8");
    parts.push(flag, shellEscape(spPath));
  }

  // Default-deny: disable global extension discovery and re-enable only the
  // extensions backing the whitelisted tools. A null allowlist means the spawn
  // was intentionally unrestricted (e.g. a fork clone) and is replayed as-is.
  if (loadout.toolAllowlist) {
    parts.push("--no-extensions");
    parts.push("--tools", shellEscape(loadout.toolAllowlist));

    const extPaths = new Set<string>();
    for (const tool of loadout.toolAllowlist.split(",")) {
      const extPath = getToolExtensionPath(tool);
      if (extPath && existsSync(extPath)) extPaths.add(extPath);
    }
    for (const extPath of extPaths) {
      parts.push("-e", shellEscape(extPath));
    }
  }
}

function buildPiPromptArgs(params: {
  effectiveSkills?: string;
  taskDelivery: "direct" | "artifact";
  taskArg: string;
}): string[] {
  const skillPrompts = (params.effectiveSkills ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((skill) => `/skill:${skill}`);

  const needsSeparator = params.taskDelivery === "artifact" && skillPrompts.length > 0;

  return [
    ...(needsSeparator ? [""] : []),
    ...skillPrompts,
    params.taskArg,
  ];
}

function activityLabel(activity: SubagentActivityState): string | undefined {
  if (activity.phase !== "active") return undefined;
  if (activity.activeScope === "tool") return activity.toolName ?? "tool";
  if (activity.activeScope === "provider") return "provider";
  if (activity.activeScope === "streaming") return "streaming";
  return activity.activeScope;
}

function observeRunningSubagent(running: RunningSubagent, observedAt = Date.now()) {
  if (running.cli === "claude") return;

  const activityFile = running.activityFile;
  const read: ActivityReadResult = activityFile
    ? readSubagentActivityFile(activityFile, running.id)
    : { ok: false, reason: "missing" };

  running.activityRead = read.ok
    ? { ok: true }
    : { ok: false, reason: read.reason, error: read.error };

  if (read.ok) {
    running.activity = read.activity;
    running.statusState = observeStatus(running.statusState, {
      snapshot: "present",
      updatedAt: read.activity.updatedAt,
      sequence: read.activity.sequence,
      phase: read.activity.phase,
      active: read.activity.phase === "active",
      activeScope: read.activity.activeScope,
      activeSince: read.activity.activeSince,
      waitingSince: read.activity.waitingSince,
      latestEvent: read.activity.latestEvent,
      activityLabel: activityLabel(read.activity),
    }, observedAt);
    return;
  }

  running.statusState = observeStatus(running.statusState, {
    snapshot: read.reason,
    snapshotError: read.error,
  }, observedAt);
}

/**
 * Names claimed by spawns that are mid-launch but not yet registered in
 * `runningSubagents`. Parallel `subagent` tool calls run their synchronous
 * prefix (name defaulting) before any of them finishes `launchSubagent` and
 * registers, so without this they'd all see an empty map and pick the same
 * name. Reserved synchronously when a default name is chosen and released once
 * the subagent registers (or its launch fails).
 */
const reservedNames = new Set<string>();
const launchingDirectories = new Set<string>();
const launchingIntents = new Set<string>();

/**
 * Return `base`, or `base-2`, `base-3`, … so the result is unique within this
 * spawner session. Considers (a) currently-running subagents, (b) names
 * reserved by parallel in-flight spawns, and (c) every name already recorded in
 * the spawner's persistent registry — so a defaulted name never collides with a
 * finished subagent either. This lets `subagent_message({ name })` address any
 * subagent of this session unambiguously, running or finished.
 *
 * `registryNames` is the set of names already taken in the registry (empty when
 * there is no session file / artifact dir yet).
 */
function uniqueRunningName(base: string, registryNames?: Set<string>): string {
  const taken = new Set(Array.from(runningSubagents.values()).map((r) => r.name));
  for (const reserved of reservedNames) taken.add(reserved);
  if (registryNames) for (const n of registryNames) taken.add(n);
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n++;
  return `${base}-${n}`;
}

function resolveRunningByName(name: string):
  | { running: RunningSubagent }
  | { error: string } {
  const requestedName = name.trim();
  if (!requestedName) {
    return { error: "Provide the exact display name of a running subagent." };
  }

  const matches = Array.from(runningSubagents.values()).filter((running) => running.name === requestedName);
  if (matches.length === 1) return { running: matches[0] };
  if (matches.length === 0) {
    const names = Array.from(runningSubagents.values()).map((r) => r.name);
    const hint = names.length
      ? ` Currently running: ${[...new Set(names)].join(", ")}.`
      : " No subagents are currently running.";
    return { error: `No running subagent named "${requestedName}".${hint}` };
  }

  const candidates = matches.map((running) => `${running.name} [${running.id}]`).join(", ");
  return { error: `Ambiguous subagent name "${requestedName}". Matches: ${candidates}` };
}

/**
 * Deliver a follow-up message to a running subagent. Pi children get it via
 * their `${sessionFile}.inbox` (submitted by subagent-done.ts as a follow-up
 * turn) so it survives whatever the pane UI is doing — open selectors, half
 * typed input, scrolled views. Claude CLI children (no inbox) and callers that
 * inject `send` fall back to typing into the pane, newlines collapsed because
 * each newline submits a turn in the child's TUI editor.
 */
function steerSubagent(
  running: RunningSubagent,
  message: string,
  send?: (surface: string, command: string) => void,
  envelope: { id: string; kind: MessageKind; re?: string } = { id: "", kind: "order" },
): { ok: true } | { error: string } {
  const text = message.trim();
  try {
    if (send || running.cli === "claude") {
      (send ?? sendCommand)(running.surface, text.replace(/\s*\n\s*/g, " "));
    } else {
      const { id, kind, re } = envelope;
      appendFileSync(`${running.sessionFile}.inbox`, JSON.stringify({ v: 2, ...(id ? { id } : {}), kind, ...(re ? { re } : {}), text }) + "\n");
    }
    return { ok: true };
  } catch (error: any) {
    return {
      error:
        `Failed to deliver message to subagent "${running.name}": ` +
        `${error?.message ?? String(error)}`,
    };
  }
}

/** Validate `kind`/`re` of a subagent_message call; an error text, or undefined when valid. */
function messageKindError(kind: string, re: string | undefined, message: string): string | undefined {
  if (!(MESSAGE_KINDS as readonly string[]).includes(kind)) return `Unknown kind "${kind}". Use one of: ${MESSAGE_KINDS.join(", ")}.`;
  if (kind === "cancel" && !re) return "`re` is required for kind cancel: the id of the order to cancel (e.g. wo-7).";
  if (kind !== "cancel" && !message) return "`message` is required to steer a running subagent.";
  return undefined;
}

/** Tool result text for a queued message; states its id so the orchestrator can match the report. */
function queuedMessageText(name: string, id: string, kind: MessageKind, re?: string): string {
  switch (kind) {
    case "info": return `Info ${id} queued for "${name}". The child sees it on its next turn; no turn, no report.`;
    case "answer": return `Answer ${id}${re ? ` re ${re}` : ""} queued for "${name}". It continues the child's current order; no new report.`;
    case "cancel": return `Cancel ${id} for ${re} queued for "${name}". Expect one report on ${re}: status cancelled, or unknown-order if it is not open.`;
    default: return `Order ${id} queued for "${name}". It starts after the child's current order; expect exactly one report on ${id}.`;
  }
}

function handleSubagentSteer(
  params: { name?: string; message?: string; kind?: string; re?: string },
  send?: (surface: string, command: string) => void,
) {
  const message = params.message?.trim() ?? "";
  const kind = (params.kind ?? "order") as MessageKind;
  const re = params.re?.trim() || undefined;
  const invalid = messageKindError(kind, re, message);
  if (invalid) return { content: [{ type: "text" as const, text: invalid }], details: { error: invalid } };

  const resolved = resolveRunningByName(params.name ?? "");
  if ("error" in resolved) {
    return {
      content: [{ type: "text" as const, text: resolved.error }],
      details: { error: resolved.error },
    };
  }

  const running = resolved.running;
  const now = Date.now();
  observeRunningSubagent(running, now);

  const messageId = nextMessageId(running, kind);
  const steer = steerSubagent(running, message, send, { id: messageId, kind, re });
  if ("error" in steer) {
    return {
      content: [{ type: "text" as const, text: steer.error }],
      details: { error: steer.error, id: running.id, name: running.name },
    };
  }
  if (kind === "order") setOrderState(running, messageId, "queued");
  // Mirrors the child: an answer `re q-N` settles that question; any other answer, order or cancel settles all.
  if (kind !== "info") {
    if (kind === "answer" && re && running.questions?.has(re)) running.questions.delete(re);
    else running.questions?.clear();
  }

  running.statusState = forceStatusAfterInterrupt(running.statusState, now);
  updateWidget();

  return {
    content: [{ type: "text" as const, text: queuedMessageText(running.name, messageId, kind, re) }],
    details: { id: running.id, name: running.name, status: "steered", messageId, kind, ...(re ? { re } : {}) },
  };
}

/**
 * The user messages a child from the `/flock` dashboard: the exact subagent_message
 * path (ids, envelope, orders.json, inbox, question tracking), then a display-only
 * note so the lead's model sees it on its next turn.
 */
function sendUserMessage(params: { name: string; kind: MessageKind; message: string; re?: string }, send?: (surface: string, command: string) => void) {
  const result = handleSubagentSteer(params, send);
  const details = result.details as { error?: string; name?: string; messageId?: string };
  if (details.error) return result;
  const firstLine = params.message.trim().split("\n")[0];
  latestPi?.sendMessage({
    customType: "flock_user_message",
    content: `You sent ${params.kind} ${details.messageId}${params.re ? ` re ${params.re}` : ""} to "${details.name}"${firstLine ? `: ${firstLine}` : ""}`,
    display: true,
    details: { name: details.name, kind: params.kind, id: details.messageId, ...(params.re ? { re: params.re } : {}) },
  }, { triggerTurn: false });
  return result;
}

/** U-5: user-audience questions open a dialog in the lead, one at a time; answers take the dashboard path. */
const askDialogs = createAskDialogQueue({
  ui: () => (latestCtx?.hasUI ? (latestCtx.ui as unknown as DialogUI) : undefined),
  isPending: (q) => [...runningSubagents.values()].some((r) => r.name === q.name && !!r.questions?.has(q.id)),
  answer: (q, text) => {
    const result = sendUserMessage({ name: q.name, kind: "answer", message: text, re: q.id });
    const error = (result.details as { error?: string }).error;
    if (error) latestCtx?.ui.notify(`Answer to ${q.id} not sent: ${error}`, "error");
  },
});

/** Dialog instead of a lead-model steer: on unless `PI_FLOCK_ASK_DIALOG=0`, and only with a UI. */
const askDialogOn = () => askDialogEnabled() && !!latestCtx?.hasUI;

function openAskDialog(running: RunningSubagent, id: string): Promise<void> | undefined {
  const q = running.questions?.get(id);
  if (!q) return;
  return askDialogs.enqueue({ name: running.name, id, re: q.re, question: q.question ?? "", options: q.options, multiSelect: q.multiSelect });
}

/**
 * Spawn into a cwd/intent already held by a running child: reuse it only when
 * the caller named it or gave no name; a different name is an error so the
 * work order never lands in a child the caller did not ask for.
 */
function handleOccupiedSpawn(
  params: { name?: string; task: string },
  existing: { name: string },
  cwd: string,
  send?: (surface: string, command: string) => void,
) {
  const requested = params.name?.trim();
  if (requested && requested !== existing.name) {
    const err =
      `Directory ${cwd} already has running child "${existing.name}". Send the order to it with ` +
      `subagent_message({ name: "${existing.name}" }), or spawn with a distinct intent (new worktree) or worktree: true.`;
    return { content: [{ type: "text" as const, text: err }], details: { error: "occupied", existing: existing.name } };
  }
  const result = handleSubagentSteer({ name: existing.name, message: params.task }, send);
  if ("error" in result.details) return result;
  return {
    content: [{ type: "text" as const, text: `Reused running child "${existing.name}" in ${cwd}; no new pane. ${result.content[0].text}` }],
    details: { ...result.details, status: "steered" as const, reused: true },
  };
}

/** Reopening closed child `name` in `cwd` must not steer a different running child there. */
function occupiedReopenError(name: string, cwd: string) {
  const existing = [...runningSubagents.values()].find((r) => r.persistent && r.cwd && canonicalDir(r.cwd) === cwd);
  if (!existing) return undefined;
  const err = `Cannot reopen "${name}": ${cwd} is in use by running child "${existing.name}". Message "${existing.name}" instead, or close it first.`;
  return { content: [{ type: "text" as const, text: err }], details: { error: "occupied", existing: existing.name } };
}

function startStatusRefresh(pi: ExtensionAPI) {
  if (!statusConfig.enabled || statusInterval) return;

  statusInterval = setInterval(() => {
    if (runningSubagents.size === 0) {
      if (statusInterval) {
        clearInterval(statusInterval);
        statusInterval = null;
        (globalThis as any)[STATUS_INTERVAL_KEY] = null;
      }
      return;
    }

    const transitionLines: string[] = [];
    const now = Date.now();
    let shouldRefreshWidget = false;

    for (const running of runningSubagents.values()) {
      observeRunningSubagent(running, now);
      const { nextState, snapshot, transition } = advanceStatusState(running.statusState, now);
      if (nextState.currentKind !== running.statusState.currentKind) {
        shouldRefreshWidget = true;
      }
      running.statusState = nextState;

      // Interactive subagents (long-running, user-driven) intentionally don't
      // wake the parent session on stalled/recovered transitions — the user is
      // working in the subagent's pane, and a steer message here would burn an
      // orchestrator turn on a no-op "still waiting" ping. Widget still updates.
      if (transition && !running.interactive) {
        transitionLines.push(formatTransitionLine(running.name, snapshot, transition));
      }
    }

    if (shouldRefreshWidget) updateWidget();

    if (now - lastReminderCheck >= REMINDER_CHECK_MS) {
      lastReminderCheck = now;
      childPhases = readPanePhases();
      sendDueReminders(pi, now, childPhases);
    }

    if (transitionLines.length > 0) {
      const capped = capStatusLines(transitionLines, statusConfig.lineLimit);
      pi.sendMessage(
        {
          customType: "subagent_status",
          content: formatStatusAggregate(transitionLines, statusConfig.lineLimit),
          display: true,
          details: { lines: capped.visibleLines, overflow: capped.overflow },
        },
        { triggerTurn: true, deliverAs: "steer" },
      );
    }
  }, 1000);

  (globalThis as any)[STATUS_INTERVAL_KEY] = statusInterval;
}

const reminderConfig = loadReminderConfig();
const REMINDER_CHECK_MS = 10_000;
let lastReminderCheck = 0;

/** P-9: wake the orchestrator once per long-unanswered question or idle open order (interactive children too). */
function sendDueReminders(pi: ExtensionAPI, now: number, phases: Map<string, string>, config = reminderConfig): void {
  const lines: string[] = [];
  for (const running of runningSubagents.values()) {
    const order = openOrders(running).accepted.at(-1);
    const phase = phases.get(running.surface);
    // Settled phases mean the child got its answers (e.g. the human answered in the pane).
    if (phase && phase !== "question" && phase !== "working") running.questions?.clear();
    const questions = [...(running.questions ?? [])].map(([id, { re }]) => ({ id, re }));
    for (const { line, question } of dueReminderItems(running.reminders ??= new Map(), { name: running.name, phase, order, questions }, now, config)) {
      // A user question's reminder goes to the user (toast + dialog again), not the lead model.
      if (question && running.questions?.get(question)?.audience === "user" && askDialogOn()) {
        latestCtx?.ui.notify(line, "warning");
        void openAskDialog(running, question);
      } else lines.push(line);
    }
  }
  if (!lines.length) return;
  pi.sendMessage(
    { customType: "subagent_status", content: lines.join("\n"), display: true, details: { lines, overflow: 0 } },
    { triggerTurn: true, deliverAs: "steer" },
  );
  updateWidget();
}

/** P-10: the human took over a child mid-order. Display-only; the order stays open. */
function deliverTakeover(running: RunningSubagent, payload: OrderTakeover): void {
  latestPi?.sendMessage({
    customType: "subagent_takeover",
    content: `Sub-agent "${running.name}": ${payload.report}`,
    display: true,
    details: { name: running.name, agent: running.agent, re: payload.re },
  }, { triggerTurn: false });
}

// Resuming a finished session replays its original exit mode. Autonomous agents
// run the follow-up to completion and the harness delivers the result as a
// steer message. Persistent (non-auto-exit) agents reopen as a persistent pane
// that reports back per orchestrator turn and stays open for the human.
function resolveResumeLaunchBehavior(
  loadout?: { autoExit?: boolean } | null,
): { autoExit: boolean; interactive: boolean } {
  if (loadout && loadout.autoExit === false) return { autoExit: false, interactive: true };
  return { autoExit: true, interactive: false };
}

/** Id of the spawn task: every new child name starts its order counter here. */
const FIRST_ORDER = "wo-1";

/** Repo children show the work order's Goal line; pass it on launch and resume. */
function goalEnvParts(agent: string | undefined, text: string): string[] {
  const goal = agent === "repo" ? workOrderGoal(text) : "";
  return goal ? [`PI_SUBAGENT_GOAL=${shellEscape(goal)}`] : [];
}

export const __test__ = {
  goalEnvParts,
  borderLine,
  getShellReadyDelayMs,
  renderFlockPanelLines,
  dashboardView,
  childPaneLabel,
  sendUserMessage,
  FLOCK_PANEL,
  loadAgentDefaults,
  discoverAgentDefinitions,
  resolveEffectiveSessionMode,
  resolveLaunchBehavior,
  resolveEffectiveInteractive,
  buildSubagentToolAllowlist,
  applySandboxToParts,
  buildPiPromptArgs,
  formatWidgetRightLabel,
  observeRunningSubagent,
  getToolExtensionPath,
  resolveRunningByName,
  canonicalDir,
  approvePane,
  shouldCloseAfterWatchError,
  CLOSE_ON_SHUTDOWN,
  uniqueRunningName,
  reservedNames,
  steerSubagent,
  handleSubagentSteer,
  handleOccupiedSpawn,
  occupiedReopenError,
  resolveResultPresentation,
  userClosedNote,
  closeNote,
  deliverPendingReport,
  sendDueReminders,
  deliverPendingQuestion,
  askDialogs,
  renderReportLines,
  childOrders,
  setOrderState,
  openOrdersLabel,
  nextMessageId,
  closeOrphanOnThrow,
  resolveResumeLaunchBehavior,
  runningSubagents,
  formatElapsed,
  formatTokens,
  formatContextUsage,
  contextWindowFor,
  formatUsageSegments,
  widgetIcon,
  widgetState,
  widgetTickMs,
  formatStateCounts,
  sortWidgetRows,
  panelHeader,
  widgetRowLabel,
  isWorktreeMerged,
  legendLines,
  paintState,
  widgetGlyph,
  WIDGET_PHASE,
};

/** Latest `@pi-child-phase` per pane id, refreshed once per slow widget tick. */
let childPhases = new Map<string, string>();

/** Pane phases for the widget; a tmux failure must never break rendering. */
function readPanePhases(): Map<string, string> {
  try {
    return readChildPhases();
  } catch {
    return new Map();
  }
}

const execFileAsync = promisify(execFile);
type GitRunner = (cwd: string, args: string[]) => Promise<string>;
const runGit: GitRunner = async (cwd, args) => (await execFileAsync("git", ["-C", cwd, ...args], { encoding: "utf8" })).stdout;
const MERGED_CHECK_INTERVAL_MS = 10_000;

/**
 * True when the worktree's branch has commits, all of them are in the source
 * checkout's HEAD, and nothing is left uncommitted except an untracked
 * `node_modules` symlink. Any git error means "not merged".
 */
async function isWorktreeMerged(cwd: string, sourceCwd: string, git: GitRunner = runGit): Promise<boolean> {
  try {
    const dirty = (await git(cwd, ["status", "--porcelain"])).split("\n").filter((line) => line && line !== "?? node_modules");
    if (dirty.length) return false;
    const head = (await git(cwd, ["rev-parse", "HEAD"])).trim();
    // The oldest HEAD reflog entry is the commit the worktree was created at; no new commits → nothing merged.
    const base = (await git(cwd, ["reflog", "show", "--format=%H", "HEAD"])).trim().split("\n").at(-1);
    if (!base || base === head) return false;
    await git(sourceCwd, ["merge-base", "--is-ancestor", head, "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

/** Kick off best-effort, non-blocking merged checks for worktree children, at most every 10s each. */
function refreshMergedChecks(now: number) {
  for (const agent of runningSubagents.values()) {
    if (!agent.cwd || !agent.sourceCwd || agent.cwd === agent.sourceCwd) continue;
    if (now - (agent.mergedCheckedAt ?? 0) < MERGED_CHECK_INTERVAL_MS) continue;
    agent.mergedCheckedAt = now;
    void isWorktreeMerged(agent.cwd, agent.sourceCwd).then((merged) => { agent.merged = merged; });
  }
  for (const agent of runningSubagents.values()) {
    if (!agent.cwd || now - (agent.branchCheckedAt ?? 0) < MERGED_CHECK_INTERVAL_MS) continue;
    agent.branchCheckedAt = now;
    void runGit(agent.cwd, ["branch", "--show-current"]).then((out) => { agent.branch = out.trim() || undefined; }, () => {});
  }
}

function childWidgetState(agent: RunningSubagent, now: number): WidgetState {
  return widgetState(classifyStatus(agent.statusState, now), childPhases.get(agent.surface), agent.merged);
}

function widgetTick() {
  const now = Date.now();
  // Full refresh (widget + progress card) once a second; animation frames only re-render.
  if (now - lastWidgetUpdate >= SLOW_WIDGET_TICK_MS) {
    lastWidgetUpdate = now;
    if (runningSubagents.size) {
      childPhases = readPanePhases();
      refreshMergedChecks(now);
    }
    updateWidget();
  } else {
    // One render pass repaints the panel and an open dashboard overlay.
    widgetTui?.requestRender();
  }
  const states = [...runningSubagents.values()].map((agent) => childWidgetState(agent, now));
  const ms = widgetTickMs(states);
  widgetInterval = ms == null ? null : setTimeout(widgetTick, ms);
  (globalThis as any)[WIDGET_INTERVAL_KEY] = widgetInterval;
}

function startWidgetRefresh() {
  if (widgetInterval) return;
  lastWidgetUpdate = 0;
  widgetTick(); // immediate first render
}

/**
 * Launch a subagent: creates the multiplexer pane, builds the command, and
 * sends it. Returns a RunningSubagent — does NOT poll.
 *
 * Call watchSubagent() on the returned object to observe completion.
 */
function launchSubagent(
  params: typeof SubagentParams.static,
  ctx: LaunchContext,
  options?: { surface?: string; sourceCwd?: string },
): Promise<RunningSubagent> {
  return closeOrphanOnThrow((track) => launchInPane(params, ctx, track, options));
}

/** Close a pane created by `run` (registered via `track`) if `run` then throws. */
async function closeOrphanOnThrow<T>(
  run: (track: (surface: string) => string) => Promise<T>,
  close: (surface: string) => void = closeSurface,
): Promise<T> {
  let surface: string | undefined;
  try {
    return await run((created) => (surface = created));
  } catch (err) {
    if (surface) try { close(surface); } catch {}
    throw err;
  }
}

type LaunchContext = { sessionManager: { getSessionFile(): string | null; getSessionId(): string; getSessionDir(): string }; cwd: string };

async function launchInPane(
  params: typeof SubagentParams.static,
  ctx: LaunchContext,
  track: (surface: string) => string,
  options?: { surface?: string; sourceCwd?: string },
): Promise<RunningSubagent> {
  const startTime = Date.now();
  const id = Math.random().toString(16).slice(2, 10);

  const agentDefs = params.agent ? loadAgentDefaults(params.agent) : null;
  const effectiveModel = params.model ?? agentDefs?.model;
  const effectiveTools = agentDefs?.tools;
  const effectiveSkills = agentDefs?.skills;
  const effectiveThinking = agentDefs?.thinking;
  const effectiveInteractive = resolveEffectiveInteractive(params, agentDefs);

  const sessionFile = ctx.sessionManager.getSessionFile();
  if (!sessionFile) throw new Error("No session file");
  const sessionId = ctx.sessionManager.getSessionId();
  const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);

  const { effectiveCwd, localAgentDir, effectiveAgentDir } = resolveSubagentPaths(params, agentDefs);
  const targetCwdForSession = effectiveCwd ?? ctx.cwd;
  const sessionDir = getDefaultSessionDirFor(targetCwdForSession, effectiveAgentDir);

  // Generate a deterministic session file path for this subagent.
  // This eliminates race conditions when multiple agents launch simultaneously —
  // each agent knows exactly which file is theirs.
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23) + "Z";
  const uuid = [
    id,
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 10),
    Math.random().toString(16).slice(2, 6),
  ].join("-");
  const subagentSessionFile = join(sessionDir, `${timestamp}_${uuid}.jsonl`);

  // Use pre-created surface (parallel mode) or create a new one.
  // For new surfaces, pause briefly so the shell is ready before sending the command.
  const surfacePreCreated = !!options?.surface;
  const surface = options?.surface ?? track(createSurface(params.name, targetCwdForSession));
  if (!surfacePreCreated) {
    await new Promise<void>((resolve) => setTimeout(resolve, getShellReadyDelayMs()));
  }

  const launchBehavior = resolveLaunchBehavior(params, agentDefs);

  if (launchBehavior.seededSessionMode) {
    seedSubagentSessionFile({
      mode: launchBehavior.seededSessionMode,
      parentSessionFile: sessionFile,
      childSessionFile: subagentSessionFile,
      childCwd: targetCwdForSession,
    });
  }

  const activityFile = getSubagentActivityFile(artifactDir, id);
  mkdirSync(dirname(activityFile), { recursive: true });
  const { inheritsConversationContext } = launchBehavior;

  // Build the task message
  // Only full-context fork mode inherits prior conversation state.
  // Blank-session modes need the wrapper instructions and artifact-backed handoff.
  const modeHint = agentDefs?.autoExit
    ? "Complete your task autonomously. When you are finished, simply stop — your session ends automatically."
    : "Complete your task. The user can interact with you at any time, and the session ends when the user exits the pane.";
  const summaryInstruction = agentDefs?.autoExit
    ? "Your FINAL assistant message should summarize what you accomplished."
    : "Your FINAL assistant message (before the user exits) should summarize what you accomplished.";
  // An agent with a non-empty subagent_agents list is granted the spawning
  // toolset and may only spawn the listed agents (enforced via PI_SUBAGENT_ALLOWED).
  const grantSpawning = !!(agentDefs?.subagentAgents && agentDefs.subagentAgents.length > 0);
  const identity = agentDefs?.body ?? null;
  const systemPromptMode = agentDefs?.systemPromptMode;
  const identityInSystemPrompt = systemPromptMode && identity;
  const roleBlock = identity && !identityInSystemPrompt ? `\n\n${identity}` : "";
  const task = params.intent ? `Intent: ${params.intent}\n\n${params.task}` : params.task;
  const fullTask = inheritsConversationContext
    ? task
    : `${roleBlock}\n\n${modeHint}\n\n${task}\n\n${summaryInstruction}`;
  // ── Claude Code CLI path ──
  if (agentDefs?.cli === "claude") {
    const sentinelFile = `/tmp/pi-claude-${id}-done`;
    const pluginDir = join(SUBAGENTS_DIR, "plugin");

    const cmdParts: string[] = [];
    cmdParts.push(`PI_CLAUDE_SENTINEL=${shellEscape(sentinelFile)}`);
    cmdParts.push("claude");
    cmdParts.push("--dangerously-skip-permissions");

    if (existsSync(pluginDir)) {
      cmdParts.push("--plugin-dir", shellEscape(pluginDir));
    }

    if (effectiveModel) {
      cmdParts.push("--model", shellEscape(effectiveModel));
    }

    const sp = agentDefs.body;
    if (sp) {
      cmdParts.push("--append-system-prompt", shellEscape(sp));
    }

    // Always pass the task as the prompt — even for resumed sessions,
    // the caller's task is the follow-up instruction.
    cmdParts.push(shellEscape(params.task));

    const cdPrefix = effectiveCwd ? `cd ${shellEscape(effectiveCwd)} && ` : "";
    const command = `${cdPrefix}${cmdParts.join(" ")}; echo '__SUBAGENT_DONE_'$?'__'`;

    const launchScriptName = `${(params.name || "subagent")
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "subagent"}-${id}.sh`;
    const launchScriptFile = join(artifactDir, "subagent-scripts", launchScriptName);

    sendLongCommand(surface, command, {
      scriptPath: launchScriptFile,
      scriptPreamble: [
        `# Claude Code subagent launch script for ${params.name}`,
        `# Generated: ${new Date().toISOString()}`,
        `# Surface: ${surface}`,
      ].join("\n"),
    });

    const running: RunningSubagent = {
      id,
      name: params.name,
      task: params.task,
      agent: params.agent,
      surface,
      startTime,
      sessionFile: subagentSessionFile,
      launchScriptFile,
      cli: "claude",
      sentinelFile,
      interactive: effectiveInteractive,
      statusState: createStatusState({
        source: "claude",
        startTimeMs: startTime,
      }),
    };

    runningSubagents.set(id, running);
    return running;
  }

  // ── Pi CLI path ──

  // Build pi command
  const parts: string[] = ["pi"];
  parts.push("--session", shellEscape(subagentSessionFile));

  const subagentDonePath = join(SUBAGENTS_DIR, "subagent-done.ts");
  parts.push("-e", shellEscape(subagentDonePath));

  // Resolve the config dir the child sees: a target-local .pi/agent/ wins,
  // else the propagated global dir. Captured once so the launch env and the
  // resume snapshot agree.
  const resolvedAgentDir =
    localAgentDir && existsSync(localAgentDir)
      ? localAgentDir
      : process.env.PI_CODING_AGENT_DIR ?? null;

  // Default-deny model: when an agent restricts its tools (or is granted the
  // spawning toolset), we disable global extension discovery and re-enable only
  // the extensions backing the whitelisted tools. Bare/fork spawns with no tool
  // restriction keep their full default toolset and all global extensions.
  const toolAllowlist = buildSubagentToolAllowlist(effectiveTools, { grantSpawning });

  // Snapshot the fully-resolved sandbox beside the session file so a later
  // `subagent_message({ name })` resume can replay the exact same
  // restriction instead of relaunching pi with all global extensions + tools.
  const loadout: SubagentLoadout = {
    agent: params.agent ?? null,
    toolAllowlist,
    model: effectiveModel ?? null,
    thinking: effectiveThinking ?? null,
    systemPromptMode: systemPromptMode ?? null,
    identity: identityInSystemPrompt ? identity : null,
    spawnable: agentDefs?.subagentAgents ?? null,
    autoExit: agentDefs?.autoExit ?? false,
    cwd: effectiveCwd ?? null,
    sourceCwd: options?.sourceCwd,
    intent: params.intent,
    agentDir: resolvedAgentDir,
  };
  writeSubagentLoadout(subagentSessionFile, loadout);

  // Apply model, identity, and the default-deny tool/extension restriction via
  // the shared helper (same code path resume uses — they can't drift).
  applySandboxToParts(parts, loadout, { artifactDir, name: params.name });

  // Build env prefix: subagent identity + config dir propagation + spawn allowlist
  const envParts: string[] = [];

  if (resolvedAgentDir) {
    envParts.push(`PI_CODING_AGENT_DIR=${shellEscape(resolvedAgentDir)}`);
  }

  if (grantSpawning && agentDefs?.subagentAgents) {
    envParts.push(`PI_SUBAGENT_ALLOWED=${shellEscape(agentDefs.subagentAgents.join(","))}`);
  }
  envParts.push(`PI_SUBAGENT_NAME=${shellEscape(params.name)}`);
  // The spawn task is the child's first order; its report carries `re: "wo-1"`.
  envParts.push(`PI_SUBAGENT_ORDER=${FIRST_ORDER}`);
  envParts.push(...goalEnvParts(params.agent, params.task));
  if (params.agent) {
    envParts.push(`PI_SUBAGENT_AGENT=${shellEscape(params.agent)}`);
  }
  if (agentDefs?.autoExit) {
    envParts.push(`PI_SUBAGENT_AUTO_EXIT=1`);
  }
  envParts.push(`PI_SUBAGENT_SESSION=${shellEscape(subagentSessionFile)}`);
  envParts.push(`PI_SUBAGENT_ID=${shellEscape(id)}`);
  envParts.push(`PI_SUBAGENT_ACTIVITY_FILE=${shellEscape(activityFile)}`);
  envParts.push(`PI_SUBAGENT_SURFACE=${shellEscape(surface)}`);
  const envPrefix = envParts.join(" ") + " ";

  // Pass task and skill prompts to the sub-agent.
  // Only full-context fork mode gets a direct task argument because it already
  // inherits the parent conversation. Blank-session modes use artifact-backed
  // handoff so the wrapper instructions arrive as the initial user message.
  let taskArg: string;
  if (launchBehavior.taskDelivery === "direct") {
    taskArg = fullTask;
  } else {
    const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const safeName = params.name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "") // strip everything except alphanumeric, spaces, hyphens
      .replace(/\s+/g, "-") // spaces to hyphens
      .replace(/-+/g, "-") // collapse multiple hyphens
      .replace(/^-|-$/g, ""); // trim leading/trailing hyphens
    const artifactName = `context/${safeName || "subagent"}-${timestamp}.md`;
    const artifactPath = join(artifactDir, artifactName);
    mkdirSync(dirname(artifactPath), { recursive: true });
    writeFileSync(artifactPath, fullTask, "utf8");
    taskArg = `@${artifactPath}`;
  }

  for (const promptArg of buildPiPromptArgs({
    effectiveSkills,
    taskDelivery: launchBehavior.taskDelivery,
    taskArg,
  })) {
    parts.push(shellEscape(promptArg));
  }

  // Resolve cwd — param overrides agent default, supports absolute and relative paths.
  // This was already computed above so session placement, PI_CODING_AGENT_DIR, and cd agree.
  const cdPrefix = effectiveCwd ? `cd ${shellEscape(effectiveCwd)} && ` : "";

  const piCommand = cdPrefix + envPrefix + parts.join(" ");
  const command = `${piCommand}; echo '__SUBAGENT_DONE_'$?'__'`;
  const launchScriptName = `${(params.name || "subagent")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || "subagent"}-${id}.sh`;
  const launchScriptFile = join(artifactDir, "subagent-scripts", launchScriptName);
  sendLongCommand(surface, command, {
    scriptPath: launchScriptFile,
    scriptPreamble: [
      `# Subagent launch script for ${params.name}`,
      `# Generated: ${new Date().toISOString()}`,
      `# Session: ${subagentSessionFile}`,
      `# Surface: ${surface}`,
    ].join("\n"),
  });

  const running: RunningSubagent = {
    id,
    name: params.name,
    task: params.task,
    agent: params.agent,
    surface,
    startTime,
    sessionFile: subagentSessionFile,
    launchScriptFile,
    activityFile,
    interactive: effectiveInteractive,
    persistent: !agentDefs?.autoExit,
    cwd: targetCwdForSession,
    sourceCwd: options?.sourceCwd,
    intent: params.intent,
    statusState: createStatusState({
      source: "pi",
      startTimeMs: startTime,
    }),
  };

  runningSubagents.set(id, running);
  return running;
}

/**
 * Watch a launched subagent until it exits. Polls for completion, extracts
 * the summary from the session file, cleans up the surface,
 * and removes the entry from runningSubagents.
 */
const CLAUDE_SESSIONS_DIR = join(
  process.env.HOME ?? "/tmp",
  ".pi", "agent", "sessions", "claude-code",
);

function copyClaudeSession(sentinelFile: string): string | null {
  try {
    const transcriptFile = sentinelFile + ".transcript";
    if (!existsSync(transcriptFile)) return null;
    const transcriptPath = readFileSync(transcriptFile, "utf-8").trim();
    if (!transcriptPath || !existsSync(transcriptPath)) return null;
    mkdirSync(CLAUDE_SESSIONS_DIR, { recursive: true });
    const filename = transcriptPath.split("/").pop() ?? `claude-${Date.now()}.jsonl`;
    const dest = join(CLAUDE_SESSIONS_DIR, filename);
    copyFileSync(transcriptPath, dest);
    return filename;
  } catch {
    return null;
  }
}

/**
 * Detect `ask_question` signals from a still-running subagent and notify the
 * orchestrator without ending the subagent. Each subagent has its own
 * `${sessionFile}.ask.d/` queue (plus a legacy single `.ask` file) and its own
 * watcher. Every queued question is delivered once, in order, as its own
 * message so each keeps its own reply hint and details.
 */
function deliverPendingQuestion(running: RunningSubagent): void {
  deliverQuestions(running.sessionFile, (payload) => {
    flagSurfaceAttention(running.surface);
    const name = running.name; // unique per session (deduped at spawn) — targets the reply
    const sessionId = existsSync(running.sessionFile) ? getSessionId(running.sessionFile) : null;
    const elapsed = Math.floor((Date.now() - running.startTime) / 1000);
    const { id, re, audience, options, multiSelect } = payload;
    const fresh = !id || !running.questions?.has(id);
    if (id) (running.questions ??= new Map()).set(id, { re, audience, question: payload.question, ...(options?.length ? { options, multiSelect } : {}) });
    const toUser = audience === "user";
    // U-5: the user answers in a dialog; the lead model only gets a display-only record.
    const dialog = toUser && !!id && askDialogOn();
    // Tell the user where to answer, not only the lead's model; once per question. The dialog already does that.
    if (toUser && fresh && !dialog && latestCtx?.hasUI) {
      latestCtx.ui.notify(`${name} asks you: ${oneLine(payload.question)} — /flock then a, or answer in its pane`, "warning");
    }
    const reply = `subagent_message({ name: "${name}", kind: "answer"${id ? `, re: "${id}"` : ""}, message: "…" })`;
    const replyHint = `\n\nReply with ${reply} — the same name works whether it is still running or has since exited. It stays open until you reply.`;
    const userHint = dialog
      ? "\n\nShown to the user in a dialog; their answer goes straight to the child. Do not ask the user or answer it yourself."
      : toUser
        ? "\n\nThe child asked for the USER's decision: ask the user (ask_user_question) and relay the answer; do not answer yourself."
        : "";
    const choices = options?.length ? `\n\nOptions${multiSelect ? " (pick any)" : ""}: ${options.map((o) => o.label).join(" · ")}` : "";

    latestPi?.sendMessage(
      {
        customType: "subagent_question",
        content: `Sub-agent "${name}" asks${id ? ` ${id}` : ""}${re ? ` (re ${re})` : ""} (${formatElapsed(elapsed)}):\n\n${payload.question}${choices}${userHint}${dialog ? `\n\nIf the user tells you the answer instead, relay it with ${reply}.` : replyHint}`,
        display: true,
        details: {
          name,
          agent: running.agent,
          question: payload.question,
          ...(id ? { id } : {}),
          ...(re ? { re } : {}),
          ...(audience ? { audience } : {}),
          ...(sessionId ? { sessionId } : {}),
        },
      },
      dialog ? { triggerTurn: false } : { triggerTurn: true, deliverAs: "steer" },
    );
    if (dialog && fresh) void openAskDialog(running, id!);
  });
}

/**
 * Deliver a persistent child's per-turn reports (`${sessionFile}.reports/`,
 * written by subagent-done.ts) to the orchestrator. The child keeps running.
 */
function deliverPendingReport(running: RunningSubagent): void {
  if (!latestPi) return;
  deliverReports(running.sessionFile, (payload) => {
    // Acks only move the order to accepted: no message, no turn.
    if (isOrderAck(payload)) {
      setOrderState(running, payload.re, "accepted");
      updateWidget();
      return;
    }
    if (isTakeover(payload)) return deliverTakeover(running, payload);
    const { name, agent, cwd, intent } = running;
    const { aborted, re, status, fields } = payload;
    if (re && status !== "unknown-order") setOrderState(running, re, status === "cancelled" ? "cancelled" : "reported");
    // With fields the chip already carries the status.
    const flags = [aborted ? "aborted" : "", fields ? "" : status ?? ""].filter(Boolean).join(", ");
    const chip = fields ? ` [${formatReportChip(fields)}]` : "";
    running.lastReport = { re, status: fields?.status ?? (status === "cancelled" ? "cancelled" : "unknown"), chip: fields ? formatReportChip(fields) : status ?? "reported", text: payload.report };
    latestPi!.sendMessage({
      customType: "subagent_report",
      content: `Sub-agent "${name}"${intent ? ` (${intent})` : ""}${cwd ? ` [${cwd}]` : ""} reports${re ? ` on ${re}` : ""}${flags ? ` (${flags})` : ""}${chip}:\n\n${payload.report}`,
      display: true,
      details: { name, agent, cwd, intent, aborted, ...(re ? { re } : {}), ...(status ? { status } : {}), ...(fields ? { fields } : {}) },
    }, { triggerTurn: true, deliverAs: "steer" });
    updateWidget();
  });
}

/**
 * Only the human ends a persistent child, and its work already reached the
 * orchestrator per turn via `.reports/`. Return a display-only note (no turn,
 * no repeated summary) for that exit; undefined for every other result.
 */
function userClosedNote(running: Pick<RunningSubagent, "name" | "agent" | "persistent">, result: SubagentResult) {
  const closed = running.persistent && !result.error &&
    (result.errorMessage === PANE_CLOSED || (result.exitCode === 0 && !result.errorMessage));
  if (!closed) return undefined;
  return {
    message: {
      customType: "subagent_result",
      content: `Sub-agent "${running.name}" closed by the user`,
      display: true,
      details: {
        name: running.name,
        agent: running.agent,
        exitCode: result.exitCode,
        elapsed: result.elapsed,
        sessionFile: result.sessionFile,
        ...(result.sessionId ? { sessionId: result.sessionId } : {}),
        closed: true,
      },
    },
    options: { triggerTurn: false },
  };
}

type ParentMessage = { message: { customType: string; content: string; display: boolean; details?: any }; options: { triggerTurn: boolean; deliverAs?: "steer" } };

/** Inbox lines still queued for a closed child; moved to `${inbox}.undelivered-<ts>`. */
function takeUndelivered(sessionFile: string, now: number): { lines: InboxMessage[]; file?: string; error?: string } {
  const inbox = `${sessionFile}.inbox`;
  let files: string[];
  let raw: string[];
  try {
    files = [...listTakenFiles(inbox), inbox].filter((file) => existsSync(file));
    raw = files.flatMap((file) => readFileSync(file, "utf8").split("\n").filter((line) => line.trim()));
  } catch (error: any) {
    return { lines: [], error: String(error?.message ?? error) };
  }
  if (raw.length === 0) return { lines: [] };
  const file = `${inbox}.undelivered-${now}`;
  try {
    appendFileSync(file, raw.join("\n") + "\n");
    for (const taken of files) unlinkSync(taken);
  } catch {} // The note still carries every message; a failed move only leaves the files in place.
  return { lines: raw.map((line) => parseInboxLine(line) ?? { kind: "order", text: line }), file };
}

/**
 * The ONE terminal message for a closed child. `result` is what the close
 * would say on its own (the quiet user-close note or the result steer). Inbox
 * lines the child never took and orders it accepted but never reported are
 * listed in a single `subagent_undelivered` steer instead. Every open order is
 * closed here: this message (or an auto-exit child's final result) is its reply.
 */
function closeNote(
  running: Pick<RunningSubagent, "name" | "agent" | "sessionFile" | "persistent" | "orders">,
  result: ParentMessage,
  now = Date.now(),
): ParentMessage {
  const undelivered = takeUndelivered(running.sessionFile, now);
  const { accepted, queued } = openOrders(running);
  const listed = new Set(undelivered.lines.map((line) => line.id).filter(Boolean));
  // An auto-exit child's final result answers every order it took.
  const unreported = running.persistent
    ? [...accepted.map((id) => `${id} (accepted)`), ...queued.filter((id) => !listed.has(id)).map((id) => `${id} (queued, never picked up)`)]
    : [];
  for (const id of [...accepted, ...queued]) setOrderState(running, id, "reported");
  if (!undelivered.error && !undelivered.lines.length && !unreported.length) return result;

  const inbox = `${running.sessionFile}.inbox`;
  const texts = undelivered.lines.map((line) => {
    const text = line.text.length > 500 ? `${line.text.slice(0, 500)}…` : line.text;
    return line.id || line.kind !== "order" ? formatInboxMessage(line).replace("]\n", "] ") : text;
  });
  const closed = result.message.details?.closed;
  const sections = [
    closed ? `Sub-agent "${running.name}" closed by the user with open work.` : result.message.content,
    ...(unreported.length ? [`Orders accepted but never reported:\n${unreported.map((line) => `- ${line}`).join("\n")}`] : []),
    ...(texts.length ? [`${texts.length} undelivered message(s):\n\n${texts.map((text, i) => `${i + 1}. ${text}`).join("\n\n")}`] : []),
    ...(undelivered.error ? [`Its inbox (${inbox}) could not be checked: ${undelivered.error}. Verify before assuming queued messages ran.`] : []),
    `Resend with subagent_message({ name: "${running.name}", message: "…" }); it reopens the session.`,
  ];
  return {
    message: {
      customType: "subagent_undelivered",
      content: sections.join("\n\n"),
      display: true,
      details: {
        ...result.message.details,
        name: running.name,
        agent: running.agent,
        messages: texts,
        openOrders: unreported,
        ...(undelivered.file ? { undeliveredFile: undelivered.file } : {}),
        ...(undelivered.error ? { error: undelivered.error } : {}),
      },
    },
    options: { triggerTurn: true, deliverAs: "steer" },
  };
}

function shouldCloseAfterWatchError(persistent: boolean | undefined, signal: AbortSignal): boolean {
  return !persistent && (!signal.aborted || signal.reason === CLOSE_ON_SHUTDOWN);
}

/** Fallback peek for tmux without display-popup: the captured screen in a pi overlay, any key closes. */
function peekOverlay(ctx: ExtensionContext, name: string, lines: string[]): Promise<void> {
  return ctx.ui.custom<void>((tui, theme, _keys, done) => ({
    invalidate() {},
    render(width: number) {
      const body = lines.slice(-Math.max(1, Math.floor(tui.terminal.rows * 0.8) - 2));
      return [theme.bold(`peek · ${name}`), ...body, theme.fg("dim", "any key closes")].map((line) => truncateToWidth(line, width, "…"));
    },
    handleInput() { done(); },
  }), { overlay: true, overlayOptions: { width: "80%", maxHeight: "80%" } });
}

/** tmux border label: `name · intent (~/repo)` for repo children, else the name. */
function childPaneLabel({ name, agent, cwd, intent }: RunningSubagent): string {
  return agent === "repo" && cwd ? `${name}${intent ? ` · ${intent}` : ""} (${displayPath(cwd)})` : name;
}

function labelChild(running: RunningSubagent, owner: string): void {
  const { id, name, agent, startTime, cwd, sourceCwd, intent, sessionFile, activityFile, persistent, interactive, cli, sentinelFile } = running;
  try {
    markChildPane(running.surface, JSON.stringify({ owner, id, name, agent, startTime, cwd, sourceCwd, intent, sessionFile, activityFile, persistent: !!persistent, interactive, cli, sentinelFile }), childPaneLabel(running));
  } catch {
    latestCtx?.ui.notify(`Could not label or persist pane ${running.surface}`, "warning");
  }
}

async function watchSubagent(
  running: RunningSubagent,
  signal: AbortSignal,
): Promise<SubagentResult> {
  const { name, task, surface, startTime, sessionFile } = running;

  const watchSignal = AbortSignal.any([signal, getModuleAbortSignal()]);
  try {
    const result = await pollForExit(surface, watchSignal, {
      interval: 1000,
      sessionFile,
      sentinelFile: running.sentinelFile,
      onTick() {
        observeRunningSubagent(running);
        updateSurfaceWeight(running.surface, paneWeightForKind(classifyStatus(running.statusState, Date.now()).kind));
        deliverPendingQuestion(running);
        deliverPendingReport(running);
      },
    });

    watchSignal.throwIfAborted();
    const elapsed = Math.floor((Date.now() - startTime) / 1000);

    if (running.cli === "claude") {
      // Claude Code result extraction
      let summary = "";

      if (running.sentinelFile) {
        try {
          summary = readFileSync(running.sentinelFile, "utf-8").trim();
        } catch {}
      }

      if (!summary && result.errorMessage !== PANE_CLOSED) {
        summary = readScreen(surface, 200)
          .replace(/__SUBAGENT_DONE_\d+__/, "")
          .trimEnd();
      }

      if (!summary) {
        summary = result.exitCode !== 0
          ? `Claude Code exited with code ${result.exitCode}`
          : "Claude Code exited without output";
      }

      // Copy Claude session transcript
      let sessionId: string | null = null;
      if (running.sentinelFile) {
        sessionId = copyClaudeSession(running.sentinelFile);
        try { unlinkSync(running.sentinelFile); } catch {}
        try { unlinkSync(running.sentinelFile + ".transcript"); } catch {}
      }

      if (result.errorMessage !== PANE_CLOSED) closeSurface(surface);
      runningSubagents.delete(running.id);

      return { name, task, summary, exitCode: result.exitCode, elapsed, ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}), ...(sessionId ? { claudeSessionId: sessionId } : {}) };
    }

    deliverPendingReport(running);

    // Pi subagent result extraction
    let summary: string;
    if (existsSync(sessionFile)) {
      const allEntries = getNewEntries(sessionFile, 0);
      summary =
        findLastAssistantMessage(allEntries) ??
        (result.errorMessage
          ? `Subagent error: ${result.errorMessage}`
          : result.exitCode !== 0
            ? `Sub-agent exited with code ${result.exitCode}`
            : "Sub-agent exited without output");
    } else {
      summary = result.errorMessage
        ? `Subagent error: ${result.errorMessage}`
        : result.exitCode !== 0
          ? `Sub-agent exited with code ${result.exitCode}`
          : "Sub-agent exited without output";
    }

    const stats = existsSync(sessionFile) ? summarizeSessionStats(sessionFile) : null;
    const subagentSessionId = existsSync(sessionFile) ? getSessionId(sessionFile) : null;

    if (result.errorMessage !== PANE_CLOSED) closeSurface(surface);
    runningSubagents.delete(running.id);

    return {
      name,
      task,
      summary,
      sessionFile,
      ...(subagentSessionId ? { sessionId: subagentSessionId } : {}),
      exitCode: result.exitCode,
      elapsed,
      ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
      ...(stats ? { stats } : {}),
    };
  } catch (err: any) {
    // A reload detaches the watcher; it is not permission to close a pane.
    if (shouldCloseAfterWatchError(running.persistent, watchSignal)) {
      try {
        closeSurface(surface);
      } catch {}
    }
    runningSubagents.delete(running.id);

    if (watchSignal.aborted) {
      return {
        name,
        task,
        summary: "Subagent cancelled.",
        exitCode: 1,
        elapsed: Math.floor((Date.now() - startTime) / 1000),
        error: "cancelled",
        sessionFile,
      };
    }
    return {
      name,
      task,
      summary: `Subagent error: ${err?.message ?? String(err)}`,
      exitCode: 1,
      elapsed: Math.floor((Date.now() - startTime) / 1000),
      error: err?.message ?? String(err),
    };
  }
}

export default function subagentsExtension(pi: ExtensionAPI) {
  latestPi = pi;
  registerGoal(pi);
  function progressState(ctx: ExtensionContext): ProgressState {
    const goal = readGoal(ctx);
    const children = [...runningSubagents.values()];
    const now = Date.now();
    const snapshots = children.map((child) => classifyStatus(child.statusState, now));
    const states = children.map((child) => childWidgetState(child, now));
    const counts = formatStateCounts(states);
    const badge = goal ? goalBadges[goal.status] : { label: "🦆 FLOCK", color: "accent" } as const;
    return {
      title: badge.label, color: badge.color, objective: goal?.objective,
      spinning: snapshots.some(({ kind }) => kind === "active" || kind === "running"),
      summary: counts || "No open children",
      details: [
        ...(goal?.criteria.map((criterion) => `Acceptance: ${criterion}`) ?? []),
        ...children.map((child, i) => {
          const phase = childPhases.get(child.surface);
          const { accepted, queued } = openOrders(child);
          const orders = [...accepted.map((id) => `${id} accepted`), ...queued.map((id) => `${id} queued`)].join(", ");
          return `${paneBadge(child.surface)?.label ?? "◆"} ${child.name}${child.intent ? ` · ${child.intent}` : ""} · ${widgetRowLabel(states[i], snapshots[i], child.merged).trim()}${phase ? ` · phase ${phase}` : ""}${orders ? ` · open orders: ${orders}` : ""}${child.cwd ? ` · ${displayPath(child.cwd)}` : ""}`;
        }),
      ],
    };
  }

  let autoApprove = false;
  const isOrchestrating = () => pi.getActiveTools().includes("subagent");
  readPanelState = () => {
    const recap = latestCtx ? latestRecap(latestCtx) : undefined;
    return {
      goal: latestCtx ? readGoal(latestCtx) : undefined,
      recap: recap && `${recap.age ? `${recap.age} · ` : ""}${recap.text}`,
      flockOn: isOrchestrating(),
      autoApprove,
    };
  };
  // Goal changes and session tree moves refresh the panel; mode switches call updateWidget directly.
  pi.events?.on(PROGRESS_CHANGED, () => updateWidget());
  pi.on("session_tree", () => updateWidget());
  const setOrchestrating = (on: boolean, refresh?: boolean) => {
    const active = new Set(pi.getActiveTools());
    for (const tool of SPAWNING_TOOLS) on ? active.add(tool) : active.delete(tool);
    pi.setActiveTools([...active]);
    if (!on) autoApprove = false;
    if (refresh) updateWidget();
  };

  // Capture the UI context for widget updates
  pi.on("session_start", (_event, ctx) => {
    latestCtx = ctx;
    autoApprove = false;
    if (ctx.hasUI) {
      ctx.ui.setStatus("auto-approve", undefined);
      ctx.ui.setStatus("orchestrator-goal", undefined);
    }
    // Restore flock mode persisted in this session branch.
    let orchestrate: boolean | undefined;
    for (const entry of ctx.sessionManager.getBranch() as any[]) {
      if (entry?.type === "custom" && entry.customType === ORCHESTRATE_ENTRY) {
        orchestrate = !!entry.data?.on;
      }
    }
    // Default: on for top-level sessions. Subagents (PI_SUBAGENT_SESSION) keep
    // whatever their --tools allowlist grants and show no flock panel.
    if (!process.env.PI_SUBAGENT_SESSION) setOrchestrating(orchestrate ?? true, true);
    if (!process.env.PI_SUBAGENT_SESSION && process.env.TMUX_PANE) markLeadPane(process.env.TMUX_PANE, pi.getSessionName?.() || basename(ctx.cwd ?? process.cwd()));
    else if (orchestrate !== undefined) setOrchestrating(orchestrate);
    // pi runs multiple sessions in one process. A prior session's shutdown
    // aborts the shared module poll-abort controller; install a fresh one so
    // subagents spawned in this session aren't watched against a dead signal.
    // See https://github.com/HazAT/pi-interactive-subagents/issues/5
    const prevAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
    if (!prevAbort || prevAbort.signal.aborted) {
      (globalThis as any)[POLL_ABORT_KEY] = new AbortController();
    }
    const owner = ctx.sessionManager.getSessionId?.();
    if (!owner) return;
    const sessionDir = ctx.sessionManager.getSessionDir?.();
    const registryDir = sessionDir ? getArtifactDir(sessionDir, owner) : undefined;
    try {
      for (const { surface, metadata } of readChildPanes()) {
        const state = JSON.parse(metadata);
        if (state.owner !== owner || runningSubagents.has(state.id)) continue;
        const running: RunningSubagent = {
          ...state, task: "", surface, persistent: state.persistent ?? true, interactive: state.interactive ?? true,
          registryDir,
          statusState: createStatusState({ source: state.cli === "claude" ? "claude" : "pi", startTimeMs: state.startTime }),
          abortController: new AbortController(),
        };
        runningSubagents.set(running.id, running);
        labelChild(running, owner);
        void watchSubagent(running, running.abortController!.signal).then((result) => {
          if (result.error === "cancelled") return;
          updateWidget();
          const final = closeNote(running, userClosedNote(running, result) ?? {
            message: { customType: "subagent_result", content: resolveResultPresentation(result, running.name), display: true },
            options: { triggerTurn: true, deliverAs: "steer" },
          });
          pi.sendMessage(final.message, final.options);
        });
      }
      if (runningSubagents.size) {
        startWidgetRefresh();
        startStatusRefresh(pi);
      }
    } catch {
      ctx.ui.notify("Could not reconnect to all tmux child panes", "warning");
    }
  });

  // Clean up on session shutdown
  pi.on("session_shutdown", (event, _ctx) => {
    widgetTui = null;
    if (widgetInterval) {
      clearInterval(widgetInterval);
      widgetInterval = null;
      (globalThis as any)[WIDGET_INTERVAL_KEY] = null;
    }
    if (statusInterval) {
      clearInterval(statusInterval);
      statusInterval = null;
      (globalThis as any)[STATUS_INTERVAL_KEY] = null;
    }
    const moduleAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
    const reason = event.reason === "reload" ? undefined : CLOSE_ON_SHUTDOWN;
    if (reason && !process.env.PI_SUBAGENT_SESSION && process.env.TMUX_PANE) unmarkLeadPane(process.env.TMUX_PANE);
    moduleAbort?.abort(reason);
    for (const [_id, agent] of runningSubagents) {
      agent.abortController?.abort(reason);
    }
    runningSubagents.clear();
  });

  // The spawning tools are always registered here. Whether a child process can
  // actually see/use them is governed by the parent's `--tools` allowlist and
  // by which extensions are loaded into the child (default-deny --no-extensions
  // + explicit -e). See launchSubagent().

  // ── subagent tool ──
  pi.registerTool({
      name: "subagent",
      label: "Subagent",
      defaultActive: false,
      description:
        "Spawn a sub-agent in a dedicated terminal multiplexer pane. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT call subagents_list or any other tool to 'check' status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      promptSnippet:
        "Spawn a sub-agent in a dedicated terminal multiplexer pane. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT call subagents_list or any other tool to 'check' status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      parameters: SubagentParams,
      promptGuidelines: [
        "When independent or cross-repo work would benefit from delegation, propose named children and their scope before starting. The launch tool asks for confirmation; if declined, do not retry without the user asking.",
        "Use a `repo` agent with an absolute cwd. For independent tasks in the same repo, give each a distinct intent and name; the orchestrator isolates conflicting checkouts in a worktree. Use subagent_message for follow-ups.",
        "If work must happen in a separate checkout, pass worktree: true before launching, or use the existing worktree as cwd. Do not ask a child to create or switch to a different worktree from inside Pi; review commands use the session directory.",
        "Send each `repo` child a work order with sections: Goal, Context (why + which other services are involved), Contract (exact API/schema/event shapes shared with other repos), Scope (files/areas to change), Out of scope, Acceptance (how to verify, which tests to run).",
        "Order work by dependency: change the provider side of a contract first, then pass its reported contract changes verbatim into the consumers' work orders.",
        "`repo` children stay open after reporting; the user reviews and steers them directly. Send follow-up work with subagent_message to the same name. Never ask a child to exit.",
      ],

      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        // Prevent self-spawning (e.g. planner spawning another planner)
        const currentAgent = process.env.PI_SUBAGENT_AGENT;
        if (params.agent && currentAgent && params.agent === currentAgent) {
          return {
            content: [
              {
                type: "text",
                text: `You are the ${currentAgent} agent — do not start another ${currentAgent}. You were spawned to do this work yourself. Complete the task directly.`,
              },
            ],
            details: { error: "self-spawn blocked" },
          };
        }

        // Strict whitelist at every depth. The caller's permitted set is:
        //   • a restricted subagent (PI_SUBAGENT_ALLOWED) → only its pinned agents;
        //   • a top-level session → every discoverable agent, i.e. exactly what
        //     `subagents_list` shows.
        // Every spawn must name an agent in that set. The lone exception is a
        // top-level `fork: true` clone, which has no role and inherits the
        // caller's own already-trusted toolset. Without this guard a missing or
        // unknown `agent` silently launches an unrestricted, full-toolset child.
        const permittedAgents = SUBAGENT_ALLOWLIST
          ? [...SUBAGENT_ALLOWLIST]
          : discoverAgentDefinitions().map((a) => a.name);
        const permittedSet = new Set(permittedAgents);
        const permittedList = permittedAgents.join(", ") || "(none)";

        if (!params.agent) {
          return {
            content: [
              {
                type: "text",
                text:
                  `You must specify which agent to spawn via the "agent" field. ` +
                  `Available agents: ${permittedList}.`,
              },
            ],
            details: { error: "agent required" },
          };
        } else if (!permittedSet.has(params.agent)) {
          return {
            content: [
              {
                type: "text",
                text:
                  `You may not spawn the "${params.agent}" agent — it is not ` +
                  `${SUBAGENT_ALLOWLIST ? "in your allowlist" : "a known agent"}. ` +
                  `Available agents: ${permittedList}.`,
              },
            ],
            details: {
              error: SUBAGENT_ALLOWLIST ? "agent not in allowlist" : "unknown agent",
            },
          };
        }

        const spawnDefs = loadAgentDefaults(params.agent);
        const cwd = spawnDefs && !spawnDefs.autoExit && spawnDefs.cli !== "claude"
          ? canonicalDir(resolveSubagentPaths(params, spawnDefs).effectiveCwd ?? ctx.cwd) : undefined;
        params.intent = params.intent?.trim();
        if ((params.intent || params.worktree) && (params.agent !== "repo" || !cwd)) {
          return { content: [{ type: "text", text: "Intent and worktree options require a persistent repo profile." }], details: { error: "invalid intent profile" } };
        }
        const children = [...runningSubagents.values()].filter((r) => r.persistent);
        const occupied = cwd && children.find((r) => r.cwd && canonicalDir(r.cwd) === cwd);
        const existing = params.intent && cwd
          ? children.find((r) => r.intent === params.intent && (r.sourceCwd === cwd || (r.cwd && canonicalDir(r.cwd) === cwd)))
          : occupied;
        if (existing && !params.worktree) return handleOccupiedSpawn(params, existing, cwd!);
        if (existing && params.intent) {
          return { content: [{ type: "text", text: `Intent already runs as ${existing.name}. Use a distinct intent for a new worktree or message the existing child.` }], details: { error: "intent already running" } };
        }
        const intentKey = cwd && params.intent ? JSON.stringify([cwd, params.intent]) : undefined;
        if ((intentKey && launchingIntents.has(intentKey)) || (cwd && !params.intent && !params.worktree && launchingDirectories.has(cwd))) {
          return { content: [{ type: "text", text: `A matching child is already launching in ${cwd}. Send a follow-up after launch.` }], details: { error: "directory launch in progress" } };
        }
        const isolate = Boolean(params.worktree || (cwd && params.intent && (occupied || launchingDirectories.has(cwd))));

        // Validate prerequisites (need mux + a session file to derive the
        // artifact dir that hosts this session's name registry).
        if (!isMuxAvailable()) {
          return muxUnavailableResult();
        }

        if (!ctx.sessionManager.getSessionFile()) {
          return {
            content: [
              {
                type: "text",
                text: "Error: no session file. Start pi with a persistent session to use subagents.",
              },
            ],
            details: { error: "no session file" },
          };
        }

        // This spawner session's artifact dir hosts its persistent name
        // registry (artifacts/<parentSessionId>/subagent-registry.json).
        const parentArtifactDir = getArtifactDir(
          ctx.sessionManager.getSessionDir(),
          ctx.sessionManager.getSessionId(),
        );

        // Default the cosmetic pane label to the agent name when omitted,
        // disambiguating against running subagents, in-flight reservations, and
        // every name already in the registry — so names stay unique across the
        // whole session, running or finished. Reserve the chosen name
        // synchronously (before any await) so parallel spawns don't collide.
        let reservedName: string | null = null;
        if (!params.name?.trim()) {
          const registryNames = new Set(Object.keys(readNameRegistry(parentArtifactDir)));
          params.name = uniqueRunningName(params.agent, registryNames);
          reservedName = params.name;
          reservedNames.add(reservedName);
        } else {
          // Reserve explicit names too: a subagent_message in the same parallel
          // batch waits on the reservation instead of failing during launch.
          reservedName = params.name.trim();
          if (reservedNames.has(reservedName) || [...runningSubagents.values()].some((r) => r.name === reservedName)) {
            return { content: [{ type: "text", text: `A child already uses the name ${reservedName}.` }], details: { error: "child name in use" } };
          }
          params.name = reservedName;
          reservedNames.add(reservedName);
        }

        // Launch the subagent (creates pane, sends command). Release the name
        // reservation once it registers in runningSubagents (or launch fails) —
        // from then on uniqueRunningName tracks it via the running map.
        let launchCwd = cwd;
        if (intentKey) launchingIntents.add(intentKey);
        if (cwd && !isolate) launchingDirectories.add(cwd);
        let running;
        let worktree: ReturnType<typeof createIntentWorktree> | undefined;
        try {
          const approvedTask = await approvePane(ctx, _signal, `Launch ${params.name}`, [
            `Profile: ${params.agent}`,
            `Directory: ${displayPath(cwd ?? resolveSubagentPaths(params, spawnDefs).effectiveCwd ?? ctx.cwd)}`,
            ...(params.intent ? [`Intent: ${params.intent}`] : []),
            ...(isolate ? ["Creates a branch and Git worktree under the main checkout’s .worktrees/ from committed HEAD."] : []),
          ], params.task, autoApprove && isOrchestrating());
          if (approvedTask === undefined) {
            return { content: [{ type: "text", text: "Child launch not approved. No pane or worktree created." }], details: { error: "approval required" } };
          }
          params.task = approvedTask;
          if (isolate && cwd) {
            worktree = createIntentWorktree(cwd, params.name);
            params.cwd = worktree.cwd;
            launchCwd = canonicalDir(worktree.cwd);
          }
          if (launchCwd) launchingDirectories.add(launchCwd);
          running = await launchSubagent(params, ctx, { sourceCwd: cwd });
          labelChild(running, ctx.sessionManager.getSessionId());
        } finally {
          if (launchCwd && (!isolate || worktree)) launchingDirectories.delete(launchCwd);
          if (intentKey) launchingIntents.delete(intentKey);
          if (reservedName) reservedNames.delete(reservedName);
        }

        // Persist name → session so subagent_message({ name }) can resume this
        // subagent after it finishes (and after a pi restart). Done at launch,
        // not completion, so the handle exists even if the parent dies mid-run.
        registerName(parentArtifactDir, running.name, {
          sessionFile: running.sessionFile,
          sessionId: getSessionId(running.sessionFile),
          lastOrder: 1,
        });
        running.registryDir = parentArtifactDir;
        setOrderState(running, FIRST_ORDER, "queued");

        // Create a separate AbortController for the watcher
        // (the tool's signal completes when we return)
        const watcherAbort = new AbortController();
        running.abortController = watcherAbort;

        // Start widget refresh and status supervision when the first agent launches
        startWidgetRefresh();
        startStatusRefresh(pi);

        // Fire-and-forget: start watching in background
        watchSubagent(running, watcherAbort.signal)
          .then((result) => {
            // Parent shutdown/reload: this session's pi handle is stale and the
            // child may live on (persistent panes). Report nothing.
            if (result.error === "cancelled") return;
            updateWidget();
            const presentation = resolveResultPresentation(result, running.name);
            const final = closeNote(running, userClosedNote(running, result) ?? {
              message: {
                customType: "subagent_result",
                content: presentation,
                display: true,
                details: {
                  name: running.name,
                  task: running.task,
                  agent: running.agent,
                  exitCode: result.exitCode,
                  elapsed: result.elapsed,
                  sessionFile: result.sessionFile,
                  ...(result.sessionId ? { sessionId: result.sessionId } : {}),
                  ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
                  ...(result.claudeSessionId ? { claudeSessionId: result.claudeSessionId } : {}),
                  ...(result.stats ? { stats: result.stats } : {}),
                },
              },
              options: { triggerTurn: true, deliverAs: "steer" },
            });
            pi.sendMessage(final.message, final.options);
          })
          .catch((err) => {
            updateWidget();
            pi.sendMessage(
              {
                customType: "subagent_result",
                content: `Sub-agent "${running.name}" error: ${err?.message ?? String(err)}`,
                display: true,
                details: { name: running.name, task: running.task, error: err?.message },
              },
              { triggerTurn: true, deliverAs: "steer" },
            );
          });

        // Return immediately
        return {
          content: [
            {
              type: "text",
              text:
                `Sub-agent "${params.name}" launched with order ${FIRST_ORDER} and is now running in the background. ` +
                (worktree ? `Isolated worktree: ${worktree.path}; branch: ${worktree.branch} (committed HEAD only). ` : "") +
                `Do NOT generate or assume any results — you have no idea what the sub-agent will do or produce. ` +
                `The results will be delivered to you automatically as a steer message when the sub-agent finishes. ` +
                `Until then, move on to other work or tell the user you're waiting.`,
            },
          ],
          details: {
            id: running.id,
            name: params.name,
            task: params.task,
            agent: params.agent,
            sessionFile: running.sessionFile,
            launchScriptFile: running.launchScriptFile,
            status: "started",
            messageId: FIRST_ORDER,
          },
        };
      },

      renderCall(args, theme) {
        const partialArgs = args as Record<string, unknown>;
        const agentName =
          typeof partialArgs.agent === "string" && partialArgs.agent ? partialArgs.agent : "";
        const name =
          typeof partialArgs.name === "string" && partialArgs.name
            ? partialArgs.name
            : agentName || "(unnamed)";
        const task = typeof partialArgs.task === "string" ? partialArgs.task : "";
        // Only show the agent tag separately when a distinct cosmetic name was given.
        const agent =
          agentName && name !== agentName ? theme.fg("dim", ` (${agentName})`) : "";
        const cwdHint = typeof partialArgs.cwd === "string" && partialArgs.cwd
          ? theme.fg("dim", ` in ${displayPath(partialArgs.cwd)}`)
          : "";
        let text =
          "○ " +
          theme.fg("toolTitle", theme.bold(name)) +
          agent +
          cwdHint;

        // Show a one-line task preview. renderCall is called repeatedly as the
        // LLM generates tool arguments, so args.task grows token by token.
        // We keep it compact here — Ctrl+O on renderResult expands the full content.
        if (task) {
          const firstLine = task.split("\n").find((l: string) => l.trim()) ?? "";
          const preview = firstLine.length > 100 ? firstLine.slice(0, 100) + "…" : firstLine;
          if (preview) {
            text += "\n" + theme.fg("toolOutput", preview);
          }
          const totalLines = task.split("\n").length;
          if (totalLines > 1) {
            text += theme.fg("muted", ` (${totalLines} lines)`);
          }
        }

        return new Text(text, 0, 0);
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const name = details?.name ?? "(unnamed)";

        // "Started" result — tool returned immediately
        if (details?.status === "started") {
          return new Text(
            theme.fg("accent", "⟳") +
              " " +
              theme.fg("toolTitle", theme.bold(name)) +
              theme.fg("dim", " — started"),
            0,
            0,
          );
        }

        // Fallback (shouldn't happen)
        const text = typeof result.content[0]?.text === "string" ? result.content[0].text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },
    });

  // ── subagents_list tool ──
  pi.registerTool({
      name: "subagents_list",
      defaultActive: false,
      label: "List Subagents",
      description:
        "List all available subagent definitions. " +
        "Scans project-local .pi/agents/ and global ~/.pi/agent/agents/. " +
        "Project-local agents override global ones with the same name.",
      promptSnippet:
        "List all available subagent definitions. " +
        "Scans project-local .pi/agents/ and global ~/.pi/agent/agents/. " +
        "Project-local agents override global ones with the same name.",
      parameters: Type.Object({}),

      async execute() {
        const list = discoverAgentDefinitions().filter((agent) => !agent.disableModelInvocation);

        if (list.length === 0) {
          return {
            content: [{ type: "text", text: "No subagent definitions found." }],
            details: { agents: [] },
          };
        }

        const lines = list.map((a) => {
          const badge = a.source === "project" ? " (project)" : "";
          const desc = a.description ? ` — ${a.description}` : "";
          const model = a.model ? ` [${a.model}]` : "";
          return `• ${a.name}${badge}${model}${desc}`;
        });

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          details: { agents: list },
        };
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;
        const agents = details?.agents ?? [];
        if (agents.length === 0) {
          return new Text(theme.fg("dim", "No subagent definitions found."), 0, 0);
        }
        const lines = agents.map((a: any) => {
          const badge = a.source === "project" ? theme.fg("accent", " (project)") : "";
          const desc = a.description ? theme.fg("dim", ` — ${a.description}`) : "";
          const model = a.model ? theme.fg("dim", ` [${a.model}]`) : "";
          return `  ${theme.fg("toolTitle", theme.bold(a.name))}${badge}${model}${desc}`;
        });
        return new Text(lines.join("\n"), 0, 0);
      },
    });



  // ── subagent_message tool ──
  pi.registerTool({
      name: "subagent_message",
      defaultActive: false,
      label: "Message Subagent",
      description:
        "Send a message to a subagent by name. Names are unique within your session and persist after a subagent finishes, " +
        "so the SAME name works whether the subagent is running or finished: if it is still running, your message steers its live session; " +
        "if it has finished, your message resumes that session and continues it. " +
        "`name` is required; `message` is required except for `kind: cancel`. " +
        "Every message has a `kind`: `order` (default) is a work order — the child runs orders one at a time and sends exactly one report per order, tagged with its id (`wo-N`); " +
        "`answer` replies to the child's ask_question and continues its current order (no new report); " +
        "`info` is a heads-up the child sees on its next turn (no turn, no report); " +
        "`cancel` with `re: \"wo-N\"` stops that order (one report with status cancelled). " +
        "The result states the id assigned (e.g. `Order wo-7 queued`). " +
        "Messaging a running subagent returns immediately with that acknowledgement and does NOT, by itself, emit a new result. " +
        "Resuming is a fire-and-forget async call: when the resumed sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up. " +
        "DO NOT poll, sleep, tail logs, or read session files to detect completion — the harness handles delivery. " +
        "DO NOT fabricate or assume results. After calling, either end your turn or work on other independent tasks.",
      promptSnippet:
        "Message a subagent by name: steers it if running, resumes it if finished (same name either way). " +
        "`name` is required; `message` too except for cancel. `kind`: order (default, one report per order), answer (reply to ask_question), info (no turn, no report), cancel (with `re` = order id). " +
        "Do not poll or fabricate results.",
      promptGuidelines: [
        "Use subagent_message kind `info` for heads-ups and context the child does not have to act on: it costs no child turn and produces no report.",
        "Reply to a child's ask_question with kind `answer` and `re` = the question id (e.g. q-3), not a new order. A question marked for the USER must go to the user (ask_user_question); relay their answer.",
        "Stop an order with kind `cancel` and `re` = its id (e.g. wo-7); a closed child cannot be cancelled.",
        "Expect exactly one report per order, tagged with its id (`reports on wo-7`). Don't resend an order that is queued or accepted; wait for its report.",
      ],
      parameters: Type.Object({
        name: Type.String({
          description:
            "Exact display name of the subagent. Steers it if it is still running; resumes its session if it has finished.",
        }),
        message: Type.String({
          description:
            "The message to deliver: a follow-up instruction for a running subagent, or the next task for a resumed session.",
        }),
        kind: Type.Optional(Type.Union(MESSAGE_KINDS.map((kind) => Type.Literal(kind)), {
          description:
            "order (default): work order, one report. answer: reply to ask_question, continues the current order. " +
            "info: heads-up, no turn, no report. cancel: stop the order named in `re`.",
        })),
        re: Type.Optional(Type.String({
          description: "Id this message refers to: the order for cancel (required, e.g. wo-7); the question for answer (e.g. q-3).",
        })),
      }),

      renderCall(args, theme) {
        const target = args.name ?? "(unknown)";
        return new Text(
          "○ " + theme.fg("toolTitle", theme.bold(target)) + theme.fg("dim", " — message"),
          0,
          0,
        );
      },

      renderResult(result, _opts, theme) {
        const details = result.details as any;

        if (details?.status === "steered") {
          return new Text(
            theme.fg("success", "✓") +
              " " +
              theme.fg("toolTitle", theme.bold(details.name ?? "subagent")) +
              theme.fg("dim", " — message delivered"),
            0,
            0,
          );
        }

        if (details?.status === "started") {
          return new Text(
            theme.fg("accent", "⟳") +
              " " +
              theme.fg("toolTitle", theme.bold(details.name ?? "Resume")) +
              theme.fg("dim", " — resumed"),
            0,
            0,
          );
        }

        // Fallback / error
        const text = typeof result.content[0]?.text === "string" ? result.content[0].text : "";
        return new Text(theme.fg("dim", text), 0, 0);
      },

      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        const requestedName = params.name?.trim();
        if (!requestedName) {
          const err = "Provide the subagent's `name` to steer (if running) or resume (if finished).";
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        if (!isMuxAvailable()) {
          return muxUnavailableResult();
        }

        // A spawn of this name may still be launching (parallel tool batch):
        // wait until it registers instead of reporting an unknown name.
        for (let waited = 0; reservedNames.has(requestedName) && waited < 15_000; waited += 100) {
          await new Promise((r) => setTimeout(r, 100));
        }

        // ── Steer a running subagent ──
        // A name that matches a currently-running subagent always steers it.
        const runningMatch = Array.from(runningSubagents.values()).find((r) => r.name === requestedName);
        if (runningMatch) {
          return handleSubagentSteer({ name: requestedName, message: params.message, kind: params.kind, re: params.re });
        }
        const kind = params.kind ?? "order";
        const invalidKind = messageKindError(kind, params.re?.trim() || undefined, params.message?.trim() ?? "");
        if (invalidKind) return { content: [{ type: "text" as const, text: invalidKind }], details: { error: invalidKind } };
        if (kind === "info" || kind === "cancel") {
          const err = `"${requestedName}" is not running, so the ${kind} was not delivered. Send an order to reopen it.`;
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        // ── Resume a finished session by name ──
        let message = params.message;
        const name = requestedName; // identity preservation: the resumed run reclaims its name
        const startTime = Date.now();
        const id = Math.random().toString(16).slice(2, 10);

        // Resolve the name to its session file via this session's registry.
        const parentArtifactDir = getArtifactDir(
          ctx.sessionManager.getSessionDir(),
          ctx.sessionManager.getSessionId(),
        );
        const entry = resolveNameInRegistry(parentArtifactDir, requestedName);
        if (!entry) {
          const known = Object.keys(readNameRegistry(parentArtifactDir));
          const err =
            `No subagent named "${requestedName}" in this session. ` +
            (known.length > 0
              ? `Known subagents: ${known.join(", ")}.`
              : "No subagents have been spawned in this session yet.");
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        const sessionPath = entry.sessionFile;
        if (!sessionPath || !existsSync(sessionPath)) {
          const err =
            `Subagent "${requestedName}" is registered but its session file is gone ` +
            `(${sessionPath}). It cannot be resumed. Spawn a fresh subagent instead.`;
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        // Guard: never resume a session that is still running — two processes
        // mutating the same .jsonl corrupts it. Steer it by name instead.
        for (const r of runningSubagents.values()) {
          if (resolve(r.sessionFile) === resolve(sessionPath)) {
            const err = `Subagent "${requestedName}" is still running as "${r.name}". Your message will steer it; resending as a steer.`;
            return handleSubagentSteer({ name: r.name, message: params.message, kind: params.kind, re: params.re });
          }
        }

        // Reconstruct the sandbox from the snapshot written at spawn time.
        // Without it we cannot safely resume: relaunching bare would load every
        // global extension + the full toolset. Refuse rather than escalate.
        const loadout = readSubagentLoadout(sessionPath);
        if (!loadout) {
          const err =
            `Cannot safely resume "${requestedName}": no sandbox snapshot found for this session ` +
            `(it predates sandboxed resume, or its .loadout.json sidecar was removed). ` +
            `Resuming would relaunch with all global extensions and the full toolset, so this is refused. ` +
            `Re-run the task as a fresh subagent instead.`;
          return { content: [{ type: "text" as const, text: err }], details: { error: err } };
        }

        const { autoExit, interactive } = resolveResumeLaunchBehavior(loadout);
        const resumedSessionId = entry.sessionId ?? getSessionId(sessionPath) ?? requestedName;

        // Record entry count before resuming so we can extract new messages.
        // Count lines cheaply (no per-line JSON.parse) so resuming a large
        // transcript doesn't block the UI.
        const entryCountBefore = countSessionEntryLines(sessionPath);

        const resumeCwd = !autoExit ? canonicalDir(loadout.cwd ?? ctx.cwd) : undefined;
        if (resumeCwd) {
          const occupied = occupiedReopenError(name, resumeCwd);
          if (occupied) return occupied;
          if (launchingDirectories.has(resumeCwd)) {
            return { content: [{ type: "text", text: `A child is already launching in ${resumeCwd}.` }], details: { error: "directory launch in progress" } };
          }
          launchingDirectories.add(resumeCwd);
        }
        let surface: string;
        let orderId = FIRST_ORDER;
        try {
          const approvedTask = await approvePane(ctx, _signal, `Reopen ${name}`, [
            `Directory: ${displayPath(loadout.cwd ?? ctx.cwd)}`,
          ], message);
          if (approvedTask === undefined) {
            return { content: [{ type: "text", text: "Child reopen not approved. No pane created." }], details: { error: "approval required" } };
          }
          message = approvedTask;
          surface = createSurface(name, loadout.cwd ?? ctx.cwd);
          // The reopen message is the child's next order (an answer to a closed child reopens it as one).
          orderId = allocateMessageId(parentArtifactDir, name, "order") ?? FIRST_ORDER;
          await new Promise<void>((resolve) => setTimeout(resolve, getShellReadyDelayMs()));
        } finally {
          if (resumeCwd) launchingDirectories.delete(resumeCwd);
        }

        // A pane opened above must not outlive a failed launch.
        let activityFile: string;
        let launchScriptFile: string;
        try {
          // Build pi resume command
          const parts = ["pi", "--session", shellEscape(sessionPath)];

          // Load subagent-done extension so the agent can self-terminate if needed
          const subagentDonePath = join(SUBAGENTS_DIR, "subagent-done.ts");
          parts.push("-e", shellEscape(subagentDonePath));

          const sessionId = ctx.sessionManager.getSessionId();
          const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), sessionId);
          activityFile = getSubagentActivityFile(artifactDir, id);
          mkdirSync(dirname(activityFile), { recursive: true });

          // Replay the model, identity, and default-deny tool/extension sandbox.
          applySandboxToParts(parts, loadout, { artifactDir, name });

          let resumeMsgFile: string | undefined;
          if (params.message) {
            const msgTimestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
            resumeMsgFile = join(
              artifactDir,
              "subagent-resume",
              `${name
                .toLowerCase()
                .replace(/[^a-z0-9\s-]/g, "")
                .replace(/\s+/g, "-")
                .replace(/-+/g, "-")
                .replace(/^-|-$/g, "") || "resume"}-${msgTimestamp}.md`,
            );
            mkdirSync(dirname(resumeMsgFile), { recursive: true });
            writeFileSync(resumeMsgFile, message, "utf8");
            parts.push(shellEscape(`@${resumeMsgFile}`));
          }

          // Build env prefix — replay the snapshot's config dir + spawn whitelist
          // so the resumed process resolves the same agents/extensions and keeps
          // the same nested-spawn restriction it originally ran with.
          const resumeEnvParts: string[] = [];
          const resumeAgentDir = loadout.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? null;
          if (resumeAgentDir) {
            resumeEnvParts.push(`PI_CODING_AGENT_DIR=${shellEscape(resumeAgentDir)}`);
          }
          if (loadout.spawnable && loadout.spawnable.length > 0) {
            resumeEnvParts.push(`PI_SUBAGENT_ALLOWED=${shellEscape(loadout.spawnable.join(","))}`);
          }
          if (loadout.agent) {
            resumeEnvParts.push(`PI_SUBAGENT_AGENT=${shellEscape(loadout.agent)}`);
          }
          resumeEnvParts.push(...goalEnvParts(loadout.agent, message));
          resumeEnvParts.push(`PI_SUBAGENT_NAME=${shellEscape(name)}`);
          resumeEnvParts.push(`PI_SUBAGENT_ORDER=${orderId}`);
          resumeEnvParts.push(`PI_SUBAGENT_SESSION=${shellEscape(sessionPath)}`);
          resumeEnvParts.push(`PI_SUBAGENT_ID=${shellEscape(id)}`);
          resumeEnvParts.push(`PI_SUBAGENT_ACTIVITY_FILE=${shellEscape(activityFile)}`);
          if (autoExit) {
            resumeEnvParts.push(`PI_SUBAGENT_AUTO_EXIT=1`);
          }
          const resumeEnvPrefix = resumeEnvParts.join(" ") + " ";

          // Resume in the subagent's original cwd so its tools (safe_bash, edits)
          // operate where they did before.
          const resumeCdPrefix = loadout.cwd ? `cd ${shellEscape(loadout.cwd)} && ` : "";

          const command = `${resumeCdPrefix}${resumeEnvPrefix}${parts.join(" ")}; echo '__SUBAGENT_DONE_'$?'__'`;
          launchScriptFile = join(
            artifactDir,
            "subagent-scripts",
            `${name
              .toLowerCase()
              .replace(/[^a-z0-9\s-]/g, "")
              .replace(/\s+/g, "-")
              .replace(/-+/g, "-")
              .replace(/^-|-$/g, "") || "resume"}-resume-${Date.now()}.sh`,
          );
          sendLongCommand(surface, command, {
            scriptPath: launchScriptFile,
            scriptPreamble: [
              `# Subagent resume script for ${name}`,
              `# Generated: ${new Date().toISOString()}`,
              `# Session: ${sessionPath}`,
              `# Surface: ${surface}`,
              ...(resumeMsgFile ? [`# Resume message file: ${resumeMsgFile}`] : []),
            ].join("\n"),
          });
        } catch (err) {
          try { closeSurface(surface); } catch {}
          throw err;
        }

        // Register as a running subagent for widget tracking
        const running: RunningSubagent = {
          id,
          name,
          agent: loadout.agent ?? undefined,
          task: message,
          surface,
          startTime,
          sessionFile: sessionPath,
          launchScriptFile,
          activityFile,
          interactive,
          persistent: !autoExit,
          cwd: resumeCwd ?? loadout.cwd ?? undefined,
          sourceCwd: loadout.sourceCwd,
          intent: loadout.intent,
          registryDir: parentArtifactDir,
          statusState: createStatusState({
            source: "pi",
            startTimeMs: startTime,
          }),
        };
        setOrderState(running, orderId, "queued");
        runningSubagents.set(id, running);
        labelChild(running, ctx.sessionManager.getSessionId());
        startWidgetRefresh();
        startStatusRefresh(pi);

        // Fire-and-forget watcher
        const watcherAbort = new AbortController();
        running.abortController = watcherAbort;

        watchSubagent(running, watcherAbort.signal)
          .then((result) => {
            if (result.error === "cancelled") return; // parent shutdown/reload — see spawn path
            updateWidget();
            const note = userClosedNote(running, { ...result, sessionId: resumedSessionId });
            if (note) {
              const final = closeNote(running, note);
              return pi.sendMessage(final.message, final.options);
            }

            const allEntries = getNewEntries(sessionPath, entryCountBefore);
            const summary = findLastAssistantMessage(allEntries) ??
              (result.errorMessage
                ? `Subagent error: ${result.errorMessage}`
                : result.exitCode !== 0
                  ? `Resumed session exited with code ${result.exitCode}`
                  : "Resumed session exited without new output");
            const presentation = resolveResultPresentation(
              { ...result, summary, sessionFile: sessionPath, sessionId: resumedSessionId },
              name,
            );

            const final = closeNote(running, {
              message: {
                customType: "subagent_result",
                content: presentation,
                display: true,
                details: {
                  name,
                  task: message,
                  exitCode: result.exitCode,
                  elapsed: result.elapsed,
                  sessionFile: sessionPath,
                  sessionId: resumedSessionId,
                  ...(result.errorMessage ? { errorMessage: result.errorMessage } : {}),
                },
              },
              options: { triggerTurn: true, deliverAs: "steer" },
            });
            pi.sendMessage(final.message, final.options);
          })
          .catch((err) => {
            updateWidget();
            pi.sendMessage(
              {
                customType: "subagent_result",
                content: `Resume error: ${err?.message ?? String(err)}`,
                display: true,
                details: { name, error: err?.message },
              },
              { triggerTurn: true, deliverAs: "steer" },
            );
          });

        return {
          content: [{ type: "text", text: `Order ${orderId} queued for "${name}"; its session reopens in a new pane. Expect exactly one report on ${orderId}.` }],
          details: {
            messageId: orderId,
            id,
            name,
            sessionId: resumedSessionId,
            sessionFile: sessionPath,
            launchScriptFile,
            status: "started",
          },
        };
      },
    });

  // /flock — the single user command (menu, direct form, completions); children register their own.
  const findChild = (ctx: ExtensionContext, name: string) => {
    const child = [...runningSubagents.values()].find((item) => item.name === name);
    if (!child) ctx.ui.notify(`No open child named ${name}`, "warning");
    return child;
  };
  const flockHost: FlockHost = {
    state: (ctx) => {
      const now = Date.now();
      return {
        children: [...runningSubagents.values()].map((child) => {
          const state = childWidgetState(child, now);
          const orders = openOrdersLabel(child);
          return { name: child.name, label: [`${paneBadge(child.surface)?.label ?? "◆"} ${child.name}`, WIDGET_STATE_NAMES[state] ?? state, orders].filter(Boolean).join(" · ") };
        }),
        goal: readGoal(ctx),
        flockOn: isOrchestrating(),
        autoApprove,
      };
    },
    profiles: () => discoverAgentDefinitions().map(({ name, description }) => ({ name, description })),
    progress: (ctx) => showProgress(ctx, progressState(ctx)),
    legend: (ctx) => showScrollView(ctx, (theme) => theme.bold("Legend · what the colours mean"), legendLines()),
    focus: (ctx, name) => {
      const child = findChild(ctx, name);
      if (!child) return;
      try { focusSurface(child.surface); } catch { ctx.ui.notify(`Pane ${child.surface} is no longer available`, "warning"); }
    },
    peek: async (ctx, name) => {
      const child = findChild(ctx, name);
      if (!child) return;
      try {
        if (!peekSurface(child.surface, `${paneBadge(child.surface)?.label ?? "◆"} ${child.name}`)) await peekOverlay(ctx, child.name, capturePane(child.surface));
      } catch { ctx.ui.notify(`Pane ${child.surface} is no longer available`, "warning"); }
    },
    // The pane watcher sees the pane vanish and reports the close as usual.
    close: (ctx, name) => {
      const child = findChild(ctx, name);
      if (!child) return;
      try { closeSurface(child.surface); } catch { ctx.ui.notify(`Pane ${child.surface} is no longer available`, "warning"); }
    },
    goal: (ctx, command, text) => runGoal(pi, ctx, command, text),
    dashboard: () => {
      if (Date.now() - panelStateAt >= SLOW_WIDGET_TICK_MS) updateWidget();
      return dashboardView();
    },
    message: (ctx, name, kind, text, re) => {
      const result = sendUserMessage({ name, kind, message: text, re });
      if ("error" in result.details) ctx.ui.notify(result.content[0].text, "warning");
    },
    spawn: (ctx, agentName, task) => {
      if (!loadAgentDefaults(agentName)) {
        ctx.ui.notify(`Agent "${agentName}" not found in ~/.pi/agent/agents/ or .pi/agents/`, "error");
        return;
      }
      const taskText = task || `You are the ${agentName} agent. Wait for instructions.`;
      const displayName = agentName[0].toUpperCase() + agentName.slice(1);
      pi.sendUserMessage(`Use subagent with agent: "${agentName}", name: "${displayName}", task: ${JSON.stringify(taskText)}`);
    },
    setFlock: (ctx, on) => {
      setOrchestrating(on, true);
      pi.appendEntry(ORCHESTRATE_ENTRY, { on });
      ctx.ui.notify(`Flock mode ${on ? "on" : "off"}`, "info");
    },
    setAuto: (ctx, on) => {
      if (!ctx.hasUI || !isOrchestrating()) {
        ctx.ui.notify("Auto-approval requires flock mode in the parent pane.", "warning");
        return;
      }
      autoApprove = on;
      updateWidget();
      ctx.ui.notify(autoApprove ? "Auto-approval on: new children and worktrees can launch without asking." : "Auto-approval off: new launches require approval.", "info");
    },
  };
  if (!process.env.PI_SUBAGENT_SESSION) {
    pi.registerCommand("flock", {
      description: "Flock dashboard: children, messages, goal, spawn, modes",
      getArgumentCompletions: (prefix) => latestCtx ? flockCompletions(prefix, flockHost.state(latestCtx), flockHost.profiles) : null,
      handler: (args, ctx) => runFlock(args, ctx, flockHost),
    });
    pi.registerShortcut(FLOCK_SHORTCUT, { description: "Open the flock dashboard", handler: (ctx) => runFlock("", ctx, flockHost) });
  }

  // ── subagent_result message renderer ──
  pi.registerMessageRenderer("subagent_result", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const exitCode = details.exitCode ?? 0;
        const errorMessage = typeof details.errorMessage === "string" ? details.errorMessage : "";
        const closed = !!details.closed;
        const failed = !closed && (exitCode !== 0 || !!errorMessage);
        const elapsed = details.elapsed != null ? formatElapsed(details.elapsed) : "?";
        const bgFn = failed
          ? (text: string) => theme.bg("toolErrorBg", text)
          : (text: string) => theme.bg("toolSuccessBg", text);
        const stats = (details.stats ?? null) as SessionStats | null;
        const icon = failed ? stateFg("failed", "✗") : stateFg("done", "✓");
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const modelTag = stats?.model ? theme.fg("dim", ` (${stats.model})`) : "";
        const titleSegment = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag}${modelTag} ${theme.fg("dim", "—")} `;

        // Success: icon already conveys "completed", so show "N tools · duration"
        // like the in-process extension. Failure: surface the failure reason.
        let header: string;
        if (failed) {
          const reason = errorMessage === PANE_CLOSED
            ? "failed (pane closed)"
            : errorMessage ? "failed (provider/agent error)" : `failed (exit ${exitCode})`;
          header = `${titleSegment}${stateFg("failed", reason)} ${theme.fg("dim", `· ${elapsed}`)}`;
        } else if (closed) {
          header = `${titleSegment}${theme.fg("dim", `closed by the user · ${elapsed}`)}`;
        } else {
          const toolPart = stats ? `${stats.toolCount} tools · ${elapsed}` : elapsed;
          header = `${titleSegment}${theme.fg("dim", toolPart)}`;
        }

        // Usage line: ↑in ↓out R… W… $cost · context-gauge (color-coded by %).
        let usageLine: string | null = null;
        if (stats) {
          const segs = formatUsageSegments(stats).map((s) => theme.fg("dim", s));
          if (stats.contextTokens > 0) {
            const window = contextWindowFor(stats.model);
            const ctxStr = formatContextUsage(stats.contextTokens, window);
            const pct = window ? (stats.contextTokens / window) * 100 : 0;
            const coloredCtx =
              pct > 90 ? theme.fg("error", ctxStr) : pct > 70 ? theme.fg("warning", ctxStr) : theme.fg("dim", ctxStr);
            segs.push(coloredCtx);
          }
          if (segs.length > 0) usageLine = segs.join(theme.fg("dim", " "));
        }

        const rawContent = typeof message.content === "string" ? message.content : "";

        // Clean summary (remove follow-up ref and leading label for display)
        const summary = closed ? "" : rawContent
          .replace(/\n\nFollow up with subagent_message[\s\S]+$/, "")
          .replace(`Sub-agent "${name}" completed (${elapsed}).\n\n`, "")
          .replace(`Sub-agent "${name}" failed (exit code ${exitCode}).\n\n`, "")
          .replace(
            new RegExp(
              `^Sub-agent "${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}" failed after ${elapsed} \\((provider/agent error — auto-retry exhausted|pane closed before it finished)\\)\\.\\n\\n`,
            ),
            "",
          );

        // Build content for the box
        const contentLines = [header];
        if (usageLine) contentLines.push(usageLine);

        if (options.expanded) {
          // Full view: complete summary + session info
          if (summary) {
            for (const line of summary.split("\n")) {
              contentLines.push(line.slice(0, width - 6));
            }
          }
          if (details.name || details.sessionFile) {
            contentLines.push("");
            if (details.name) {
              contentLines.push(
                theme.fg(
                  "dim",
                  `Follow up:  subagent_message({ name: "${details.name}", message: "…" })`,
                ),
              );
            }
            if (details.sessionFile) {
              contentLines.push(theme.fg("muted", `Session file: ${displayPath(details.sessionFile)}`));
            }
          }
        } else {
          // Collapsed: preview + expand hint
          if (summary) {
            const previewLines = summary.split("\n").slice(0, 5);
            for (const line of previewLines) {
              contentLines.push(theme.fg("dim", line.slice(0, width - 6)));
            }
            const totalLines = summary.split("\n").length;
            if (totalLines > 5) {
              contentLines.push(theme.fg("muted", `… ${totalLines - 5} more lines`));
            }
          }
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        // Render via Box for background + padding, with blank line above for separation
        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_status message renderer ──
  pi.registerMessageRenderer("subagent_status", (message, options, theme) => {
    const details = message.details as any;
    const lines = Array.isArray(details?.lines) ? details.lines : [];
    const overflow = typeof details?.overflow === "number" ? details.overflow : 0;
    if (lines.length === 0 && overflow === 0) return undefined;

    return {
      render(width: number): string[] {
        const lineWidth = Math.max(0, width - 6);
        const contentLines = [
          `${stateFg("working", "•")} ${theme.fg("toolTitle", theme.bold("Subagent status"))}`,
          ...lines.map((line: string) => theme.fg("dim", truncateToWidth(line, lineWidth))),
        ];

        if (overflow > 0) {
          contentLines.push(theme.fg("muted", `+${overflow} more running.`));
        }
        if (!options.expanded) {
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_takeover message renderer (P-10, display-only) ──
  pi.registerMessageRenderer("subagent_takeover", (message, _options, theme) => ({
    render(width: number): string[] {
      const text = typeof message.content === "string" ? message.content : "";
      return ["", stateFg("ready", truncateToWidth(`  ↪ ${text}`, width))];
    },
  }));

  // ── flock_user_message renderer (display-only note of a dashboard send) ──
  pi.registerMessageRenderer("flock_user_message", (message) => ({
    invalidate() {},
    render(width: number): string[] {
      const text = typeof message.content === "string" ? message.content : "";
      return ["", stateFg("ready", truncateToWidth(`  ✉ ${text}`, width))];
    },
  }));

  // ── subagent_undelivered message renderer ──
  pi.registerMessageRenderer("subagent_undelivered", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const messages: string[] = details.messages ?? [];
        const openOrders: string[] = details.openOrders ?? [];
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const open = [
          messages.length ? `${messages.length} undelivered message(s)` : "",
          openOrders.length ? `${openOrders.length} unreported order(s)` : "",
        ].filter(Boolean).join(", ") || "inbox not checked";
        const header = `${stateFg("failed", "!")} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ` +
          stateFg("failed", `— closed with ${open}`);
        const contentLines = [header];
        if (options.expanded) {
          contentLines.push("", typeof message.content === "string" ? message.content : messages.join("\n\n"));
        } else {
          contentLines.push(theme.fg("dim", (messages[0] ?? openOrders[0] ?? "").split("\n")[0].slice(0, width - 10)));
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }
        const box = new Box(1, 1, (text: string) => theme.bg("toolErrorBg", text));
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_question message renderer ──
  pi.registerMessageRenderer("subagent_question", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;

    return {
      render(width: number): string[] {
        const name = details.name ?? "subagent";
        const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
        const bgFn = (text: string) => theme.bg("toolSuccessBg", text);

        const icon = stateFg("question", "?");
        const ids = [details.id, details.re ? `re ${details.re}` : ""].filter(Boolean).join(" ");
        const userTag = details.audience === "user" ? ` ${stateFg("question", "→ user")} ${theme.bold(theme.inverse(stateFg("question", " YOU ")))}` : "";
        const header = `${icon} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ${theme.fg("dim", `— asks ${ids || "a question"}`)}${userTag}`;

        const contentLines = [header];

        if (options.expanded) {
          contentLines.push("");
          contentLines.push(details.question ?? "");
          contentLines.push("");
          contentLines.push(
            theme.fg("dim", `Reply: subagent_message({ name: "${name}", kind: "answer"${details.id ? `, re: "${details.id}"` : ""}, message: "…" })`),
          );
        } else {
          const preview = (details.question ?? "").split("\n")[0].slice(0, width - 10);
          contentLines.push(theme.fg("dim", preview));
          contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
        }

        const box = new Box(1, 1, bgFn);
        box.addChild(new Text(contentLines.join("\n"), 0, 0));
        return ["", ...box.render(width)];
      },
    };
  });

  // ── subagent_report message renderer ──
  pi.registerMessageRenderer("subagent_report", (message, options, theme) => {
    const details = message.details as any;
    if (!details) return undefined;
    return {
      render(width: number): string[] {
        return renderReportLines(details, typeof message.content === "string" ? message.content : "", options.expanded, width, theme);
      },
    };
  });

}

const REPORT_BADGES: Record<ReportStatus, { glyph: string; phase: StatePhase }> = {
  done: { glyph: "✓", phase: "done" },
  partial: { glyph: "◐", phase: "interrupted" },
  blocked: { glyph: "!", phase: "failed" },
  failed: { glyph: "✗", phase: "failed" },
  cancelled: { glyph: "⊘", phase: "ready" },
  unknown: { glyph: "◆", phase: "review" },
};

/** `subagent_report` box: header with order id and status chip; prose collapsed to a preview. */
function renderReportLines(details: any, content: string, expanded: boolean, width: number, theme: any): string[] {
  const name = details.name ?? "subagent";
  const fields = details.fields;
  const status: ReportStatus = fields?.status ?? (details.status === "cancelled" ? "cancelled" : "unknown");
  const badge = REPORT_BADGES[status] ?? REPORT_BADGES.unknown;
  const agentTag = details.agent ? theme.fg("dim", ` (${details.agent})`) : "";
  const chip = fields ? formatReportChip(fields) : details.status ?? "";
  const meta = [
    details.re ? theme.fg("dim", details.re) : "",
    chip ? stateFg(badge.phase, chip) : "",
    details.aborted ? theme.fg("dim", "aborted") : "",
  ].filter(Boolean).join(theme.fg("dim", " · "));
  const header = `${stateFg(badge.phase, badge.glyph)} ${theme.fg("toolTitle", theme.bold(name))}${agentTag} ` +
    `${theme.fg("dim", "— reports")}${meta ? ` ${meta}` : ""}`;
  // The prose follows the one-line content header.
  const body = content.replace(/^[^\n]*\n\n/, "");
  const lines = body.split("\n");
  const contentLines = [truncateToWidth(header, Math.max(0, width - 4))];
  if (expanded) {
    contentLines.push("", ...lines);
  } else {
    contentLines.push(...lines.slice(0, 5).map((line) => theme.fg("dim", truncateToWidth(line, Math.max(0, width - 6)))));
    if (lines.length > 5) contentLines.push(theme.fg("muted", `… ${lines.length - 5} more lines`));
    contentLines.push(theme.fg("muted", keyHint("app.tools.expand", "to expand")));
  }
  const box = new Box(1, 1, (text: string) => theme.bg("customMessageBg", text));
  box.addChild(new Text(contentLines.join("\n"), 0, 0));
  return ["", ...box.render(width)];
}
