import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { ReportStatus } from "./reports.ts";

export interface SessionEntry {
  type: string;
  id: string;
  parentId?: string;
  [key: string]: unknown;
}

export interface MessageEntry extends SessionEntry {
  type: "message";
  message: {
    role: "user" | "assistant" | "toolResult";
    content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  };
}

/**
 * A snapshot of everything needed to reconstruct a subagent's sandbox when its
 * session is later resumed via `subagent_message({ sessionId })`.
 *
 * Written next to the session file as `<sessionFile>.loadout.json` at spawn
 * time. Resume replays this exact snapshot so the reincarnated process gets the
 * same `--no-extensions` + `--tools` restriction, model, identity, spawn
 * whitelist, cwd, and config dir it originally ran with — instead of falling
 * back to pi's default (all global extensions + full toolset). Storing the
 * resolved loadout (rather than re-deriving from the agent `.md` by name) keeps
 * resume faithful even if the agent definition is later edited, moved, or
 * deleted.
 */
export interface SubagentLoadout {
  /** Agent profile name (for PI_SUBAGENT_AGENT); null for agentless spawns. */
  agent: string | null;
  /** The `--tools` allowlist string, or null when the spawn was unrestricted. */
  toolAllowlist: string | null;
  /** Model id (without thinking suffix), or null to use the session default. */
  model: string | null;
  /** Thinking level appended to the model as `model:level`, or null. */
  thinking: string | null;
  /** The lead passed `model`: a reopen never swaps it for the default (A2-22). */
  explicitModel?: boolean;
  /** How the identity text was applied: append/replace, or null. */
  systemPromptMode: "append" | "replace" | null;
  /** The system-prompt/identity text, only when it lived in the system prompt. */
  identity: string | null;
  /** Agents this subagent was allowed to spawn (for PI_SUBAGENT_ALLOWED). */
  spawnable: string[] | null;
  /** Whether the agent auto-exits (informational; resume forces autonomous). */
  autoExit: boolean;
  /** Working directory the subagent ran in, or null. */
  cwd: string | null;
  sourceCwd?: string;
  intent?: string;
  /** `context_files` of the spawn; a reopen lists them again under "Read these first:". */
  contextFiles?: string[];
  /** PI_CODING_AGENT_DIR the subagent resolved config/extensions from, or null. */
  agentDir: string | null;
  /**
   * RN-1: the review a gate-launched reviewer runs; null for every other launch since RN-1. Missing only in older
   * loadouts, where the dashboard falls back to the name rule (`review-<child>[-N]` with the reviewer profile).
   */
  review?: { id: string; child: string } | null;
}

/** Path of the loadout sidecar written next to a subagent session file. */
export function loadoutSidecarPath(sessionFile: string): string {
  return `${sessionFile}.loadout.json`;
}

/** Persist a subagent's resolved sandbox loadout beside its session file. */
export function writeSubagentLoadout(sessionFile: string, loadout: SubagentLoadout): void {
  try {
    writeFileSync(loadoutSidecarPath(sessionFile), JSON.stringify(loadout), "utf8");
  } catch {
    // Best-effort: a missing snapshot only means resume will refuse, never that
    // it launches unrestricted.
  }
}

/** Read a subagent's loadout snapshot, or null if absent/unparseable. */
export function readSubagentLoadout(sessionFile: string): SubagentLoadout | null {
  try {
    const p = loadoutSidecarPath(sessionFile);
    if (!existsSync(p)) return null;
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as SubagentLoadout;
  } catch {
    return null;
  }
}

// ── Name registry ────────────────────────────────────────────────────────────
// Each spawner session (the top-level pi session, or a worker that spawns its
// own children) gets a registry mapping a subagent's display name to the
// session file it ran in. Names are unique per spawner session and persist on
// disk, so `subagent_message({ name })` can steer a running subagent or resume
// a finished one by the same handle — even across a pi restart. The registry
// lives in the spawner's own artifact dir, which is directly addressable from
// the spawner's session id (no sessions-tree scan, so resume stays fast).

