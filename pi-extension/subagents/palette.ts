/**
 * One colour, glyph and word per child state, shared by every surface: lead panel,
 * dashboard, child card, tmux pane border, and messages in the lead. Identity (which
 * child) stays the pane badge colour in tmux.ts; this palette only says what state a child is in.
 * The keys are the `@pi-child-phase` values; only `word` is shown to the user.
 */
import { glyphsOn, slot } from "./flair.ts";

export type StatePhase = "working" | "question" | "approval" | "reported" | "done" | "interrupted" | "failed" | "ready";

type Swatch = {
  /** tmux colour name for border formats and styles. */
  tmux: string;
  /** 256-colour foreground escape for raw-ANSI renderers. */
  ansi: string;
  /** Static state glyph used by every surface (working swaps in a spinner while motion is on). */
  glyph: string;
  /** QO-2: the glyph in the panel, dashboard and legend while emoji are on (glyphOf); none: the glyph padded to 2 columns. */
  emoji?: string;
  /** The one word the user sees for this state, everywhere (the card and the done border upper-case it). */
  word: string;
  /** Short legend text. */
  meaning: string;
};

const fg = (n: number) => `\x1b[38;5;${n}m`;

export const PALETTE: Record<StatePhase, Swatch> = {
  working: { tmux: "colour39", ansi: fg(39), glyph: "◉", word: "working", meaning: "working on an order" },
  question: { tmux: "colour214", ansi: fg(214), glyph: "?", emoji: "❓", word: "asking", meaning: "asked a question; waits for your answer or the lead's" },
  approval: { tmux: "colour214", ansi: fg(214), glyph: "◆", emoji: "🛂", word: "needs approval", meaning: "waits for you to approve a launch in its pane" },
  reported: { tmux: "colour170", ansi: fg(170), glyph: "●", emoji: "📨", word: "reported", meaning: "sent its report; read it, then reply or close" },
  done: { tmux: "colour42", ansi: fg(42), glyph: "✓", emoji: "🏁", word: "ready to close", meaning: "finished its order; close it" },
  interrupted: { tmux: "colour208", ansi: fg(208), glyph: "Ⅱ", emoji: "🛑", word: "interrupted", meaning: "stopped mid-order; type in its pane to continue" },
  failed: { tmux: "colour203", ansi: fg(203), glyph: "✗", emoji: "🍳", word: "failed", meaning: "failed, or stalled (no readable activity file for 60 s)" },
  ready: { tmux: "colour244", ansi: fg(244), glyph: "○", emoji: "💤", word: "idle", meaning: "no order running; waits for the next one" },
};

/**
 * RX-1: who acts next on a child that reported (`@pi-child-phase` reported), worked out by the lead and marked on its pane
 * (`@pi-child-step`). `reading`: the lead's run that took the report is going (or the report is on its way to it);
 * `waiting`: that run ended and the child got nothing since: nobody acts, the user decides; `queued`: a message from the lead is on
 * its way to it; `parked`: the lead sent it an info since (no turn) and nothing that starts one: the lead's deliberate pause;
 * `local`: the user typed a turn in its pane since (A2-25), or it took an order, answer or cancel without reporting again;
 * calm. `waiting` only when the lead's run settled and nothing at all reached the child since its report.
 */
export type ReportedStep = "reading" | "waiting" | "queued" | "parked" | "local";

/** Swatches of the reported steps that differ from `reported` (`local` keeps it, calm). */
export const REPORTED_PALETTE: Record<Exclude<ReportedStep, "local">, Swatch> = {
  reading: { tmux: "colour33", ansi: fg(33), glyph: "◇", emoji: "📖", word: "lead reading", meaning: "the lead's run is reading its report; nothing for you yet" },
  waiting: { ...PALETTE.reported, emoji: "⏳", word: "waiting for next step", meaning: "reported, and the lead's run ended without a reply: send an order, close it, or ask the lead (n)" },
  queued: { tmux: "colour39", ansi: fg(39), glyph: "◈", emoji: "📮", word: "next order queued", meaning: "the lead's next message is on its way to it" },
  parked: { ...PALETTE.ready, glyph: "◌", emoji: "🛌", word: "parked", meaning: "the lead answered its report with an info and no order: it waits on purpose" },
};

/**
 * What a reviewer's check of a child's work stands at; "review" only ever means a reviewer agent's session.
 * `decision`: the user decides (counts as attention); `lead`: the lead decides (auto); `reviewing`: a reviewer runs;
 * `ok`, `block` (BLOCK or any P0/P1), `fixing` (RC-1: a blocking verdict whose findings went back to the child in an
 * order or answer; expected progress, not attention), `failed` (failed, lost or no verdict), `skipped` (by the user or the lead).
 */
export type ReviewPhase = "decision" | "lead" | "reviewing" | "ok" | "block" | "fixing" | "failed" | "skipped";

