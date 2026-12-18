import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { approvePane } from "./approval.ts";
import { displayPath } from "./display.ts";
import { withReadFirst } from "./checkout.ts";
import { dirname, join } from "node:path";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { workOrderGoal } from "./child-report.ts";
import { CHILD_EXIT_OPTION, closeSurface, createSurface, markChildPane, paneBadge, sendLongCommand, shellEscape, tmuxSocket } from "./tmux.ts";
import { allocateMessageId, countSessionEntryLines, getSessionId, readNameRegistry, readSubagentLoadout, resolveNameInRegistry, writeSubagentLoadout, type SubagentLoadout } from "./session.ts";
import { createStatusState } from "./status.ts";
import { getSubagentActivityFile } from "./activity.ts";
import {
  canonicalDir,
  getToolExtensionPath,
  loadAgentDefaults,
  resolveEffectiveInteractive,
  resolveSubagentPaths,
  SUBAGENTS_DIR,
  buildSubagentToolAllowlist,
  type SubagentParams,
} from "./agents.ts";
import { live, runningSubagents, type RunningSubagent } from "./state.ts";
import { setOrderState } from "./orders.ts";
import { reportWhenDone, startStatusRefresh } from "./watch.ts";
import { startWidgetRefresh } from "./panel.ts";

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
export function getShellReadyDelayMs(): number {
  const raw = process.env.PI_SUBAGENT_SHELL_READY_DELAY_MS?.trim();
  const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 500;
}

/** File-name slug of a child name: lowercase, hyphen-separated, `fallback` when empty. */
export function slug(name: string | undefined, fallback: string): string {
  return (name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, "")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "") || fallback;
}

/** File-name timestamp to the second, e.g. `2026-12-06T20-52-32`. */
export function stamp(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
}

/**
 * Build the internal artifact directory path for the current session.
 * Used by the subagents extension to stash task files, system prompts, and
 * launch scripts for sub-agents. Path convention:
 *   <sessionDir>/artifacts/<session-id>/
 */