export interface NameRegistryEntry {
  /** Absolute path to the subagent's session .jsonl file. */
  sessionFile: string;
  /** Canonical session header id (kept for display/lineage). */
  sessionId: string | null;
  /** Last protocol v2 ids handed out to this child: `wo-<lastOrder>`, `m-<lastMessage>`. */
  lastOrder?: number;
  lastMessage?: number;
  /** Latest report's status chip, so the dashboard still shows it once the child is closed; its commit (rv-65: and Invariants claims) for a manual review after a reload. */
  lastReport?: { re?: string; status: ReportStatus; chip: string; commit?: string; branch?: string; invariants?: string };
  /** tmux server socket its latest pane was opened on (A2-6): only that server can tell it ended. */
  tmuxSocket?: string;
  /** Commit its flock worktree was created at: where a review of its work starts (review.ts). */
  base?: string;
}

export type NameRegistry = Record<string, NameRegistryEntry>;

/** Path of the name registry for a given spawner session's artifact dir. */
export function nameRegistryPath(artifactDir: string): string {
  return join(artifactDir, "subagent-registry.json");
}

/** Read a spawner session's name registry, or {} if absent/corrupt. For display; writes use readRegistryForWrite. */
export function readNameRegistry(artifactDir: string): NameRegistry {
  try {
    return readRegistryForWrite(artifactDir);
  } catch {
    return {};
  }
}

