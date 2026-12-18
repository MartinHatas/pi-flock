import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { baseUrlProblem, DEFAULT_BASE_URL } from "../telegram/client.ts";

/** `stalled`: no readable activity file (missing, invalid, wrong id) or stuck at start for this long. A valid but old file is not stalled. */
export const SNAPSHOT_STALLED_AFTER_MS = 60_000;
/** A tool call with no activity (no output) for this long gets a `silent` hint. Not stalled: long quiet tools are legitimate. */
const TOOL_SILENT_AFTER_MS = 5 * 60_000;
export const DEFAULT_STATUS_LINE_LIMIT = 4;
export const MAX_STATUS_NAME_LENGTH = 72;
export const MAX_STATUS_LINE_LENGTH = 120;

const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
/** PI_FLOCK_CONFIG overrides it (the tests point it at a missing file: defaults and the example, never the developer's). */
const DEFAULT_STATUS_CONFIG_PATH = process.env.PI_FLOCK_CONFIG || join(PACKAGE_ROOT, "config.json");
/** MA-18: where config.json is read (setup names it when it is missing). */
export const STATUS_CONFIG_PATH = DEFAULT_STATUS_CONFIG_PATH;
const STATUS_CONFIG_EXAMPLE_PATH = join(PACKAGE_ROOT, "config.json.example");

export type SubagentStatusKind = "starting" | "active" | "waiting" | "stalled";
export type SubagentStatusTransition = "stalled" | "recovered" | null;
export type StatusSnapshotState = "unseen" | "present" | "missing" | "invalid" | "wrong-id";
export type StatusActivityPhase = "starting" | "active" | "waiting" | "done";

export interface StatusConfig {
  enabled: boolean;
  lineLimit: number;
  /** The review gate's default round cap (Infinity: `unlimited`): `flock.defaults.rounds`, else `review.maxRounds`, else 1. */
  reviewMaxRounds: number;
  /** `flock.defaults`: the lead's settings in a new session (FS-1); a saved session restores its own. */
  flockDefaults: FlockDefaults;
  /** `worktrees.branchPattern`: a `branch` passed to a worktree launch must match it; none by default. */
  branchPattern?: RegExp;
  /** TG-1: `flock.telegram.baseUrl`, the Bot API's base (a proxy may stand in for it); no trailing slash. */
  telegramBaseUrl: string;
  /** TG-7: `flock.telegram.miniApp.url`, the Mini App relay (it serves the app too); no trailing slash. Unset: no Mini App. */
  telegramMiniAppUrl?: string;
  /** MA-8: `flock.telegram.miniApp.launchProfiles`: the profiles the app may ask the lead to launch (else all but reviewers and helpers). */
  telegramMiniAppLaunchProfiles?: string[];
  /** MA-11: `flock.telegram.miniApp.peek`: the app may Peek at a child's pane (on by default). */
  telegramMiniAppPeek: boolean;
  /** MA-14: `flock.telegram.miniApp.budget`: a daily and/or weekly limit in USD (each session; the app may change its own). */
  telegramMiniAppBudget: { daily?: number; weekly?: number };
  /** CH-1: `flock.defaults.childBashTimeoutSec`: the timeout (s) a child's shell call without one gets; 0 is off. */
  childBashTimeoutSec: number;
  /** CX-1: `flock.defaults.childCompactAtTokens`: a reused child over this many context tokens compacts after its report; 0 is off. */
  childCompactAtTokens: number;
  /** WT-1: `flock.worktrees.autoPrune`: prune merged, clean flock worktrees when their child closes and once at lead start (off by default). */
  worktreesAutoPrune: boolean;
  /** Why `worktrees.branchPattern` is unusable. Flock still loads; named-branch launches are refused until it is fixed. */
  branchPatternError?: string;
}