export const REVIEW_PALETTE: Record<ReviewPhase, Swatch> = {
  decision: { tmux: "colour214", ansi: fg(214), glyph: "◆", emoji: "🙋", word: "review?", meaning: "a reviewer could check its done work; waits for your decision" },
  lead: { tmux: "colour33", ansi: fg(33), glyph: "◇", emoji: "👔", word: "lead deciding", meaning: "review gate auto: the lead decides whether to review it" },
  reviewing: { tmux: "colour37", ansi: fg(37), glyph: "◉", emoji: "🦉", word: "reviewing", meaning: "a reviewer checks its work; wait for the verdict before merging" },
  ok: { tmux: "colour42", ansi: fg(42), glyph: "✓", emoji: "🆗", word: "OK", meaning: "the latest review passed (OK, or OK with notes)" },
  block: { tmux: "colour203", ansi: fg(203), glyph: "✗", emoji: "🚫", word: "BLOCK", meaning: "BLOCK or a P0/P1 finding: send the findings to the child" },
  fixing: { tmux: "colour39", ansi: fg(39), glyph: "↻", emoji: "🩹", word: "fixing", meaning: "the findings went back to the child; it works on the fix until its next report" },
  failed: { tmux: "colour208", ansi: fg(208), glyph: "!", emoji: "🙈", word: "review failed", meaning: "the reviewer failed, was lost or gave no verdict" },
  skipped: { tmux: "colour244", ansi: fg(244), glyph: "–", emoji: "🦘", word: "review skipped", meaning: "no review: skipped by you or the lead" },
};

/** A skip by the review cap (review.ts skipState): the skipped swatch with a cap of its own. */
export const REVIEW_CAP_TEXT = "review cap";
const REVIEW_CAP: Swatch = { ...REVIEW_PALETTE.skipped, emoji: "🧢" };

/**
 * QO-2: a swatch's glyph as the emoji switch says: its emoji, or its glyph padded to 2 columns (every glyph slot is 2
 * columns while on); its plain glyph while off. Emoji ignore the foreground colour: the state word beside it keeps it.
 */
export const glyphOf = (swatch: Pick<Swatch, "glyph" | "emoji">): string => (glyphsOn() ? swatch.emoji ?? slot(swatch.glyph) : swatch.glyph);
/** A review state's glyph: the cap's for a skip by the review cap. */
export const reviewGlyph = (state: { phase: ReviewPhase; text: string }): string =>
  glyphOf(state.phase === "skipped" && state.text === REVIEW_CAP_TEXT ? REVIEW_CAP : REVIEW_PALETTE[state.phase] ?? REVIEW_PALETTE.failed);
/** QO-2: the narrowest Legend and `?` help that keep their emoji: the widest key (a glyph, a space, a 21-column word, a space) and a few columns of meaning. */
export const LEGEND_EMOJI_WIDTH = 30;
/** A switch's dot, green when on, dim when off: `●`/`○` with emoji on or off (QO-3). */
export const switchDot = (on: boolean): string => (on ? paint("done", "●") : paint("ready", "○"));
/** TG-3b: this session's Telegram publishing: on, off (paired, not publishing), or on with the last call failed. */
export type TelegramSwitch = "on" | "off" | "error";
/** ` | ● telegram` after autoclose; nothing for users without Telegram. */
export const telegramSwitch = (state?: TelegramSwitch): string =>
  state ? ` | ${state === "error" ? paint("failed", "●") : switchDot(state === "on")} telegram` : "";

export const RESET = "\x1b[0m";
/** Frame colour of the lead's flock panel and dashboard. */
export const ACCENT = "\x1b[38;2;77;163;255m";

/** Paint text in a state's colour (raw ANSI, theme-independent). */
export function paint(phase: StatePhase, text: string): string {
  return `${PALETTE[phase].ansi}${text}${RESET}`;
}

/** Paint text in a review state's colour. */
export function paintReview(phase: ReviewPhase, text: string): string {
  return `${REVIEW_PALETTE[phase].ansi}${text}${RESET}`;
}

/** The review gate mode in the header switches: off dim, ask amber (you decide), auto blue (the lead), always teal. */
export function paintReviewMode(mode: string | undefined): string {
  const swatch = mode === "ask" ? REVIEW_PALETTE.decision : mode === "auto" ? REVIEW_PALETTE.lead : mode === "always" ? REVIEW_PALETTE.reviewing : PALETTE.ready;
  return `${swatch.ansi}${mode ?? "off"}${RESET}`;
}

/** Set PI_FLOCK_REDUCED_MOTION=1 to stop spinners, pulses and blinking. */
export function reducedMotion(env: NodeJS.ProcessEnv = process.env): boolean {
  return stillRender || env.PI_FLOCK_REDUCED_MOTION === "1";
}

let stillRender = false;
/** Render `fn` without motion (no spinner frames, waddle or pulse), whatever the setting: a still copy such as the Telegram card. */
export function stillMotion<T>(fn: () => T): T {
  const was = stillRender;
  stillRender = true;
  try {
    return fn();
  } finally {
    stillRender = was;
  }
}
