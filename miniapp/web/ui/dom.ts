import { ago, type Block, formatElapsed, type Inline } from "../model.ts";

// MA-R1: small DOM helpers: build, morph into the page, icons, the view parts every screen draws.
// ── DOM: build, then morph into the page ──
export type Child = Node | string | number | false | undefined | null | Child[];
export function h(tag: string, props: Record<string, unknown> = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === false || value === null) continue;
    if (key === "class") el.className = String(value);
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  append(el, children);
  return el;
}
function append(el: Element, children: Child[]) {
  for (const child of children) {
    if (Array.isArray(child)) append(el, child);
    else if (child instanceof Node) el.append(child);
    else if (child !== undefined && child !== null && child !== false) el.append(String(child));
  }
}
const SVG = "http://www.w3.org/2000/svg";
/** A 24×24 line icon from path data. */
export function icon(d: string, label?: string): Element {
  const svg = document.createElementNS(SVG, "svg");
  for (const [key, value] of Object.entries({ viewBox: "0 0 24 24", width: "24", height: "24", fill: "none", stroke: "currentColor", "stroke-width": "1.8", "stroke-linecap": "round", "stroke-linejoin": "round", class: "icon", ...(label ? { role: "img", "aria-label": label } : { "aria-hidden": "true" }) })) svg.setAttribute(key, value);
  for (const part of d.split("|")) {
    const path = document.createElementNS(SVG, "path");
    path.setAttribute("d", part);
    svg.append(path);
  }
  return svg;
}
export const ICONS = {
  needs: "M12 3a6 6 0 0 0-6 6v3.5L4.5 16h15L18 12.5V9a6 6 0 0 0-6-6z|M10 19a2 2 0 0 0 4 0",
  sessions: "M4 6h16|M4 12h16|M4 18h10",
  plus: "M12 5v14|M5 12h14",
  feed: "M5 4h14v16H5z|M8 8h8|M8 12h8|M8 16h5",
  refresh: "M20 11a8 8 0 1 0-2.3 5.6|M20 5v6h-6",
  send: "M4 12l16-8-6 16-2.5-6.5z",
  stop: "M7 7h10v10H7z",
  chevron: "M9 6l6 6-6 6",
  shield: "M12 3l7 3v5c0 4.5-3 8.3-7 10-4-1.7-7-5.5-7-10V6z|M9 12l2 2 4-4",
  settings: "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z|M12 2v3|M12 19v3|M2 12h3|M19 12h3|M4.9 4.9l2.1 2.1|M17 17l2.1 2.1|M4.9 19.1L7 17|M17 7l2.1-2.1",
};

const keyOf = (node: Node) => (node instanceof Element ? node.getAttribute("data-key") : null);
/** Makes `from` look like `to`, keeping the nodes that match (focus, scroll, transitions survive a refresh). */
function morph(from: Node, to: Node): Node {
  if (from.nodeType !== to.nodeType || from.nodeName !== to.nodeName || keyOf(from) !== keyOf(to)) {
    from.parentNode!.replaceChild(to, from);
    return to;
  }
  if (from.nodeType === Node.TEXT_NODE) {
    if (from.nodeValue !== to.nodeValue) from.nodeValue = to.nodeValue;
    return from;
  }
  const a = from as Element;
  const b = to as Element;
  for (const { name } of [...a.attributes]) if (!b.hasAttribute(name)) a.removeAttribute(name);
  for (const { name, value } of [...b.attributes]) if (a.getAttribute(name) !== value) a.setAttribute(name, value);
  if (a instanceof HTMLButtonElement && a.disabled !== (b as HTMLButtonElement).disabled) a.disabled = (b as HTMLButtonElement).disabled;
  morphChildren(a, b);
  return a;
}
export function morphChildren(from: Element, to: Element) {
  const next = [...to.childNodes];
  const old = [...from.childNodes];
  const byKey = new Map(old.filter((node) => keyOf(node)).map((node) => [keyOf(node)!, node]));
  let cursor = 0;
  next.forEach((target, index) => {
    const key = keyOf(target);
    // Keyed nodes match by key; the others in order, among the old unkeyed ones.
    while (!key && old[cursor] && keyOf(old[cursor])) cursor++;
    const match: Node | undefined = key ? byKey.get(key) : old[cursor++];
    if (key) byKey.delete(key);
    const at = from.childNodes[index] ?? null;
    if (match) {
      if (match !== at) from.insertBefore(match, at);
      morph(match, target);
    } else from.insertBefore(target, at);
  });
  while (from.childNodes.length > next.length) from.lastChild!.remove();
}

export const root = document.getElementById("app")!;
export const sheetRoot = document.getElementById("sheet")!;

// ── Views ──
export const pill = (text: string, cls = "") => h("span", { class: `pill ${cls}` }, text);
export const elapsed = (sec: number, at: number) => h("span", { class: "elapsed", "data-sec": sec, "data-at": at }, formatElapsed(sec + (Date.now() - at) / 1000));
export const agoText = (at: number) => h("span", { "data-ago": at }, ago(at, Date.now()));
export const emptyState = (glyph: string, title: string, hint?: string, action?: HTMLElement) =>
  h("div", { class: "empty", role: "status" }, h("div", { class: "empty-glyph", "aria-hidden": "true" }, glyph), h("p", { class: "empty-title" }, title), hint && h("p", { class: "hint" }, hint), action);
export const skeleton = (n: number, tall = false) => h("div", { class: "skeletons", "aria-busy": "true", "aria-label": "Loading" }, Array.from({ length: n }, (_, i) => h("div", { class: `skeleton${tall ? " tall" : ""}`, "data-key": `sk${i}` })));
export const banner = (tone: "warn" | "dim", text: Child, key: string) => h("div", { class: `banner banner-${tone}`, role: "status", "data-key": key }, text);

/** The inline nodes as text (links open through Telegram, http(s) only). */
function inlineView(nodes: Inline[]): Child[] {
  return nodes.map((node) => node.t === "code" ? h("code", {}, node.s) : node.t === "b" ? h("strong", {}, node.s)
    : node.t === "a" ? h("a", { href: node.href, "data-act": "link", "data-href": node.href, rel: "noopener noreferrer" }, node.s) : node.s);
}
export function blocksView(blocks: Block[]): Child[] {
  return blocks.map((block) => {
    if (block.t === "h") return h(block.level <= 2 ? "h3" : "h4", { class: "md-h" }, inlineView(block.inline));
    if (block.t === "p") return h("p", { class: "md-p" }, inlineView(block.inline));
    if (block.t === "code") return h("pre", { class: "md-pre" }, h("code", {}, block.text));
    return h(block.t, { class: "md-list" }, block.items.map((item) => h("li", {}, inlineView(item))));
  });
}
