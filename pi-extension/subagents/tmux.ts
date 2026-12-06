/**
 * tmux surface layer — the only terminal multiplexer this extension supports.
 *
 * Everything the extension does to a pane goes through the small API in this
 * file: create/split a pane, type a command into it, read its screen, close
 * it, and poll for exit. Keeping the tmux calls isolated here means index.ts
 * stays testable without a multiplexer running.
 *
 * Panes are identified by tmux pane ids (e.g. `%12`). Splits always target
 * the parent pi's pane (`$TMUX_PANE`) so they follow the agent rather than
 * the user's focus.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { paneWeightForPhase, panesPerColumn, planLayout, type PaneWeight } from "./layout.ts";
import { PALETTE, type StatePhase } from "./palette.ts";

const execFileAsync = promisify(execFile);

// ── Availability ──

const commandAvailability = new Map<string, boolean>();

function hasCommand(command: string): boolean {
  if (commandAvailability.has(command)) {
    return commandAvailability.get(command)!;
  }

  let available = false;
  try {
    execFileSync("sh", ["-c", `command -v ${command}`], { stdio: "ignore" });
    available = true;
  } catch {
    available = false;
  }

  commandAvailability.set(command, available);
  return available;
}

/**
 * True when running inside tmux with the tmux binary on PATH.
 * `TMUX` is set by tmux in every process it spawns (shell or pane).
 */
export function isTmuxAvailable(): boolean {
  return !!process.env.TMUX && hasCommand("tmux");
}

export function isMuxAvailable(): boolean {
  return isTmuxAvailable();
}

export function muxSetupHint(): string {
  return "Start pi inside tmux (`tmux new -A -s pi 'pi'`).";
}

function requireTmux(): void {
  if (!isTmuxAvailable()) {
    throw new Error(`tmux is required for subagents. ${muxSetupHint()}`);
  }
}

// ── Shell helpers ──

export function shellEscape(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

// ── Pane layout ──
//
// The parent pi pane (`$TMUX_PANE`) keeps the left column. Subagent panes fill
// columns to its right, at most `panesPerColumn(height)` (2–4) stacked per
// column; when every column is full a new full-height column opens at the
// right edge. Sizes come from layout.ts: busy/attention panes share the space,
// idle panes shrink to a minimum height, busy columns get extra width.

interface PaneGeometry {
  id: string;
  left: number;
  top: number;
}

/** Panes of the window containing `target`, grouped into columns (left → right, top → bottom). */
export function groupPanesIntoColumns(panes: PaneGeometry[]): PaneGeometry[][] {
  const byLeft = new Map<number, PaneGeometry[]>();
  for (const pane of panes) {
    const column = byLeft.get(pane.left) ?? [];
    column.push(pane);
    byLeft.set(pane.left, column);
  }
  return [...byLeft.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, column]) => column.sort((a, b) => a.top - b.top));
}

function listWindowPanes(target: string): { panes: PaneGeometry[]; width: number; height: number } {
  const out = execFileSync(
    "tmux",
    ["list-panes", "-t", target, "-F", "#{pane_id} #{pane_left} #{pane_top} #{window_width} #{window_height}"],
    { encoding: "utf8" },
  );
  let width = 0;
  let height = 0;
  const panes = out
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [id, left, top, w, h] = line.split(" ");
      width = Number(w);
      height = Number(h);
      return { id, left: Number(left), top: Number(top) };
    });
  return { panes, width, height };
}

/**
 * Pick where the next subagent pane goes: below the top pane of the first
 * subagent column that still has room, else a new column at the right edge.
 */
export function chooseSubagentSplit(
  columns: PaneGeometry[][],
  rootLeft: number,
  perColumn = 2,
): { direction: "down"; from: string } | { direction: "new-column" } {
  const open = columns.find(
    (column) => column[0].left > rootLeft && column.length < perColumn,
  );
  return open ? { direction: "down", from: open[open.length - 1].id } : { direction: "new-column" };
}