/** The registry a write starts from: {} only when the file doesn't exist; a read or parse error throws, so no write replaces it (A2-8). */
function readRegistryForWrite(artifactDir: string): NameRegistry {
  const p = nameRegistryPath(artifactDir);
  let raw: string;
  try {
    raw = readFileSync(p, "utf8");
  } catch (error: any) {
    if (error?.code === "ENOENT") return {};
    throw error;
  }
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${p} is not a name registry`);
  return parsed as NameRegistry;
}

/**
 * Register (or overwrite) a name → session mapping for a spawner session.
 * Writes atomically (temp file + rename) so a concurrent reader never sees a
 * partial registry.
 */
export function registerName(
  artifactDir: string,
  name: string,
  entry: NameRegistryEntry,
): void {
  try {
    writeRegistryEntry(artifactDir, readRegistryForWrite(artifactDir), name, entry);
  } catch {
    // Best-effort: a failed registration only means resume-by-name won't find
    // this subagent later; it never breaks the spawn itself.
  }
}

/** Register `name` as registerName does, but throw when it can't be saved: a spawn must not run without its entry (A2-8). */
export function registerNameOrThrow(artifactDir: string, name: string, entry: NameRegistryEntry): void {
  writeRegistryEntry(artifactDir, readRegistryForWrite(artifactDir), name, entry);
}

/** Drop `name` from the registry (a launch that failed after registering it); best effort. */
export function unregisterName(artifactDir: string, name: string): void {
  try {
    const registry = readRegistryForWrite(artifactDir);
    if (!(name in registry)) return;
    delete registry[name];
    writeRegistry(artifactDir, registry);
  } catch {}
}

/** Write `registry` with `name` set to `entry`; throws when it can't be saved. */
function writeRegistryEntry(artifactDir: string, registry: NameRegistry, name: string, entry: NameRegistryEntry): void {
  registry[name] = entry;
  writeRegistry(artifactDir, registry);
}

function writeRegistry(artifactDir: string, registry: NameRegistry): void {
  mkdirSync(artifactDir, { recursive: true });
  const p = nameRegistryPath(artifactDir);
  const tmp = `${p}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(tmp, JSON.stringify(registry, null, 2), "utf8");
    renameSync(tmp, p);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

/**
 * Next protocol v2 id for child `name`: `wo-N` for orders, `m-N` for
 * answer/info/cancel. The counter lives in the registry entry so ids keep
 * increasing across reload and reopen. Throws when `name` has no entry, or
 * the registry can't be read or the new counter can't be saved: an id handed
 * out without it would be handed out again (A2-8). `update`: other fields saved in the same write.
 */
export function allocateMessageId(artifactDir: string, name: string, kind: "order" | "message", update: Partial<NameRegistryEntry> = {}): string {
  const registry = readRegistryForWrite(artifactDir);
  const entry = registry[name];
  if (!entry || typeof entry.sessionFile !== "string") throw new Error(`no entry for "${name}" in the name registry`);
  const key = kind === "order" ? "lastOrder" : "lastMessage";
  const next = (Number(entry[key]) || 0) + 1;
  writeRegistryEntry(artifactDir, registry, name, { ...entry, ...update, [key]: next });
  return `${kind === "order" ? "wo" : "m"}-${next}`;
}

/** Resolve a name to its registry entry within a spawner session, or null. */
export function resolveNameInRegistry(
  artifactDir: string,
  name: string,
): NameRegistryEntry | null {
  const entry = readNameRegistry(artifactDir)[name];
  return entry && typeof entry.sessionFile === "string" ? entry : null;
}

/** Keep child `name`'s latest report chip in its registry entry; no-op for an unregistered name. */
export function recordLastReport(artifactDir: string, name: string, lastReport: NonNullable<NameRegistryEntry["lastReport"]>): void {
  const entry = resolveNameInRegistry(artifactDir, name);
  if (entry) registerName(artifactDir, name, { ...entry, lastReport });
}

/** `checkoutRemoved`: its saved cwd is gone (a pruned worktree), so it can't be reopened. `registryDir`: the spawner's artifact dir (its reviews). */
export type ClosedChild = { name: string; sessionFile: string; registryDir?: string; agent?: string; autoExit: boolean; cwd?: string; intent?: string; lastReport?: NameRegistryEntry["lastReport"]; checkoutRemoved?: boolean; review?: SubagentLoadout["review"] };

/**
 * Children of this spawner session that are not running: registered, with
 * their session file and loadout still on disk. Registry order (spawn order).
 */
export function closedChildren(artifactDir: string, running: ReadonlySet<string>): ClosedChild[] {
  return Object.entries(readNameRegistry(artifactDir)).flatMap(([name, entry]) => {
    if (running.has(name) || typeof entry?.sessionFile !== "string" || !existsSync(entry.sessionFile)) return [];
    const loadout = readSubagentLoadout(entry.sessionFile);
    if (!loadout) return [];
    return [{ name, sessionFile: entry.sessionFile, registryDir: artifactDir, agent: loadout.agent ?? undefined, autoExit: !!loadout.autoExit, cwd: loadout.cwd ?? undefined, intent: loadout.intent, lastReport: entry.lastReport, ...(loadout.cwd && !existsSync(loadout.cwd) ? { checkoutRemoved: true } : {}), ...(loadout.review !== undefined ? { review: loadout.review } : {}) }];
  });
}

function readEntries(sessionFile: string): SessionEntry[] {
  const raw = readFileSync(sessionFile, "utf8");
  return raw
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as SessionEntry);
}

/**
 * Read the canonical session id from a session file's header.
 *
 * pi's `--session <id>` flag resolves against this header `id` (exact match,
 * then prefix), NOT the filename — so this is the value to hand back to the
 * orchestrator for follow-ups.
 */
/**
 * Read only the first line of a file without loading the whole thing into
 * memory. Session files grow to many MB, but the header we need is always the
 * first JSON line, so reading a small prefix keeps header lookups cheap — this
 * is what makes scanning a large session tree fast enough to avoid blocking the
 * event loop. Returns the first line (sans trailing newline), or null.
 */
function readFirstLine(path: string, maxBytes = 65536): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytes = readSync(fd, buf, 0, maxBytes, 0);
    if (bytes <= 0) return null;
    const nl = buf.indexOf(0x0a); // '\n'
    const end = nl === -1 || nl >= bytes ? bytes : nl;
    return buf.toString("utf8", 0, end);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

