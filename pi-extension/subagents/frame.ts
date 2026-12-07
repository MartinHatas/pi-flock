import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { ACCENT, RESET } from "./palette.ts";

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

/** A body line: plain text, or [left, right] with right right-aligned. */
export type FrameLine = string | [string, string];

/** A whole box: header (title and right-side text), body lines, footer hint. */
export function frameBox(box: { title: string; right?: string; body: FrameLine[]; hint?: string; hintRight?: string }, width: number, color = ACCENT): string[] {
  if (width <= 0) return [];
  return [
    frameEdge(box.title, box.right ?? "", width, "╭╮", color),
    ...box.body.map((line) => (typeof line === "string" ? frameRow(line, "", width, color) : frameRow(line[0], line[1], width, color))),
    frameEdge(box.hint ?? "", box.hintRight ?? "", width, "╰╯", color),
  ];
}