let rebalanceTimer: ReturnType<typeof setTimeout> | null = null;
/** Last known weight per child pane; panes not listed (parent, user's own) count as busy. */
const paneWeights = new Map<string, PaneWeight>();
/** Child panes that asked or reported and the user has not focused since. */
const attentionPanes = new Set<string>();

/** A published child phase wins; otherwise our own attention flag, then the status-kind weight. */
function weightOf(pane: string, phase: string | undefined): PaneWeight {
  return paneWeightForPhase(phase, attentionPanes.has(pane) ? "busy" : paneWeights.get(pane) ?? "busy");
}

/**
 * Resize columns and panes in the parent pi window to the layout.ts plan.
 * tmux halves the target pane on every split and dumps freed space onto a
 * neighbor on close, so without this panes drift to uneven sizes. Debounced
 * so bursts of spawns/exits/state flips collapse into one pass, and
 * non-fatal: a cosmetic resize must never break spawning or watching.
 */
function rebalanceSurfaces(hintPane?: string, delay = 120): void {
  // Prefer the parent pi pane (stable; survives a closing subagent pane).
  const target = process.env.TMUX_PANE ?? hintPane;
  if (!target) return;
  if (rebalanceTimer) clearTimeout(rebalanceTimer);
  rebalanceTimer = setTimeout(() => {
    rebalanceTimer = null;
    try {
      const { panes, width, height } = listWindowPanes(target);
      const phases = readChildPhases();
      const columns = groupPanesIntoColumns(panes);
      const plan = planLayout(
        { width, height },
        columns.map((column) => ({ panes: column.map((pane) => ({ id: pane.id, weight: weightOf(pane.id, phases.get(pane.id)) })) })),
      );
      // tmux gives the last column/pane whatever is left over.
      columns.slice(0, -1).forEach((column, i) => {
        execFileSync("tmux", ["resize-pane", "-t", column[0].id, "-x", String(plan.widths[i])]);
      });
      columns.forEach((column, c) => {
        column.slice(0, -1).forEach((pane, i) => {
          execFileSync("tmux", ["resize-pane", "-t", pane.id, "-y", String(plan.heights[c][i])]);
        });
      });
    } catch {
      // Pane/window may be gone; balancing is best-effort.
    }
  }, delay);
  rebalanceTimer.unref?.();
}

/** State flips settle for this long before panes resize, so quick active↔waiting turns don't jitter. */
const WEIGHT_REBALANCE_DELAY_MS = 1000;

/**
 * Record a child pane's weight (call on every watch tick) and clear its
 * attention flag once the user has focused it. Resizes only on change.
 */
export function updateSurfaceWeight(surface: string, weight: PaneWeight): void {
  let changed = paneWeights.get(surface) !== weight || childPhasesChanged();
  paneWeights.set(surface, weight);
  if (attentionPanes.has(surface)) {
    try {
      const focused = execFileSync("tmux", ["display-message", "-p", "-t", surface, "#{pane_active}#{window_active}"], { encoding: "utf8" }).trim() === "11";
      if (focused) {
        attentionPanes.delete(surface);
        execFileSync("tmux", ["set-option", "-p", "-u", "-t", surface, "@pi-child-attention"]);
        changed = true;
      }
    } catch {}
  }
  if (changed) rebalanceSurfaces(undefined, WEIGHT_REBALANCE_DELAY_MS);
}

let phaseSnapshot = "";
let phaseCheckedAt = 0;

/** Children publish phases themselves; poll them at most once a second across all watchers. */
function childPhasesChanged(): boolean {
  if (Date.now() - phaseCheckedAt < 1000) return false;
  phaseCheckedAt = Date.now();
  try {
    const snapshot = JSON.stringify([...readChildPhases()]);
    const changed = snapshot !== phaseSnapshot;
    phaseSnapshot = snapshot;
    return changed;
  } catch {
    return false;
  }
}

