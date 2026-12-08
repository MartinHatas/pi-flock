/**
 * One colour, glyph and word per child state, shared by every surface: lead panel,
 * dashboard, child card, tmux pane border, and messages in the lead. Identity (which
 * child) stays the pane badge colour in tmux.ts; this palette only says what state a child is in.
 * The keys are the `@pi-child-phase` values; only `word` is shown to the user.
 */
export type StatePhase = "working" | "question" | "approval" | "review" | "done" | "interrupted" | "failed" | "ready";

type Swatch = {
  /** tmux colour name for border formats and styles. */
  tmux: string;
  /** 256-colour foreground escape for raw-ANSI renderers. */
  ansi: string;
  /** Static state glyph used by every surface (working swaps in a spinner while motion is on). */
  glyph: string;
  /** The one word the user sees for this state, everywhere (the card and the done border upper-case it). */
  word: string;
  /** Short legend text. */
  meaning: string;
};

const fg = (n: number) => `\x1b[38;5;${n}m`;

export const PALETTE: Record<StatePhase, Swatch> = {
  working: { tmux: "colour39", ansi: fg(39), glyph: "◉", word: "working", meaning: "working on an order" },
  question: { tmux: "colour214", ansi: fg(214), glyph: "?", word: "asking", meaning: "asked a question; waits for your answer or the lead's" },
  approval: { tmux: "colour214", ansi: fg(214), glyph: "◆", word: "needs approval", meaning: "waits for you to approve a launch in its pane" },
  review: { tmux: "colour170", ansi: fg(170), glyph: "●", word: "reported", meaning: "sent its report; read it, then reply or close" },
  done: { tmux: "colour42", ansi: fg(42), glyph: "✓", word: "ready to close", meaning: "finished its order; close it" },
  interrupted: { tmux: "colour208", ansi: fg(208), glyph: "Ⅱ", word: "interrupted", meaning: "stopped mid-order; type in its pane to continue" },
  failed: { tmux: "colour203", ansi: fg(203), glyph: "✗", word: "failed", meaning: "failed, or stalled (no readable activity file for 60 s)" },
  ready: { tmux: "colour244", ansi: fg(244), glyph: "○", word: "idle", meaning: "no order running; waits for the next one" },
};

export const RESET = "\x1b[0m";
/** Frame colour of the lead's flock panel and dashboard. */
export const ACCENT = "\x1b[38;2;77;163;255m";

/** Paint text in a state's colour (raw ANSI, theme-independent). */
export function paint(phase: StatePhase, text: string): string {
  return `${PALETTE[phase].ansi}${text}${RESET}`;
}

/** Set PI_FLOCK_REDUCED_MOTION=1 to stop spinners, pulses and blinking. */
export function reducedMotion(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PI_FLOCK_REDUCED_MOTION === "1";
}
