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
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PALETTE, REVIEW_PALETTE, type ReportedStep, type ReviewPhase, type StatePhase } from "./palette.ts";
import { readPhase, UNMERGED_TITLE } from "./child-phase.ts";
import { TMUX_TIMEOUT } from "./tmux-timeout.ts";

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
export { TMUX_TIMEOUT };

export function isTmuxAvailable(): boolean {
  return !!process.env.TMUX && hasCommand("tmux");
}

export const TMUX_SETUP_HINT = "Start pi inside tmux (`tmux new -A -s pi 'pi'`).";

function requireTmux(): void {
  if (!isTmuxAvailable()) {
    throw new Error(`tmux is required for subagents. ${TMUX_SETUP_HINT}`);
  }
}

// ── Shell helpers ──

export function shellEscape(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

// ── Pane layout ──
//
// The parent pi pane (`$TMUX_PANE`) keeps the left column. Subagent panes fill
// columns to its right, at most SUBAGENT_PANES_PER_COLUMN stacked per column;
// when every column is full a new full-height column opens at the right edge.
// Columns share the window width equally; panes in a column share its height.

const SUBAGENT_PANES_PER_COLUMN = 2;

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
): { direction: "down"; from: string } | { direction: "new-column" } {
  const open = columns.find(
    (column) => column[0].left > rootLeft && column.length < SUBAGENT_PANES_PER_COLUMN,
  );
  return open ? { direction: "down", from: open[open.length - 1].id } : { direction: "new-column" };
}

/** Size of each of `count` equal slices of `total` cells, one separator cell between neighbors. */
export function equalSplit(total: number, count: number): number {
  return Math.floor((total - (count - 1)) / count);
}

let rebalanceTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * Equalize column widths and per-column pane heights in the parent pi window.
 * tmux halves the target pane on every split and dumps freed space onto a
 * neighbor on close, so without this panes drift to uneven sizes. Runs on
 * spawn and close only, debounced so bursts collapse into one pass, and
 * non-fatal: a cosmetic resize must never break spawning or watching.
 */
function rebalanceSurfaces(hintPane?: string): void {
  // Prefer the parent pi pane (stable; survives a closing subagent pane).
  const target = process.env.TMUX_PANE ?? hintPane;
  if (!target) return;
  if (rebalanceTimer) clearTimeout(rebalanceTimer);
  rebalanceTimer = setTimeout(() => {
    rebalanceTimer = null;
    try {
      const { panes, width, height } = listWindowPanes(target);
      const columns = groupPanesIntoColumns(panes);
      // tmux gives the last column/pane whatever is left over.
      const columnWidth = equalSplit(width, columns.length);
      for (const column of columns.slice(0, -1)) {
        execFileSync("tmux", ["resize-pane", "-t", column[0].id, "-x", String(columnWidth)]);
      }
      for (const column of columns) {
        const paneHeight = equalSplit(height, column.length);
        for (const pane of column.slice(0, -1)) {
          execFileSync("tmux", ["resize-pane", "-t", pane.id, "-y", String(paneHeight)]);
        }
      }
    } catch {
      // Pane/window may be gone; balancing is best-effort.
    }
  }, 120);
  rebalanceTimer.unref?.();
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
    // A child still running pre-RG-2 code publishes `review` for `reported`.
    if (id && phase) phases.set(id, readPhase(phase));
  }
  return phases;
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
  const { panes } = listWindowPanes(root);
  const rootLeft = panes.find((pane) => pane.id === root)?.left ?? 0;
  const choice = chooseSubagentSplit(groupPanesIntoColumns(panes), rootLeft);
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