/**
 * Phase each child published as `@pi-child-phase` in the parent pi window,
 * keyed by pane id (e.g. `%12`). Panes without a phase are omitted. One tmux call.
 */
export function readChildPhases(): Map<string, string> {
  const phases = new Map<string, string>();
  if (!isTmuxAvailable() || !process.env.TMUX_PANE) return phases;
  const out = execFileSync("tmux", ["list-panes", "-t", process.env.TMUX_PANE, "-F", "#{pane_id} #{@pi-child-phase}"], { encoding: "utf8" });
  for (const line of out.split("\n")) {
    const [id, phase] = line.trim().split(" ");
    if (id && phase) phases.set(id, phase);
  }
  return phases;
}

/**
 * A child asked a question: give it busy size and a highlighted border label
 * until the user focuses it. Only matters for children that don't publish
 * `@pi-child-phase` (older builds); a published phase overrides this flag.
 */
export function flagSurfaceAttention(surface: string): void {
  if (attentionPanes.has(surface)) return;
  attentionPanes.add(surface);
  try {
    execFileSync("tmux", ["set-option", "-p", "-t", surface, "@pi-child-attention", "1"]);
  } catch {}
  rebalanceSurfaces(undefined, WEIGHT_REBALANCE_DELAY_MS);
}

// ── Surface primitives ──

/**
 * Create a new pane for a subagent in the parent pi's window (never steals
 * focus). See the layout notes above. Returns the new pane id (e.g. `%12`).
 */
export function createSurface(name: string, cwd?: string): string {
  const root = process.env.TMUX_PANE;
  if (!root) return createSurfaceSplit(name, "right", undefined, { cwd });
  requireTmux();
  const { panes, height } = listWindowPanes(root);
  const rootLeft = panes.find((pane) => pane.id === root)?.left ?? 0;
  const choice = chooseSubagentSplit(groupPanesIntoColumns(panes), rootLeft, panesPerColumn(height));
  if (choice.direction === "down") return createSurfaceSplit(name, "down", choice.from, { cwd });
  return createSurfaceSplit(name, "right", root, { fullHeight: true, cwd });
}

/**
 * Create a new split in the given direction from an optional source pane.
 * Returns the new pane id (e.g. `%12`).
 */
export function createSurfaceSplit(
  name: string,
  direction: "left" | "right" | "up" | "down",
  fromSurface?: string,
  options?: { fullHeight?: boolean; cwd?: string },
): string {
  void name;
  requireTmux();

  const args = ["split-window", "-d"];
  if (options?.cwd) args.push("-c", options.cwd);
  // -f: span the full window height, opening a new column at the edge.
  if (options?.fullHeight) args.push("-f");
  if (direction === "left" || direction === "right") {
    args.push("-h");
  } else {
    args.push("-v");
  }
  if (direction === "left" || direction === "up") {
    args.push("-b");
  }
  if (fromSurface) {
    args.push("-t", fromSurface);
  }
  args.push("-P", "-F", "#{pane_id}");

  const pane = execFileSync("tmux", args, { encoding: "utf8" }).trim();
  if (!pane.startsWith("%")) {
    throw new Error(`Unexpected tmux split-window output: ${pane}`);
  }

  rebalanceSurfaces(pane);
  return pane;
}

/**
 * Send a command string to a pane and execute it.
 * Typed literally (`-l`) so special characters are not interpreted as keys,
 * then submitted with Enter.
 */
export function sendCommand(surface: string, command: string): void {
  requireTmux();
  execFileSync("tmux", ["send-keys", "-t", surface, "-l", command], { encoding: "utf8" });
  execFileSync("tmux", ["send-keys", "-t", surface, "Enter"], { encoding: "utf8" });
}

/**
 * Send a long command to a pane by writing it to a script file first.
 * This avoids terminal line-wrapping issues that break commands exceeding the
 * pane's column width when sent character-by-character via sendCommand.
 *
 * By default the script is written to a temp directory, but callers can pass a
 * stable path (for example under session artifacts) so the exact invocation is
 * preserved for debugging.
 *
 * Returns the script path.
 */
