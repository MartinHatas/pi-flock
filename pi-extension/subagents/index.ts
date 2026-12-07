import { approvePane } from "./approval.ts";
import { workOrderGoal } from "./subagent-done.ts";
import type { ExtensionAPI, ExtensionContext } from "@mariozechner/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { Text, truncateToWidth } from "@mariozechner/pi-tui";
import { basename, dirname, join } from "node:path";
import {
  writeFileSync,
  existsSync,
  mkdirSync,
} from "node:fs";
import { latestRecap, PROGRESS_CHANGED, showProgress, showScrollView, type ProgressState } from "./progress.ts";
import { frameRow } from "./frame.ts";
import { goalBadges, readGoal, registerGoal, runGoal } from "./goal.ts";
import { FLOCK_SHORTCUT, flockCompletions, runFlock, type FlockHost } from "./flock-command.ts";
import { createIntentWorktree } from "./worktree.ts";
import { displayPath } from "./display.ts";
import { MESSAGE_KINDS } from "./reports.ts";
import {
  isTmuxAvailable,
  TMUX_SETUP_HINT,
  createSurface,
  sendLongCommand,
  closeSurface,
  shellEscape,
  focusSurface,
  markChildPane,
  markLeadPane,
  unmarkLeadPane,
  paneBadge,
  readChildPanes,
  peekSurface,
  capturePane,
} from "./tmux.ts";

import {
  countSessionEntryLines,
  getSessionId,
  readNameRegistry,
  readSubagentLoadout,
  allocateMessageId,
  registerName,
  resolveNameInRegistry,
  writeSubagentLoadout,
  type SubagentLoadout,
} from "./session.ts";
import {
  classifyStatus,
  createStatusState,
} from "./status.ts";
import {
  getSubagentActivityFile,
} from "./activity.ts";
import {
  buildSubagentToolAllowlist,
  canonicalDir,
  discoverAgentDefinitions,
  getToolExtensionPath,
  loadAgentDefaults,
  registerToolExtension,
  resolveEffectiveInteractive,
  resolveSubagentPaths,
  SPAWNING_TOOLS,
  SUBAGENT_ALLOWLIST,
  SUBAGENTS_DIR,
  SubagentParams,
} from "./agents.ts";

import {
  childPhases,
  CLOSE_ON_SHUTDOWN,
  latestCtx,
  POLL_ABORT_KEY,
  runningSubagents,
  setLatestCtx,
  setLatestPi,
  STATUS_INTERVAL_KEY,
  onWidgetRefresh,
  stopTimer,
  WIDGET_INTERVAL_KEY,
  type RunningSubagent,
} from "./state.ts";

import {
  formatTokens,
  contextWindowFor,
  formatContextUsage,
  formatUsageSegments,
  registerMessageRenderers,
} from "./renderers.ts";

import {
  childOrders,
  closeNote,
  deliverPendingQuestion,
  deliverPendingReport,
  handleOccupiedSpawn,
  handleSubagentSteer,
  messageKindError,
  openOrders,
  openOrdersLabel,
  resolveRunningByName,
  sendDueReminders,
  sendUserMessage,
  setOrderState,
  steerSubagent,
  userClosedNote,
} from "./orders.ts";

import {
  completionMessage,
  reportWhenDone,
  resolveResultPresentation,
  shouldCloseAfterWatchError,
  startStatusRefresh,
  stopStatusRefresh,
} from "./watch.ts";

import {
  childWidgetState,
  dashboardView,
  formatStateCounts,
  isWorktreeMerged,
  legendLines,
  panelHeader,
  panelStateAt,
  refreshRecaps,
  renderFlockPanelLines,
  setPanelStateReader,
  SLOW_WIDGET_TICK_MS,
  sortWidgetRows,
  startWidgetRefresh,
  stopWidgetRefresh,
  updateWidget,
  WIDGET_PHASE,
  WIDGET_STATE_NAMES,
  widgetGlyph,
  widgetIcon,
  widgetRowLabel,
  widgetState,
  widgetTickMs,
} from "./panel.ts";

export { registerToolExtension };

