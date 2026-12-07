/** Lifecycle phase a child shows on its card and publishes on its tmux pane. */
import { execFile } from "node:child_process";
import { PALETTE } from "./palette.ts";
import type { ReportStatus } from "./reports.ts";

/** Lifecycle phase a child publishes on its tmux pane as `@pi-child-phase`. */
export type ChildPhase = "working" | "question" | "review" | "done" | "interrupted" | "failed" | "ready";

/** Phase after a turn ends; a running agent is always `working`. */
export function childPhase(turn: {
  running: boolean;
  awaitingAnswer: boolean;
  aborted?: boolean;
  failed?: boolean;
  /** Status of the report queued for the orchestrator this turn, if any. */
  reportStatus?: ReportStatus;
  inboxPending?: boolean;
}): ChildPhase {
  if (turn.running) return "working";
  if (turn.awaitingAnswer) return "question";
  if (turn.aborted) return "interrupted";
  if (turn.failed) return "failed";
  if (turn.reportStatus === undefined) return "ready";
  return turn.reportStatus === "done" && !turn.inboxPending ? "done" : "review";
}

const SPINNER_FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

/**
 * Cycles `@pi-child-spin` on the pane border while working. One async tmux
 * call per frame; a frame is skipped while the previous call is in flight,
 * and stop() unsets the option once nothing is in flight.
 */
export function createBorderSpinner(
  intervalMs = 250,
  // Tests pass a fake runner; `done` fires when the call finishes.
  run: (args: string[], done: () => void) => void = (args, done) => void execFile("tmux", args, { timeout: 2000 }, done),
) {
  let timer: ReturnType<typeof setInterval> | null = null;
  let pane = "";
  let busy = false;
  let shown = false;
  let frame = 0;
  const tmux = (args: string[]) => {
    busy = true;
    run(args, () => {
      busy = false;
      if (!timer && shown) clear();
    });
  };
  const clear = () => {
    if (busy) return;
    shown = false;
    tmux(["set-option", "-p", "-u", "-t", pane, "@pi-child-spin"]);
  };
  return {
    start(target: string) {
      if (timer) return;
      pane = target;
      timer = setInterval(() => {
        if (busy) return;
        shown = true;
        tmux(["set-option", "-p", "-t", pane, "@pi-child-spin", [...SPINNER_FRAMES][frame++ % 10]]);
      }, intervalMs);
      timer.unref?.();
    },
    stop() {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
      if (shown) clear();
    },
  };
}

/** Where the human answers a pending question: here, or from the lead's dashboard. */
export const QUESTION_NEXT_STEP = { full: "Waiting for an answer · type it here, or /flock → a in the lead", short: "answer here, or /flock → a in lead" };
/** U-8: a user question is open in this pane's dialog. */
export const DIALOG_NEXT_STEP = { full: "answer the question below", short: "answer the question below" };
/** Card badge per phase. */
export const goalBadges = {
  ready: { glyph: PALETTE.ready.glyph, label: "READY", color: "dim" },
  working: { glyph: PALETTE.working.glyph, label: "WORKING", color: "accent" },
  question: { glyph: PALETTE.question.glyph, label: "WAITING FOR ANSWER", color: "warning", attention: true },
  review: { glyph: PALETTE.review.glyph, label: "REPORTED · REVIEW", color: "accent", attention: true },
  done: { glyph: PALETTE.done.glyph, label: "READY TO CLOSE", color: "success" },
  interrupted: { glyph: PALETTE.interrupted.glyph, label: "INTERRUPTED", color: "warning" },
  failed: { glyph: PALETTE.failed.glyph, label: "FAILED", color: "error" },
} as const;