export function sendLongCommand(
  surface: string,
  command: string,
  options?: { scriptPath?: string; scriptPreamble?: string },
): string {
  const scriptPath =
    options?.scriptPath ??
    join(
      tmpdir(),
      "pi-subagent-scripts",
      `cmd-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.sh`,
    );
  mkdirSync(dirname(scriptPath), { recursive: true });

  const scriptParts = ["#!/bin/bash"];
  if (options?.scriptPreamble) {
    scriptParts.push(options.scriptPreamble.trimEnd());
  }
  scriptParts.push(command);

  writeFileSync(scriptPath, scriptParts.join("\n") + "\n", {
    mode: 0o755,
  });
  sendCommand(surface, `bash ${shellEscape(scriptPath)}`);
  return scriptPath;
}

/**
 * Read the screen contents of a pane (sync).
 */
export function readScreen(surface: string, lines = 50): string {
  requireTmux();
  return execFileSync(
    "tmux",
    ["capture-pane", "-p", "-t", surface, "-S", `-${Math.max(1, lines)}`],
    {
      encoding: "utf8",
    },
  );
}

/**
 * Read the screen contents of a pane (async).
 */
export async function readScreenAsync(surface: string, lines = 50): Promise<string> {
  requireTmux();
  const { stdout } = await execFileAsync(
    "tmux",
    ["capture-pane", "-p", "-t", surface, "-S", `-${Math.max(1, lines)}`],
    { encoding: "utf8" },
  );
  return stdout;
}

/**
 * Close a pane.
 */
export function closeSurface(surface: string): void {
  requireTmux();
  paneWeights.delete(surface);
  attentionPanes.delete(surface);
  execFileSync("tmux", ["kill-pane", "-t", surface], { encoding: "utf8" });
  rebalanceSurfaces();
}

// ── Exit polling ──

export interface PollResult {
  /** How the subagent exited */
  reason: "done" | "sentinel" | "error";
  /** Shell exit code (from sentinel). 0 for file-based exits. */
  exitCode: number;
  /** Error message if reason is "error" (auto-retry exhausted, provider overload, etc.) */
  errorMessage?: string;
}

/**
 * Interpret an `.exit` sidecar payload (written by the error path in
 * subagent-done.ts). Centralized so both the fast and slow paths in
 * pollForExit decode the payload the same way. Clean completions write no
 * sidecar and are detected via the terminal sentinel instead.
 *
 * Note: ask_question does NOT write a `.exit` sidecar — it keeps the session
 * open and signals the parent via a separate `.ask.d/` queue (see deliverPendingQuestion).
 */
function interpretExitSidecar(data: any): PollResult {
  if (data?.type === "error") {
    const errorMessage =
      typeof data.errorMessage === "string" && data.errorMessage.trim() !== ""
        ? data.errorMessage
        : "Subagent exited with stopReason=error (no errorMessage in sidecar).";
    return { reason: "error", exitCode: 1, errorMessage };
  }
  return { reason: "done", exitCode: 0 };
}

export const __pollForExitTest__ = { interpretExitSidecar };

/**
 * Poll until the subagent exits. Checks for a `.exit` sidecar file first
 * (written by the error path), falling back to the terminal sentinel for
 * clean-completion and crash detection.
 */
