/**
 * Pure pane-layout planner (no tmux calls). tmux.ts feeds it the window
 * geometry plus a weight per pane and applies the returned sizes.
 *
 * Busy panes (working, starting, or needing the user's attention) share the
 * space; idle panes shrink to MIN_PANE_ROWS so every child stays visible.
 */
import type { SubagentStatusKind } from "./status.ts";
import type { ChildPhase } from "./subagent-done.ts";

export type PaneWeight = "busy" | "idle";

export interface LayoutColumn {
  panes: Array<{ id: string; weight: PaneWeight }>;
}

export interface LayoutPlan {
  /** Width of each column (sums to window width minus separators). */
  widths: number[];
  /** Height of each pane per column (sums to window height minus separators). */
  heights: number[][];
}

const DEFAULT_MIN_PANE_ROWS = 6;
export const MIN_COLUMN_WIDTH = 20;
/** A column holding a busy pane gets this many shares of width; all-idle columns get one. */
const BUSY_COLUMN_SHARES = 2;

/** Idle pane height: enough for a one-line child card plus the prompt. Env `PI_SUBAGENT_MIN_PANE_ROWS`. */
export function minPaneRows(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.PI_SUBAGENT_MIN_PANE_ROWS);
  return Number.isInteger(value) && value >= 1 ? value : DEFAULT_MIN_PANE_ROWS;
}

/** Waiting/stalled children shrink; everything else may be producing output the user wants to see. */
export function paneWeightForKind(kind: SubagentStatusKind): PaneWeight {
  return kind === "waiting" || kind === "stalled" ? "idle" : "busy";
}

/**
 * Weight from the phase a child publishes as `@pi-child-phase`: question and
 * review need the human (attention), working is busy, done/ready/interrupted
 * shrink. Unset or other phases (older children, `failed`) use `fallback`.
 */
export function paneWeightForPhase(phase: ChildPhase | string | undefined, fallback: PaneWeight): PaneWeight {
  switch (phase) {
    case "question":
    case "review":
    case "working":
      return "busy";
    case "done":
    case "ready":
    case "interrupted":
      return "idle";
    default:
      return fallback;
  }
}

/**
 * Most panes a column may stack: 2 by default, up to 4 when the window is tall
 * enough that idle panes at min height still leave a busy pane usable room.
 */
export function panesPerColumn(height: number, minRows = minPaneRows()): number {
  return Math.max(2, Math.min(4, Math.floor((height + 1) / (minRows * 2 + 1))));
}

/**
 * Split `total` cells across items by weight, each getting at least `min`
 * (or an equal share when `min` doesn't fit). Weight-0 items get exactly the
 * minimum; when everything is weight 0 the last item takes the leftover. Sums to `total`.
 */
export function allocate(total: number, weights: number[], min: number): number[] {
  const n = weights.length;
  if (n === 0) return [];
  const floor = Math.max(0, Math.min(min, Math.floor(total / n)));
  const effective = weights.some((w) => w > 0) ? weights : weights.map((_, i) => (i === n - 1 ? 1 : 0));
  const fixed = effective.map((w) => w <= 0);
  for (;;) {
    const free = effective.map((w, i) => (fixed[i] ? 0 : w));
    const units = free.reduce((a, b) => a + b, 0);
    const remaining = total - floor * fixed.filter(Boolean).length;
    const sizes = effective.map((_, i) => (fixed[i] ? floor : Math.floor((remaining * free[i]) / units)));
    const tooSmall = sizes.findIndex((size, i) => !fixed[i] && size < floor);
    if (tooSmall >= 0) {
      fixed[tooSmall] = true;
      continue;
    }
    // Hand rounding leftovers to the weighted items, first to last.
    let leftover = total - sizes.reduce((a, b) => a + b, 0);
    for (let i = 0; leftover > 0; i = (i + 1) % n) {
      if (fixed[i]) continue;
      sizes[i]++;
      leftover--;
    }
    return sizes;
  }
}

/** Target column widths and pane heights for a window. One cell separates neighbors. */
export function planLayout(
  window: { width: number; height: number },
  columns: LayoutColumn[],
  options: { minRows?: number; minColumnWidth?: number } = {},
): LayoutPlan {
  const minRows = options.minRows ?? minPaneRows();
  const minColumnWidth = options.minColumnWidth ?? MIN_COLUMN_WIDTH;
  const busy = (column: LayoutColumn) => column.panes.some((pane) => pane.weight === "busy");
  const widths = allocate(
    window.width - (columns.length - 1),
    columns.map((column) => (busy(column) ? BUSY_COLUMN_SHARES : 1)),
    minColumnWidth,
  );
  const heights = columns.map((column) =>
    allocate(
      window.height - (column.panes.length - 1),
      column.panes.map((pane) => (pane.weight === "busy" ? 1 : 0)),
      minRows,
    ),
  );
  return { widths, heights };
}
