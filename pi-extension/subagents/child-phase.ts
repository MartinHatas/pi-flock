/** Lifecycle phase a child shows on its card and publishes on its tmux pane. */
import { TMUX_TIMEOUT } from "./tmux-timeout.ts";
import { execFile } from "node:child_process";
import { PALETTE, REVIEW_PALETTE, type ReportedStep, type ReviewPhase } from "./palette.ts";
import type { ReportStatus } from "./reports.ts";
import { emojiOn, plainly, prefixed, QUACK, QUIPS } from "./flair.ts";

/** Lifecycle phase a child publishes on its tmux pane as `@pi-child-phase`. */
/** `approval`: a launch approval dialog of its own waits in the pane (P1-7). */
export type ChildPhase = "working" | "question" | "approval" | "reported" | "done" | "interrupted" | "failed" | "ready";

/** A pane published before RG-2 says `review` for `reported`; read through this. */
export const readPhase = (value: string): string => (value === "review" ? "reported" : value);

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
  return turn.reportStatus === "done" && !turn.inboxPending ? "done" : "reported";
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
  run: (args: string[], done: () => void) => void = (args, done) => void execFile("tmux", args, { timeout: TMUX_TIMEOUT.callMs }, done),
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
/** UX-2, UX-3: what the human does next in this pane once the child reported, failed or was interrupted. */
export const PHASE_NEXT_STEPS: Partial<Record<ChildPhase, { full: string; short: string }>> = {
  approval: { full: "approve or cancel the launch below", short: "approve the launch below" },
  reported: { full: "Reported · type here to continue, or /flock → Back to lead", short: "type to continue · /flock → lead" },
  done: { full: "Ready to close · /quit closes this pane, or /flock → Back to lead", short: "/quit to close · /flock → lead" },
  interrupted: { full: "Interrupted · type here to continue, or /flock → Back to lead", short: "type to continue · /flock → lead" },
  failed: { full: "Failed · read the error above, retry here, or /flock → Back to lead", short: "see the error · /flock → lead" },
};
/**
 * RX-1: a reported card's next step once the lead marked who acts on the report (`@pi-child-step`); `calm`: not the
 * human's turn, so the card doesn't pulse. No mark (an older lead) or `local`: the plain reported step.
 */
export const REPORTED_STEP_CARDS: Partial<Record<ReportedStep, { full: string; short: string; calm?: boolean }>> = {
  reading: { full: "The lead is reading this report", short: "the lead is reading this report", calm: true },
  waiting: { full: "Waiting for the lead's next step · type here to continue yourself, or /flock → Back to lead", short: "waiting for the lead · type to continue" },
  queued: { full: "Next order queued · it starts here shortly", short: "next order queued", calm: true },
};
/**
 * The card's next step for a phase; `dialogOpen`: a user question waits in this pane's dialog; `step`: the lead's mark on a
 * report, `text` its text (the first line of the info that parked it), or for `failed` the model error.
 */
export function nextStep(phase: ChildPhase, dialogOpen = false, step?: ReportedStep, text = ""): NextStep | undefined {
  return withPlain(() => stepNow(phase, dialogOpen, step, text));
}
/** What the card does next; QO-1 `plainFull`: `full` without its flair, for a card too narrow for it. */
export type NextStep = { full: string; short: string; calm?: boolean; plainFull?: string };
/** `next()` with `plainFull` when the flair changed its `full`. */
function withPlain<T extends { full: string } | undefined>(next: () => T): T {
  const rich = next();
  if (!rich || !emojiOn()) return rich;
  const plain = plainly(next)!.full;
  return plain === rich.full ? rich : { ...rich, plainFull: plain };
}
function stepNow(phase: ChildPhase, dialogOpen: boolean, step: ReportedStep | undefined, text: string): NextStep | undefined {
  if (phase === "question") return dialogOpen ? DIALOG_NEXT_STEP : QUESTION_NEXT_STEP;
  // QO-1: the error stays whole; an emoji only leads it.
  if (phase === "failed" && text) return { full: prefixed(QUACK.scrambled, `Failed · ${text} · retry here, or /flock → Back to lead`), short: PHASE_NEXT_STEPS.failed!.short };
  if (phase === "reported" && step === "parked") return { full: `${emojiOn() ? `Parked by the lead, ${QUIPS.napping}` : "Parked by the lead"}${text ? ` · ${text}` : ""}`, short: "parked by the lead", calm: true };
  if (phase === "done" && emojiOn()) return { ...PHASE_NEXT_STEPS.done!, full: `${QUACK.south} Ready to close and fly south · /quit closes this pane, or /flock → Back to lead` };
  return (phase === "reported" && step && REPORTED_STEP_CARDS[step]) || PHASE_NEXT_STEPS[phase];
}
/**
 * RG-2: a done child's card while the lead's review mark (`@pi-child-review`) holds its close: title, next step and the
 * review swatch; RC-1 `fixing`: the BLOCK's findings went back to it. Undefined for OK, a skip, or no mark: the card reads READY TO CLOSE.
 */
export function reviewCard(mark: { phase: ReviewPhase; text: string } | undefined): { title: string; next: NextStep; swatch: { glyph: string; ansi: string } } | undefined {
  if (!mark) return;
  const swatch = REVIEW_PALETTE[mark.phase];
  const id = mark.text.replace(/^(?:reviewing|fixing) /, "").replace(/ · .*$/, "");
  const counts = mark.text.match(/ · (.+)$/)?.[1];
  const cards = (): Partial<Record<ReviewPhase, { title: string; next: NextStep }>> => ({
    decision: { title: "REVIEW?", next: { full: "Review? · the user decides in the lead whether a reviewer checks this work", short: "review? · decided in the lead" } },
    lead: { title: "LEAD DECIDING", next: { full: "Lead deciding · the lead decides whether a reviewer checks this work", short: "the lead decides on a review" } },
    reviewing: { title: `UNDER REVIEW ${id}`, next: { full: prefixed(QUACK.owl, `Under review ${id} · a reviewer checks this work; wait for its verdict`), short: `under review ${id}` } },
    block: { title: "BLOCK", next: { full: prefixed(QUACK.duck, `BLOCK — fix order expected (${mark.text})`), short: "BLOCK — fix order expected" } },
    fixing: { title: `FIXING ${id}`, next: { full: `${prefixed(QUACK.patching, `Fixing ${id}`)} · its findings${counts ? ` (${counts})` : ""} were sent back; the next report decides`, short: `fixing ${id} · findings sent back` } },
    failed: { title: "REVIEW FAILED", next: { full: "Review failed · the lead can start another with /flock review", short: "review failed" } },
  });
  const card = cards()[mark.phase];
  return card && { ...card, next: withPlain(() => cards()[mark.phase]!.next), swatch };
}

/** Card title per phase: the palette word, upper-cased. */
export const cardTitle = (phase: ChildPhase) => PALETTE[phase].word.toUpperCase();
/** A2-21: `done` in a flock worktree whose branch isn't merged yet; the lead's row says the same (`done · not merged`). */
export const UNMERGED_TITLE = "DONE · NOT MERGED";
export const UNMERGED_NEXT_STEP = { full: "Not merged · merge this worktree's branch, then /quit closes this pane", short: "merge the branch, then /quit" };