export async function pollForExit(
  surface: string,
  signal: AbortSignal,
  options: {
    interval: number;
    sessionFile?: string;
    sentinelFile?: string;
    onTick?: (elapsed: number) => void;
  },
): Promise<PollResult> {
  const start = Date.now();

  for (;;) {
    if (signal.aborted) {
      throw new Error("Aborted while waiting for subagent to finish");
    }

    // Fast path: check for .exit sidecar file (written by the error path)
    if (options.sessionFile) {
      try {
        const exitFile = `${options.sessionFile}.exit`;
        if (existsSync(exitFile)) {
          const data = JSON.parse(readFileSync(exitFile, "utf-8"));
          rmSync(exitFile, { force: true });
          return interpretExitSidecar(data);
        }
      } catch {}
    }

    // Check Claude sentinel file (written by plugin Stop hook)
    if (options.sentinelFile) {
      try {
        if (existsSync(options.sentinelFile)) {
          return { reason: "sentinel", exitCode: 0 };
        }
      } catch {}
    }

    // Slow path: read terminal screen for sentinel (crash detection)
    try {
      const screen = await readScreenAsync(surface, 5);
      const match = screen.match(/__SUBAGENT_DONE_(\d+)__/);
      if (match) {
        return { reason: "sentinel", exitCode: parseInt(match[1], 10) };
      }
    } catch {
      // Surface may have been destroyed — check if .exit file appeared in the meantime
      if (options.sessionFile) {
        try {
          const exitFile = `${options.sessionFile}.exit`;
          if (existsSync(exitFile)) {
            const data = JSON.parse(readFileSync(exitFile, "utf-8"));
            rmSync(exitFile, { force: true });
            return interpretExitSidecar(data);
          }
        } catch {}
      }
      const { stdout } = await execFileAsync("tmux", ["list-panes", "-a", "-F", "#{pane_id}"]);
      if (!stdout.split("\n").includes(surface)) {
        return { reason: "error", exitCode: 1, errorMessage: "tmux pane closed" };
      }
    }

    signal.throwIfAborted();
    const elapsed = Math.floor((Date.now() - start) / 1000);
    options.onTick?.(elapsed);

    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(new Error("Aborted"));
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, options.interval);
      function onAbort() {
        clearTimeout(timer);
        reject(new Error("Aborted"));
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

const badgeColors = ["colour81", "colour213", "colour220", "colour120", "colour117", "colour215"];
export function paneBadge(surface: string) {
  if (!/^%\d+$/.test(surface)) return undefined;
  const id = Number(surface.slice(1));
  const color = badgeColors[id % badgeColors.length];
  return { label: `◆${id}`, color, ansi: `\x1b[38;5;${color.slice(6)}m` };
}

export function focusSurface(surface: string): void {
  execFileSync("tmux", ["select-pane", "-t", surface]);
}

/** User options are data; format expressions are fixed and never interpolate names. */
function safeLabel(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]/g, " ").replaceAll("#[", "＃[");
}

export function markChildPane(surface: string, metadata: string, name: string): void {
  const badge = paneBadge(surface);
  if (!badge) return;
  execFileSync("tmux", ["set-option", "-p", "-t", surface, "@pi-child-state", metadata]);
  execFileSync("tmux", ["set-option", "-p", "-t", surface, "@pi-child-label", `${badge.label} ${safeLabel(name)}`]);
  execFileSync("tmux", ["set-option", "-p", "-t", surface, "@pi-child-color", badge.color]);
  installBorderFormat(surface, true);
}

/**
 * Label the lead pi's pane `🦆 lead · <name>` in our border format. Only
 * upgrades a format we wrote earlier; the first child installs it, so a lone
 * pi never grows a border.
 */
export function markLeadPane(surface: string, name: string): void {
  if (!/^%\d+$/.test(surface) || !isTmuxAvailable()) return;
  try {
    execFileSync("tmux", ["set-option", "-p", "-t", surface, "@pi-lead", "1"]);
    execFileSync("tmux", ["set-option", "-p", "-t", surface, "@pi-lead-name", safeLabel(name)]);
    installBorderFormat(surface, false);
  } catch {
    // Cosmetic: the pane may be gone.
  }
}

/** Drop the lead mark when pi quits, so a plain shell left in the pane is not labelled lead. */
export function unmarkLeadPane(surface: string): void {
  if (!/^%\d+$/.test(surface) || !isTmuxAvailable()) return;
  try {
    execFileSync("tmux", ["set-option", "-p", "-u", "-t", surface, "@pi-lead"]);
    execFileSync("tmux", ["set-option", "-p", "-u", "-t", surface, "@pi-lead-name"]);
  } catch {}
}

