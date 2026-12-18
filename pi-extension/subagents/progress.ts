import { open } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { PALETTE, reducedMotion, type StatePhase } from "./palette.ts";
import { edgeBits, frameBox } from "./frame.ts";
import { humanIds } from "./display.ts";

export const PROGRESS_CHANGED = "pi-workflow:progress-changed";
export type ProgressState = {
  title: string;
  /** Theme colour of the lead's progress view, which has no `phase`. */
  color?: "accent" | "warning" | "success" | "error" | "dim";
  /** Child state: the card's glyph and colour come from the shared palette, so it matches the lead widget. */
  phase?: StatePhase;
  /** A review state's glyph and colour (RG-2), in place of the phase's: `◉ UNDER REVIEW rv-2` in the reviewing colour. */
  swatch?: { glyph: string; ansi: string };
  objective?: string;
  summary?: string;
  details?: string[];
  /** The palette glyph turns into a spinner frame. */
  spinning?: boolean;
  /** Painted badge and name (`◆5 api`); falls back to `summary`. */
  identity?: string;
  /** Current order id, e.g. `wo-7`; shown as `order 7`. */
  order?: string;
  /** Checkout shown on the card header's right side. */
  location?: string;
  /** What the human should do now, in the state colour: `full` on the card, `short` on the compact card and the footer; `calm`: not the human's turn, no pulse (RX-1). */
  next?: { full: string; short: string; calm?: boolean; plainFull?: string };
};

export type ProgressOptions = {
  /** Dim hint on the full card's footer: right-aligned beside a next step, else in its place. */
  hint?: string;
  /** Cheap, cached focus check; a focused pane keeps its attention state steady instead of pulsing. */
  focused?: () => boolean;
  /** Painted bits for the bottom edge's right side, in drop order (footer.ts); read on every render. */
  stats?: (ctx: ExtensionContext) => string[];
};

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
export const SPINNER_INTERVAL_MS = 120;
export const PULSE_INTERVAL_MS = 700;

/** Palette foreground that resets only the foreground, so surrounding backgrounds survive. */
export function stateFg(phase: StatePhase, text: string): string {
  return `${PALETTE[phase].ansi}${text}\x1b[39m`;
}

/** Phases where the pane needs the human: the card's state is inverted so it stands out. */
const ATTENTION_PHASES = new Set<StatePhase>(["question", "approval", "reported"]);

/** Small tmux panes get two lines of chrome so the editor and transcript keep the space. */
export function isCompactPane(rows: number | undefined, width: number): boolean {
  return width < 70 || (rows !== undefined && rows < 20);
}

const clean = (text: string) => stripVTControlCharacters(text).replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

/** `12m ago` / `<1m ago`; empty for a bad timestamp. */
export function recapAge(timestamp: string, now = Date.now()): string {
  const minutes = Math.max(0, Math.floor((now - Date.parse(timestamp)) / 60_000));
  return Number.isFinite(minutes) ? `${minutes < 1 ? "<1" : minutes}m ago` : "";
}

export function latestRecap(ctx: ExtensionContext) {
  const entry = ctx.sessionManager.getBranch().findLast((item) => item.type === "custom" && item.customType === "ac-recap" && typeof item.data?.text === "string");
  if (entry?.type !== "custom") return;
  return { text: clean(entry.data.text), age: recapAge(entry.timestamp), timestamp: entry.timestamp };
}

/** Where a session file was read up to, and the latest `ac-recap` entry seen so far. */
export type RecapCursor = { offset: number; rest: string; recap?: { text: string; timestamp: string } };

/**
 * Read a session file from `cursor.offset` on and return the cursor with the latest `ac-recap` entry.
 * Only new bytes are read after the first call; a file that shrank is read again from the start.
 */
