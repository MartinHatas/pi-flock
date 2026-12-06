/**
 * One colour per child state, shared by every surface: lead widget, child card,
 * tmux pane border, and messages in the lead. Identity (which child) stays the
 * pane badge colour in tmux.ts; this palette only says what state a child is in.
 */
export type StatePhase = "working" | "question" | "review" | "done" | "interrupted" | "failed" | "ready";

type Swatch = {
  /** tmux colour name for border formats and styles. */
  tmux: string;
  /** 256-colour foreground escape for raw-ANSI renderers. */
  ansi: string;
  /** Short legend text. */
  meaning: string;
};

const fg = (n: number) => `\x1b[38;5;${n}m`;

export const PALETTE: Record<StatePhase, Swatch> = {
  working: { tmux: "colour39", ansi: fg(39), meaning: "working on an order" },
  question: { tmux: "colour214", ansi: fg(214), meaning: "waiting for your answer" },
  review: { tmux: "colour170", ansi: fg(170), meaning: "reported, needs your review" },
  done: { tmux: "colour42", ansi: fg(42), meaning: "done, ready to close" },
  interrupted: { tmux: "colour208", ansi: fg(208), meaning: "interrupted" },
  failed: { tmux: "colour203", ansi: fg(203), meaning: "failed or stalled" },
  ready: { tmux: "colour244", ansi: fg(244), meaning: "idle" },
};

export const RESET = "\x1b[0m";

/** Paint text in a state's colour (raw ANSI, theme-independent). */
export function paint(phase: StatePhase, text: string): string {
  return `${PALETTE[phase].ansi}${text}${RESET}`;
}

/** Set PI_FLOCK_REDUCED_MOTION=1 to stop spinners, pulses and blinking. */
export function reducedMotion(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PI_FLOCK_REDUCED_MOTION === "1";
}
