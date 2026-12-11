import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { ACCENT, PALETTE, RESET } from "./palette.ts";

/**
 * The rounded frame shared by the lead's flock panel and each child's card:
 *
 *   ╭ title ──────── right ╮
 *   │ body          right │
 *   ╰ hint ────────────────╯
 *
 * Every line is exactly `width` columns (ANSI-safe), text is cut with `…`.
 */

/** A top or bottom edge with text on the left and, if it fits, on the right: ╭ left ──── right ╮ */
export function frameEdge(left: string, right: string, width: number, corners: "╭╮" | "╰╯", color = ACCENT): string {
  const [open, close] = corners;
  if (width <= 0) return "";
  if (width === 1) return `${color}${open}${RESET}`;
  const inner = width - 2;
  const r = right && visibleWidth(right) + 2 <= inner ? ` ${right} ` : "";
  const room = inner - visibleWidth(r);
  const l = left && room >= 3 ? truncateToWidth(` ${left} `, room, "…") : "";
  const fill = "─".repeat(Math.max(0, room - visibleWidth(l)));
  return `${color}${open}${RESET}${l}${color}${fill}${RESET}${r}${color}${close}${RESET}`;
}

/** A body line │left          right│: left is cut first, right is kept (cut only when it alone is too wide). */
export function frameRow(left: string, right: string, width: number, color = ACCENT): string {
  if (width <= 0) return "";
  if (width === 1) return `${color}│${RESET}`;
  const inner = width - 2;
  const rightVis = visibleWidth(right);
  if (rightVis >= inner) {
    const cut = truncateToWidth(right, inner, "…");
    return `${color}│${RESET}${cut}${" ".repeat(Math.max(0, inner - visibleWidth(cut)))}${color}│${RESET}`;
  }
  const cut = truncateToWidth(left, inner - rightVis, "…");
  return `${color}│${RESET}${cut}${" ".repeat(Math.max(0, inner - visibleWidth(cut) - rightVis))}${right}${color}│${RESET}`;
}

/** A whole box: header (title and right-side text), body lines, footer hint. */
export function frameBox(box: { title: string; right?: string; body: string[]; hint?: string; hintRight?: string }, width: number, color = ACCENT): string[] {
  if (width <= 0) return [];
  return [
    frameEdge(box.title, box.right ?? "", width, "╭╮", color),
    ...box.body.map((line) => frameRow(line, "", width, color)),
    frameEdge(box.hint ?? "", box.hintRight ?? "", width, "╰╯", color),
  ];
}

/** Narrowest left text kept beside right-side bits. */
const MIN_LEFT = 4;
const BIT_SEPARATOR = `${PALETTE.ready.ansi} · ${RESET}`;

/** The bits that fit in `room` columns, joined with a dim ` · `; bits drop from the front, so the last one stays longest. */
export function fitBits(bits: string[], room: number): string {
  for (let i = 0; i < bits.length; i++) {
    const text = bits.slice(i).join(BIT_SEPARATOR);
    if (visibleWidth(text) <= room) return text;
  }
  return "";
}

/** Right-side bits beside `leftWidth` columns in `avail`: whatever fits after left and one column, but the last bit may cut left down to MIN_LEFT. */
function bitsBeside(bits: string[], leftWidth: number, avail: number): string {
  const last = bits.length ? visibleWidth(bits.at(-1)!) : 0;
  return fitBits(bits, Math.max(avail - leftWidth - 1, Math.min(last, avail - MIN_LEFT - 1)));
}

/** QO-1: `left` and every bit fit in `room` columns, a column apart: nothing would be cut or dropped. */
export const fitsWithBits = (left: string, bits: string[], room: number) => visibleWidth(left) + (bits.length ? visibleWidth(fitBits(bits, Infinity)) + 1 : 0) <= room;

/** The right side of an edge `width` wide: the bits that fit beside `left`. */
export function edgeBits(left: string, bits: string[], width: number): string {
  return bitsBeside(bits, left ? visibleWidth(left) + 2 : 0, width - 4);
}

/** frameEdge with right-side bits that fit beside `left`. */
export function frameEdgeBits(left: string, bits: string[], width: number, corners: "╭╮" | "╰╯", color = ACCENT): string {
  return frameEdge(left, edgeBits(left, bits, width), width, corners, color);
}

/** A plain line: `left`, then the bits that fit, right-aligned. */
export function lineWithBits(left: string, bits: string[], width: number): string {
  const right = bitsBeside(bits, visibleWidth(left), width);
  if (!right) return truncateToWidth(left, width, "…");
  const cut = truncateToWidth(left, width - visibleWidth(right) - 1, "…");
  return `${cut}${" ".repeat(Math.max(1, width - visibleWidth(cut) - visibleWidth(right)))}${right}`;
}