// Survive /reload: clear timers and abort poll loops from the previous module load.
// /reload re-imports this file, giving fresh module-level state, but closures from
// the old module keep running. See https://github.com/HazAT/pi-interactive-subagents/issues/5
{
  stopTimer(WIDGET_INTERVAL_KEY);
  stopTimer(STATUS_INTERVAL_KEY);
  const prevAbort = (globalThis as any)[POLL_ABORT_KEY] as AbortController | undefined;
  if (prevAbort) prevAbort.abort();
  (globalThis as any)[POLL_ABORT_KEY] = new AbortController();
}
onWidgetRefresh(updateWidget);

/** Custom session entry recording flock mode on/off (`/flock on|off`). */
const ORCHESTRATE_ENTRY = "subagents-orchestrate";

// Expose registration on a process-global so project-local extensions loaded
// via jiti (separate module instances) can reach this shared map. Set at module
// load so it's available before any `session_start` listener runs.
(globalThis as any).__pi_interactive_subagents = {
  registerToolExtension,
};

function getDefaultSessionDirFor(cwd: string, agentDir: string): string {
  const safePath = `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  const sessionDir = join(agentDir, "sessions", safePath);
  if (!existsSync(sessionDir)) {
    mkdirSync(sessionDir, { recursive: true });
  }
  return sessionDir;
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

/** File-name slug of a child name: lowercase, hyphen-separated, `fallback` when empty. */
function slug(name: string | undefined, fallback: string): string {
  return (name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || fallback;
}

/** File-name timestamp to the second, e.g. `2026-12-06T20-52-32`. */
function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

function muxUnavailableResult() {
  return {
    content: [
      {
        type: "text" as const,
        text: `Subagents require tmux. ${TMUX_SETUP_HINT}`,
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
    const spPath = join(opts.artifactDir, `context/${slug(opts.name, "subagent")}-sysprompt-${stamp()}.md`);
    mkdirSync(dirname(spPath), { recursive: true });
    writeFileSync(spPath, loadout.identity, "utf8");
    parts.push(flag, shellEscape(spPath));
  }

  // Default-deny: disable global extension discovery and re-enable only the
  // extensions backing the whitelisted tools. A null allowlist means the spawn
  // was intentionally unrestricted and is replayed as-is.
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

/**
 * Build the positional prompt args for a Pi CLI subagent launch.
 *
 * The task arrives as an @file artifact. Pi's buildInitialMessage()
 * concatenates @file content with messages[0] into one initial prompt. That breaks
 * /skill: expansion because the message no longer starts with "/skill:". Only
 * messages[1..] are sent as separate follow-up prompts where /skill: is recognized.
 *
 * When there are skill prompts, we prepend an empty
 * first positional message so that /skill: args land in messages[1..] and arrive
 * as standalone prompts in the child session.
 */
function buildPiPromptArgs(params: {
  effectiveSkills?: string;
  taskArg: string;
}): string[] {
  const skillPrompts = (params.effectiveSkills ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((skill) => `/skill:${skill}`);

  return [
    ...(skillPrompts.length > 0 ? [""] : []),
    ...skillPrompts,
    params.taskArg,
  ];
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

/** Reopening closed child `name` in `cwd` must not steer a different running child there. */
function occupiedReopenError(name: string, cwd: string) {
  const existing = [...runningSubagents.values()].find((r) => r.persistent && r.cwd && canonicalDir(r.cwd) === cwd);
  if (!existing) return undefined;
  const err = `Cannot reopen "${name}": ${cwd} is in use by running child "${existing.name}". Message "${existing.name}" instead, or close it first.`;
  return { content: [{ type: "text" as const, text: err }], details: { error: "occupied", existing: existing.name } };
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
  buildChildCommand,
  completionMessage,
  slug,
  stamp,
  borderLine: frameRow,
  refreshRecaps,
  childOrders,
  setOrderState,
  getShellReadyDelayMs,
  renderFlockPanelLines,
  dashboardView,
  childPaneLabel,
  sendUserMessage,
  loadAgentDefaults,
  discoverAgentDefinitions,
  resolveEffectiveInteractive,
  buildSubagentToolAllowlist,
  applySandboxToParts,
  buildPiPromptArgs,
  getToolExtensionPath,
  resolveRunningByName,
  canonicalDir,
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
  childOrders,
  setOrderState,
  openOrdersLabel,
  closeOrphanOnThrow,
  resolveResumeLaunchBehavior,
  runningSubagents,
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
  widgetGlyph,
  WIDGET_PHASE,
};

/**
 * Launch a subagent: creates the multiplexer pane, builds the command, and
 * sends it. Returns a RunningSubagent — does NOT poll.
 *
 * Call reportWhenDone() on the returned object to observe completion.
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

/**
 * The pane command, launch script and running record of a child, shared by
 * spawn and reopen (`resume`) so their env can't drift. Writes the
 * task/message file (when `prompt` is given) and the system-prompt file; the
 * caller sends the command and registers the record.
 */
function buildChildCommand(c: {
  id: string;
  name: string;
  surface: string;
  sessionFile: string;
  artifactDir: string;
  loadout: SubagentLoadout;
  /** Order id the child reports on (`re`): wo-1 for a spawn, the next order for a reopen. */
  order: string;
  /** Order text: the record's task and the source of the repo Goal line. */
  task: string;
  /** Text handed to the child as its first `@file` prompt; none when omitted. */
  prompt?: string;
  skills?: string;
  autoExit: boolean;
  interactive: boolean;
  cwd?: string;
  startTime: number;
  resume?: boolean;
}): { command: string; script: { scriptPath: string; scriptPreamble: string }; running: RunningSubagent } {
  const { id, name, surface, sessionFile, artifactDir, loadout } = c;
  const activityFile = getSubagentActivityFile(artifactDir, id);
  mkdirSync(dirname(activityFile), { recursive: true });

  const parts = ["pi", "--session", shellEscape(sessionFile), "-e", shellEscape(join(SUBAGENTS_DIR, "subagent-done.ts"))];
  // Model, identity and the default-deny tool/extension restriction from the loadout.
  applySandboxToParts(parts, loadout, { artifactDir, name });
  let promptFile: string | undefined;
  if (c.prompt !== undefined) {
    promptFile = c.resume
      ? join(artifactDir, "subagent-resume", `${slug(name, "resume")}-${stamp()}.md`)
      : join(artifactDir, `context/${slug(name, "subagent")}-${stamp()}.md`);
    mkdirSync(dirname(promptFile), { recursive: true });
    writeFileSync(promptFile, c.prompt, "utf8");
    for (const arg of buildPiPromptArgs({ effectiveSkills: c.skills, taskArg: `@${promptFile}` })) parts.push(shellEscape(arg));
  }

  // The loadout's config dir and spawn allowlist: the child resolves the same agents/extensions.
  const agentDir = loadout.agentDir ?? process.env.PI_CODING_AGENT_DIR;
  const env = [
    ...(agentDir ? [`PI_CODING_AGENT_DIR=${shellEscape(agentDir)}`] : []),
    ...(loadout.spawnable?.length ? [`PI_SUBAGENT_ALLOWED=${shellEscape(loadout.spawnable.join(","))}`] : []),
    `PI_SUBAGENT_NAME=${shellEscape(name)}`,
    `PI_SUBAGENT_ORDER=${c.order}`,
    ...goalEnvParts(loadout.agent ?? undefined, c.task),
    ...(loadout.agent ? [`PI_SUBAGENT_AGENT=${shellEscape(loadout.agent)}`] : []),
    ...(c.autoExit ? ["PI_SUBAGENT_AUTO_EXIT=1"] : []),
    `PI_SUBAGENT_SESSION=${shellEscape(sessionFile)}`,
    `PI_SUBAGENT_ID=${shellEscape(id)}`,
    `PI_SUBAGENT_ACTIVITY_FILE=${shellEscape(activityFile)}`,
    `PI_SUBAGENT_SURFACE=${shellEscape(surface)}`,
  ];
  const cd = loadout.cwd ? `cd ${shellEscape(loadout.cwd)} && ` : "";
  const command = `${cd}${env.join(" ")} ${parts.join(" ")}; echo '__SUBAGENT_DONE_'$?'__'`;
  const scriptPath = join(
    artifactDir,
    "subagent-scripts",
    c.resume ? `${slug(name, "resume")}-resume-${Date.now()}.sh` : `${slug(name, "subagent")}-${id}.sh`,
  );
  const scriptPreamble = [
    `# Subagent ${c.resume ? "resume" : "launch"} script for ${name}`,
    `# Generated: ${new Date().toISOString()}`,
    `# Session: ${sessionFile}`,
    `# Surface: ${surface}`,
    ...(c.resume && promptFile ? [`# Resume message file: ${promptFile}`] : []),
  ].join("\n");

  const running: RunningSubagent = {
    id,
    name,
    task: c.task,
    agent: loadout.agent ?? undefined,
    surface,
    startTime: c.startTime,
    sessionFile,
    launchScriptFile: scriptPath,
    activityFile,
    interactive: c.interactive,
    persistent: !c.autoExit,
    cwd: c.cwd,
    sourceCwd: loadout.sourceCwd,
    intent: loadout.intent,
    statusState: createStatusState({ startTimeMs: c.startTime }),
  };
  return { command, script: { scriptPath, scriptPreamble }, running };
}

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
  const effectiveInteractive = resolveEffectiveInteractive(agentDefs);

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

  // Build the task message: wrapper instructions around the task, handed off as an artifact.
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
  const fullTask = `${roleBlock}\n\n${modeHint}\n\n${task}\n\n${summaryInstruction}`;

  // Resolve the config dir the child sees: a target-local .pi/agent/ wins,
  // else the propagated global dir. Captured once so the launch env and the
  // resume snapshot agree.
  const resolvedAgentDir =
    localAgentDir && existsSync(localAgentDir)
      ? localAgentDir
      : process.env.PI_CODING_AGENT_DIR ?? null;

  // Default-deny model: when an agent restricts its tools (or is granted the
  // spawning toolset), we disable global extension discovery and re-enable only
  // the extensions backing the whitelisted tools. Spawns with no tool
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

  // Artifact-backed handoff: the wrapper instructions arrive as the initial user message.
  const { command, script, running } = buildChildCommand({
    id, name: params.name, surface, sessionFile: subagentSessionFile, artifactDir, loadout,
    order: FIRST_ORDER, task: params.task, prompt: fullTask, skills: effectiveSkills,
    autoExit: loadout.autoExit, interactive: effectiveInteractive, cwd: targetCwdForSession, startTime,
  });
  sendLongCommand(surface, command, script);

  runningSubagents.set(id, running);
  return running;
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
function childPaneLabel({ name, agent, intent }: RunningSubagent): string {
  // No path here: it would push tmux's border buttons off the edge; the child card shows the checkout.
  return agent === "repo" && intent ? `${name} · ${intent}` : name;
}