export function getArtifactDir(sessionDir: string, sessionId: string): string {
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
export function applySandboxToParts(
  parts: string[],
  loadout: SubagentLoadout,
  /** `id`: the launch id, unique per launch, so two launches never share a file (A1-04). */
  opts: { artifactDir: string; name: string; id: string },
): void {
  if (loadout.model) {
    const model = loadout.thinking ? `${loadout.model}:${loadout.thinking}` : loadout.model;
    parts.push("--model", shellEscape(model));
  }

  if (loadout.identity) {
    const flag = loadout.systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt";
    const spPath = join(opts.artifactDir, `context/${slug(opts.name, "subagent")}-sysprompt-${stamp()}-${opts.id}.md`);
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
export function buildPiPromptArgs(params: {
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
export const reservedNames = new Set<string>();
export const launchingDirectories = new Set<string>();
export const launchingIntents = new Set<string>();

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
export function uniqueRunningName(base: string, registryNames?: Set<string>): string {
  // Names compare ignoring case, as in `takenNameError`.
  const taken = new Set([...runningSubagents.values()].map((r) => r.name).concat([...reservedNames], [...(registryNames ?? [])]).map((n) => n.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`.toLowerCase())) n++;
  return `${base}-${n}`;
}

/**
 * Why a new child can't be called `name`: a running, launching or closed (registered) child already has it,
 * ignoring case. Reusing a closed child's name would replace its reopen handle (UX2-04). Undefined when free.
 */
export function takenNameError(name: string, registryNames: Iterable<string>): string | undefined {
  const same = (other: string) => other.toLowerCase() === name.toLowerCase();
  const running = [...runningSubagents.values()].find((r) => same(r.name))?.name ?? [...reservedNames].find(same);
  if (running) return `A live child is already named "${running}" (names ignore case). Message it with subagent_message({ name: "${running}" }) or dashboard \`m\`, or pick another name.`;
  const closed = [...registryNames].find(same);
  if (closed) return `A closed child is already named "${closed}" (names ignore case). Reopen it with subagent_message({ name: "${closed}", message }) or dashboard \`m\`, or pick another name.`;
  return undefined;
}

/** Reopening closed child `name` in `cwd` must not steer a different running child there. */
export function occupiedReopenError(name: string, cwd: string) {
  const existing = [...runningSubagents.values()].find((r) => r.persistent && r.cwd && canonicalDir(r.cwd) === cwd);
  if (!existing) return undefined;
  const err = `Cannot reopen "${name}": ${cwd} is in use by running child "${existing.name}". Message "${existing.name}" instead, or close it first.`;
  return { content: [{ type: "text" as const, text: err }], details: { error: "occupied", existing: existing.name } };
}

// Resuming a finished session replays its original exit mode. Autonomous agents
// run the follow-up to completion and the harness delivers the result as a
// steer message. Persistent (non-auto-exit) agents reopen as a persistent pane
// that reports back per orchestrator turn and stays open for the human.
export function resolveResumeLaunchBehavior(
  loadout?: { autoExit?: boolean } | null,
): { autoExit: boolean; interactive: boolean } {
  if (loadout && loadout.autoExit === false) return { autoExit: false, interactive: true };
  return { autoExit: true, interactive: false };
}

/** Id of the spawn task: every new child name starts its order counter here. */
export const FIRST_ORDER = "wo-1";

/** The model and thinking level a child launches with, and the preview/result lines that explain a change. */
export type LaunchModel = { model: string | null; thinking: string | null; notes: string[] };

/** Pi's rule (pi-ai getSupportedThinkingLevels): null maps a level off; xhigh/max need an explicit mapping. */
function supportsThinking(model: { reasoning: boolean; thinkingLevelMap?: Record<string, unknown> }, level: string): boolean {
  if (level === "off") return true;
  const mapped = model.thinkingLevelMap?.[level];
  return model.reasoning && (level === "xhigh" || level === "max" ? mapped != null : mapped !== null);
}

/**
 * A2-22: launch (spawn and reopen) with the pinned model when Pi knows it and has auth for it, else with the
 * user's default (the lead's model; Pi saves a model switch as the default). A model the lead asked for
 * (`explicit`) is never replaced: unavailable, it is an error. A registry that errors keeps the pin, with a note.
 */
export function resolveLaunchModel(
  ctx: Pick<ExtensionContext, "modelRegistry" | "model">,
  pin: { model: string | null; thinking: string | null; explicit: boolean },
): LaunchModel | { error: string } {
  const kept: LaunchModel = { model: pin.model, thinking: pin.thinking, notes: [] };
  const slash = pin.model?.indexOf("/") ?? -1;
  // A bare model id (no provider) is left to Pi's own resolution.
  if (!pin.model || slash < 1) return kept;
  let reason: string | undefined;
  try {
    const found = ctx.modelRegistry.find(pin.model.slice(0, slash), pin.model.slice(slash + 1));
    // models.json failed to load: a custom model may be missing only because of that.
    const loadError = found ? undefined : ctx.modelRegistry.getError();
    if (loadError) throw new Error(loadError);
    if (!found) reason = "not in Pi's model registry";
    else if (!ctx.modelRegistry.hasConfiguredAuth(found)) reason = `no auth configured for ${found.provider}`;
  } catch (error) {
    return { ...kept, notes: [`model ${pin.model} not checked (model registry error: ${(error as Error)?.message ?? error}) → keeping it`] };
  }
  if (!reason) return kept;
  if (pin.explicit) {
    return { error: `Model ${pin.model} is unavailable (${reason}). It was requested explicitly with \`model\`, so pi-flock won't swap in your default. Configure it in Pi, or launch without \`model\` to use the profile's model. No pane created.` };
  }
  const fallback = ctx.model;
  if (!fallback) {
    return { error: `Model ${pin.model} is unavailable (${reason}) and you have no default model to use instead. Pick a model in Pi or pass \`model\`. No pane created.` };
  }
  const name = `${fallback.provider}/${fallback.id}`;
  const notes = [`model ${pin.model} unavailable → using your default ${name}`];
  const thinking = pin.thinking && supportsThinking(fallback, pin.thinking) ? pin.thinking : null;
  if (pin.thinking && !thinking) notes.push(`thinking ${pin.thinking} not supported by ${name} → dropped`);
  return { model: name, thinking, notes };
}

/** RN-1: the model a child launches with, `provider/model[:thinking]`; without one, the user's default (Pi starts it on the lead's model). */
export function launchModelName(launch: Pick<LaunchModel, "model" | "thinking">, fallback: { provider: string; id: string } | undefined | null): string | undefined {
  const model = launch.model ?? (fallback ? `${fallback.provider}/${fallback.id}` : undefined);
  return model && launch.thinking ? `${model}:${launch.thinking}` : model;
}

/** The launch preview's model line (UX-11). No model: Pi starts the child on the user's default, the lead's model. */
export function launchModelLine(launch: LaunchModel, fallback: { provider: string; id: string } | undefined | null): string {
  if (!launch.model) return `Model: ${fallback ? `${fallback.provider}/${fallback.id} (your default)` : "your default"}`;
  return `Model: ${launch.model}${launch.thinking ? ` · thinking ${launch.thinking}` : ""}`;
}

/** Model notes appended to a launch's tool result, one per line. */
export const notesText = (notes: readonly string[]) => notes.map((note) => `\n${note}`).join("");

/** Persistent children show the work order's Goal line; pass it on launch and resume. */
export function goalEnvParts(persistent: boolean, text: string): string[] {
  const goal = persistent ? workOrderGoal(text) : "";
  return goal ? [`PI_SUBAGENT_GOAL=${shellEscape(goal)}`] : [];
}

/**
 * Launch a subagent: creates the multiplexer pane, builds the command, and
 * sends it. Returns a RunningSubagent — does NOT poll.
 *
 * Call reportWhenDone() on the returned object to observe completion.
 */
export function launchSubagent(
  params: typeof SubagentParams.static,
  ctx: LaunchContext,
  options?: LaunchOptions,
): Promise<RunningSubagent> {
  return closeOrphanOnThrow((track) => launchInPane(params, ctx, track, options));
}

/** Close a pane created by `run` (registered via `track`) if `run` then throws. */
export async function closeOrphanOnThrow<T>(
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

type LaunchContext = { sessionManager: { getSessionFile(): string | null | undefined; getSessionId(): string; getSessionDir(): string }; cwd: string };
/**
 * `register`: called with the child's session file before its pane opens; a throw fails the launch. `model`: from resolveLaunchModel.
 * `signal`: aborted before the command is sent (e.g. a lead reload during the shell-ready delay), the launch fails and its pane is closed.
 */
/** `review`: the gate's reviewer launch, stamped on its loadout (RN-1). */
type LaunchOptions = { surface?: string; sourceCwd?: string; register?: (sessionFile: string) => void; model?: LaunchModel; signal?: AbortSignal; review?: { id: string; child: string } };

/**
 * The pane command, launch script and running record of a child, shared by
 * spawn and reopen (`resume`) so their env can't drift. Writes the
 * task/message file (when `prompt` is given) and the system-prompt file; the
 * caller sends the command and registers the record.
 */
export function buildChildCommand(c: {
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
  applySandboxToParts(parts, loadout, { artifactDir, name, id });
  let promptFile: string | undefined;
  if (c.prompt !== undefined) {
    promptFile = c.resume
      ? join(artifactDir, "subagent-resume", `${slug(name, "resume")}-${stamp()}-${id}.md`)
      : join(artifactDir, `context/${slug(name, "subagent")}-${stamp()}-${id}.md`);
    mkdirSync(dirname(promptFile), { recursive: true });
    writeFileSync(promptFile, c.prompt, "utf8");
    for (const arg of buildPiPromptArgs({ effectiveSkills: c.skills, taskArg: `@${promptFile}` })) parts.push(shellEscape(arg));
  }

  // The loadout's config dir and spawn allowlist: the child resolves the same agents/extensions.
  const agentDir = loadout.agentDir ?? process.env.PI_CODING_AGENT_DIR;
  // P1-7: the top lead's pane, passed down every level; nested launches follow its autospawn switch.
  const leadPane = process.env.PI_SUBAGENT_LEAD_PANE ?? process.env.TMUX_PANE;
  const scriptPath = join(
    artifactDir,
    "subagent-scripts",
    c.resume ? `${slug(name, "resume")}-resume-${Date.now()}-${id}.sh` : `${slug(name, "subagent")}-${id}.sh`,
  );
  // A2-9: exit state is per launch: Pi's exit code (written by the script once Pi returned) and the child's error sidecar.
  // Nothing in the pane counts as an exit. A reused script path starts without the last run's files.
  const exitFile = `${scriptPath}.exit-code`;
  const errorFile = `${scriptPath}.error.json`;
  for (const stale of [exitFile, `${exitFile}.tmp`, errorFile]) rmSync(stale, { force: true });
  const env = [
    ...(agentDir ? [`PI_CODING_AGENT_DIR=${shellEscape(agentDir)}`] : []),
    ...(loadout.spawnable?.length ? [`PI_SUBAGENT_ALLOWED=${shellEscape(loadout.spawnable.join(","))}`] : []),
    `PI_SUBAGENT_NAME=${shellEscape(name)}`,
    `PI_SUBAGENT_ORDER=${c.order}`,
    ...goalEnvParts(!c.autoExit, c.task),
    ...(loadout.agent ? [`PI_SUBAGENT_AGENT=${shellEscape(loadout.agent)}`] : []),
    ...(c.autoExit ? ["PI_SUBAGENT_AUTO_EXIT=1"] : []),
    `PI_SUBAGENT_SESSION=${shellEscape(sessionFile)}`,
    `PI_SUBAGENT_ID=${shellEscape(id)}`,
    `PI_SUBAGENT_ACTIVITY_FILE=${shellEscape(activityFile)}`,
    `PI_SUBAGENT_ERROR_FILE=${shellEscape(errorFile)}`,
    `PI_SUBAGENT_SURFACE=${shellEscape(surface)}`,
    ...(leadPane ? [`PI_SUBAGENT_LEAD_PANE=${shellEscape(leadPane)}`] : []),
  ];
  const cd = loadout.cwd ? `cd ${shellEscape(loadout.cwd)} && ` : "";
  // A write that fails (disk full, directory gone) leaves the code in a pane option instead, so the exit is still seen.
  const writeExit = `{ echo "$code" > ${shellEscape(`${exitFile}.tmp`)} && mv ${shellEscape(`${exitFile}.tmp`)} ${shellEscape(exitFile)}; } 2>/dev/null`;
  const command = `${cd}${env.join(" ")} ${parts.join(" ")}; code=$?; ${writeExit} || tmux set-option -p -t ${shellEscape(surface)} ${CHILD_EXIT_OPTION} "$code"`;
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
    exitFile,
    errorFile,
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
  options?: LaunchOptions,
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
  // Before any pane: a child that can't be registered doesn't run (A2-8).
  options?.register?.(subagentSessionFile);
  const surface = options?.surface ?? track(createSurface(params.name, targetCwdForSession));
  if (!surfacePreCreated) {
    await new Promise<void>((resolve) => setTimeout(resolve, getShellReadyDelayMs()));
  }
  options?.signal?.throwIfAborted();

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
    ...(params.model ? { explicitModel: true } : {}),
    systemPromptMode: systemPromptMode ?? null,
    identity: identityInSystemPrompt ? identity : null,
    spawnable: agentDefs?.subagentAgents ?? null,
    autoExit: agentDefs?.autoExit ?? false,
    cwd: effectiveCwd ?? null,
    sourceCwd: options?.sourceCwd,
    intent: params.intent,
    ...(params.context_files?.length ? { contextFiles: params.context_files } : {}),
    agentDir: resolvedAgentDir,
    review: options?.review ? { id: options.review.id, child: options.review.child } : null,
  };
  writeSubagentLoadout(subagentSessionFile, loadout);

  // Artifact-backed handoff: the wrapper instructions arrive as the initial user message.
  // The sidecar keeps the pin, so a reopen checks it again; this launch runs the resolved model.
  const { command, script, running } = buildChildCommand({
    id, name: params.name, surface, sessionFile: subagentSessionFile, artifactDir,
    loadout: options?.model ? { ...loadout, model: options.model.model, thinking: options.model.thinking } : loadout,
    order: FIRST_ORDER, task: params.task, prompt: fullTask, skills: effectiveSkills,
    autoExit: loadout.autoExit, interactive: effectiveInteractive, cwd: targetCwdForSession, startTime,
  });
  sendLongCommand(surface, command, script);

  runningSubagents.set(id, running);
  return running;
}

/** tmux border label: `name · intent` for persistent children with an intent, else the name. */
export function childPaneLabel({ name, persistent, intent }: RunningSubagent): string {
  // No path here: it would push tmux's border buttons off the edge; the child card shows the checkout.
  return persistent && intent ? `${name} · ${intent}` : name;
}

export function labelChild(running: RunningSubagent, owner: string): void {
  const { id, name, agent, startTime, cwd, sourceCwd, intent, sessionFile, activityFile, exitFile, errorFile, persistent, interactive, review } = running;
  try {
    // A reviewer's badge is `rv-2 ▸ api` in its subject child's colour.
    const subject = review ? [...runningSubagents.values()].find((child) => child.name === review.child) : undefined;
    const color = subject && paneBadge(subject.surface)?.color;
    markChildPane(running.surface, JSON.stringify({ owner, id, name, agent, startTime, cwd, sourceCwd, intent, sessionFile, activityFile, exitFile, errorFile, persistent: !!persistent, interactive, ...(review ? { review } : {}) }), childPaneLabel(running),
      review ? { label: `${review.id} ▸ ${review.child}`, color: color ?? paneBadge(running.surface)?.color ?? "colour244" } : undefined);
  } catch {
    live.ctx?.ui.notify(`Could not label or persist pane ${running.surface}`, "warning");
  }
}

/** Reopen a closed child by name: its saved loadout in a new pane, `params.message` as its next order. */
export async function resumeSubagent(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  requestedName: string,
  /** `autoSpawn`: the autospawn switch (as for a new launch); true skips the preview. */
  params: { message: string; readFirst?: readonly string[]; autoSpawn?: boolean },
  _signal: AbortSignal | undefined,
): Promise<AgentToolResult<unknown>> {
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

  // A pruned worktree: reopening would open the pane somewhere else.
  if (loadout.cwd && !existsSync(loadout.cwd)) {
    const err = `Cannot reopen "${requestedName}": its checkout ${displayPath(loadout.cwd)} was removed. Spawn a fresh child instead.`;
    return { content: [{ type: "text" as const, text: err }], details: { error: err } };
  }

  // The reopen is a new first message: list the spawn's context files (and lead notes) again.
  message = withReadFirst(message, [...(loadout.contextFiles ?? []), ...(params.readFirst ?? [])]);
  const launchModel = resolveLaunchModel(ctx, { model: loadout.model, thinking: loadout.thinking, explicit: !!loadout.explicitModel });
  if ("error" in launchModel) {
    const err = `Cannot reopen "${requestedName}": ${launchModel.error}`;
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
      launchModelLine(launchModel, ctx.model),
      ...launchModel.notes,
    ], message, !!params.autoSpawn, pi.events);
    if (approvedTask === undefined) {
      return { content: [{ type: "text", text: "Child reopen not approved. No pane created." }], details: { error: "approval required" } };
    }
    message = approvedTask;
    // The reopen message is the child's next order (an answer to a closed child reopens it as one).
    // Allocated before the pane: an id that can't be saved fails the reopen (A2-8). Its pane opens on this tmux
    // server, saved in the same write: only this server can tell it ended (A2-6).
    try {
      orderId = allocateMessageId(parentArtifactDir, name, "order", { tmuxSocket: tmuxSocket() });
    } catch (error: any) {
      const err = `Cannot reopen "${name}": could not save its order id in ${parentArtifactDir} (${error?.code ?? error?.message ?? error}). Retry.`;
      return { content: [{ type: "text", text: err }], details: { error: err } };
    }
    surface = createSurface(name, loadout.cwd ?? ctx.cwd);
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
      id, name, surface, sessionFile: sessionPath, artifactDir,
      loadout: { ...loadout, model: launchModel.model, thinking: launchModel.thinking },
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

  reportWhenDone(running, pi, { fromEntry: entryCountBefore, sessionId: resumedSessionId });

  return {
    content: [{ type: "text", text: `Order ${orderId} queued for "${name}"; its session reopens in a new pane. Expect exactly one report on ${orderId}.${notesText(launchModel.notes)}` }],
    details: {
      messageId: orderId,
      id,
      name,
      sessionId: resumedSessionId,
      sessionFile: sessionPath,
      launchScriptFile: running.launchScriptFile,
      status: "started",
      ...(launchModel.notes.length ? { modelNotes: launchModel.notes } : {}),
    },
  };
}