/** Review modes, as review.ts REVIEW_MODES (not imported: review.ts loads state.ts, which loads this config). */
const REVIEW_MODE_NAMES = ["off", "ask", "auto", "always"] as const;
/** Transcript modes, as transcript.ts TRANSCRIPT_MODES. */
const TRANSCRIPT_MODE_NAMES = ["compact", "full"] as const;
/** QO-1: the UI's emoji and jokes, as flair.ts EMOJI_MODES. */
const EMOJI_MODE_NAMES = ["on", "off"] as const;
export type FlockDefaults = { delegate: boolean; autospawn: boolean; autoclose: boolean; review: (typeof REVIEW_MODE_NAMES)[number]; transcript: (typeof TRANSCRIPT_MODE_NAMES)[number]; emoji: (typeof EMOJI_MODE_NAMES)[number] };
/** Built-in defaults: delegate on, autospawn and autoclose off, review ask (in effect while delegate is on), compact transcript, emoji on. */
export const FLOCK_DEFAULTS: FlockDefaults = { delegate: true, autospawn: false, autoclose: false, review: "ask", transcript: "compact", emoji: "on" };
/** CH-1: 2 h, so a child stuck in a shell command (an endless loop) frees itself within the working day. */
export const CHILD_BASH_TIMEOUT_SEC = 7200;
/** CX-1: a 38-order child's turns cost $0.057 under 200k context and $0.258 at 800k-1M; this keeps it near the cheap band. */
export const CHILD_COMPACT_AT_TOKENS = 250_000;

export type StatusObservation =
  | {
      snapshot: "present";
      updatedAt: number;
      sequence: number;
      phase: StatusActivityPhase;
      active?: boolean;
      activeScope?: string;
      activeSince?: number;
      waitingSince?: number;
      latestEvent?: string;
      activityLabel?: string;
    }
  | {
      snapshot: "missing" | "invalid" | "wrong-id";
      snapshotError?: string;
    };

export interface SubagentStatusState {
  startTimeMs: number;
  firstObservationAtMs: number | null;
  lastActivityAtMs: number | null;
  lastActivitySequence: number | null;
  localOverrideAtMs: number | null;
  localOverrideSequence: number | null;
  activeNow: boolean;
  activeSinceMs: number | null;
  activeScope: string | null;
  waitingSinceMs: number | null;
  phase: StatusActivityPhase | null;
  latestEvent: string | null;
  activityLabel: string | null;
  snapshotState: StatusSnapshotState;
  snapshotProblemSinceMs: number | null;
  snapshotError: string | null;
  currentKind: SubagentStatusKind;
}

export interface StatusSnapshot {
  kind: SubagentStatusKind;
  elapsedMs: number;
  elapsedText: string;
  activeSinceMs: number | null;
  activeDurationText: string | null;
  activeScope: string | null;
  waitingSinceMs: number | null;
  waitingDurationText: string | null;
  latestEvent: string | null;
  activityLabel: string | null;
  snapshotState: StatusSnapshotState;
  snapshotError: string | null;
  snapshotProblemText: string | null;
  statusLabel: string | null;
}

export interface CappedStatusLines {
  visibleLines: string[];
  overflow: number;
}

function invalidStatusConfig(source: string, message: string): never {
  throw new Error(`Invalid subagent status config in ${source}: ${message}`);
}

