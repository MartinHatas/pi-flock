/**
 * One colour per child state, shared by every surface: lead widget, child card,
 * tmux pane border, and messages in the lead. Identity (which child) stays the
 * pane badge colour in tmux.ts; this palette only says what state a child is in.
 */
export type StatePhase = "working" | "question" | "approval" | "review" | "done" | "interrupted" | "failed" | "ready";

type Swatch = {
  /** tmux colour name for border formats and styles. */
  tmux: string;
  /** 256-colour foreground escape for raw-ANSI renderers. */
  ansi: string;
  /** Static state glyph used by every surface (working swaps in a spinner while motion is on). */
  glyph: string;
  /** Short legend text. */
  meaning: string;
};

const fg = (n: number) => `\x1b[38;5;${n}m`;

export const PALETTE: Record<StatePhase, Swatch> = {
  working: { tmux: "colour39", ansi: fg(39), glyph: "◉", meaning: "working on an order" },
  question: { tmux: "colour214", ansi: fg(214), glyph: "?", meaning: "waiting for your answer" },
  approval: { tmux: "colour214", ansi: fg(214), glyph: "◆", meaning: "waiting for you to approve a launch in its pane" },
  review: { tmux: "colour170", ansi: fg(170), glyph: "●", meaning: "reported, needs your review" },
  done: { tmux: "colour42", ansi: fg(42), glyph: "✓", meaning: "done, ready to close" },
  interrupted: { tmux: "colour208", ansi: fg(208), glyph: "Ⅱ", meaning: "interrupted" },
  failed: { tmux: "colour203", ansi: fg(203), glyph: "✗", meaning: "failed or stalled" },
  ready: { tmux: "colour244", ansi: fg(244), glyph: "○", meaning: "idle" },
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