/** rv-49: a child pane's `@pi-child-phase` now (not the slow tick's copy); undefined when tmux can't tell. */
export function readPanePhase(surface: string): string | undefined {
  requireTmux();
  try {
    const value = execFileSync("tmux", ["show-options", "-pqv", "-t", surface, "@pi-child-phase"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: TMUX_TIMEOUT.callMs }).trim();
    // A phase is a word (child-phase.ts); anything else is unknown (and never reaches a tmux format).
    return /^[a-z]+$/.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * rv-49: close a pane only if its `@pi-child-phase` is still `phase`, in one tmux command (its own check and the kill
 * run together in the server, so nothing in the child can change it between them). False: it had moved, nothing killed.
 */
export function closeSurfaceIf(surface: string, phase: string): boolean {
  requireTmux();
  const out = execFileSync("tmux", ["if-shell", "-F", "-t", surface, `#{==:#{@pi-child-phase},${phase}}`, `kill-pane -t ${surface}`, "display-message -p flock-close-refused"], { encoding: "utf8" });
  if (out.includes("flock-close-refused")) return false;
  rebalanceSurfaces();
  return true;
}

/**
 * Close a pane.
 */
export function closeSurface(surface: string): void {
  requireTmux();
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
 * sidecar and are detected via the launch's exit-code file instead.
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

/** Pane option a launch script sets to Pi's exit code when it can't write the exit-code file (A2-9). */
export const CHILD_EXIT_OPTION = "@pi-child-exit";

/** Pi's exit code from a launch's exit-code file; undefined while Pi runs. Kept on disk so a lead reloaded mid-exit still sees it. */
function readExitCode(exitFile: string): number | undefined {
  let raw: string;
  try {
    raw = readFileSync(exitFile, "utf8");
  } catch {
    return undefined;
  }
  const code = Number.parseInt(raw.trim(), 10);
  return Number.isNaN(code) ? 1 : code;
}

/**
 * Poll until the subagent exits. Checks the error sidecar first (written by
 * the child's error path; per launch with `errorFile`), then the launch's
 * exit-code file (`exitFile`, written by the launch script once Pi returned,
 * else the pane option `@pi-child-exit` the script sets instead), and a
 * vanished pane for a crash. A child launched before exit-code files existed
 * (no `exitFile`) is matched by the done line its script prints instead.
 */
export async function pollForExit(
  surface: string,
  signal: AbortSignal,
  options: {
    interval: number;
    sessionFile?: string;
    exitFile?: string;
    /** This launch's error sidecar (A2-9); without it, `${sessionFile}.exit`, removed once read. */
    errorFile?: string;
    onTick?: (elapsed: number) => void;
  },
): Promise<PollResult> {
  const start = Date.now();

  for (;;) {
    if (signal.aborted) {
      throw new Error("Aborted while waiting for subagent to finish");
    }

    // Probe the pane first so a pane that died mid-probe still gets the sidecar check below. With an exit-code
    // file the probe is the pane's exit option (set by the script when it couldn't write the file), else its text.
    // null: the pane is gone (display-message prints an empty pane id for a missing pane instead of failing).
    let screen: string | null = null;
    try {
      if (options.exitFile) {
        const { stdout } = await execFileAsync("tmux", ["display-message", "-p", "-t", surface, `#{pane_id} #{${CHILD_EXIT_OPTION}}`]);
        const [pane, code = ""] = stdout.trim().split(" ");
        if (pane === surface) screen = code;
      } else screen = await readScreenAsync(surface, 5);
    } catch {}

    // The error sidecar wins over any exit code.
    const errorFile = options.errorFile ?? (options.sessionFile && `${options.sessionFile}.exit`);
    if (errorFile) {
      try {
        if (existsSync(errorFile)) {
          const data = JSON.parse(readFileSync(errorFile, "utf-8"));
          // The session-wide sidecar outlives the launch; a per-launch one stays for a lead reloaded mid-exit.
          if (!options.errorFile) rmSync(errorFile, { force: true });
          return interpretExitSidecar(data);
        }
      } catch {}
    }

    // Pi returned (exit-code file or pane option; the pane sentinel for older launches), or the pane vanished (crash).
    const exitCode = options.exitFile ? readExitCode(options.exitFile) ?? (screen?.trim() || undefined) : screen?.match(/__SUBAGENT_DONE_(\d+)__/)?.[1];
    if (exitCode !== undefined) {
      return { reason: "sentinel", exitCode: Number(exitCode) };
    }
    if (screen === null) {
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

/** UX-2: focus the lead's pane (`@pi-lead`) from a child, in this window first, else anywhere in the session. False when none is found. */
export function focusLeadPane(pane = process.env.TMUX_PANE): boolean {
  if (!pane || !/^%\d+$/.test(pane)) return false;
  const leads = (scope: string[]) =>
    execFileSync("tmux", ["list-panes", ...scope, "-t", pane, "-F", "#{pane_id} #{window_id} #{@pi-lead}"], { encoding: "utf8", timeout: TMUX_TIMEOUT.callMs })
      .split("\n").map((line) => line.trim().split(" ")).filter(([, , lead]) => lead === "1");
  try {
    const [id, window] = leads([])[0] ?? leads(["-s"])[0] ?? [];
    if (!id) return false;
    execFileSync("tmux", ["select-window", "-t", window, ";", "select-pane", "-t", id], { stdio: "ignore", timeout: TMUX_TIMEOUT.callMs });
    return true;
  } catch {
    return false;
  }
}

/** User options are data; format expressions are fixed and never interpolate names. */
function safeLabel(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]/g, " ").replaceAll("#[", "＃[");
}

/** Ring the terminal bell from this pane once and flash `message` in tmux's status line. Best effort. */
export function ringBell(message: string, pane = process.env.TMUX_PANE): void {
  if (process.stdout.isTTY) process.stdout.write("\x07");
  if (!pane) return;
  // display-message expands formats: `#` must be doubled.
  execFile("tmux", ["display-message", "-t", pane, message.replace(/[\x00-\x1f\x7f]/g, " ").replaceAll("#", "##")], { timeout: TMUX_TIMEOUT.callMs }, () => {});
}

/** `badge`: a reviewer's `rv-2 ▸ api` in its subject child's colour, instead of its own `◆12 name`. */
export function markChildPane(surface: string, metadata: string, name: string, badge?: { label: string; color: string }): void {
  const own = paneBadge(surface);
  if (!own) return;
  execFileSync("tmux", ["set-option", "-p", "-t", surface, "@pi-child-state", metadata]);
  execFileSync("tmux", ["set-option", "-p", "-t", surface, "@pi-child-label", badge ? safeLabel(badge.label) : `${own.label} ${safeLabel(name)}`]);
  execFileSync("tmux", ["set-option", "-p", "-t", surface, "@pi-child-color", badge?.color ?? own.color]);
  installBorderFormat(surface, true);
}

/** What the lead last wrote as each child pane's review mark, so an unchanged one is not written again. */
const reviewMarks = new Map<string, string>();

/**
 * The lead marks a child's pane with its review state (`@pi-child-review` = the phase, `@pi-child-review-text` = its
 * words): the border reads it, and the child's card polls it. Undefined clears it. Async and best effort.
 */
export function setChildReviewMark(surface: string, mark: { phase: ReviewPhase; text: string } | undefined): void {
  const value = mark ? `${mark.phase}\t${mark.text}` : "";
  if (!/^%\d+$/.test(surface) || reviewMarks.get(surface) === value || !isTmuxAvailable()) return;
  reviewMarks.set(surface, value);
  const args = mark
    ? ["set-option", "-p", "-t", surface, "@pi-child-review", mark.phase, ";", "set-option", "-p", "-t", surface, "@pi-child-review-text", safeLabel(mark.text)]
    : ["set-option", "-p", "-u", "-t", surface, "@pi-child-review", ";", "set-option", "-p", "-u", "-t", surface, "@pi-child-review-text"];
  // A failed write is tried again on the next tick.
  execFile("tmux", args, { timeout: TMUX_TIMEOUT.callMs }, (error) => { if (error) reviewMarks.delete(surface); });
}

/** A child reads its own pane's review mark (its card); undefined when none or unreadable. */
export function readChildReviewMark(pane: string, done: (mark: { phase: ReviewPhase; text: string } | undefined) => void): void {
  execFile("tmux", ["display-message", "-p", "-t", pane, "#{@pi-child-review}\t#{@pi-child-review-text}"], { timeout: TMUX_TIMEOUT.callMs }, (error, stdout) => {
    const [phase, text = ""] = String(stdout ?? "").replace(/\n$/, "").split("\t");
    done(!error && phase in REVIEW_PALETTE ? { phase: phase as ReviewPhase, text } : undefined);
  });
}

const REPORTED_STEPS: readonly ReportedStep[] = ["reading", "waiting", "queued", "parked", "local"];
/** What the lead last wrote as each child pane's reported step. */
const stepMarks = new Map<string, string>();

/**
 * RX-1: the lead marks a reported child's pane with who acts next (`@pi-child-step`) and, when parked, the info's first
 * line (`@pi-child-step-text`), for its card; undefined clears both. Async, best effort.
 */
export function setChildStepMark(surface: string, step: ReportedStep | undefined, text = ""): void {
  const value = step ? `${step}\t${text}` : "";
  if (!/^%\d+$/.test(surface) || (stepMarks.get(surface) ?? "") === value || !isTmuxAvailable()) return;
  stepMarks.set(surface, value);
  const args = step
    ? ["set-option", "-p", "-t", surface, "@pi-child-step", step, ";", "set-option", "-p", "-t", surface, "@pi-child-step-text", safeLabel(text)]
    : ["set-option", "-p", "-u", "-t", surface, "@pi-child-step", ";", "set-option", "-p", "-u", "-t", surface, "@pi-child-step-text"];
  execFile("tmux", args, { timeout: TMUX_TIMEOUT.callMs }, (error) => { if (error) stepMarks.delete(surface); });
}

/** A child reads its own pane's step mark and its text; undefined when none, unknown or unreadable. */
export function readChildStepMark(pane: string, done: (mark: { step: ReportedStep; text: string } | undefined) => void): void {
  execFile("tmux", ["display-message", "-p", "-t", pane, "#{@pi-child-step}\t#{@pi-child-step-text}"], { timeout: TMUX_TIMEOUT.callMs }, (error, stdout) => {
    const [step, text = ""] = String(stdout ?? "").replace(/\n$/, "").split("\t");
    done(!error && (REPORTED_STEPS as readonly string[]).includes(step.trim()) ? { step: step.trim() as ReportedStep, text } : undefined);
  });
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
    // A dialog that was open when pi reloaded or crashed no longer waits. Autospawn: session_start publishes the restored switch (FS-1).
    execFileSync("tmux", ["set-option", "-p", "-u", "-t", surface, "@pi-lead-attention"]);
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
    execFileSync("tmux", ["set-option", "-p", "-u", "-t", surface, "@pi-lead-attention"]);
    execFileSync("tmux", ["set-option", "-p", "-u", "-t", surface, "@pi-lead-autospawn"]);
  } catch {}
}

/**
 * P1-7: the lead publishes `/flock autospawn` as `@pi-lead-autospawn` on its pane, so children
 * (PI_SUBAGENT_LEAD_PANE) follow its current mode when they launch children of their own.
 */
export function setLeadAutoSpawn(on: boolean): void {
  const pane = process.env.TMUX_PANE;
  if (!pane || !/^%\d+$/.test(pane) || process.env.PI_SUBAGENT_SESSION || !isTmuxAvailable()) return;
  try {
    execFileSync("tmux", on ? ["set-option", "-p", "-t", pane, "@pi-lead-autospawn", "1"] : ["set-option", "-p", "-u", "-t", pane, "@pi-lead-autospawn"], { stdio: "ignore", timeout: TMUX_TIMEOUT.callMs });
  } catch {} // The pane may be gone: children then ask, as with autospawn off.
}

/**
 * QO-1: the lead publishes its emoji switch as `@pi-lead-emoji` (`on`/`off`) on its pane, so its children's cards follow
 * it (readLeadEmoji). Best effort, like autospawn.
 */
export function setLeadEmoji(on: boolean): void {
  const pane = process.env.TMUX_PANE;
  if (!pane || !/^%\d+$/.test(pane) || process.env.PI_SUBAGENT_SESSION || !isTmuxAvailable()) return;
  execFile("tmux", ["set-option", "-p", "-t", pane, "@pi-lead-emoji", on ? "on" : "off"], { timeout: TMUX_TIMEOUT.callMs }, () => {});
}

/**
 * QO-2: a child marks its own pane `@pi-child-emoji` while it follows a lead whose emoji are on, so its border's phase
 * label leads with the emoji (childBorderFormat). Best effort; a failed write is tried again at the next call.
 */
let emojiMarked: boolean | undefined;
export function setChildEmojiMark(pane: string | undefined, on: boolean): void {
  if (!pane || !/^%\d+$/.test(pane) || on === emojiMarked) return;
  emojiMarked = on;
  execFile("tmux", ["set-option", "-p", ...(on ? [] : ["-u"]), "-t", pane, "@pi-child-emoji", ...(on ? ["1"] : [])], { timeout: TMUX_TIMEOUT.callMs }, (error) => { if (error) emojiMarked = undefined; });
}

/** The lead pane's emoji switch, async; undefined when it has none (an older lead) or on any error. */
export function readLeadEmoji(pane: string | undefined, done: (on: boolean | undefined) => void): void {
  if (!pane || !/^%\d+$/.test(pane)) return done(undefined);
  execFile("tmux", ["show-options", "-pqv", "-t", pane, "@pi-lead-emoji"], { timeout: TMUX_TIMEOUT.callMs }, (error, stdout) => {
    const value = String(stdout ?? "").trim();
    done(!error && (value === "on" || value === "off") ? value === "on" : undefined);
  });
}

/** True when the lead pane this child descends from has autospawn on right now. False on any doubt. */
export function leadAutoSpawn(pane = process.env.PI_SUBAGENT_LEAD_PANE): boolean {
  if (!pane || !/^%\d+$/.test(pane) || !isTmuxAvailable()) return false;
  try {
    return execFileSync("tmux", ["show-options", "-pqv", "-t", pane, "@pi-lead-autospawn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: TMUX_TIMEOUT.callMs }).trim() === "1";
  } catch {
    return false;
  }
}

/** Dialogs open in the lead pane that wait on the user; overlapping ones clear the mark when the last closes. */
let leadDialogsWaiting = 0;
/** What `@pi-lead-attention` is known to be; undefined after a failed write, so the next sync writes it again. */
let leadAttentionShown: boolean | undefined = false;
let leadAttentionWriting = false;

/**
 * UX-1: while a lead dialog waits on the user, the lead border reads `● NEEDS YOU`
 * (`@pi-lead-attention`); turning it on also rings the bell and flashes `reason` once.
 * Call once per prompt with `on`, and once with `!on` when it closes. No-op outside tmux and in child panes.
 */
export function setLeadAttention(on: boolean, reason: string): void {
  const pane = process.env.TMUX_PANE;
  if (!pane || !/^%\d+$/.test(pane) || process.env.PI_SUBAGENT_SESSION || !isTmuxAvailable()) return;
  leadDialogsWaiting = Math.max(0, leadDialogsWaiting + (on ? 1 : -1));
  syncLeadAttention();
  if (on) ringBell(`🦆 lead needs you: ${reason}`, pane);
}

/**
 * A2-19: bring `@pi-lead-attention` to the wanted state without blocking pi. One write at a time, so they land
 * in order; a failed or timed-out write is retried once, and after that the next call (a dialog, or the panel's
 * refresh) writes it again, so a stuck `● NEEDS YOU` is never left behind silently.
 */
export function syncLeadAttention(retry = true): void {
  const pane = process.env.TMUX_PANE;
  const on = leadDialogsWaiting > 0;
  if (leadAttentionWriting || on === leadAttentionShown || !pane || !/^%\d+$/.test(pane) || process.env.PI_SUBAGENT_SESSION) return;
  leadAttentionWriting = true;
  execFile("tmux", on ? ["set-option", "-p", "-t", pane, "@pi-lead-attention", "1"] : ["set-option", "-p", "-u", "-t", pane, "@pi-lead-attention"], { timeout: TMUX_TIMEOUT.writeMs }, (error) => {
    leadAttentionWriting = false;
    leadAttentionShown = error ? undefined : on;
    // Success: catch up with any change made meanwhile. Failure: one retry.
    if (!error || retry) syncLeadAttention(!error);
  });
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
  // Pre-v2, but still live in tmux windows work:0 and streaming:0 on 2026-12-06; drop once those are recycled.
  "#{?@pi-child-label,#[fg=#{@pi-child-color}] #{@pi-child-label} #[default],",
  "#{?@pi-child-label,#[fg=#{@pi-child-color}]#{?#{==:#{@pi-child-phase},done},#[fg=green] ✓ READY TO CLOSE#[fg=#{@pi-child-color}],}#{?#{?#{@pi-child-phase},#{?#{||:#{==:#{@pi-child-phase},question},#{==:#{@pi-child-phase},review}},1,},#{@pi-child-attention}},#[reverse] ● , }#{@pi-child-label} #[default],",
];

/** The user's own format inside one we wrote (any version), or undefined when the format is not ours. */
export function ourBorderFallback(format: string): string | undefined {
  // Current layout, then the right-aligned-zoom layout (with today's and earlier phase words), each also with the older `@pi-child-attention` reverse and without the lead's NEEDS YOU.
  const layouts: Array<[PhaseWord[], string]> = [[PHASE_WORDS, ATTENTION], [PHASE_WORDS_BEFORE_EMOJI, ATTENTION], [PHASE_WORDS_BEFORE_FIXING, ATTENTION], ...[PHASE_WORDS_BEFORE_REPORTED, PHASE_WORDS_BEFORE_UNMERGED, PREVIOUS_PHASE_WORDS].map((words): [PhaseWord[], string] => [words, RG1_ATTENTION])];
  for (const [words, attention] of layouts) for (const zoomLeft of [true, false]) {
    const [head, tail] = childBorderFormat("\0", zoomLeft, words, attention).split("\0");
    for (const ours of [head, head.replace(attention, legacyAttention(attention))].flatMap((h) => [h, h.replace(LEAD_ATTENTION, "")])) {
      if (format.startsWith(ours) && format.endsWith(tail)) return format.slice(ours.length, format.length - tail.length);
    }
  }
  const legacy = LEGACY_BORDER_PREFIXES.find((prefix) => format.startsWith(prefix) && format.endsWith("}"));
  return legacy === undefined ? undefined : format.slice(legacy.length, -1);
}

/** One `@pi-child-phase` value, its tmux colour and the word the border shows for it. */
type PhaseWord = readonly [value: string, colour: string, text: string];
/** QO-2 `emoji`: a swatch's glyph in a border, its emoji while the pane is marked `@pi-child-emoji` (setChildEmojiMark). */
const borderGlyph = (swatch: { glyph: string; emoji?: string }, emoji: boolean) => (emoji && swatch.emoji ? `#{?@pi-child-emoji,${swatch.emoji},${swatch.glyph}}` : swatch.glyph);
/**
 * Phase word after the badge, in the state colour (the palette word; done stands out upper-cased); the spinner only shows
 * while working. QO-2 `emoji`: led by the state's emoji while the pane is marked (`🏁 READY TO CLOSE`, `❓ asking`).
 */
const phaseWord = (phase: StatePhase, emoji = false): string =>
  phase === "working" ? `#{?@pi-child-spin,#{@pi-child-spin} ,}${PALETTE.working.word}`
  : phase === "done" ? `${borderGlyph(PALETTE.done, emoji)} ${PALETTE.done.word.toUpperCase()}`
  : `${emoji ? `#{?@pi-child-emoji,${PALETTE[phase].emoji} ,}` : ""}${PALETTE[phase].word}`;
/** A2-22: a done child whose worktree branch isn't merged sets `@pi-child-unmerged`; its border reads like its card (`✓ DONE · NOT MERGED`). */
const unmergedWord = (word: string, emoji = false) => `#{?@pi-child-unmerged,${borderGlyph(PALETTE.done, emoji)} ${UNMERGED_TITLE},${word}}`;
/**
 * RG-2: a done child whose work waits for a review decision, is under review, got BLOCK (RC-1: or is fixing its
 * findings) or a failed review reads that (`◉ REVIEWING`, in its review colour) instead of `✓ READY TO CLOSE`, which only
 * an OK, a skip or no review leaves.
 */
const REVIEW_HOLDS: ReviewPhase[] = ["decision", "lead", "reviewing", "block", "fixing", "failed"];
const reviewWord = (word: string, holds = REVIEW_HOLDS, emoji = false) => holds.reduceRight(
  (rest, phase) => `#{?#{==:#{@pi-child-review},${phase}},#[fg=${REVIEW_PALETTE[phase].tmux}]${borderGlyph(REVIEW_PALETTE[phase], emoji)} ${REVIEW_PALETTE[phase].word.toUpperCase()},${rest}}`,
  word,
);
/** Today's words (`holds`: the review phases a done border reads; `emoji`: QO-2's); a pane still publishing the pre-RG-2 `review` reads `reported` too. */
const phaseWords = (holds = REVIEW_HOLDS, emoji = false): PhaseWord[] => (Object.keys(PALETTE) as StatePhase[]).flatMap((phase): PhaseWord[] => {
  const word: PhaseWord = [phase, PALETTE[phase].tmux, phase === "done" ? reviewWord(unmergedWord(phaseWord(phase, emoji), emoji), holds, emoji) : phaseWord(phase, emoji)];
  return phase === "reported" ? [word, ["review", PALETTE.reported.tmux, PALETTE.reported.word]] : [word];
});
const PHASE_WORDS = phaseWords(REVIEW_HOLDS, true);
/** The words before QO-2's emoji, so those borders are still recognised and upgraded. */
const PHASE_WORDS_BEFORE_EMOJI = phaseWords();
/** The words before RC-1's `fixing`, so those borders are still recognised and upgraded. */
const PHASE_WORDS_BEFORE_FIXING = phaseWords(REVIEW_HOLDS.filter((phase) => phase !== "fixing"));
/** RG-1's phases (the human phase `reported` was published as `review`), with and before A2-22's unmerged word. */
const RG1_PHASES: Array<[string, StatePhase]> = [["working", "working"], ["question", "question"], ["approval", "approval"], ["review", "reported"], ["done", "done"], ["interrupted", "interrupted"], ["failed", "failed"], ["ready", "ready"]];
const PHASE_WORDS_BEFORE_REPORTED: PhaseWord[] = RG1_PHASES.map(([value, phase]) => [value, PALETTE[phase].tmux, phase === "done" ? unmergedWord(phaseWord(phase)) : phaseWord(phase)]);
const PHASE_WORDS_BEFORE_UNMERGED: PhaseWord[] = RG1_PHASES.map(([value, phase]) => [value, PALETTE[phase].tmux, phaseWord(phase)]);
/** Words the version before UX-8 wrote, so its borders are still recognised and upgraded. */
const PREVIOUS_PHASE_WORDS: PhaseWord[] = [
  ["working", PALETTE.working.tmux, "#{?@pi-child-spin,#{@pi-child-spin} ,}working"],
  ["question", PALETTE.question.tmux, "question"],
  ["review", PALETTE.reported.tmux, "review"],
  ["done", PALETTE.done.tmux, `${PALETTE.done.glyph} READY TO CLOSE`],
  ["interrupted", PALETTE.interrupted.tmux, "interrupted"],
  ["failed", PALETTE.failed.tmux, "failed"],
  ["ready", PALETTE.ready.tmux, "idle"],
];

/** tmux 3.8 mouse buttons (Control7 float/dock, Control8 zoom, Control9 close), labelled and dimmed. */
const ZOOM_BUTTON = "#[range=control|8][#{?#{window_zoomed_flag},⤡ unzoom,⤢ zoom}]#[norange]";
const FLOAT_BUTTON = "#[range=control|7][⧉ #{?#{pane_floating_flag},dock,float}]#[norange]";

function borderButtons(close: boolean, zoom = true): string {
  const kill = close ? " #[range=control|9][✕ close]#[norange]" : "";
  return `#{?#{mouse},#[align=right]#[fg=colour244]${zoom ? `${ZOOM_BUTTON} ` : ""}${FLOAT_BUTTON}${kill}#[default],}`;
}

/** Zoom at the left edge of a child border: a long label can never push it off. */
const LEFT_ZOOM = "#{?#{mouse},#[fg=colour244]#[range=control|8][#{?#{window_zoomed_flag},⤡,⤢}]#[norange]#[default],}";

const phaseIs = (phase: string) => `#{==:#{@pi-child-phase},${phase}}`;
/** Phases that reverse the label: a question, or a report to read (an old pane's `review` too). */
const ATTENTION = `#{||:${phaseIs("question")},#{||:${phaseIs("reported")},${phaseIs("review")}}}`;
const RG1_ATTENTION = `#{||:${phaseIs("question")},${phaseIs("review")}}`;
const legacyAttention = (attention: string) => `#{?#{@pi-child-phase},#{?${attention},1,},#{@pi-child-attention}}`;
/** Lead pane waits on the user (setLeadAttention): an amber `● NEEDS YOU` before the lead label. */
const LEAD_ATTENTION = `#{?@pi-lead-attention,#[fg=${PALETTE.question.tmux}]#[reverse] ● NEEDS YOU #[noreverse],}`;

/**
 * Child panes: badge label, then ` · <phase>` coloured by state from the
 * child's `@pi-child-phase`; question/reported reverse the label. The lead pane (`@pi-lead`)
 * reads `🦆 lead · <name>` without a close button, led by `● NEEDS YOU` while a dialog waits. Other panes keep `fallback`.
 */
export function childBorderFormat(fallback: string, zoomLeft = true, words: ReadonlyArray<PhaseWord> = PHASE_WORDS, attention = ATTENTION): string {
  const word = words.reduceRight<string>(
    (rest, [phase, colour, text]) => `#{?${phaseIs(phase)},#[fg=${colour}]${text},${rest}}`,
    "#{@pi-child-phase}",
  );
  const label = `#[fg=#{@pi-child-color}]#{?${attention},#[reverse] ● , }#{@pi-child-label}#{?@pi-child-phase, · ${word},} #[default]`;
  const child = zoomLeft ? `${LEFT_ZOOM}${label}${borderButtons(true, false)}` : `${label}${borderButtons(true)}`;
  const lead = `#[bold]${LEAD_ATTENTION} 🦆 lead · #{@pi-lead-name} #[default]${borderButtons(false)}`;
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

/**
 * The `@pi-child-state` of every flock child pane on a tmux server (this one, or the one at `socket`), in any session or window.
 * No server there: none. No tmux binary: none for this server, an error for `socket`. Any other tmux failure throws,
 * so no caller mistakes a child for gone.
 */
export function allChildPaneStates(socket?: string): Array<{ cwd?: unknown; owner?: unknown; name?: unknown; sessionFile?: unknown }> {
  const result = spawnSync("tmux", [...(socket ? ["-S", socket] : []), "list-panes", "-a", "-F", "#{@pi-child-state}"], { encoding: "utf8", timeout: TMUX_TIMEOUT.writeMs });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" && !socket) return [];
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (/no server running|error connecting to .* \(No such file or directory\)/i.test(result.stderr)) return [];
    throw new Error(result.stderr.trim() || `tmux list-panes exited with ${result.status}`);
  }
  return result.stdout.split("\n").flatMap((line) => {
    try {
      const state = JSON.parse(line);
      return state && typeof state === "object" ? [state] : [];
    } catch { return []; }
  });
}

/**
 * rv-71: the current dir of every lead pane (`@pi-lead`, markLeadPane) on this tmux server. No tmux or no server: none;
 * any other failure throws, so no caller mistakes a lead for gone.
 */
export function allLeadPaneCwds(): string[] {
  const result = spawnSync("tmux", ["list-panes", "-a", "-F", "#{@pi-lead}\t#{pane_current_path}"], { encoding: "utf8", timeout: TMUX_TIMEOUT.writeMs });
  if ((result.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return [];
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (/no server running|error connecting to .* \(No such file or directory\)/i.test(result.stderr)) return [];
    throw new Error(result.stderr.trim() || `tmux list-panes exited with ${result.status}`);
  }
  return result.stdout.split("\n").flatMap((line) => {
    const [lead, cwd] = line.split("\t");
    return lead === "1" && cwd ? [cwd] : [];
  });
}

/** Cwd of every flock child pane on the tmux server (allChildPaneStates). */
export function allChildPaneCwds(): string[] {
  return allChildPaneStates().flatMap(({ cwd }) => (typeof cwd === "string" ? [cwd] : []));
}

/** Socket of the tmux server this process runs in, from `$TMUX`. */
export function tmuxSocket(): string | undefined {
  return process.env.TMUX?.split(",")[0] || undefined;
}