function requireObject(value: unknown, source: string, fieldName: string): Record<string, unknown> {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    invalidStatusConfig(source, `${fieldName} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireBoolean(value: unknown, source: string, fieldName: string): boolean {
  if (typeof value !== "boolean") {
    invalidStatusConfig(source, `${fieldName} must be a boolean`);
  }
  return value;
}

function rejectUnsupportedKeys(
  value: Record<string, unknown>,
  allowedKeys: string[],
  source: string,
  fieldName: string,
): void {
  const unsupportedKeys = Object.keys(value).filter((key) => !allowedKeys.includes(key));
  if (unsupportedKeys.length > 0) {
    invalidStatusConfig(source, `${fieldName} has unsupported key(s): ${unsupportedKeys.join(", ")}`);
  }
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 1) return text.slice(0, maxLength);
  return `${text.slice(0, maxLength - 1)}…`;
}

export function normalizeStatusName(name: string): string {
  const collapsed = name.replace(/\s+/g, " ").trim() || "subagent";
  return truncateText(collapsed, MAX_STATUS_NAME_LENGTH);
}

function boundStatusLine(line: string): string {
  return truncateText(line.replace(/\s+/g, " ").trim(), MAX_STATUS_LINE_LENGTH);
}

function snapshotProblemLabel(snapshotState: StatusSnapshotState): string | null {
  if (snapshotState === "wrong-id") return "wrong activity id";
  return null;
}

function activityLabel(snapshot: Pick<StatusSnapshot, "activityLabel" | "activeScope">): string | null {
  return snapshot.activityLabel ?? snapshot.activeScope;
}

export function parseStatusConfig(rawConfig: unknown, source = "config.json"): StatusConfig {
  const config = requireObject(rawConfig, source, "root");
  const status = requireObject(config.status, source, "status");
  rejectUnsupportedKeys(status, ["enabled"], source, "status");
  const enabled = requireBoolean(status.enabled, source, "status.enabled");
  const parseRounds = (rounds: unknown, field: string) => {
    if (rounds === "unlimited") return Infinity;
    if (typeof rounds === "number" && Number.isInteger(rounds) && rounds >= 1) return rounds;
    if (rounds !== undefined) invalidStatusConfig(source, `${field} must be an integer >= 1 or "unlimited"`);
  };
  let reviewMaxRounds = 1;
  if (config.review !== undefined) {
    const review = requireObject(config.review, source, "review");
    rejectUnsupportedKeys(review, ["maxRounds"], source, "review");
    reviewMaxRounds = parseRounds(review.maxRounds, "review.maxRounds") ?? reviewMaxRounds;
  }
  const flockDefaults = { ...FLOCK_DEFAULTS };
  let childBashTimeoutSec = CHILD_BASH_TIMEOUT_SEC;
  let childCompactAtTokens = CHILD_COMPACT_AT_TOKENS;
  let telegramBaseUrl = DEFAULT_BASE_URL;
  let telegramMiniAppUrl: string | undefined;
  let telegramMiniAppLaunchProfiles: string[] | undefined;
  let telegramMiniAppPeek = true;
  let telegramMiniAppBudget: { daily?: number; weekly?: number } = {};
  let worktreesAutoPrune = false;
  if (config.flock !== undefined) {
    const flock = requireObject(config.flock, source, "flock");
    rejectUnsupportedKeys(flock, ["defaults", "telegram", "worktrees"], source, "flock");
    const flockWorktrees = requireObject(flock.worktrees ?? {}, source, "flock.worktrees");
    rejectUnsupportedKeys(flockWorktrees, ["autoPrune"], source, "flock.worktrees");
    if (flockWorktrees.autoPrune !== undefined) worktreesAutoPrune = requireBoolean(flockWorktrees.autoPrune, source, "flock.worktrees.autoPrune");
    const defaults = requireObject(flock.defaults ?? {}, source, "flock.defaults");
    rejectUnsupportedKeys(defaults, ["delegate", "autospawn", "autoclose", "review", "rounds", "transcript", "emoji", "childBashTimeoutSec", "childCompactAtTokens"], source, "flock.defaults");
    for (const key of ["delegate", "autospawn", "autoclose"] as const) {
      if (defaults[key] !== undefined) flockDefaults[key] = requireBoolean(defaults[key], source, `flock.defaults.${key}`);
    }
    if (defaults.review !== undefined) {
      if (!(REVIEW_MODE_NAMES as readonly unknown[]).includes(defaults.review)) invalidStatusConfig(source, `flock.defaults.review must be one of ${REVIEW_MODE_NAMES.join(", ")}`);
      flockDefaults.review = defaults.review as FlockDefaults["review"];
    }
    if (defaults.transcript !== undefined) {
      if (!(TRANSCRIPT_MODE_NAMES as readonly unknown[]).includes(defaults.transcript)) invalidStatusConfig(source, `flock.defaults.transcript must be one of ${TRANSCRIPT_MODE_NAMES.join(", ")}`);
      flockDefaults.transcript = defaults.transcript as FlockDefaults["transcript"];
    }
    if (defaults.emoji !== undefined) {
      if (!(EMOJI_MODE_NAMES as readonly unknown[]).includes(defaults.emoji)) invalidStatusConfig(source, `flock.defaults.emoji must be one of ${EMOJI_MODE_NAMES.join(", ")}`);
      flockDefaults.emoji = defaults.emoji as FlockDefaults["emoji"];
    }
    reviewMaxRounds = parseRounds(defaults.rounds, "flock.defaults.rounds") ?? reviewMaxRounds;
    if (defaults.childBashTimeoutSec !== undefined) {
      const sec = defaults.childBashTimeoutSec;
      // Pi's bash refuses a timeout above 2^31-1 ms: every child shell call would fail.
      if (typeof sec !== "number" || !Number.isInteger(sec) || sec < 0 || sec > 2_147_483) invalidStatusConfig(source, "flock.defaults.childBashTimeoutSec must be a positive integer (seconds, at most 2147483) or 0 (off)");
      childBashTimeoutSec = sec;
    }
    if (defaults.childCompactAtTokens !== undefined) {
      const tokens = defaults.childCompactAtTokens;
      if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens < 0) invalidStatusConfig(source, "flock.defaults.childCompactAtTokens must be a positive integer (tokens) or 0 (off)");
      childCompactAtTokens = tokens;
    }
    // TG-1: no token here, ever: it lives in the Keychain or the environment.
    const telegram = requireObject(flock.telegram ?? {}, source, "flock.telegram");
    rejectUnsupportedKeys(telegram, ["baseUrl", "miniApp"], source, "flock.telegram");
    if (telegram.baseUrl !== undefined) telegramBaseUrl = parseBaseUrl(telegram.baseUrl, source);
    // TG-7: the relay's URL only; its secret lives in the Keychain or the environment.
    if (telegram.miniApp !== undefined) {
      const miniApp = requireObject(telegram.miniApp, source, "flock.telegram.miniApp");
      rejectUnsupportedKeys(miniApp, ["url", "launchProfiles", "peek", "budget"], source, "flock.telegram.miniApp");
      if (miniApp.budget !== undefined) {
        const budget = requireObject(miniApp.budget, source, "flock.telegram.miniApp.budget");
        rejectUnsupportedKeys(budget, ["daily", "weekly"], source, "flock.telegram.miniApp.budget");
        for (const period of ["daily", "weekly"] as const) {
          const value = budget[period];
          if (value === undefined) continue;
          if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 1_000_000) invalidStatusConfig(source, `flock.telegram.miniApp.budget.${period} must be a positive number (USD)`);
          telegramMiniAppBudget = { ...telegramMiniAppBudget, [period]: value };
        }
      }
      if (miniApp.peek !== undefined) {
        if (typeof miniApp.peek !== "boolean") invalidStatusConfig(source, "flock.telegram.miniApp.peek must be true or false");
        telegramMiniAppPeek = miniApp.peek as boolean;
      }
      if (miniApp.url !== undefined) telegramMiniAppUrl = parseHttpsUrl(miniApp.url, source, "flock.telegram.miniApp.url", "the relay secret goes with every push");
      if (miniApp.launchProfiles !== undefined) {
        const list = miniApp.launchProfiles;
        if (!Array.isArray(list) || !list.every((item) => typeof item === "string" && item.trim())) invalidStatusConfig(source, "flock.telegram.miniApp.launchProfiles must be a list of profile names");
        telegramMiniAppLaunchProfiles = (list as string[]).map((item) => item.trim());
      }
    }
  }

  let branchPattern: RegExp | undefined;
  let branchPatternError: string | undefined;
  if (config.worktrees !== undefined) {
    const worktrees = requireObject(config.worktrees, source, "worktrees");
    rejectUnsupportedKeys(worktrees, ["branchPattern"], source, "worktrees");
    const pattern = worktrees.branchPattern;
    if (pattern !== undefined) {
      if (typeof pattern !== "string" || !pattern) branchPatternError = "worktrees.branchPattern must be a non-empty regex string";
      else {
        try { branchPattern = new RegExp(pattern); }
        catch (error) { branchPatternError = (error as Error).message; }
      }
    }
  }

  return {
    enabled,
    lineLimit: DEFAULT_STATUS_LINE_LIMIT,
    reviewMaxRounds,
    flockDefaults,
    telegramBaseUrl,
    ...(telegramMiniAppUrl ? { telegramMiniAppUrl } : {}),
    ...(telegramMiniAppLaunchProfiles ? { telegramMiniAppLaunchProfiles } : {}),
    telegramMiniAppPeek,
    telegramMiniAppBudget,
    childBashTimeoutSec,
    childCompactAtTokens,
    worktreesAutoPrune,
    ...(branchPattern ? { branchPattern } : {}),
    ...(branchPatternError ? { branchPatternError } : {}),
  };
}

function parseBaseUrl(value: unknown, source: string): string {
  return parseHttpsUrl(value, source, "flock.telegram.baseUrl", "the bot token is part of every request path");
}

/** An https URL (http only on loopback), trailing slash stripped; `why` says what it would carry. */
function parseHttpsUrl(value: unknown, source: string, key: string, why: string): string {
  const problem = typeof value === "string" ? baseUrlProblem(value) : "must be an https URL (http only for localhost)";
  if (problem) invalidStatusConfig(source, `${key} ${problem}: ${why}`);
  return (value as string).replace(/\/+$/, "");
}

function readStatusConfigFile(configPath: string, examplePath: string): { sourcePath: string; rawConfig: string } {
  try {
    return { sourcePath: configPath, rawConfig: readFileSync(configPath, "utf8") };
  } catch (error) {
    const errno = error as NodeJS.ErrnoException;
    if (errno.code !== "ENOENT") throw error;
  }

  try {
    return { sourcePath: examplePath, rawConfig: readFileSync(examplePath, "utf8") };
  } catch (error) {
    const errno = error as NodeJS.ErrnoException;
    if (errno.code === "ENOENT") {
      throw new Error(
        `Missing subagent status config. Expected ${configPath} or ${examplePath}.`,
      );
    }
    throw error;
  }
}

/** The fix-it text for an unusable `worktrees.branchPattern`, or undefined when it is fine or unset. */
export const branchPatternProblem = (config: Pick<StatusConfig, "branchPatternError">) =>
  config.branchPatternError && `fix worktrees.branchPattern in config.json: ${config.branchPatternError}`;

export function loadStatusConfig(
  configPath = DEFAULT_STATUS_CONFIG_PATH,
  examplePath = STATUS_CONFIG_EXAMPLE_PATH,
): StatusConfig {
  const { sourcePath, rawConfig } = readStatusConfigFile(configPath, examplePath);

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawConfig) as unknown;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in subagent config ${sourcePath}: ${detail}`);
  }

  return parseStatusConfig(parsed, sourcePath);
}