/** Install our format when borders are off (`install`), or upgrade one we wrote before. A custom format is left alone. */
function installBorderFormat(surface: string, install: boolean): void {
  const format = execFileSync("tmux", ["show-options", "-Awv", "-t", surface, "pane-border-format"], { encoding: "utf8" }).trim();
  const fallback = ourBorderFallback(format);
  if (fallback !== undefined) {
    const upgraded = childBorderFormat(fallback);
    if (upgraded !== format) execFileSync("tmux", ["set-option", "-w", "-t", surface, "pane-border-format", upgraded]);
    return;
  }
  if (!install || format.includes("@pi-child-label")) return;
  const status = execFileSync("tmux", ["show-options", "-Awv", "-t", surface, "pane-border-status"], { encoding: "utf8" }).trim();
  if (status !== "off") return;
  execFileSync("tmux", ["set-option", "-w", "-t", surface, "pane-border-format", childBorderFormat(format)]);
  execFileSync("tmux", ["set-option", "-w", "-t", surface, "pane-border-status", "top"]);
}

/** Formats earlier pi-flock versions wrote: `<prefix><user's format>}`. */
const LEGACY_BORDER_PREFIXES = [
  "#{?@pi-child-label,#[fg=#{@pi-child-color}] #{@pi-child-label} #[default],",
  "#{?@pi-child-label,#[fg=#{@pi-child-color}]#{?@pi-child-attention,#[reverse] ● , }#{@pi-child-label} #[default],",
  "#{?@pi-child-label,#[fg=#{@pi-child-color}]#{?#{==:#{@pi-child-phase},done},#[fg=green] ✓ READY TO CLOSE#[fg=#{@pi-child-color}],}#{?#{?#{@pi-child-phase},#{?#{||:#{==:#{@pi-child-phase},question},#{==:#{@pi-child-phase},review}},1,},#{@pi-child-attention}},#[reverse] ● , }#{@pi-child-label} #[default],",
];

/** The user's own format inside one we wrote (any version), or undefined when the format is not ours. */
export function ourBorderFallback(format: string): string | undefined {
  const [head, tail] = childBorderFormat("\0").split("\0");
  if (format.startsWith(head) && format.endsWith(tail)) return format.slice(head.length, format.length - tail.length);
  const legacy = LEGACY_BORDER_PREFIXES.find((prefix) => format.startsWith(prefix) && format.endsWith("}"));
  return legacy === undefined ? undefined : format.slice(legacy.length, -1);
}

/** Phase word after the badge, in the state colour; the spinner only shows while working. */
const PHASE_WORDS: Array<[StatePhase, string]> = [
  ["working", "#{?@pi-child-spin,#{@pi-child-spin} ,}working"],
  ["question", "question"],
  ["review", "review"],
  ["done", `${PALETTE.done.glyph} READY TO CLOSE`],
  ["interrupted", "interrupted"],
  ["failed", "failed"],
  ["ready", "idle"],
];

/** tmux 3.8 mouse buttons (Control7 float/dock, Control8 zoom, Control9 close), labelled and dimmed. */
function borderButtons(close: boolean): string {
  const zoom = "#[range=control|8][#{?#{window_zoomed_flag},⤡ unzoom,⤢ zoom}]#[norange]";
  const float = "#[range=control|7][⧉ #{?#{pane_floating_flag},dock,float}]#[norange]";
  const kill = close ? " #[range=control|9][✕ close]#[norange]" : "";
  return `#{?#{mouse},#[align=right]#[fg=colour244]${zoom} ${float}${kill}#[default],}`;
}