export async function readRecapUpdate(file: string, cursor: RecapCursor = { offset: 0, rest: "" }): Promise<RecapCursor> {
  const handle = await open(file, "r");
  try {
    const { size } = await handle.stat();
    let { offset, rest, recap } = size < cursor.offset ? { offset: 0, rest: "", recap: undefined } : cursor;
    if (size === offset) return cursor;
    const buffer = Buffer.alloc(size - offset);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    const lines = (rest + buffer.subarray(0, bytesRead).toString("utf8")).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.includes('"ac-recap"')) continue;
      try {
        const entry = JSON.parse(line);
        if (entry?.type === "custom" && entry.customType === "ac-recap" && typeof entry.data?.text === "string") recap = { text: clean(entry.data.text), timestamp: String(entry.timestamp) };
      } catch {}
    }
    return { offset: offset + bytesRead, rest, recap };
  } finally {
    await handle.close();
  }
}

/** The child's card: full in roomy panes, two lines in small ones. */
export function registerProgress(pi: ExtensionAPI, stateFor: (ctx: ExtensionContext) => ProgressState & { phase: StatePhase }, options: ProgressOptions = {}) {
  let context: ExtensionContext | undefined;
  // One animation timer: the spinner while working, a slow pulse while the pane needs the human.
  let timer: ReturnType<typeof setInterval> | undefined;
  let timerKind: "spin" | "pulse" | undefined;
  let frame = 0;
  let pulseOn = true;
  let liveTui: { requestRender(): void } | undefined;
  const stopTimer = () => {
    if (timer) clearInterval(timer);
    timer = timerKind = undefined;
    pulseOn = true;
  };
  const tick = {
    spin: () => { frame = (frame + 1) % SPINNER_FRAMES.length; liveTui?.requestRender(); },
    pulse: () => {
      const next = options.focused?.() ? true : !pulseOn;
      if (next === pulseOn) return;
      pulseOn = next;
      liveTui?.requestRender();
    },
  };
  const refresh = () => {
    const ctx = context;
    if (!ctx?.hasUI) return stopTimer();
    const recap = latestRecap(ctx);
    const state = stateFor(ctx);
    const attention = ATTENTION_PHASES.has(state.phase) && !state.next?.calm;
    const kind = reducedMotion() ? undefined : state.spinning ? "spin" : attention ? "pulse" : undefined;
    if (kind !== timerKind) {
      stopTimer();
      if (kind) {
        timerKind = kind;
        timer = setInterval(tick[kind], kind === "spin" ? SPINNER_INTERVAL_MS : PULSE_INTERVAL_MS);
        timer.unref?.();
      }
    }
    ctx.ui.setWidget("workflow-progress", (tui, theme) => ({
      invalidate() {},
      render(width: number) {
        liveTui = tui;
        if (width <= 0) return [];
        const glyph = state.spinning && timerKind === "spin" ? SPINNER_FRAMES[frame] : state.swatch?.glyph ?? PALETTE[state.phase].glyph;
        const fg = (text: string) => (state.swatch ? `${state.swatch.ansi}${text}\x1b[39m` : stateFg(state.phase, text));
        const paint = (text: string) => {
          const styled = theme.bold(fg(text));
          return attention && pulseOn ? theme.inverse(styled) : styled;
        };
        const name = state.identity ?? (state.summary ? theme.bold(clean(state.summary)) : "");
        const order = state.order ? theme.fg("muted", humanIds(state.order)) : "";
        const stats = options.stats?.(ctx) ?? [];
        if (isCompactPane(tui?.terminal?.rows, width)) {
          // Top and bottom edge only; the next step beats the goal, the goal beats the hint.
          const head = [[paint(glyph), name || paint(state.title)].filter(Boolean).join(" "), order].filter(Boolean).join(" · ");
          const tail = state.next ? fg(state.next.short) : state.objective ? theme.fg("muted", clean(state.objective)) : theme.fg("dim", options.hint || "/flock");
          return frameBox({ title: head, body: [], hint: tail, hintRight: edgeBits(tail, stats, width) }, width);
        }
        const title = [name, paint(`${glyph} ${state.title}`), order].filter(Boolean).join(" · ");
        // The checkout goes only when the whole title still fits beside it.
        const location = state.location ? theme.fg("muted", clean(state.location)) : "";
        const right = location && visibleWidth(title) + visibleWidth(location) + 6 <= width ? location : "";
        const body = [
          ...(state.objective ? [` ◎ ${clean(state.objective)}`] : []),
          ` ↳ ${recap ? `${recap.age ? `${recap.age} · ` : ""}${recap.text}` : theme.fg("dim", "No recap yet · /flock recap")}`,
          // QO-1: flair drops before the next step is cut.
          ...(state.next ? [fg(` ↪ ${state.next.plainFull !== undefined && visibleWidth(` ↪ ${state.next.full}`) > width - 2 ? state.next.plainFull : state.next.full}`)] : []),
        ];
        // No next step: the options hint (itself a /flock command) takes the left, so /flock shows once.
        const optionsHint = options.hint ? theme.fg("dim", options.hint) : "";
        const hint = state.next ? theme.bold(fg(state.next.short)) : optionsHint || theme.fg("dim", "/flock");
        // The options hint beside a next step drops before any stat.
        const hintRight = edgeBits(hint, state.next && optionsHint ? [optionsHint, ...stats] : stats, width);
        return frameBox({ title, right, body, hint, hintRight }, width);
      },
    }), { placement: "aboveEditor" });
  };

  pi.on("session_start", (_event, ctx) => { context = ctx; refresh(); });
  pi.on("session_tree", () => refresh());
  const stopRefresh = pi.events?.on(PROGRESS_CHANGED, refresh);
  pi.on("session_shutdown", () => { context = undefined; liveTui = undefined; stopTimer(); stopRefresh?.(); });
  return refresh;
}