export function formatElapsedDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;

  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;

  return `${minutes}m`;
}

export function createStatusState(params: {
  startTimeMs: number;
}): SubagentStatusState {
  return {
    startTimeMs: params.startTimeMs,
    firstObservationAtMs: null,
    lastActivityAtMs: null,
    lastActivitySequence: null,
    localOverrideAtMs: null,
    localOverrideSequence: null,
    activeNow: false,
    activeSinceMs: null,
    activeScope: null,
    waitingSinceMs: null,
    phase: null,
    latestEvent: null,
    activityLabel: null,
    snapshotState: "unseen",
    snapshotProblemSinceMs: null,
    snapshotError: null,
    currentKind: "starting",
  };
}

export function observeStatus(
  state: SubagentStatusState,
  observation: StatusObservation,
  now: number,
): SubagentStatusState {
  if (observation.snapshot !== "present") {
    return {
      ...state,
      firstObservationAtMs: state.firstObservationAtMs ?? now,
      snapshotState: observation.snapshot,
      snapshotProblemSinceMs: state.snapshotProblemSinceMs ?? now,
      snapshotError: observation.snapshotError ?? null,
    };
  }

  const updatedAt = observation.updatedAt;
  const sequence = observation.sequence;
  const lastActivityAtMs = state.lastActivityAtMs;
  const lastActivitySequence = state.lastActivitySequence;
  const olderThanLastActivity = lastActivityAtMs != null && (
    updatedAt < lastActivityAtMs ||
    (updatedAt === lastActivityAtMs && lastActivitySequence != null && sequence < lastActivitySequence)
  );
  if (olderThanLastActivity) return state;

  const blockedByLocalOverride = state.localOverrideAtMs != null && (
    updatedAt < state.localOverrideAtMs ||
    (updatedAt === state.localOverrideAtMs && state.localOverrideSequence != null && sequence <= state.localOverrideSequence)
  );
  if (blockedByLocalOverride) return state;

  const phase = observation.phase;
  const activeNow = phase === "active" || observation.active === true;
  const activeSinceMs = activeNow
    ? observation.activeSince ?? state.activeSinceMs ?? updatedAt
    : null;
  const waitingSinceMs = phase === "waiting"
    ? observation.waitingSince ?? state.waitingSinceMs ?? updatedAt
    : null;

  return {
    ...state,
    firstObservationAtMs: state.firstObservationAtMs ?? now,
    lastActivityAtMs: updatedAt,
    lastActivitySequence: sequence,
    activeNow,
    activeSinceMs,
    activeScope: activeNow ? observation.activeScope ?? null : null,
    waitingSinceMs,
    phase,
    latestEvent: observation.latestEvent ?? null,
    activityLabel: observation.activityLabel ?? null,
    snapshotState: "present",
    snapshotProblemSinceMs: null,
    snapshotError: null,
    localOverrideAtMs: null,
    localOverrideSequence: null,
  };
}

