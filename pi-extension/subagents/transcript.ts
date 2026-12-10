import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { PALETTE, RESET } from "./palette.ts";

/**
 * DX-4: how the lead's transcript shows flock activity. `compact` (default): one line per flock message and tool row,
 * `glyph child verb object · /fl`, the whole of it in the dashboard; the expand key still shows the full box. `full`:
 * the boxes as before. Display only: what the model reads never changes.
 */
export const TRANSCRIPT_MODES = ["compact", "full"] as const;
export type TranscriptMode = (typeof TRANSCRIPT_MODES)[number];

let mode: TranscriptMode = "compact";
export const transcriptMode = (): TranscriptMode => mode;
export const setTranscriptMode = (next: TranscriptMode) => { mode = next; };
/** One-line rows, unless expanded (the expand key) or the mode is full. Read at render time, so a switch shows at once. */
export const compactRow = (expanded: boolean | undefined) => mode === "compact" && !expanded;

/** `/fl` points to the dashboard, where the whole message is. */
export const FL_TAIL = "/fl";
const dim = (text: string) => `${PALETTE.ready.ansi}${text}${RESET}`;

/**
 * `head · /fl` on one row of `width`: the head is cut with `…` so the tail (`/fl`, or `/fl → a` with a key hint) always
 * shows. Never wraps.
 */
export function compactLine(head: string, width: number, tail = FL_TAIL): string {
  head = flatRow(head);
  const end = dim(` · ${tail}`);
  const room = width - visibleWidth(end);
  if (room < 1) return truncateToWidth(head, Math.max(0, width), "…");
  return `${truncateToWidth(head, room, "…")}${end}`;
}

/** A row's text on one row: line breaks, tabs and other control characters become a space; colour escapes (ESC) stay. */
export const flatRow = (text: string) => text.replace(/[\x00-\x1a\x1c-\x1f\x7f-\x9f\u2028\u2029]+/g, " ");