/** Full-screen progress view: goal, live status details and the saved recap. */
export async function showProgress(ctx: ExtensionContext, state: ProgressState): Promise<void> {
  if (!ctx.hasUI) return;
  const recap = latestRecap(ctx);
  const content = [state.summary, state.objective && `Goal: ${state.objective}`, ...(state.details ?? []), "", recap ? `Recap${recap.age ? ` · ${recap.age}` : ""}: ${recap.text}` : "No saved recap. Use /flock recap to write one."]
    .filter((line): line is string => typeof line === "string").map(clean);
  const title = `Progress · ${state.title}`;
  await showScrollView(ctx, (theme) => theme.bold(state.phase ? stateFg(state.phase, title) : theme.fg(state.color, title)), content);
}

/** Scrollable full-screen view shared by Progress and Legend: a title, wrapped lines, Esc to close. */
export async function showScrollView(ctx: ExtensionContext, title: (theme: any) => string, content: string[]): Promise<void> {
  if (!ctx.hasUI) return;
  await ctx.ui.custom<void>((tui, theme, _keys, done) => {
    let offset = 0;
    let page = 1;
    let total = 0;
    return {
      invalidate() {},
      render(width: number) {
        if (width <= 0) return [];
        const lines = content.flatMap((line) => wrapTextWithAnsi(line, width));
        page = Math.max(1, tui.terminal.rows - 8);
        total = lines.length;
        offset = Math.max(0, Math.min(offset, total - page));
        return [title(theme), ...lines.slice(offset, offset + page), theme.fg("dim", `${offset + 1}–${Math.min(offset + page, total)}/${total} · ↑↓ PgUp/Dn · Esc close`)].map((line) => truncateToWidth(line, width, "…"));
      },
      handleInput(data: string) {
        if (matchesKey(data, "escape")) return done();
        if (matchesKey(data, "up")) offset--;
        else if (matchesKey(data, "down")) offset++;
        else if (matchesKey(data, "pageUp")) offset -= page;
        else if (matchesKey(data, "pageDown")) offset += page;
        else if (matchesKey(data, "home")) offset = 0;
        else if (matchesKey(data, "end")) offset = total;
        else return;
        tui.requestRender();
      },
    };
  });
}