export function forceStatusAfterInterrupt(state: SubagentStatusState, now: number): SubagentStatusState {
  return {
    ...state,
    firstObservationAtMs: state.firstObservationAtMs ?? now,
    lastActivityAtMs: now,
    localOverrideAtMs: now,
    localOverrideSequence: state.lastActivitySequence,
    activeNow: false,
    activeSinceMs: null,
    activeScope: null,
    waitingSinceMs: now,
    phase: "waiting",
    latestEvent: "interrupt_requested",
    activityLabel: "interrupted",
    snapshotState: "present",
    snapshotProblemSinceMs: null,
    snapshotError: null,
    currentKind: "waiting",
  };
}

function classifyProblemState(state: SubagentStatusState, now: number): Pick<StatusSnapshot, "kind" | "statusLabel"> {
  const problemLabel = snapshotProblemLabel(state.snapshotState);
  const hasValidSnapshot = state.lastActivityAtMs != null;

  if (!hasValidSnapshot) {
    const referenceMs = state.firstObservationAtMs ?? state.startTimeMs;
    const elapsedMs = Math.max(0, now - referenceMs);
    return elapsedMs >= SNAPSHOT_STALLED_AFTER_MS
      ? { kind: "stalled", statusLabel: problemLabel }
      : { kind: "starting", statusLabel: null };
  }

  const problemSinceMs = state.snapshotProblemSinceMs ?? now;
  const problemMs = Math.max(0, now - problemSinceMs);
  if (problemMs >= SNAPSHOT_STALLED_AFTER_MS) return { kind: "stalled", statusLabel: problemLabel };

  const lastHealthyKind = state.activeNow
    ? "active"
    : state.waitingSinceMs != null || state.phase === "done"
      ? "waiting"
      : state.currentKind === "stalled"
        ? "starting"
        : state.currentKind;
  return { kind: lastHealthyKind, statusLabel: problemLabel };
}