export function getSessionId(sessionFile: string): string | null {
  return readHeaderId(sessionFile);
}

function readHeaderId(sessionFile: string): string | null {
  const firstLine = readFirstLine(sessionFile)?.trim();
  if (!firstLine) return null;
  try {
    const entry = JSON.parse(firstLine) as { type?: string; id?: string };
    return entry.type === "session" && typeof entry.id === "string" ? entry.id : null;
  } catch {
    return null;
  }
}

/**
 * Return entries added after `afterLine` (1-indexed count of existing entries).
 */
/**
 * Count the number of entry lines in a session file without parsing each line
 * into an object. Used by the resume path, which only needs the *count* of
 * pre-existing entries (so it can later slice out the new ones). Parsing every
 * line of a large resumed transcript synchronously at resume time would block
 * the UI; counting newlines is dramatically cheaper.
 */
export function countSessionEntryLines(sessionFile: string): number {
  try {
    const raw = readFileSync(sessionFile, "utf8");
    // Count non-blank lines, mirroring getNewEntries' `.filter(line => line.trim())`
    // but skipping the per-line JSON.parse that makes resume slow on big files.
    let count = 0;
    for (const line of raw.split("\n")) {
      if (line.trim()) count++;
    }
    return count;
  } catch {
    return 0;
  }
}

export function getNewEntries(sessionFile: string, afterLine: number): SessionEntry[] {
  const raw = readFileSync(sessionFile, "utf8");
  const lines = raw.split("\n").filter((line) => line.trim());
  return lines.slice(afterLine).map((line) => JSON.parse(line) as SessionEntry);
}

/**
 * Find the last assistant message text in a list of entries.
 *
 * Falls back to the `errorMessage` field when the last assistant message has
 * `stopReason: "error"` and no usable text content — this happens when
 * auto-retry exhausts on a provider overload / rate limit / server error, and
 * without this fallback the parent would silently see a stale earlier message.
 */
export function findLastAssistantMessage(entries: SessionEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "message") continue;
    const msg = entry as MessageEntry;
    if (msg.message.role !== "assistant") continue;

    const texts = msg.message.content
      .filter(
        (block) =>
          block.type === "text" && typeof block.text === "string" && block.text.trim() !== "",
      )
      .map((block) => block.text as string);

    if (texts.length > 0 && texts.join("").trim()) return texts.join("\n");

    const stopReason = (msg.message as { stopReason?: unknown }).stopReason;
    const errorMessage = (msg.message as { errorMessage?: unknown }).errorMessage;
    if (
      stopReason === "error" &&
      typeof errorMessage === "string" &&
      errorMessage.trim() !== ""
    ) {
      return `Subagent error: ${errorMessage.trim()}`;
    }
  }
  return null;
}

/** RN-1: the most of a session file sessionModel reads: its start (where Pi records the launch model and thinking level) and its end. */
export const SESSION_MODEL_HEAD = 64 * 1024;
export const SESSION_MODEL_TAIL = 256 * 1024;

/** The whole lines of a session file's first SESSION_MODEL_HEAD and last SESSION_MODEL_TAIL bytes, in order. */
function boundedLines(sessionFile: string): string[] {
  const fd = openSync(sessionFile, "r");
  try {
    const size = fstatSync(fd).size;
    const read = (start: number, length: number) => {
      const buf = Buffer.allocUnsafe(length);
      return buf.toString("utf8", 0, readSync(fd, buf, 0, length, start));
    };
    if (size <= SESSION_MODEL_HEAD + SESSION_MODEL_TAIL) return read(0, size).split("\n");
    // A line cut at either edge is dropped, not parsed.
    return [...read(0, SESSION_MODEL_HEAD).split("\n").slice(0, -1), ...read(size - SESSION_MODEL_TAIL, SESSION_MODEL_TAIL).split("\n").slice(1)];
  } finally {
    closeSync(fd);
  }
}