/**
 * Child panes: badge label, then ` · <phase>` coloured by state from the
 * child's `@pi-child-phase`; question/review (or our `@pi-child-attention`
 * for children without a phase) reverse the label. The lead pane (`@pi-lead`)
 * reads `🦆 lead · <name>` without a close button. Other panes keep `fallback`.
 */
export function childBorderFormat(fallback: string): string {
  const phaseIs = (phase: string) => `#{==:#{@pi-child-phase},${phase}}`;
  const attention = `#{?#{@pi-child-phase},#{?#{||:${phaseIs("question")},${phaseIs("review")}},1,},#{@pi-child-attention}}`;
  const word = PHASE_WORDS.reduceRight(
    (rest, [phase, text]) => `#{?${phaseIs(phase)},#[fg=${PALETTE[phase].tmux}]${text},${rest}}`,
    "#{@pi-child-phase}",
  );
  const child = `#[fg=#{@pi-child-color}]#{?${attention},#[reverse] ● , }#{@pi-child-label}#{?@pi-child-phase, · ${word},} #[default]${borderButtons(true)}`;
  const lead = `#[bold] 🦆 lead · #{@pi-lead-name} #[default]${borderButtons(false)}`;
  return `#{?@pi-child-label,${child},#{?@pi-lead,${lead},${fallback}}}`;
}

// ── Peek ──

/** display-popup exists since tmux 3.2; unparseable versions (e.g. `master`) are assumed new. */
export function supportsPopup(version: string): boolean {
  const match = version.match(/(\d+)\.(\d+)/);
  if (!match) return true;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > 3 || (major === 3 && minor >= 2);
}

/** The pane's screen plus recent scrollback, with colors, trailing blank lines dropped. */
export function capturePane(surface: string, lines = 500): string[] {
  const out = execFileSync("tmux", ["capture-pane", "-e", "-p", "-t", surface, "-S", `-${lines}`], { encoding: "utf8" });
  const rows = out.split("\n");
  while (rows.length && !rows[rows.length - 1].replace(/\x1b\[[0-9;]*m/g, "").trim()) rows.pop();
  return rows;
}

/**
 * Show a child's screen in a large tmux popup over the current layout; any
 * key closes it. Returns false when popups are unavailable (tmux < 3.2) so
 * the caller can fall back to an in-pi overlay. Does not wait for close.
 */
export function peekSurface(surface: string, title: string): boolean {
  if (!supportsPopup(execFileSync("tmux", ["-V"], { encoding: "utf8" }))) return false;
  const clientRows = Number(execFileSync("tmux", ["display-message", "-p", "#{client_height}"], { encoding: "utf8" }).trim()) || 40;
  // 80% popup minus border (2) and the title + hint lines (2).
  const body = capturePane(surface).slice(-Math.max(1, Math.floor(clientRows * 0.8) - 4));
  const file = join(tmpdir(), "pi-subagent-scripts", `peek-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.txt`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, [`\x1b[1m${title.replace(/[\x00-\x1f\x7f]/g, " ")}\x1b[0m`, ...body].join("\n") + "\n");
  const script = `cat ${shellEscape(file)}; rm -f ${shellEscape(file)}; printf '\\033[2m— any key closes —\\033[0m'; stty -icanon -echo; dd bs=1 count=1 >/dev/null 2>&1`;
  // Async: display-popup blocks until the popup closes.
  execFile("tmux", ["display-popup", "-E", "-w", "80%", "-h", "80%", script], () => {});
  return true;
}

export function readChildPanes(): Array<{ surface: string; metadata: string }> {
  if (!isTmuxAvailable() || !process.env.TMUX_PANE) return [];
  return execFileSync("tmux", ["list-panes", "-t", process.env.TMUX_PANE, "-F", "#{pane_id} #{@pi-child-state}"], { encoding: "utf8" })
    .split("\n").flatMap((line) => {
      const split = line.indexOf(" ");
      return split < 0 || !line.slice(split + 1) ? [] : [{ surface: line.slice(0, split), metadata: line.slice(split + 1) }];
    });
}