export function classifyStatus(state: SubagentStatusState, now: number): StatusSnapshot {
  const elapsedMs = Math.max(0, now - state.startTimeMs);
  const elapsedText = formatElapsedDuration(elapsedMs);

  let kind: SubagentStatusKind;
  let statusLabel: string | null = null;

  if (state.snapshotState === "present") {
    if (state.phase === "active" || state.activeNow) {
      kind = "active";
    } else if (state.phase === "waiting") {
      kind = "waiting";
    } else if (state.phase === "done") {
      kind = "waiting";
      statusLabel = "done";
    } else {
      const referenceMs = state.firstObservationAtMs ?? state.startTimeMs;
      const elapsedSinceObservationMs = Math.max(0, now - referenceMs);
      kind = elapsedSinceObservationMs >= SNAPSHOT_STALLED_AFTER_MS ? "stalled" : "starting";
      statusLabel = null;
    }
  } else {
    const classified = classifyProblemState(state, now);
    kind = classified.kind;
    statusLabel = classified.statusLabel;
  }

  const activeDurationText = state.activeSinceMs == null
    ? null
    : formatElapsedDuration(now - state.activeSinceMs);
  const waitingDurationText = state.waitingSinceMs == null
    ? null
    : formatElapsedDuration(now - state.waitingSinceMs);
  const snapshotProblemText = state.snapshotProblemSinceMs == null
    ? null
    : formatElapsedDuration(now - state.snapshotProblemSinceMs);

  return {
    kind,
    elapsedMs,
    elapsedText,
    activeSinceMs: state.activeSinceMs,
    activeDurationText,
    activeScope: state.activeScope,
    waitingSinceMs: state.waitingSinceMs,
    waitingDurationText,
    latestEvent: state.latestEvent,
    activityLabel: state.activityLabel,
    snapshotState: state.snapshotState,
    snapshotError: state.snapshotError,
    snapshotProblemText,
    statusLabel,
  };
}