function labelChild(running: RunningSubagent, owner: string): void {
  const { id, name, agent, startTime, cwd, sourceCwd, intent, sessionFile, activityFile, persistent, interactive } = running;
  try {
    markChildPane(running.surface, JSON.stringify({ owner, id, name, agent, startTime, cwd, sourceCwd, intent, sessionFile, activityFile, persistent: !!persistent, interactive }), childPaneLabel(running));
  } catch {
    latestCtx?.ui.notify(`Could not label or persist pane ${running.surface}`, "warning");
  }
}

export default function subagentsExtension(pi: ExtensionAPI) {
  setLatestPi(pi);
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
      spinning: snapshots.some(({ kind }) => kind === "active"),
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
  setPanelStateReader(() => {
    const recap = latestCtx ? latestRecap(latestCtx) : undefined;
    return {
      goal: latestCtx ? readGoal(latestCtx) : undefined,
      recap: recap && `${recap.age ? `${recap.age} · ` : ""}${recap.text}`,
      flockOn: isOrchestrating(),
      autoApprove,
    };
  });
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
    setLatestCtx(ctx);
    autoApprove = false;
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
          statusState: createStatusState({ startTimeMs: state.startTime }),
        };
        runningSubagents.set(running.id, running);
        labelChild(running, owner);
        reportWhenDone(running);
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
    stopWidgetRefresh();
    stopStatusRefresh();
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
        "Spawn a sub-agent in a dedicated tmux pane. " +
        "This is a fire-and-forget async tool: the call returns immediately with only an acknowledgement. " +
        "When the sub-agent finishes, the harness AUTOMATICALLY delivers its result as a steer message that wakes you up and starts a new turn — you do not need to do anything to receive it. " +
        "DO NOT write polling loops, sleep/wait commands, tail/watch scripts, or repeatedly read session/log files to detect completion. DO NOT call subagents_list or any other tool to 'check' status. All of that is wasted work — the harness handles delivery for you. " +
        "DO NOT fabricate, assume, or summarize results after calling this tool. " +
        "After spawning, either end your turn immediately, or work on other independent tasks (including spawning more subagents in parallel). The harness will wake you with the result when it is ready.",
      promptSnippet: "Spawn a sub-agent in a tmux pane; its result arrives automatically as a steer message.",
      parameters: SubagentParams,
      promptGuidelines: [
        "When independent or cross-repo work would benefit from delegation, propose named children and their scope before starting. The launch tool asks for confirmation; if declined, do not retry without the user asking.",
        "Use a `repo` agent with an absolute cwd. For independent tasks in the same repo, give each a distinct intent and name; the orchestrator isolates conflicting checkouts in a worktree. Use subagent_message for follow-ups.",
        "If work must happen in a separate checkout, pass worktree: true before launching, or use the existing worktree as cwd. Do not ask a child to create or switch to a different worktree from inside Pi; review commands use the session directory.",
        "Send each `repo` child a work order with sections: Goal, Context (why + which other services are involved), Contract (exact API/schema/event shapes shared with other repos), Scope (files/areas to change), Out of scope, Acceptance (how to verify, which tests to run).",
        "Order work by dependency: change the provider side of a contract first, then pass its reported contract changes verbatim into the consumers' work orders.",
        "`repo` children stay open after reporting; the user reviews and steers them directly. Send follow-up work with subagent_message to the same name. Never ask a child to exit.",
        "Use `repo` for persistent per-repo work the user reviews. For one-shot help pick an auto-exit profile: `scout` (code recon), `researcher` (web brief), `reviewer` (diff/plan review), `oracle` (check a plan against decisions you pass in the task), `worker` (implement a scoped task).",
      ],

      async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
        // Prevent self-spawning (e.g. a scout spawning another scout)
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
        // Every spawn must name an agent in that set. Without this guard a missing
        // or unknown `agent` silently launches an unrestricted, full-toolset child.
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
        const cwd = spawnDefs && !spawnDefs.autoExit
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
        if (!isTmuxAvailable()) {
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
        setOrderState(running, FIRST_ORDER, "queued", running.task);

        // Start widget refresh and status supervision when the first agent launches
        startWidgetRefresh();
        startStatusRefresh(pi);
        // Fire-and-forget: its own AbortController, since the tool's signal completes when we return.
        reportWhenDone(running);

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
      promptSnippet: "List available subagent definitions.",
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

        if (!isTmuxAvailable()) {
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
        let running: RunningSubagent;
        try {
          const artifactDir = getArtifactDir(ctx.sessionManager.getSessionDir(), ctx.sessionManager.getSessionId());
          // Resume in the original cwd with the snapshot's sandbox, config dir and spawn whitelist.
          const built = buildChildCommand({
            id, name, surface, sessionFile: sessionPath, artifactDir, loadout,
            order: orderId, task: message, prompt: params.message ? message : undefined,
            autoExit, interactive, cwd: resumeCwd ?? loadout.cwd ?? undefined, startTime, resume: true,
          });
          sendLongCommand(surface, built.command, built.script);
          running = built.running;
        } catch (err) {
          try { closeSurface(surface); } catch {}
          throw err;
        }
        running.registryDir = parentArtifactDir;
        setOrderState(running, orderId, "queued", message);
        runningSubagents.set(id, running);
        labelChild(running, ctx.sessionManager.getSessionId());
        startWidgetRefresh();
        startStatusRefresh(pi);

        reportWhenDone(running, { fromEntry: entryCountBefore, sessionId: resumedSessionId });

        return {
          content: [{ type: "text", text: `Order ${orderId} queued for "${name}"; its session reopens in a new pane. Expect exactly one report on ${orderId}.` }],
          details: {
            messageId: orderId,
            id,
            name,
            sessionId: resumedSessionId,
            sessionFile: sessionPath,
            launchScriptFile: running.launchScriptFile,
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

  registerMessageRenderers(pi);

}