/**
 * RN-1: the model a session ran on, `provider/model` from its last `model_change` or assistant message, and its last
 * thinking level (`off` included: it is not the same as no level recorded). Reads at most the file's start and end
 * (boundedLines), so a long session costs the same as a short one; a change only in between is not seen. Undefined when
 * the file can't be read or those parts name no model.
 */
export function sessionModel(sessionFile: string): { model: string; thinking?: string } | undefined {
  let lines: string[];
  try {
    lines = boundedLines(sessionFile);
  } catch {
    return undefined;
  }
  let model: string | undefined;
  let thinking: string | undefined;
  for (const line of lines) {
    if (!/"(?:model_change|thinking_level_change|assistant)"/.test(line)) continue;
    let entry: { type?: string; provider?: unknown; modelId?: unknown; thinkingLevel?: unknown; message?: { role?: string; provider?: unknown; model?: unknown } };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const pair = entry.type === "model_change" ? [entry.provider, entry.modelId] : entry.type === "message" && entry.message?.role === "assistant" ? [entry.message.provider, entry.message.model] : undefined;
    if (pair && typeof pair[1] === "string" && pair[1]) model = typeof pair[0] === "string" && pair[0] ? `${pair[0]}/${pair[1]}` : pair[1];
    if (entry.type === "thinking_level_change" && typeof entry.thinkingLevel === "string") thinking = entry.thinkingLevel;
  }
  return model ? { model, ...(thinking ? { thinking } : {}) } : undefined;
}

export interface SessionStats {
  /** Provider of `model` (e.g. `github-copilot`); absent in stats saved before item 17. */
  provider?: string | null;
  model: string | null;
  toolCount: number;
  /** Cumulative token usage across all assistant turns. */
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Current context size: the last assistant turn's totalTokens. */
  contextTokens: number;
  /** Cumulative cost in USD across all assistant turns. */
  cost: number;
}

/**
 * Parse a completed subagent session JSONL into aggregate stats for display:
 * model, tool-call count, cumulative token usage + cost, and current context
 * size. Cumulative usage fields are summed across every assistant turn; the
 * context size is taken from the last assistant turn's `totalTokens` (the live
 * context window occupancy). Returns null if the file can't be read.
 */
export function summarizeSessionStats(sessionFile: string): SessionStats | null {
  let entries: SessionEntry[];
  try {
    entries = readEntries(sessionFile);
  } catch {
    return null;
  }

  const stats: SessionStats = {
    provider: null,
    model: null,
    toolCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    contextTokens: 0,
    cost: 0,
  };

  for (const entry of entries) {
    if (entry.type === "model_change") {
      const modelId = (entry as { modelId?: unknown }).modelId;
      if (typeof modelId === "string" && modelId) stats.model = modelId;
      const provider = (entry as { provider?: unknown }).provider;
      if (typeof provider === "string" && provider) stats.provider = provider;
      continue;
    }
    if (entry.type !== "message") continue;
    const msg = (entry as MessageEntry).message;
    if (msg.role !== "assistant") continue;

    const model = (msg as { model?: unknown }).model;
    if (typeof model === "string" && model) stats.model = model;
    const provider = (msg as { provider?: unknown }).provider;
    if (typeof provider === "string" && provider) stats.provider = provider;

    for (const block of msg.content) {
      if (block.type === "toolCall") stats.toolCount++;
    }

    const usage = (msg as { usage?: Record<string, unknown> }).usage;
    if (usage && typeof usage === "object") {
      const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
      stats.inputTokens += num(usage.input);
      stats.outputTokens += num(usage.output);
      stats.cacheReadTokens += num(usage.cacheRead);
      stats.cacheWriteTokens += num(usage.cacheWrite);
      const total = num(usage.totalTokens);
      if (total > 0) stats.contextTokens = total;
      const cost = usage.cost;
      if (cost && typeof cost === "object") stats.cost += num((cost as Record<string, unknown>).total);
    }
  }

  return stats;
}