/** How long the running tool call has been without activity, once that reaches TOOL_SILENT_AFTER_MS; else null. */
export function silentToolMs(state: SubagentStatusState, now: number): number | null {
  if (!state.activeNow || state.activeScope !== "tool" || state.lastActivityAtMs == null) return null;
  const silentMs = now - state.lastActivityAtMs;
  return silentMs >= TOOL_SILENT_AFTER_MS ? silentMs : null;
}

export function advanceStatusState(
  state: SubagentStatusState,
  now: number,
): {
  nextState: SubagentStatusState;
  snapshot: StatusSnapshot;
  transition: SubagentStatusTransition;
} {
  const snapshot = classifyStatus(state, now);
  const transition =
    state.currentKind !== "stalled" && snapshot.kind === "stalled"
      ? "stalled"
      : state.currentKind === "stalled" && (snapshot.kind === "active" || snapshot.kind === "waiting")
        ? "recovered"
        : null;

  return {
    snapshot,
    transition,
    nextState: {
      ...state,
      currentKind: snapshot.kind,
    },
  };
}

function formatActiveDetail(snapshot: StatusSnapshot): string {
  const label = activityLabel(snapshot);
  if (!label) return "active";
  const duration = snapshot.activeDurationText ? ` ${snapshot.activeDurationText}` : "";
  return `active (${label}${duration})`;
}

function formatWaitingDetail(snapshot: StatusSnapshot): string {
  const duration = snapshot.waitingDurationText ? ` ${snapshot.waitingDurationText}` : "";
  return `waiting${duration}`;
}

function formatStalledDetail(snapshot: StatusSnapshot): string {
  const detail = snapshot.statusLabel ? ` (${snapshot.statusLabel})` : "";
  const duration = snapshot.snapshotProblemText ? ` ${snapshot.snapshotProblemText}` : "";
  return `stalled${duration}${detail}`;
}

export function formatTransitionLine(
  name: string,
  snapshot: StatusSnapshot,
  transition: Exclude<SubagentStatusTransition, null>,
): string {
  const boundedName = normalizeStatusName(name);

  if (transition === "recovered") {
    const detail = snapshot.kind === "waiting" ? formatWaitingDetail(snapshot) : formatActiveDetail(snapshot);
    return boundStatusLine(`${boundedName} running ${snapshot.elapsedText}, recovered; ${detail}.`);
  }

  // transition === "stalled" implies snapshot.kind === "stalled".
  return boundStatusLine(`${boundedName} running ${snapshot.elapsedText}, ${formatStalledDetail(snapshot)}.`);
}

export function capStatusLines(lines: string[], lineLimit: number): CappedStatusLines {
  const visibleLines = lines.slice(0, lineLimit);
  return {
    visibleLines,
    overflow: Math.max(0, lines.length - visibleLines.length),
  };
}

export function formatStatusAggregate(lines: string[], lineLimit: number): string {
  const { visibleLines, overflow } = capStatusLines(lines, lineLimit);
  const bulletLines = visibleLines.map((line) => `• ${line}`);
  if (overflow > 0) bulletLines.push(`• +${overflow} more running.`);
  return `Subagent status:\n${bulletLines.join("\n")}`;
}
