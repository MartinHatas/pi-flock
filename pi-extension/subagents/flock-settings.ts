import { matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { ACCENT, paint, PALETTE, paintReviewMode, RESET, switchDot, type TelegramSwitch } from "./palette.ts";
import { REVIEW_MODES, type ReviewMode, type ReviewRounds } from "./review.ts";
import { TRANSCRIPT_MODES, type TranscriptMode } from "./transcript.ts";
import { flair, QUACK, sameLayout } from "./flair.ts";

/**
 * FS-1: the flock settings rows (DX-7: the dashboard's Settings tab, `/flock settings`, `,`). ↑↓ pick a row, Space / ←→
 * change it; each change runs at once through flock-command.ts, which owns the host setters. It only draws and routes keys.
 */

export const SETTINGS_ROWS = ["delegate", "autospawn", "autoclose", "telegram", "review", "rounds", "recap", "transcript", "emoji"] as const;
export type SettingsRow = (typeof SETTINGS_ROWS)[number];
/** The rows shown: TG-3b's telegram row only where its switch shows (paired, or a token known; never in a child). */
export const settingRows = (view: Pick<SettingsView, "telegram">): SettingsRow[] => SETTINGS_ROWS.filter((row) => row !== "telegram" || !!view.telegram);
export type SettingsView = {
  flockOn: boolean;
  autoSpawn: boolean;
  autoClose?: boolean;
  reviewMode?: ReviewMode;
  reviewRounds?: ReviewRounds;
  /** RQ-1: `round-1: N reviews · BLOCK x% · P0+P1 y/review` (review.ts roundOneSummary), beside the rounds. */
  reviewStats?: string;
  recap?: { on: boolean; delaySeconds: number };
  /** DX-4: flock messages in the lead's transcript as one line (compact) or as boxes (full). */
  transcript?: TranscriptMode;
  /** QO-1: emoji and jokes in the UI (on by default). */
  emoji?: boolean;
  /** TG-3b: this session's Telegram publishing; absent without Telegram. */
  telegram?: TelegramSwitch;
};
/** `step`: +1 for Space and →, -1 for ←; a toggle flips either way. */
export type SettingsChange = { row: SettingsRow; step: 1 | -1 };

/** Rounds ←→ walk 1…9, then unlimited, and wrap. */
const ROUND_STEPS: ReviewRounds[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, Infinity];
export function stepRounds(rounds: ReviewRounds, step: 1 | -1): ReviewRounds {
  const index = ROUND_STEPS.indexOf(rounds);
  // A config value past 9 (say 12) sits between 9 and unlimited.
  if (index < 0) return step > 0 ? Infinity : 9;
  return ROUND_STEPS[(index + step + ROUND_STEPS.length) % ROUND_STEPS.length];
}
/** The review mode one step along off → ask → auto → always, either way, wrapping. */
export const stepReviewMode = (mode: ReviewMode, step: 1 | -1): ReviewMode =>
  REVIEW_MODES[(REVIEW_MODES.indexOf(mode) + step + REVIEW_MODES.length) % REVIEW_MODES.length];

const DIM = PALETTE.ready.ansi;
const BOLD = "\x1b[1m";
const dim = (text: string) => `${DIM}${text}${RESET}`;
const dot = (on: boolean) => `${switchDot(on)} ${on ? "on" : "off"}`;
export const SETTINGS_HINT = "↑↓ choose · Space/←→ change · Esc back";
export const SETTINGS_SHORTCUTS = "Ctrl+Alt+D/S/C/R";

/** Each row's value, painted. */
export function settingValue(row: SettingsRow, view: SettingsView): string {
  switch (row) {
    case "delegate": return dot(view.flockOn);
    case "autospawn": return dot(view.autoSpawn);
    case "autoclose": return dot(!!view.autoClose);
    case "telegram": return view.telegram === "error" ? `${paint("failed", "●")} on · last call failed` : dot(view.telegram === "on");
    case "review": {
      const current = view.reviewMode ?? "off";
      return REVIEW_MODES.map((mode) => (mode === current ? `[${paintReviewMode(mode)}]` : dim(mode))).join("  ");
    }
    case "rounds": return `‹ ${(view.reviewRounds ?? 1) === Infinity ? "unlimited" : view.reviewRounds ?? 1} ›${view.reviewStats ? `  ${dim(view.reviewStats)}` : ""}`;
    case "recap": return view.recap ? `${dot(view.recap.on)} · ${view.recap.delaySeconds} s` : dim("unavailable");
    case "transcript": return TRANSCRIPT_MODES.map((mode) => (mode === (view.transcript ?? "compact") ? `[${mode}]` : dim(mode))).join("  ");
    case "emoji": return dot(view.emoji ?? true);
  }
}

export class FlockSettings {
  /** The selected row by name: the telegram row can come and go under it. */
  private selected: SettingsRow;
  private readonly tui: { requestRender(): void };
  private readonly view: () => SettingsView;
  /** Applies a change in place; false: it needs a dialog first (delegate off asks), so the dashboard closes for it. */
  private readonly change: (change: SettingsChange) => boolean;
  private readonly ask: (pending: SettingsChange) => void;

  constructor(
    tui: { requestRender(): void },
    view: () => SettingsView,
    change: (change: SettingsChange) => boolean,
    ask: (pending: SettingsChange) => void,
    selected: SettingsRow = "delegate",
  ) {
    this.tui = tui;
    this.view = view;
    this.change = change;
    this.ask = ask;
    this.selected = selected;
  }

  /** The selected row, so the dashboard reopens on it (DX-9). */
  get row(): SettingsRow {
    return settingRows(this.view()).includes(this.selected) ? this.selected : "delegate";
  }

  /** The selected row's line. */
  get index(): number {
    return settingRows(this.view()).indexOf(this.row);
  }

  handleInput(data: string) {
    if (matchesKey(data, "up") || matchesKey(data, "down") || data === "k" || data === "j") {
      const step = matchesKey(data, "up") || data === "k" ? -1 : 1;
      const rows = settingRows(this.view());
      this.selected = rows[Math.max(0, Math.min(rows.length - 1, this.index + step))];
      return this.tui.requestRender();
    }
    const step = matchesKey(data, "left") ? -1 : matchesKey(data, "right") || matchesKey(data, "space") || data === " " ? 1 : 0;
    if (!step) return;
    const change = { row: this.row, step } as const;
    if (!this.change(change)) return this.ask(change);
    this.tui.requestRender();
  }

  /**
   * One line per setting, cut to `width`: ` › delegate     ● on`. QO-1: the emoji row's quip only while it fits beside
   * it; rv-24: sameLayout (QO-3: the switch dots are plain in both modes).
   */
  lines(width = Infinity): string[] {
    const view = this.view();
    const cut = (line: string) => (width === Infinity ? line : truncateToWidth(line, width, "…"));
    const selected = this.row;
    return sameLayout(() => settingRows(view).map((row) => {
      const mark = row === selected ? `${ACCENT}${BOLD}›${RESET}` : " ";
      // Autospawn and the review gate need delegate on; their setters say so.
      const name = !view.flockOn && (row === "autospawn" || row === "review" || row === "rounds") ? dim(row.padEnd(12)) : row.padEnd(12);
      const line = ` ${mark} ${name} ${settingValue(row, view)}`;
      const quip = row === "emoji" && (view.emoji ?? true) ? flair(` ${QUACK.duck} quack ops`) : "";
      return cut(quip && visibleWidth(line + quip) <= width ? line + quip : line);
    }));
  }
}
